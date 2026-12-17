import type Hls from "hls.js"
import {
  AbrController,
  CapLevelController,
  Events,
  type FragBufferedData,
  type FragLoadingData,
  type Fragment,
  type LevelDetails,
  PlaylistLevelType,
} from "hls.js"
import { liveChunkSize } from "./live-start"
import { networkInfo, rememberBandwidth } from "./prewarm"

// Al cambiar de calidad, el mismo fragmento ya completo puede acabar unos milisegundos
// después en la lista nueva. hls.js vuelve a pedirlo entero. Ajustar solo ese final al
// del búfer, sin desplazar el siguiente segmento ni tapar un hueco real o un cambio de hora.
export const alignBufferedEnd = (
  buffered: Fragment,
  details: LevelDetails,
  end: number | undefined,
): void => {
  if (end === undefined || typeof buffered.sn !== "number" || buffered.url.includes("/stream/vod"))
    return
  const same = details.fragments[buffered.sn - details.startSN]
  if (
    !same ||
    same.sn !== buffered.sn ||
    same.cc !== buffered.cc ||
    same.gap ||
    same.url.includes("/stream/vod")
  )
    return
  const overlap = same.end - end
  if (overlap > 0 && overlap < 0.075 && same.start < end && Math.abs(buffered.end - end) < 0.075)
    same.setDuration(end - same.start)
}

// Twitch entrega los últimos fragmentos mientras los codifica. Descargar dos segundos de vídeo en dos segundos
// no mide la capacidad de la red. Con esas muestras hls.js baja de 1080p a 160p incluso por Ethernet. Sí cuentan
// los ya grabados, el arranque, las descargas que se retrasan y las que dejan al reproductor casi sin datos.
export const pacedByEncoder = (
  loadMs: number,
  duration: number,
  ahead: number,
  firstByteMs = 0,
): boolean => {
  // La espera inicial no es tiempo de transferencia. Acotarla al 20 % del fragmento
  // (400 ms para uno de 2 s) para no ocultar una respuesta que llega demasiado tarde.
  const wait = Math.max(0, Math.min(firstByteMs, duration * 200))
  return (
    ahead >= 0.6 && duration > 0 && loadMs >= duration * 450 && loadMs - wait <= duration * 1150
  )
}

export class LiveAbrController extends AbrController {
  // La lista se renueva mientras carga. hls.js puede cambiar el objeto Fragment y conserva sus estadísticas.
  private readonly atEdge = new WeakSet<FragLoadingData["frag"]["stats"]>()
  private check: number | undefined
  private downlink = networkInfo()?.downlink
  private recovering = false
  private firstBlock: "unknown" | "slow" | "faster" = "unknown"
  private retryAfter = 0

  override clearTimer(): void {
    super.clearTimer()
    if (this.check !== undefined) {
      window.clearTimeout(this.check)
      this.check = undefined
    }
  }

  protected override onFragLoading(event: Events.FRAG_LOADING, data: FragLoadingData): void {
    super.onFragLoading(event, data)
    const { frag } = data
    const details = this.hls.latestLevelDetails
    if (frag.type !== PlaylistLevelType.MAIN || typeof frag.sn !== "number") return
    const { stats, duration } = frag
    // hls.js 1.6 carga en paralelo la cabecera fMP4 y el primer trozo. Si cambia de nivel
    // antes de recibir la cabecera, su cancelación puede abortar también el trozo del nivel
    // nuevo y dejar el reproductor esperando para siempre. Vigilar la velocidad al tenerla.
    const init = frag.initSegment
    if (init && !init.data && frag.level > this.hls.minAutoLevel) {
      super.clearTimer()
      const resume = () => {
        if (stats.aborted || stats.loading.end || init.stats.aborted) return
        if (init.data) this.onFragLoading(event, data)
        else if (init.loader) this.check = window.setTimeout(resume, 100)
      }
      this.check = window.setTimeout(resume, 100)
      return
    }
    if (!details?.live || frag.sn < details.endSN - 1 || frag.url.includes("/stream/vod")) {
      this.atEdge.delete(stats)
      return
    }
    this.atEdge.add(stats)
    if (duration <= 0 || duration > 2.5 || !(this.bwEstimator.canEstimate() || this.recovering))
      return

    // A mitad de un fragmento hls.js puede abandonarlo por lento. En segundo plano el navegador
    // puede retrasar nuestra comprobación y ejecutar antes la de hls.js. Dejar un solo reloj
    // hasta saber si hay margen para esperar a que Twitch acabe de grabarlo.
    const elapsed = init ? Math.max(0, performance.now() - stats.loading.start) : 0
    if (elapsed >= duration * 500) return
    super.clearTimer()
    const resume = () => {
      if (!stats.aborted && !stats.loading.end) super.onFragLoading(event, data)
    }
    const check = (previous?: number) => {
      if (stats.aborted || stats.loading.end) return
      const info = this.hls.mainForwardBufferInfo
      if (!stats.loaded || !info) return resume()
      const bitrate = this.hls.levels[frag.level]?.bitrate
      const received = bitrate ? (stats.loaded * 8) / bitrate : 0
      const progress = Math.max(received, info.end - frag.start)
      const elapsedMs = performance.now() - stats.loading.start
      // Si llegan pocos bytes al principio, comprobar una vez si la entrega se acelera.
      // En un fragmento de 2 s son 200 ms más. Los bytes llegan por bloques, así que
      // basta con recibir 150 ms de vídeo en ese intervalo si aún queda margen.
      const reserve = 0.3
      if (previous !== undefined) {
        if (info.len < reserve || progress - previous < 0.075 * duration) return resume()
      } else if (progress < 0.15 * duration || info.len < 0.7) {
        const delay = duration * 550 - elapsedMs
        if (delay <= 0 || info.len < reserve + delay / 1000 || progress < 0.1 * duration)
          return resume()
        this.check = window.setTimeout(() => check(progress), delay)
        return
      }
      // El límite cuenta desde que empezó la petición, incluso con cabecera fMP4 o una alarma tardía.
      this.check = window.setTimeout(resume, Math.max(0, duration * 1050 - elapsedMs))
    }
    this.check = window.setTimeout(check, Math.max(0, duration * 450 - elapsed))
  }

