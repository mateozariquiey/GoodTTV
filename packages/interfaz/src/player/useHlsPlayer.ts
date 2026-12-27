import type { LatencyMode } from "@goodttv/contratos"
import Hls, { FetchLoader, type Fragment, type Level } from "hls.js"
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { usePlatform } from "../platform"
import { alignBufferedEnd, LiveAbrController, watchCell } from "./live-abr"
import { chooseQuality, chosenLiveQuality } from "./live-quality"
import { startLive } from "./live-start"
import { initialAbrHint, prewarmStream } from "./prewarm"
import { aheadOf, nextMediaRecovery, playedMeter, STUCK_WATCH, watchStuck } from "./stuck"
import { chooseVolume, chosenVolume, type Volume } from "./volume"

// Reproductor propio: un <video> con hls.js que lee el directo sin anuncios que prepara el proceso principal en
// /stream/<canal>/ (src/main/stream).

export type PlayerPhase = "loading" | "ready" | "offline" | "error" | "stalled"

export type PlayerState = {
  // Arranque retenido por un anuncio de Twitch (segundos restantes aproximados, 0 si se desconoce, o null).
  readonly adWait: number | null
  // El navegador no ha dejado arrancar el vídeo (autoplay): hace falta pulsar Reproducir.
  readonly blocked: boolean
  readonly muted: boolean
  readonly phase: PlayerPhase
  readonly playing: boolean
  readonly qualities: readonly { readonly id: string; readonly label: string }[]
  readonly quality: string
  // El directo, ya reproduciendo, lleva parado más de lo que dura una parada normal (stuck.ts): se ofrece «Reintentar».
  // La fase sigue en «ready», porque no se para nada y puede volver solo: la barra del directo, el chat y la
  // cuadrícula siguen como estaban.
  readonly stuck: boolean
}

const INITIAL: PlayerState = {
  adWait: null,
  blocked: false,
  muted: false,
  phase: "loading",
  playing: false,
  qualities: [],
  quality: "auto",
  stuck: false,
}

const STALL_MS = 20_000
const AD_CHECK_MS = 2000
const END_WATCH_MS = 5000
// Una pausa larga del directo. Pasado PAUSE_SLEEP_MS, lo pausado ya no está en la lista (abarca ~100 s): se deja de
// cargar, y el motor sigue una sola sesión de Twitch (en reserva, como al ver el VOD) para volver al momento. Pasado
// PAUSE_KEEP_MS ya no se le avisa, y se para solo: una pestaña olvidada en pausa no pide nada.
const PAUSE_SLEEP_MS = 2 * 60_000
const PAUSE_KEEP_MS = 5 * 60_000
const PAUSE_PING_MS = 20_000 // antes de que el motor lo suelte por inactividad (30 s), como useLiveReturn
// Margen hasta el final de la lista, en fragmentos del directo. Con la carga progresiva, el último (PREFETCH, que se
// descarga mientras se codifica) se añade a medida que llega: con 2,5 quedan 1-2 s de búfer.
const SYNC_SEGMENTS = 2.5
const NO_STOP_TARGET = 24 // modo sin paradas: margen fijo (s) hasta el final de la lista, que cubre la espera del VOD
const LIVE_MAX_BEHIND = 4 // modo directo: más atrás que esto sobre el objetivo, hls.js salta al directo
const MAX_BEHIND = 60 // los otros modos: lo mismo, con margen para las pausas de la persona (la lista abarca 100 s)
// El margen conservado se queda al menos esto por debajo de liveMaxLatencyDuration. Con el objetivo por encima, cada
// lista nueva puede hacer que hls.js recoloque la posición, y con la lista larga apenas la movería: saltos repetidos.
const KEEP_BELOW_MAX = 10
// Si se empieza mientras se publican trozos del VOD (crece a saltos de ~10 s), margen (s) para no quedarse sin datos.
const VOD_START_TARGET = 16
// Adaptativo (REN-2): una parada de hasta tanto (s) en pleno directo es un canal que entrega a trompicones, y su retraso se
// conserva, porque es justo el margen que le faltaba. Por debajo es un tropiezo; por encima, una pausa global sin VOD, que
// dejaría un retraso enorme para siempre.
const DELIVERY_STALL_MIN = 1
const DELIVERY_STALL_MAX = 12
// Al retroceder, fragmentos que se dejan hasta el principio de la lista: mientras se ve, la lista avanza a la par, y lo
// que sale de ella ya no se puede pedir.
const SEEK_FLOOR_SEGMENTS = 3
// ← → caen en el fotograma clave más cercano (el principio de un fragmento) si está a menos de esto (s) del punto exacto:
// así el navegador no decodifica hasta 2 s de vídeo para llegar a él (161 → 112 ms hasta que la imagen se mueve, 31 oct;
// investigacion/velocidad/informe.md). Como Media3 en Android (PREVIOUS_SYNC).
const SEEK_SNAP_S = 1
// El principio de un fragmento según hls.js puede quedar unas centésimas antes de su fotograma clave de vídeo (el
// audio empieza antes): justo en él, el navegador decodificaba desde el fotograma clave anterior.
const SEEK_SNAP_AFTER_S = 0.1

type StreamInfo = {
  readonly adWait?: number | null
  readonly filling: boolean
  readonly offline: boolean
  readonly qualities: readonly { readonly id: string; readonly label: string }[]
  readonly quality: string | null // la pedida: con ella se pide la lista, para que el directo no recree el empalme
  readonly playing?: string | null // la que suena, si el canal no tiene la pedida: la que enseña el menú
  readonly segmentDuration: number | null
}

