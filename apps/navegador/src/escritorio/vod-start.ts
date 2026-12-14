import {
  constrainedConnection,
  initialAbrHint,
  networkInfo,
  pageStorage,
  prefetchedVodMaster,
  prefetchVodMaster,
  readStored,
  VOD_WARM_MS,
  type VodMaster,
} from "@goodttv/interfaz"
import { Level, type LoaderContext, LoaderContextType, M3U8Parser, PlaylistLevelType } from "hls.js"

// Para empezar en buena calidad: el ancho de banda medido la última vez (localStorage) o, la primera, uno que da
// 1080p60 (~8 Mbit/s). Si la conexión no llega, hls.js baja tras el primer trozo.
export const BANDWIDTH_KEY = "vod-ancho-de-banda"
const FIRST_ESTIMATE_BPS = 20_000_000
// Los mismos dominios de vídeo que en RedCompartida.precargarVod de Android.
const MEDIA_HOSTS = ["cloudfront.net", "ttvnw.net", "live-video.net"]

export const startEstimate = (): number => {
  if (constrainedConnection()) {
    // Con fragmentos de 10 s conviene reservar ancho para el chat incluso a 1–1,3 Mb/s,
    // donde el directo ya puede empezar a 360p.
    const hint = initialAbrHint().bps
    const downlink = networkInfo()?.downlink
    return downlink && downlink > 0 ? Math.min(hint, downlink * 650_000) : hint
  }
  const saved = Number(readStored(BANDWIDTH_KEY, pageStorage()))
  return Number.isFinite(saved) && saved >= 100_000 ? saved : FIRST_ESTIMATE_BPS
}

// El nivel del VOD que corresponde a una calidad del directo («1280x720@60»): la misma, o la de la misma altura, o la
// mejor que no pase de ella. -1 si no hay ninguna.
export const levelFor = (
  levels: readonly {
    readonly bitrate: number
    readonly frameRate: number
    readonly height: number
  }[],
  quality: string,
): number => {
  const [resolution = "", fps = ""] = quality.split("@")
  const height = Number(resolution.split("x")[1])
  if (!Number.isFinite(height)) return -1
  const best = (fits: (level: (typeof levels)[number]) => boolean): number => {
    let found = -1
    levels.forEach((level, index) => {
      if (
        level.height > 0 &&
        fits(level) &&
        (found < 0 || level.bitrate > (levels[found]?.bitrate ?? 0))
      )
        found = index
    })
    return found
  }
  const exact = best(
    (level) => level.height === height && Math.round(level.frameRate) === Number(fps),
  )
  if (exact >= 0) return exact
  const same = best((level) => level.height === height)
  return same >= 0 ? same : best((level) => level.height <= height)
}

export const automaticLevel = (levels: readonly Pick<Level, "height" | "bitrate">[]): number => {
  const budget = startEstimate() * 0.8
  let best = -1
  levels.forEach((level, index) => {
    const chosen = levels[best]
    if (
      level.height > 0 &&
      level.bitrate <= budget &&
      (chosen === undefined || level.bitrate > chosen.bitrate)
    )
      best = index
  })
  return best
}

// La lista de medios del VOD en curso cambia y Twitch pide revalidarla en cada lectura.
// Al retroceder basta con que cubra el salto y deje margen para las próximas recargas.
const loadRewind = async (url: string) => {
  const response = await fetch(url, { signal: AbortSignal.timeout(3000), redirect: "error" })
  if (!response.ok || !response.body) {
    await response.body?.cancel()
    return
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let size = 0
  let text = ""
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > 256 * 1024) {
      await reader.cancel()
      return
    }
    text += decoder.decode(value, { stream: true })
  }
  text += decoder.decode()
  const details = M3U8Parser.parseLevelPlaylist(text, url, 0, PlaylistLevelType.MAIN, 0, null)
  if (details.playlistParsingError || details.type !== "EVENT") return
  return { text, limit: details.totalduration - 3 * details.targetduration }
}

// Una sola lista en la pestaña. Una maestra nueva (también tras Reintentar) la invalida,
// aunque Twitch haya devuelto la misma dirección para esa calidad.
let ready:
  | {
      master: VodMaster
      url: string
      media: ReturnType<typeof loadRewind>
    }
  | undefined

export const prepareRewind = (id: string, quality: string | null): (() => void) => {
  prefetchVodMaster(id)
  let active = true
  const prepare = async () => {
    const master = await prefetchedVodMaster(id)
    if (!active || document.hidden || !master || networkInfo()?.saveData) return
    const levels = M3U8Parser.parseMasterPlaylist(master.text, master.url).levels.map(
      (data) => new Level(data),
    )
    const chosen = quality === null ? -1 : levelFor(levels, quality)
    const url = levels[chosen < 0 ? automaticLevel(levels) : chosen]?.uri
    if (!url) return
    const source = new URL(url)
    if (
      source.protocol !== "https:" ||
      source.port ||
      source.username ||
      source.password ||
      !source.pathname.endsWith(".m3u8") ||
      !MEDIA_HOSTS.some((host) => source.hostname === host || source.hostname.endsWith(`.${host}`))
    )
      return
    const media =
      ready?.master === master && ready.url === url
        ? ready.media
        : loadRewind(url).catch(() => undefined)
    ready = { master, url, media }
  }
  // No pedirla al pasar de largo por un canal. Repetir tras cada renovación de la maestra.
  const warm = () => {
    timer = setTimeout(warm, VOD_WARM_MS)
    prepare().catch(() => undefined)
  }
  let timer = setTimeout(warm, 2000)
  return () => {
    active = false
    clearTimeout(timer)
    // Dar tiempo a que la recoja la pantalla del VOD al desmontarse el canal.
    const previous = ready
    if (previous)
      setTimeout(() => {
        if (ready === previous) ready = undefined
      }, 3000)
  }
}

// hls.js usa la URL original al recibir un data:, así que conserva las rutas relativas.
// Solo se adelanta la primera petición. Las recargas de la lista EVENT van siempre a la red.
export const vodRequest = (master: VodMaster | undefined, start: number) => {
  let entry = master && ready?.master === master ? ready : undefined
  ready = undefined
  return ({ url, type }: LoaderContext, init: RequestInit) => {
    if (entry && type === LoaderContextType.LEVEL) {
      const current = entry
      entry = undefined
      if (current.url === url)
        return current.media.then((list) => {
          const source =
            list && start < list.limit
              ? `data:application/vnd.apple.mpegurl,${encodeURIComponent(list.text)}`
              : url
          return new Request(source, init)
        })
    }
    // Twitch no sirve los trozos «-unmuted» del VOD: pedir la versión silenciada.
    return new Request(url.replace(/-unmuted\.ts(?=$|\?)/, "-muted.ts"), init)
  }
}