  // Sin aviso del navegador (Firefox, un cambio de caudal en la misma red), los fragmentos
  // enteros siguen tardando dos segundos incluso si ya se podrían ver a 1080p. hls.js empieza
  // a procesarlos al recibir el primer bloque. Exigir uno lento y después dos rápidos seguidos,
  // con margen para probar otra calidad. Una ráfaga aislada o un acierto de caché no bastan.
  private fasterBlocks(frag: Fragment, ahead: number): boolean {
    const height = this.hls.levels[frag.level]?.height ?? 0
    const size = height > 0 && height <= 480 ? liveChunkSize(height) : 0
    const { loading, parsing, loaded } = frag.stats
    const ms = parsing.start - loading.first
    if (!size || loaded < size || loading.first <= 0 || ms < 0 || frag.duration > 2.5) {
      this.firstBlock = "unknown"
      return false
    }
    const bps = (size * 8000) / Math.max(1, ms)
    if (bps < 3_000_000) this.firstBlock = "slow"
    if (this.firstBlock === "unknown") return false
    if (bps < 8_000_000 || ahead <= 1.3) {
      this.firstBlock = "slow"
      return false
    }
    if (this.firstBlock === "faster") return true
    this.firstBlock = "faster"
    return false
  }

  protected override onFragBuffered(event: Events.FRAG_BUFFERED, data: FragBufferedData): void {
    const { frag } = data
    const { loading, aborted } = frag.stats
    if (aborted || frag.sn === "initSegment" || frag.type !== PlaylistLevelType.MAIN) return
    const measured = this.bwEstimator.canEstimate()
    const ahead = this.hls.mainForwardBufferInfo?.len ?? 0
    const paced =
      this.atEdge.has(frag.stats) &&
      pacedByEncoder(
        loading.end - loading.start,
        frag.duration,
        ahead,
        loading.first - loading.start,
      )
    const previous = this.downlink
    const network = networkInfo()
    this.downlink = network?.downlink
    const canRecover =
      measured &&
      !network?.saveData &&
      this.hls.autoLevelEnabled &&
      this.hls.autoLevelCapping === -1 &&
      this.hls.bandwidthEstimate < 4_000_000 &&
      ahead > 1
    const fasterNetwork =
      previous && this.downlink && this.downlink >= 8 && this.downlink > 2 * previous
    const mayProbe = canRecover && paced && !this.recovering && performance.now() >= this.retryAfter
    if (!mayProbe) this.firstBlock = "unknown"
    if ((canRecover && fasterNetwork) || (mayProbe && this.fasterBlocks(frag, ahead))) {
      this.resetEstimator(fasterNetwork && this.downlink ? this.downlink * 1_000_000 : 9_000_000)
      this.firstBlock = "unknown"
      this.retryAfter = performance.now() + 30_000
      this.recovering = true
      return
    }
    if (paced && (measured || this.recovering)) return
    this.recovering = false
    super.onFragBuffered(event, data)
    // El primer fragmento puede estar ya en memoria al pulsar. Leerlo no mide el enlace.
    if (measured || this.hls.bandwidthEstimate < 2_200_000)
      rememberBandwidth(this.hls.bandwidthEstimate)
  }
}

// El mismo vídeo pasa del canal a una celda y vuelve sin reiniciar hls.js. El límite es solo de la celda.
// Activar capLevelToPlayerSize después del arranque no suscribe el cambio de tamaño en esta versión de hls.js.
export const watchCell = (player: Hls, video: HTMLVideoElement): (() => void) => {
  const update = () => {
    const { width, height } = video.getBoundingClientRect()
    if (width <= 0 || height <= 0) return
    const scale = window.devicePixelRatio || 1
    player.autoLevelCapping = CapLevelController.getMaxLevelByMediaSize(
      player.levels,
      width * scale,
      height * scale,
    )
  }
  const observer = new ResizeObserver(update)
  observer.observe(video)
  player.on(Events.LEVELS_UPDATED, update)
  player.on(Events.MANIFEST_PARSED, update)
  update()
  return () => {
    observer.disconnect()
    player.off(Events.LEVELS_UPDATED, update)
    player.off(Events.MANIFEST_PARSED, update)
    player.autoLevelCapping = -1
  }
}