// visit: una por reproductor creado. Si el proceso principal aún tenía el empalme del canal (se volvió a él enseguida),
// sabe que este reproductor empieza con el margen corto.
const streamQuery = (
  quality: string | null,
  mode: LatencyMode,
  visit: string,
  hueco: number,
  extra: Readonly<Record<string, string>> = {},
): string => {
  const query = new URLSearchParams({ modo: mode, visita: visit, ...extra })
  if (quality !== null) query.set("q", quality)
  if (hueco > 0) query.set("hueco", String(hueco))
  return `?${query}`
}

const qualityHeight = (quality: string | undefined | null) =>
  Number(quality?.match(/x(\d+)@/)?.[1] ?? 0)

const levelQualityId = (width: number, height: number, frameRate: number): string =>
  `${width}x${height}@${Math.round(frameRate > 0 ? frameRate : 30)}`

const levelQualityLabel = (height: number, frameRate: number): string =>
  frameRate > 0 ? `${height}p${Math.round(frameRate)}` : `${height}p`

const readInfo = async (
  login: string,
  quality: string | null,
  mode: LatencyMode,
  visit: string,
  hueco: number,
  signal: AbortSignal,
  extra: Readonly<Record<string, string>> = {},
): Promise<StreamInfo> => {
  const response = await fetch(
    `/stream/${login}/info${streamQuery(quality, mode, visit, hueco, extra)}`,
    { signal },
  )
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return (await response.json()) as StreamInfo
}

// Con la cuadrícula activada (EXT-6). hueco: el directo que atiende este canal (directo-huecos.ts). inCell: es una celda:
// empieza callada si no es la que suena (silent), y la pantalla encendida la lleva la cuadrícula, porque quitar una
// celda no debe soltarla. Además, un reproductor que se va de la pantalla se puede quedar en la siguiente (abajo).
export type PlayerGrid = {
  readonly hueco: number
  readonly inCell: boolean
  readonly silent: boolean
}

// Lo que un reproductor en marcha necesita de la pantalla que lo muestra.
type PlayerOwner = {
  readonly element: HTMLElement
  readonly latency: React.RefObject<number | null>
  readonly patch: (next: Partial<PlayerState>) => void
  readonly restart: () => void
  readonly seeker: React.RefObject<((seconds: number, orStart: boolean) => number | null) | null>
  readonly setPictureInPicture: (on: boolean) => void
  readonly setRewound: (on: boolean) => void
  readonly setState: React.Dispatch<React.SetStateAction<PlayerState>>
}
// Una visita = un <video> y un hls.js. Sus closures llegan a la pantalla por owner, que cambia si pasa a otra.
type PlayerVisit = {
  readonly channel: string
  readonly destroy: () => void
  readonly setCell: (inCell: boolean) => void
  readonly hueco: number
  readonly mode: LatencyMode
  owner: PlayerOwner
  readonly quality: string | null
  readonly video: HTMLVideoElement
}
// Entrar y salir de la cuadrícula sin cortar el vídeo. Al pasar del canal a la cuadrícula o al revés, React quita una
// pantalla y monta la otra en el mismo commit: el reproductor de la que se va espera aquí y la nueva lo recoge, en la
// misma tarea, antes de que el navegador note que el <video> ha salido del documento (solo lo pausa si sigue fuera
// al terminar la tarea). Lo que nadie recoge se destruye en la tarea siguiente.
type WaitingVisit = {
  readonly latency: number | null
  readonly pictureInPicture: boolean
  readonly rewound: boolean
  readonly seeker: ((seconds: number, orStart: boolean) => number | null) | null
  readonly state: PlayerState
  readonly userPaused: boolean
  readonly visit: PlayerVisit
}
const waiting = new Map<string, WaitingVisit>()

export const useHlsPlayer = (
  container: React.RefObject<HTMLElement | null>,
  channel: string,
  enabled: boolean,
  mode: LatencyMode,
  canGoLive = false,
  grid?: PlayerGrid,
) => {
  const hueco = grid?.hueco ?? 0
  const inCell = grid?.inCell ?? false
  const keepable = grid !== undefined
  const startSilent = useRef(false)
  startSilent.current = grid?.silent ?? false
  const [state, setState] = useState<PlayerState>(INITIAL)
  const [attempt, setAttempt] = useState(0)
  const [quality, setQualityState] = useState<string | null>(() => chosenLiveQuality())
  const videoRef = useRef<HTMLVideoElement | undefined>(undefined)
  const userPaused = useRef(false)
  const latency = useRef<number | null>(null)
  const seeker = useRef<((seconds: number, orStart: boolean) => number | null) | null>(null)
  const [rewound, setRewound] = useState(false)
  const [pictureInPicture, setPictureInPicture] = useState(false)
  const { closeStream, hls: platformHls } = usePlatform()

  const patch = useCallback((next: Partial<PlayerState>) => {
    setState((current) => ({ ...current, ...next }))
  }, [])

  const retry = useCallback(() => setAttempt((value) => value + 1), [])

  const visitNow = useRef<PlayerVisit | null>(null)
  const justKept = useRef<PlayerVisit | null>(null) // recogido al montar: el efecto de abajo no crea otro
  const leaving = useRef({ pictureInPicture, rewound, state })
  leaving.current = { pictureInPicture, rewound, state }
  // En el layout, porque es lo que corre antes de que React saque del documento la pantalla que se va y antes de pintar
  // la nueva. Sin cuadrícula (keepable), no hace nada: al desmontar se destruye como siempre.
  // biome-ignore lint/correctness/useExhaustiveDependencies: solo al montar y al desmontar la pantalla.
  useLayoutEffect(() => {
    if (!keepable) return undefined
    const element = container.current
    const kept = waiting.get(channel)
    if (
      kept !== undefined &&
      element !== null &&
      enabled &&
      kept.visit.hueco === hueco &&
      kept.visit.mode === mode &&
      kept.visit.quality === quality
    ) {
      waiting.delete(channel)
      const { video } = kept.visit
      element.replaceChildren(video)
      kept.visit.setCell(inCell)
      kept.visit.owner = {
        element,
        latency,
        patch,
        restart: retry,
        seeker,
        setPictureInPicture,
        setRewound,
        setState,
      }
      videoRef.current = video
      visitNow.current = kept.visit
      justKept.current = kept.visit
      latency.current = kept.latency
      seeker.current = kept.seeker
      userPaused.current = kept.userPaused
      setRewound(kept.rewound)
      setPictureInPicture(kept.pictureInPicture)
      // Una celda muda que pasa a verse sola suena como eligió la persona. En una celda, se encarga la cuadrícula.
      const sound = inCell ? { muted: video.muted } : chosenVolume()
      if (!inCell) {
        video.volume = chosenVolume().volume
        video.muted = sound.muted
      }
      setState({ ...kept.state, muted: sound.muted })
    }
    return () => {
      const visit = visitNow.current
      if (visit === null) return
      visitNow.current = null
      const stay: WaitingVisit = {
        latency: latency.current,
        pictureInPicture: leaving.current.pictureInPicture,
        rewound: leaving.current.rewound,
        seeker: seeker.current,
        state: leaving.current.state,
        userPaused: userPaused.current,
        visit,
      }
      waiting.set(visit.channel, stay)
      setTimeout(() => {
        if (waiting.get(visit.channel) !== stay) return
        waiting.delete(visit.channel)
        visit.destroy()
      }, 0)
    }
  }, [])

  // Una visita (o un reintento, o un cambio de calidad) = un <video> y un hls.js nuevos.
  useEffect(() => {
    const element = container.current
    if (!enabled || element === null) return undefined
    const leave = (visit: PlayerVisit) => (): void => {
      if (!inCell) void window.api.player.setWatching(false)
      // Se ha quedado esperando (arriba) o ya es de otra pantalla: no es de este efecto destruirlo.
      if (visitNow.current !== visit) return
      visitNow.current = null
      visit.destroy()
    }
    if (justKept.current !== null) {
      const kept = justKept.current
      justKept.current = null
      if (!inCell) void window.api.player.setWatching(true)
      return leave(kept)
    }
    let active = true
    const abort = new AbortController()
    // Como el anterior (un reintento, otro canal) o, el primero, con lo que eligió la persona en otra pantalla.
    const sound = videoRef.current ?? chosenVolume()
    setState({ ...INITIAL, muted: sound.muted })
    setRewound(false)
    setPictureInPicture(false) // un <video> nuevo: el de antes, si estaba en imagen en imagen, ya no está
    // Un canal que nunca arranca se informa en vez de girar para siempre. Mientras el empalme confirma un anuncio
    // inicial sin VOD, se muestra la espera real en lugar de darlo por colgado a los 20 s.
    let stallSince = performance.now()
    let checkingAd = false
    const loadingWatch = setInterval(() => {
      if (!active || over || everPlayed) {
        clearInterval(loadingWatch)
        return
      }
      const markStalled = (): void => {
        if (performance.now() - stallSince < STALL_MS) return
        visit.owner.setState((current) =>
          current.phase === "loading" ? { ...current, adWait: null, phase: "stalled" } : current,
        )
      }
      if (checkingAd) {
        markStalled()
        return
      }
      checkingAd = true
      readInfo(channel, quality, mode, visitId, hueco, abort.signal, { ahora: "1" })
        .then((info) => {
          checkingAd = false
          if (!active || over || everPlayed) return
          if (info.offline) {
            stopWatchingCell?.()
            hls?.destroy()
            finish("offline")
            return
          }
          const adWait = typeof info.adWait === "number" ? info.adWait : null
          if (adWait !== null) {
            stallSince = performance.now()
            visit.owner.setState((current) =>
              current.phase === "loading" && current.adWait !== adWait
                ? { ...current, adWait }
                : current,
            )
            return
          }
          visit.owner.setState((current) =>
            current.phase === "loading" && current.adWait !== null
              ? { ...current, adWait: null }
              : current,
          )
          markStalled()
        })
        .catch(() => {
          checkingAd = false
          if (!active || over || everPlayed) return
          markStalled()
        })
    }, AD_CHECK_MS)
    userPaused.current = false
    if (!inCell) void window.api.player.setWatching(true)
    const video = document.createElement("video")
    video.className = "player__media"
    video.dataset["attempt"] = String(attempt) // un reintento crea un <video> nuevo
    video.autoplay = true
    video.playsInline = true
    video.muted = sound.muted || startSilent.current
    video.volume = sound.volume
    videoRef.current = video
    element.replaceChildren(video)
    let stopWatchingCell: (() => void) | undefined
    const visitId = crypto.randomUUID().replaceAll("-", "")
    const standbyId = crypto.randomUUID().replaceAll("-", "")
    const visit: PlayerVisit = {
      channel,
      destroy: () => {
        active = false
        abort.abort()
        clearInterval(loadingWatch)
        if (catchup !== undefined) clearInterval(catchup)
        if (endWatch !== undefined) clearInterval(endWatch)
        clearTimeout(sleepTimer)
        visit.owner.seeker.current = null
        stopWatchingCell?.()
        hls?.destroy()
        closeStream?.(visitId, hueco)
        // Al reanudar tras una pausa larga, el motor en reserva pasa a la visita nueva. Si no, se va con esta.
        if (asleep && !waking) closeStream?.(standbyId, hueco)
        video.pause()
        video.removeAttribute("src")
        video.load()
        visit.owner.element.replaceChildren()
      },
      hueco,
      mode,
      owner: {
        element,
        latency,
        patch,
        restart: retry,
        seeker,
        setPictureInPicture,
        setRewound,
        setState,
      },
      quality,
      setCell: (cell) => {
        stopWatchingCell?.()
        stopWatchingCell =
          cell && quality === null && hls !== undefined ? watchCell(hls, video) : undefined
      },
      video,
    }
    visitNow.current = visit
    let hls: Hls | undefined
    let catchup: ReturnType<typeof setInterval> | undefined
    let endWatch: ReturnType<typeof setInterval> | undefined
    let sleepTimer: ReturnType<typeof setTimeout> | undefined
    let waking = false
    let asleep = false // tras una pausa larga: ya no carga, y al reanudar se vuelve a abrir el canal
    let everPlayed = false // el directo ya llegó a verse: desde entonces vigila endWatch, abajo
    // Esta visita ha acabado en error o sin directo. Un «playing» tardío del <video> (pausar y seguir con lo que queda
    // en el búfer) no la devuelve a «ready»: hace falta «Reintentar».
    let over = false
    const finish = (phase: "error" | "offline"): void => {
      over = true
      clearInterval(loadingWatch)
      visit.owner.patch({ adWait: null, phase, playing: false, stuck: false })
    }
    // Lo reproducido de verdad desde la última vez que se miró, sin los saltos (playedMeter, en stuck.ts): un vídeo
    // parado que salta al directo no pasa por uno que reproduce, y volver a ver un tramo ya visto sí cuenta.
    const meter = playedMeter(video.currentTime)
    // Sin datos del medio (readyState 0, al conectarlo o reconectarlo tras un error), currentTime ya puede marcar el
    // sitio donde hls.js va a empezar, sin haber reproducido nada y sin «seeking»: tampoco se cuenta.
    const sampleMeter = (): void =>
      meter.sample(video.currentTime, video.seeking || video.readyState === 0)
    video.addEventListener("timeupdate", sampleMeter)
    for (const jump of ["seeking", "seeked", "emptied", "loadedmetadata"])
      video.addEventListener(jump, () => meter.jumped(video.currentTime))
    const playedSince = (): number => {
      sampleMeter()
      return meter.take()
    }

    const start = (): void => {
      if (!active) return
      video.play().catch((error: unknown) => {
        if (active && error instanceof DOMException && error.name === "NotAllowedError") {
          visit.owner.patch({ blocked: true, playing: false })
        }
      })
    }
    video.addEventListener("playing", () => {
      if (!active || over) return
      everPlayed = true
      clearInterval(loadingWatch)
      visit.owner.patch({ adWait: null, blocked: false, phase: "ready", playing: true })
    })
    video.addEventListener("pause", () => active && visit.owner.patch({ playing: false }))
    video.addEventListener(
      "volumechange",
      () => active && visit.owner.patch({ muted: video.muted }),
    )
    video.addEventListener(
      "enterpictureinpicture",
      () => active && visit.owner.setPictureInPicture(true),
    )
    video.addEventListener(
      "leavepictureinpicture",
      () => active && visit.owner.setPictureInPicture(false),
    )

    latency.current = null
    const isAbr = quality === null
    const cell = inCell && isAbr ? video.getBoundingClientRect() : null
    const side =
      cell === null ? undefined : Math.max(cell.width, cell.height) * (window.devicePixelRatio || 1)
    const abr = isAbr ? initialAbrHint(side) : null
    let segmentDuration = 2
    let target = mode === "sin-paradas" ? NO_STOP_TARGET : SYNC_SEGMENTS * segmentDuration
    let maxLatency = target + (mode === "directo" ? LIVE_MAX_BEHIND : MAX_BEHIND)
    let requestedQuality: string | null = quality
    const heights = { manual: qualityHeight(quality), playing: 0 }

    const player = new Hls({
      // Arrancamos manualmente al parsear la lista: en ABR fijamos startLevel = firstLevel (la variante q0 ya abierta y
      // precargada) para que la latencia de GQL+usher en master.m3u8 no engañe al estimador TTFB de hls.js ni provoque un
      // cambio de calidad antes del primer fotograma; en calidad fija entramos en «edge - target» al llegar la lista.
      autoStartLoad: false,
      ...(abr === null
        ? {}
        : {
            abrController: LiveAbrController,
            abrBandWidthFactor: 0.85,
            abrBandWidthUpFactor: 0.75,
            abrEwmaDefaultEstimate: abr.bps,
            abrEwmaFastLive: 1.5,
            abrEwmaSlowLive: 3.0,
            // Sin prueba inicial en la variante más baja: arrancamos directamente en la variante q0 ya precargada.
            testBandwidth: false,
          }),
      // Lo ya visto se suelta a los 30 s, como en los VOD. Sin límite (hls.js lo trae en Infinity), el navegador
      // guardaba hasta ~200 s por reproductor: unos 160 MB de más con un canal a 1080p60 y 630 MB con cuatro
      // (D52). Retroceder más de 30 s vuelve a pedir esos fragmentos a Twitch, y tarda lo mismo.
      backBufferLength: 30,
      // Sin subtítulos ni pistas de metadatos (la interfaz no los usa): hls.js crearía pistas data: que la
      // CSP bloquea.
      enableCEA708Captions: false,
      enableDateRangeMetadataCues: false,
      enableEmsgMetadataCues: false,
      enableID3MetadataCues: false,
      enableWebVTT: false,
      renderTextTracksNatively: false,
      // El directo retiene cada petición de la lista hasta 20 s, hasta que haya un fragmento nuevo (BLOCK_MS en
      // @goodttv/sin-anuncios): se espera algo más antes de darla por perdida.
      playlistLoadPolicy: {
        default: {
          errorRetry: { maxNumRetry: 60, maxRetryDelayMs: 8000, retryDelayMs: 1000 },
          maxLoadTimeMs: 30_000,
          maxTimeToFirstByteMs: 25_000,
          timeoutRetry: { maxNumRetry: 60, maxRetryDelayMs: 0, retryDelayMs: 0 },
        },
      },
      liveMaxLatencyDuration: maxLatency,
      liveSyncDuration: target,
      liveSyncOnStallIncrease: 0,
      manifestLoadingMaxRetry: 60,
      manifestLoadingRetryDelay: 1000,
      // Cada fragmento se añade al vídeo a medida que llega. El último de Twitch (PREFETCH) se descarga mientras
      // se codifica, durante unos 2 s: sin esto el búfer solo crecía al completarse cada fragmento.
      progressive: true,
      // El primer fragmento se pide sin esperar a que el <video> tenga listo su MediaSource.
      startFragPrefetch: true,
      ...platformHls,
    })
    hls = player
    visit.setCell(inCell)
    if (platformHls.loader === FetchLoader)
      startLive(player, video, heights, mode === "sin-paradas")
    let startedAbrLoad = false
    player.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
      if (isAbr && data.levels.length > 0) {
        const qualities = data.levels
          .filter((lvl) => lvl.width > 0 && lvl.height > 0)
          .map((lvl) => ({
            id: levelQualityId(lvl.width, lvl.height, lvl.frameRate),
            label: levelQualityLabel(lvl.height, lvl.frameRate),
          }))
          .reverse()
        if (qualities.length > 0) visit.owner.patch({ qualities })
        startedAbrLoad = true
        player.startLevel = data.firstLevel
        player.startLoad(-1)
      }
      start()
    })
    if (isAbr) {
      // Cambiar de calidad descarta la lista anterior. Una actualización puede anunciar a la vez
      // el último trozo del VOD y el primer directo. Esperamos a tener ese directo en el búfer:
      // soltar el nivel solo por verlo en la lista se saltaba hasta diez segundos de la emisión.
      let lastFill = -1
      let fillLevel: Level | undefined
      let filling = false
      let buffered: Fragment | undefined
      const resumeAuto = () => {
        if (!filling) return
        filling = false
        player.loadLevel = -1
      }
      player.on(Hls.Events.LEVEL_UPDATED, (_, { details, level }) => {
        if (buffered && details.live && level !== buffered.level)
          alignBufferedEnd(buffered, details, player.mainForwardBufferInfo?.end)
        let last = -1
        for (const frag of details.fragments) {
          if (frag.url.includes("/stream/vod")) last = frag.sn
        }
        if (last === -1) return resumeAuto()
        if (last <= lastFill) return
        lastFill = last
        fillLevel = player.levels[level]
        // Al alternar fragmentos de 10 s del VOD y de 2 s del directo, contar los que
        // faltan en una lista antigua situaría el siguiente por detrás de la imagen.
        // Que hls.js alinee la otra calidad con la que está sonando al volver al directo.
        for (const other of player.levels) {
          if (other.details?.live && other.details !== details) delete other.details
        }
        if (!filling) player.loadLevel = level
        filling = true
      })
      player.on(Hls.Events.FRAG_BUFFERED, (_, { frag }) => {
        if (frag.type !== "main" || typeof frag.sn !== "number" || frag.gap || frag.stats.aborted)
          return
        buffered = frag
        // La variante del relleno también quedará desfasada al dejar de usarse.
        // Soltarla cuando ya haya un fragmento del directo en la nueva calidad.
        if (
          fillLevel &&
          frag.sn > lastFill &&
          frag.level === player.loadLevel &&
          player.levels[frag.level] !== fillLevel
        ) {
          delete fillLevel.details
          fillLevel = undefined
        }
        if (filling && frag.sn > lastFill) resumeAuto()
      })
      player.on(Hls.Events.LEVEL_SWITCHED, (_event, data) => {
        const lvl = player.levels[data.level]
        if (lvl !== undefined && lvl.width > 0 && lvl.height > 0) {
          visit.owner.patch({ quality: levelQualityId(lvl.width, lvl.height, lvl.frameRate) })
        }
      })
    } else {
      // En calidad fija pedimos /info en paralelo (sin bloquear el arranque) para el menú y la altura real del vídeo.
      void readInfo(channel, quality, mode, visitId, hueco, abort.signal)
        .then((info) => {
          if (!active || over) return
          requestedQuality = info.quality
          heights.playing = qualityHeight(info.playing)
          if (info.offline) {
            player.destroy()
            finish("offline")
            return
          }
          visit.owner.patch({
            qualities: info.qualities,
            quality: info.playing ?? info.quality ?? "auto",
          })
        })
        .catch(() => undefined)
    }
    // Al llegar la primera lista de medios ajustamos el objetivo real (duración del fragmento o arranque desde VOD).
    player.once(Hls.Events.LEVEL_LOADED, (_event, data) => {
      const liveDurations = data.details.fragments
        .filter((f) => !(f.url?.includes("/stream/vod") ?? false) && f.duration > 0)
        .map((f) => f.duration)
        .sort((a, b) => a - b)
      const typical = liveDurations[Math.floor(liveDurations.length / 2)]
      if (typical !== undefined) segmentDuration = typical
      const vodStart = data.details.fragments.some((f) => f.url?.includes("/stream/vod") ?? false)
      const segmentTarget = SYNC_SEGMENTS * segmentDuration
      target =
        mode === "sin-paradas"
          ? Math.max(NO_STOP_TARGET, segmentTarget)
          : vodStart
            ? Math.max(VOD_START_TARGET, segmentTarget)
            : segmentTarget
      maxLatency = target + (mode === "directo" ? LIVE_MAX_BEHIND : MAX_BEHIND)
      player.config.liveSyncDuration = target
      player.config.liveMaxLatencyDuration = maxLatency
      const position = Math.max(0, data.details.edge - target)
      // Si el punto de entrada cae dentro de un trozo del VOD, el navegador puede empezar en cero
      // y hls.js saltar varios segundos al terminar de descargarlo. Colocarlo antes del primer play.
      if (vodStart && position > 0) {
        video.addEventListener(
          "loadedmetadata",
          () => {
            if (active && !video.seeking && video.currentTime === 0 && position < video.duration)
              video.currentTime = position
          },
          { once: true },
        )
      }
      // En automático ya arrancó en el EXT-X-START del empalme, que también incluye el margen para el
      // relleno y Sin paradas. Repetir startLoad abortaría el primer fragmento y podría saltarse el margen.
      if (!startedAbrLoad) {
        player.startLoad(position)
      }
    })
    // Pausar es retroceder (DVR-1): al reanudar, lo que se ha quedado atrás no es margen que sobre. Se conserva como
    // lo retrocedido, con «Ir al directo» para volver, en vez de saltárselo. En el modo directo, no: va lo más cerca
    // posible del directo, y pasados LIVE_MAX_BEHIND s hls.js ya salta solo. Tampoco sin «Ir al directo» (la TV):
    // se quedaría atrás para siempre. Ni una pausa de un instante (pulsar dos veces): no es retroceder.
    let pausedAt: number | null = null
    let pausedFor = 0 // s que duró la pausa más larga desde que lo miró el intervalo
    video.addEventListener("pause", () => {
      pausedAt = performance.now()
    })
    video.addEventListener("playing", () => {
      if (pausedAt !== null) pausedFor = Math.max(pausedFor, (performance.now() - pausedAt) / 1000)
      pausedAt = null
    })
    // Los errores fatales de medios se recuperan unas pocas veces seguidas, no para siempre (stuck.ts).
    let recoveries = 0
    let watch = STUCK_WATCH // lo que lleva visto el vigilante (endWatch, abajo)
    player.on(Hls.Events.ERROR, (_event, data) => {
      if (!data.fatal) return
      const isPlaylist404 =
        data.type === Hls.ErrorTypes.NETWORK_ERROR &&
        data.response?.code === 404 &&
        (data.details === Hls.ErrorDetails.MANIFEST_LOAD_ERROR ||
          data.details === Hls.ErrorDetails.LEVEL_LOAD_ERROR)
      if (isPlaylist404) {
        if (active) {
          stopWatchingCell?.()
          player.destroy()
          finish("offline")
        }
        return
      }
      // Con lo reproducido hasta este momento, no hasta la última vuelta del vigilante.
      const recovery =
        data.type === Hls.ErrorTypes.MEDIA_ERROR
          ? nextMediaRecovery(recoveries, watch.advancedMs + playedSince() * 1000)
          : null
      if (recovery !== null) {
        recoveries = recovery
        watch = { ...watch, advancedMs: 0 }
        // Al darlo por fatal, hls.js ya ha parado la carga, y recoverMediaError solo vuelve a conectar el <video>
        // (sin autoStartLoad no la reanuda): se reanuda aquí, donde iba.
        const time = video.currentTime
        player.recoverMediaError()
        player.startLoad(time > 0 ? time : -1)
      } else if (active) finish("error")
    })
    // Si la emisión termina con el canal abierto, la lista se queda como estaba, sin error, y hls.js seguiría
    // esperando: parado STALL_MS y sin pausa, se pregunta si sigue (el empalme lo sabe, y contesta enseguida).
    // Si sigue y el vídeo lleva parado más de lo que dura una parada normal (watchStuck), se ofrece «Reintentar»
    // (state.stuck), sin parar nada: si el vídeo vuelve a reproducir solo, el aviso se va.
    let stuckSince = performance.now() // desde la última vez que se preguntó si sigue
    let lastTick = performance.now()
    endWatch = setInterval(() => {
      if (over) return
      // Con tope: el rato con el equipo suspendido o con los temporizadores frenados no cuenta como parado.
      const elapsedMs = Math.min(performance.now() - lastTick, 2 * END_WATCH_MS)
      lastTick = performance.now()
      const before = watch
      watch = watchStuck(watch, {
        aheadS: aheadOf(video.buffered, video.currentTime),
        elapsedMs,
        paused: video.paused,
        playedS: playedSince(),
        started: everPlayed,
      })
      if (watch.notice !== before.notice) {
        const stuck = watch.notice
        visit.owner.setState((current) =>
          current.phase === "ready" && current.stuck !== stuck ? { ...current, stuck } : current,
        )
      }
      if (watch.frozenMs === 0) {
        stuckSince = performance.now()
        return
      }
      if (performance.now() - stuckSince >= STALL_MS) {
        stuckSince = performance.now()
        readInfo(channel, requestedQuality, mode, visitId, hueco, abort.signal)
          .then((now) => {
            if (active && now.offline) {
              stopWatchingCell?.()
              hls?.destroy()
              finish("offline")
            }
          })
          .catch(() => undefined) // no se sabe: sigue esperando
      }
    }, END_WATCH_MS)
    player.attachMedia(video) // primero: el MediaSource se abre en paralelo a GQL y usher
    player.loadSource(
      isAbr && abr !== null
        ? `/stream/${channel}/master.m3u8${streamQuery(null, mode, visitId, hueco, { q0: abr.q0 })}`
        : `/stream/${channel}/live.m3u8${streamQuery(quality, mode, visitId, hueco, { esperar: "1" })}`,
    )
    // Margen según el modo (D11). Adaptativo: tras la primera pausa global del canal (llegan trozos del VOD) se
    // conserva el margen que deja el relleno, para que las siguientes no se noten; antes, lo que sobre se salta.
    // Sin paradas: el margen mínimo es fijo y lo que se añada (una parada) se conserva, hasta un tope, como en
    // adaptativo tras el primer relleno. Directo: lo que sobre se salta, y si se queda mucho atrás, hls.js salta
    // (liveMaxLatencyDuration).
    let keepMargin = mode === "sin-paradas"
    player.on(Hls.Events.FRAG_LOADING, (_event, data) => {
      if (mode === "adaptativo" && data.frag.url.includes("/stream/vod")) keepMargin = true
    })
    // Lo mismo tras una parada por falta de datos en un canal que entrega a trompicones (REN-2): sin saltar lo que
    // ha añadido, la siguiente ya no para. Los canales que no se paran siguen con el margen corto.
    let stalledAt: number | null = null
    let started = false
    video.addEventListener("waiting", () => {
      if (started && !video.seeking && !video.paused) stalledAt = performance.now()
    })
    const notStalled = (): void => {
      stalledAt = null
    }
    video.addEventListener("seeking", notStalled)
    video.addEventListener("pause", notStalled)
    video.addEventListener("playing", () => {
      started = true
      if (stalledAt === null) return
      const stalled = (performance.now() - stalledAt) / 1000
      stalledAt = null
      if (mode === "adaptativo" && stalled >= DELIVERY_STALL_MIN && stalled <= DELIVERY_STALL_MAX)
        keepMargin = true
    })
    // Retroceder y avanzar unos segundos dentro de la lista (abarca ~100 s), sin pasar del objetivo del modo. Lo
    // retrocedido se conserva, como el margen de una pausa: sin acelerar y sin que hls.js salte al directo (solo si
    // se sale de la lista y se queda sin datos), hasta volver a él.
    let back = false
    const setBack = (on: boolean): void => {
      back = on
      player.config.liveMaxLatencyDuration = on ? Number.POSITIVE_INFINITY : maxLatency
      visit.owner.setRewound(on)
    }
    // En pausa, la imagen se queda donde se pausó, el tiempo que sea. Si no, con cada lista nueva hls.js la movía al
    // directo en cuanto se quedaba más de liveMaxLatencyDuration atrás (cada minuto, más o menos): la pausa seguía,
    // pero la imagen y la barra ya eran las del directo. Al reanudar, el retraso de la pausa se conserva o se suelta
    // como siempre (pausedFor, en catchup, abajo). Con lo que se ve fuera de la lista y sin datos, hls.js aún salta.
    const holdsPause = canGoLive && mode !== "directo"
    video.addEventListener("pause", () => {
      if (holdsPause) player.config.liveMaxLatencyDuration = Number.POSITIVE_INFINITY
    })
    // La pausa larga (PAUSE_SLEEP_MS). Sin «Ir al directo» (la TV) se queda como estaba.
    const keepStandby = (until: number): void => {
      if (performance.now() >= until) return
      if (!document.hidden) prewarmStream(channel, mode, "dvr", { hueco, id: standbyId })
      sleepTimer = setTimeout(() => keepStandby(until), PAUSE_PING_MS)
    }
    const sleepLater = (): void => {
      if (!canGoLive || asleep) return
      clearTimeout(sleepTimer)
      sleepTimer = setTimeout(() => {
        if (!active || over || !video.paused) return
        // Reanudar cambia de <video>, y eso cerraría la imagen en imagen: mientras esté abierta, sigue cargando.
        if (document.pictureInPictureElement === video) return sleepLater()
        asleep = true
        player.stopLoad()
        keepStandby(performance.now() + PAUSE_KEEP_MS - PAUSE_SLEEP_MS)
      }, PAUSE_SLEEP_MS)
    }
    video.addEventListener("pause", sleepLater)
    video.addEventListener("play", () => {
      clearTimeout(sleepTimer)
      if (!active || !asleep || waking) return
      waking = true
      visit.owner.restart()
    })
    visit.owner.seeker.current = (seconds, orStart) => {
      if (asleep) return null // la lista ya no vale: más atrás, el VOD, y «Ir al directo» lo abre de nuevo (play)
      const details = player.latestLevelDetails
      const targetLatency = player.targetLatency
      if (details === null || targetLatency === null || video.readyState === 0) return null
      // El objetivo, a mano: liveSyncPosition no se acerca al final más que TARGETDURATION (13 s con relleno), como
      // al arrancar (LEVEL_LOADED).
      const live = details.edge + details.age - targetLatency
      const floor = details.fragmentStart + SEEK_FLOOR_SEGMENTS * segmentDuration
      let to = Math.min(video.currentTime + seconds, live)
      // Más atrás que el principio de la lista, solo hasta él, y sin adelantar: con la lista aún corta (al abrir el
      // canal), ese principio puede quedar por delante de lo que se ve.
      if (to < floor && to < video.currentTime) {
        if (!orStart) return null
        to = Math.min(floor, video.currentTime)
      }
      // Al fotograma clave más cercano en ← →, sin pasar del objetivo ni bajar del suelo. Fin («Ir al directo») y lo que
      // llega al objetivo, exactos: un fotograma clave antes sería retraso de más.
      if (Number.isFinite(seconds) && to < live - SEEK_SNAP_S) {
        const exact = to
        let nearest: number | null = null
        for (const fragment of details.fragments) {
          const key = (fragment.startPTS ?? fragment.start) + SEEK_SNAP_AFTER_S
          const fits =
            Math.abs(key - exact) <= SEEK_SNAP_S && key <= live && key >= Math.min(floor, exact)
          if (fits && (nearest === null || Math.abs(key - exact) < Math.abs(nearest - exact)))
            nearest = key
        }
        if (nearest !== null) to = nearest
      }
      const moved = to - video.currentTime
      setBack(to < live - 1)
      video.currentTime = to
      return moved
    }
    catchup = setInterval(() => {
      const playing = player.playingDate
      visit.owner.latency.current =
        playing === null ? null : (Date.now() - playing.getTime()) / 1000
      const currentTarget = player.targetLatency
      if (currentTarget === null || video.paused || video.readyState < 3) return
      const extra = player.latency - currentTarget
      if (!Number.isFinite(extra)) return
      if (pausedFor > 0) {
        if (pausedFor > 1 && extra > 1 && holdsPause) setBack(true)
        // Una pausa sin retraso que conservar (de un instante, o tras «Ir al directo»): el tope de siempre.
        else if (!back) player.config.liveMaxLatencyDuration = maxLatency
        pausedFor = 0
      }
      if (back) {
        // De vuelta en el objetivo: avanzando, o porque hls.js ha saltado al directo.
        if (extra > 1) return
        setBack(false)
      }
      if (extra <= 1) return
      if (keepMargin) {
        // hls.js tampoco debe intentar recuperarlo. Por encima del tope no se conserva: si el retraso pasa de
        // liveMaxLatencyDuration, hls.js salta adelante hasta el tope.
        player.targetLatency = Math.min(player.latency, maxLatency - KEEP_BELOW_MAX)
        return
      }
      // Lo que sobra de margen (una parada; al empezar, la primera lista puede llegar hasta un fragmento atrasada
      // respecto a Twitch, y no se nota hasta la siguiente) se salta en vez de recuperarlo acelerando.
      // Solo con la lista al día: si se ha quedado parada (una pausa global, Twitch se retrasa), el retraso
      // también crece, pero no es margen que sobre, y saltar solo adelantaría la parada.
      const fresh = (player.latestLevelDetails?.age ?? 0) < 1.5 * segmentDuration
      if (!fresh) return
      const end = video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1) : 0
      const to = Math.min(video.currentTime + extra, end - 1)
      if (to > video.currentTime + 0.5) video.currentTime = to
    }, 1000)

    return leave(visit)
  }, [
    attempt,
    canGoLive,
    channel,
    closeStream,
    container,
    enabled,
    hueco,
    inCell,
    mode,
    patch,
    platformHls,
    quality,
    retry,
  ])

  // Al volver a ser visible (tras apagarse la pantalla), sigue salvo que la persona hubiera pausado.
  useEffect(() => {
    if (!enabled) return undefined
    const onVisibility = (): void => {
      const video = videoRef.current
      if (document.visibilityState !== "visible" || video === undefined || userPaused.current)
        return
      if (video.paused) void video.play().catch(() => undefined)
    }
    document.addEventListener("visibilitychange", onVisibility)
    return () => document.removeEventListener("visibilitychange", onVisibility)
  }, [enabled])

  const play = useCallback(() => {
    userPaused.current = false
    const video = videoRef.current
    if (video === undefined) return
    video
      .play()
      .then(() => patch({ blocked: false }))
      .catch(() => undefined)
  }, [patch])
  const pause = useCallback(() => {
    userPaused.current = true
    videoRef.current?.pause()
  }, [])
  const toggle = useCallback(() => {
    if (videoRef.current?.paused === true) play()
    else pause()
  }, [pause, play])
  const toggleMuted = useCallback(() => {
    const video = videoRef.current
    if (video === undefined) return
    video.muted = !video.muted
    chooseVolume(video)
    patch({ muted: video.muted })
  }, [patch])
  // El sonido que le toca a una celda de la cuadrícula, sin guardarlo como elección de la persona.
  const applySound = useCallback(
    (sound: Volume) => {
      const video = videoRef.current
      if (video === undefined) return
      video.volume = sound.volume
      video.muted = sound.muted
      patch({ muted: sound.muted })
    },
    [patch],
  )
  // Volumen de 0 a 1 (la TV no lo usa: el del sistema). Subirlo quita el silencio.
  const setVolume = useCallback(
    (volume: number) => {
      const video = videoRef.current
      if (video === undefined) return
      video.volume = Math.min(1, Math.max(0, volume))
      if (volume > 0 && video.muted) video.muted = false
      chooseVolume(video)
      patch({ muted: video.muted })
    },
    [patch],
  )
  // Otra calidad = otro empalme en el proceso principal; el reproductor se recrea con ella. null: automática.
  const setQuality = useCallback((next: string | null) => {
    chooseQuality(next)
    setQualityState(next)
  }, [])
  // Imagen en imagen (el navegador saca el vídeo a una ventana pequeña), donde el navegador lo admite. El vídeo es el
  // mismo: no cuesta nada mientras no se usa. Al cambiar de canal o retroceder al VOD hay otro <video>, y se cierra.
  const togglePictureInPicture = useCallback(() => {
    const video = videoRef.current
    if (video === undefined) return
    if (document.pictureInPictureElement === video)
      void document.exitPictureInPicture().catch(() => undefined)
    else void video.requestPictureInPicture?.().catch(() => undefined)
  }, [])
  // Mueve la imagen «seconds» dentro de la lista del directo; hacia delante, como mucho hasta el objetivo del modo.
  // Devuelve lo que se ha movido (s), o null si no llega tan atrás: no se mueve, salvo con orStart, que la deja al
  // principio de la lista.
  const seekBy = useCallback(
    (seconds: number, orStart = false): number | null => seeker.current?.(seconds, orStart) ?? null,
    [],
  )

  return {
    applySound,
    // La calidad elegida (null: automática); la que suena está en state.quality.
    chosenQuality: quality,
    latency,
    pause,
    play,
    retry,
    pictureInPicture,
    rewound,
    seekBy,
    setQuality,
    setVolume,
    state,
    toggle,
    toggleMuted,
    togglePictureInPicture,
  }
}
