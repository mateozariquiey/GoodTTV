// Directo sin anuncios para un reproductor hls.js, sin depender del transporte. Atiende las rutas /stream/ con
// Response estándar: en la TV las sirve el servidor local (apps/tv/src/main/stream/stream-service.ts) y en
// la extensión, la propia página atiende con ellas sus fetch (directo-fetch.ts).
//   /stream/<login>/live.m3u8?modo=…[&q=WxH@fps][&visita=…]  lista HLS (recarga bloqueante con _HLS_msn)
//   /stream/<login>/info?…                 duración de los fragmentos, calidades y si el canal emite
//   /stream/<login>/precalentar?modo=…     abre ya el empalme de un canal que probablemente se va a abrir
//   /stream/vod?u=…[&desde=…&map=…]        trozos del VOD (no traen CORS), recortados si hace falta
// Un canal a la vez (más uno precalentado): pedir otro, u otra calidad, para el anterior. Sin peticiones en 30 s, se
// para.
import { LOGIN } from "./comun"
import { createConexiones } from "./conexiones"
import { Empalme, type EmpalmeEvent, type EmpalmeOptions } from "./empalme"
import { type Bytes, firstVideoPts, fmp4FirstVideoTime, trimFmp4, trimTs } from "./media-time"
import { AUDIO_ONLY, type Variant, type Want } from "./playlist"
import {
  type Fetch,
  getBytes,
  HttpError,
  prefetchTokens,
  prepareStreams,
  sinRespuesta,
  videoTrackOf,
} from "./twitch-source"

// Modos de retraso (LatencyMode en los contratos de cada app) y lo que cambia en el empalme.
const MODES = {
  adaptativo: { fillSlack: 2, startBackSeconds: null, vod: true },
  directo: { fillSlack: 2, startBackSeconds: null, vod: false },
  "sin-paradas": { fillSlack: null, startBackSeconds: 24, vod: true },
} as const
type Mode = keyof typeof MODES
const modeOf = (value: string | null): Mode =>
  value !== null && Object.hasOwn(MODES, value) ? (value as Mode) : "adaptativo"
const QUALITY = /^(\d{2,5}x\d{2,5}|audio_only)@(\d{1,3})$/
const VISIT = /^[a-z0-9]{1,40}$/ // una por reproductor creado en la página
const IDLE_MS = 30_000
// Sin llegar a abrir el canal, basta un plazo corto. La limpieza se ejecuta cada cinco segundos.
const WARM_IDLE_MS = 5000
// El de antes de un cambio de calidad, sin peticiones de su reproductor durante esto, se para (ver ensure).
const OUTGOING_IDLE_MS = 10_000
// Cuánto se retiene una petición de la lista hasta que haya un fragmento nuevo. Largo para que una espera del relleno
// con el VOD (sin nada nuevo durante 15-25 s) no acabe en una respuesta sin novedades: tras ella, hls.js no vuelve a
// preguntar hasta pasados TARGETDURATION/2 (6,5 s con relleno). Por debajo de IDLE_MS; el reproductor espera la
// respuesta algo más (playlistLoadPolicy en useHlsPlayer.ts).
const BLOCK_MS = 20_000

// Lo que el directo usa del empalme (sustituible en las pruebas).
export type DirectoEmpalme = Pick<
  Empalme,
  | "changed"
  | "knowsVodUrl"
  | "lastPublished"
  | "liveSegmentDuration"
  | "newVisit"
  | "playlist"
  | "prepareSegment"
  | "standby"
  | "start"
  | "status"
  | "stop"
  | "waitFor"
> &
  Partial<
    Pick<
      Empalme,
      "forHandoff" | "cachedPlaylistFor" | "hasVariants" | "masterPlaylist" | "switchQuality"
    >
  >

export type SimulatedPause = {
  readonly atStart: boolean
  readonly every: number
  readonly length: number
}

// "cada,duración[,arranque]" (s): pausas globales simuladas para probar el relleno; con arranque=1, también una al
// abrir el canal (todas las sesiones con anuncio de entrada). cada=0: solo esa. En la TV llega en
// GOODTTV_PAUSA_SIMULADA.
export const parseSimulatedPause = (text: string): SimulatedPause | null => {
  const [every = 0, length = 0, atStart = 0] = text.split(",").map(Number)
  return length > 0 && (every > 0 || atStart === 1)
    ? { atStart: atStart === 1, every, length }
    : null
}

export type DirectoOptions = {
  // Por dónde se pide a Twitch: en la extensión, el fetch del navegador sin pasar por el directo; en Android, la red
  // nativa. Si no, el fetch global.
  readonly fetch?: Fetch
  readonly log?: (event: EmpalmeEvent) => void
  // Precarga especulativa del primer fragmento en cuanto llega la primera lista de medios.
  readonly onPrefetchSegment?: EmpalmeOptions["onPrefetchSegment"]
  // Media3 empieza en el fotograma clave anterior. hls.js puede empezar entre dos fotogramas clave.
  readonly startAtKeyframe?: boolean
  readonly simulatedPause?: SimulatedPause | null
  readonly createEmpalme?: (options: EmpalmeOptions) => DirectoEmpalme
}

export type DirectoRequest = {
  readonly range?: string | null // cabecera Range, solo para los trozos del VOD sin recortar
  readonly signal?: AbortSignal // quien pide ya no espera la respuesta
}

export type Directo = {
  readonly abrirConexiones: () => void
  readonly cerrarVisita: (visit: string, hueco?: number) => void
  readonly handle: (url: URL, request?: DirectoRequest) => Promise<Response>
  readonly stop: () => void
}

type Active = {
  readonly empalme: DirectoEmpalme
  readonly login: string
  readonly mode: Mode
  readonly quality: string | null
  forReturn?: boolean
  lastUse: number
  visit: string | null
  // La última lista entregada y a qué reproductor (y calidad en ABR, para no bloquear el primer pedido de otra calidad).
  served: { readonly n: number; readonly quality: string | null; readonly visit: string } | null
}

// Los trozos salen de fetch o de recortarlos en memoria: siempre sobre un ArrayBuffer, aunque Bytes no lo diga.
const reply = (
  status: number,
  type: string,
  body?: string | Bytes,
  extraHeaders: Readonly<Record<string, string>> = {},
): Response =>
  new Response((body as string | Uint8Array<ArrayBuffer> | undefined) ?? null, {
    headers: {
      "cache-control": "no-store",
      "content-type": type,
      "x-content-type-options": "nosniff",
      ...extraHeaders,
    },
    status,
  })
const TEXT = "text/plain; charset=utf-8"

// En Node (la TV), que un temporizador pendiente no impida cerrar el proceso; en el navegador no hace falta.
const unref = (timer: ReturnType<typeof setTimeout>): void => {
  ;(timer as unknown as { unref?: () => void }).unref?.()
}

export const createDirecto = ({
  createEmpalme = (options) => new Empalme(options),
  fetch: red = (input, init) => fetch(input, init),
  log = () => undefined,
  onPrefetchSegment,
  startAtKeyframe = false,
  simulatedPause = null,
}: DirectoOptions = {}): Directo => {
  const conexiones = createConexiones(red)
  let active: Active | undefined
  let warm: Active | undefined // precalentado (ver prewarm)
  let outgoing: Active | undefined // el de antes de cambiar de calidad, para su reproductor (ver ensure)
  const trimmed = new Map<string, Bytes>() // «url|comienzo» → trozo recortado y comprobado (5 min)

  // Recorte comprobado: se descarga el trozo, se corta y se mide dónde empieza de verdad.
  const trimVod = async (url: string, from: number, map: string | null): Promise<number | null> => {
    const bytes = await getBytes(url, false, red)
    const track = map === null ? null : await videoTrackOf(map, red)
    const cut =
      map === null ? trimTs(bytes, from) : track === null ? null : trimFmp4(bytes, track, from)
    const start =
      cut === null ? null : track === null ? firstVideoPts(cut) : fmp4FirstVideoTime(cut, track)
    if (cut === null || start === null || !Number.isFinite(start)) return null
    const key = `${url}|${start}`
    trimmed.set(key, cut)
    unref(setTimeout(() => trimmed.delete(key), 300_000))
    return start
  }

  const vodUrl = (url: string, from: number | null, map: string | null): string => {
    const query = new URLSearchParams({ u: url })
    if (from !== null) query.set("desde", String(from))
    if (from !== null && map !== null) query.set("map", map)
    return `/stream/vod?${query}`
  }

  const stopActive = (): void => {
    active?.empalme.stop()
    active = undefined
  }
  const stopWarm = (): void => {
    warm?.empalme.stop()
    warm = undefined
  }
  const stopOutgoing = (): void => {
    outgoing?.empalme.stop()
    outgoing = undefined
  }

  // El reproductor avisa al soltar la visita. Una petición que ya estaba en camino
  // no debe volver a abrirlo, incluso si se canceló antes de que llegara la primera lista.
  const retired: string[] = []
  const cerrarVisita = (visit: string): void => {
    if (!VISIT.test(visit) || retired.includes(visit)) return
    retired.push(visit)
    if (retired.length > 4) retired.shift() // bastan los dos últimos relevos de ida y vuelta
    if (warm?.visit === visit) stopWarm()
    if (outgoing?.visit === visit) stopOutgoing()
    else if (active?.visit === visit) {
      // Se canceló el cambio. El de antes sigue sonando en la misma visita y con su margen.
      stopActive()
      active = outgoing
      outgoing = undefined
    }
  }

  const matches = (
    stream: Active | undefined,
    login: string,
    quality: string | null,
    mode: Mode,
  ): stream is Active => {
    if (stream === undefined || stream.login !== login || stream.mode !== mode) return false
    // Sin calidad pedida (la automática), el empalme elige una, y pedir después esa misma no lo recrea. Pero uno abierto
    // con otra pedida no vale para la automática: al volver a «Auto» tras elegir 720p, se quedaba en 720p.
    const current = stream.quality ?? stream.empalme.status().quality ?? null
    return quality === null ? stream.quality === null : current === quality
  }

  const parseWant = (quality: string | null): Want | null => {
    const match = quality === null ? null : QUALITY.exec(quality)
    return match === null ? null : { fps: Number(match[2]), resolution: match[1] ?? "" }
  }

  const create = (
    login: string,
    quality: string | null,
    mode: Mode,
    visit: string | null,
    initialQuality: string | null = quality,
    prewarming = false,
    from?: DirectoEmpalme,
  ): Active => {
    const want = parseWant(initialQuality)
    const settings = MODES[mode]
    // En solo audio, sin el relleno con el VOD: sus trozos son de vídeo, y se sitúan por la imagen. En una pausa de
    // anuncios en todas las sesiones, silencio, como en el modo directo.
    const audioOnly = want?.resolution === AUDIO_ONLY
    const fastStart = simulatedPause?.atStart !== true
    const handoff = fastStart ? from?.forHandoff?.(want) : undefined
    conexiones.abrir()
    const empalme = createEmpalme({
      channel: login,
      deferVod: fastStart,
      fetch: red,
      fillSlack: settings.fillSlack,
      log: (event) => log({ ...event, canal: login }),
      onListOpened: conexiones.listaAbierta,
      // Al precalentar, Empalme reserva la descarga hasta que el reproductor reclame el canal.
      // En un relevo manda la hora de lo que ya suena. El fragmento del arranque normal puede ser otro.
      ...(onPrefetchSegment === undefined ||
      handoff !== undefined ||
      (visit === null && !prewarming)
        ? {}
        : { onPrefetchSegment }),
      simulatedPause,
      staggerBackups: fastStart,
      startAtKeyframe,
      startBackSeconds: settings.startBackSeconds,
      vod: settings.vod && !audioOnly,
      vodTrimmer: trimVod,
      vodUrl,
      want,
    })
    void empalme.start(prewarming, handoff)
    return { empalme, lastUse: Date.now(), login, mode, quality, served: null, visit }
  }

  // Otra calidad del mismo canal para otro reproductor (otra visita): el empalme de antes no se para todavía, sigue
  // sirviendo al suyo hasta que deja de pedir. En Android, el que suena mientras se prepara el nuevo al pasar a solo audio
  // o volver al vídeo (el relevo, Reproductor.kt), sin corte; en todas, una petición tardía del reproductor de antes ya
  // no para el nuevo. Con otro canal, se paran los dos, como siempre.
  const ensure = (
    login: string,
    quality: string | null,
    mode: Mode,
    visit: string | null,
    initialQuality: string | null = quality,
  ): Active => {
    if (visit !== null && outgoing?.visit === visit && matches(outgoing, login, quality, mode)) {
      outgoing.lastUse = Date.now()
      return outgoing
    }
    const previous: Active | undefined = active // sin el estrechamiento de matches()
    if (!matches(active, login, quality, mode)) {
      const sameChannel = previous?.login === login && previous.mode === mode
      const handoff =
        sameChannel && previous?.visit != null && visit !== null && previous.visit !== visit
      if (handoff) {
        stopOutgoing()
        outgoing = previous
        active = undefined
      } else {
        stopActive()
        if (!sameChannel) stopOutgoing()
      }
      if (matches(warm, login, quality, mode)) {
        active = warm // ya precalentado: con parte del arranque hecho
        warm = undefined
        active.visit = visit
        active.empalme.newVisit()
      } else
        active = create(
          login,
          quality,
          mode,
          visit,
          initialQuality,
          false,
          handoff ? previous.empalme : undefined,
        )
    }
    active.lastUse = Date.now()
    if (visit !== null && visit !== active.visit) {
      active.visit = visit
      active.empalme.newVisit()
    }
    return active
  }

  // Precalentar: abre ya, sin parar el que suena, el empalme de un canal que probablemente se va a abrir (el ratón se
  // para encima o el foco se queda en él). Si se abre, pasa a ser el activo con el directo ya publicado; si no, se para
  // tras unos segundos sin peticiones (WARM_IDLE_MS). Uno solo a la vez.
  const prewarm = (
    login: string,
    quality: string | null,
    mode: Mode,
    initialQuality: string | null,
    query: URLSearchParams,
    visit: string | null,
  ): void => {
    const forReturn = query.get("volver") === "1"
    // En la extensión el DVR toma el relevo antes de destruirse el vídeo. En Android
    // sigue en manos del mismo reproductor hasta cerrar la esquina o volver al directo.
    const owner = forReturn ? visit : null
    if (matches(active, login, quality, mode)) {
      active.lastUse = Date.now()
      if (forReturn) active.empalme.standby()
      if (owner) active.visit = owner
      return
    }
    if (!matches(warm, login, quality, mode)) {
      stopWarm()
      warm = create(login, quality, mode, null, initialQuality, true)
      log({ canal: login, ev: "precalentado" })
    }
    warm.lastUse = Date.now()
    // Si se abrió un enlace al DVR, no hay empalme activo. Conservar este entre avisos (20 s).
    if (forReturn) warm.forReturn = true
    if (owner) warm.visit = owner
    if (query.get("pulsado") === "1") warm.empalme.prepareSegment()
  }

  const idle = setInterval(() => {
    if (active !== undefined && Date.now() - active.lastUse > IDLE_MS) stopActive()
    if (warm !== undefined && Date.now() - warm.lastUse > (warm.forReturn ? IDLE_MS : WARM_IDLE_MS))
      stopWarm()
    if (outgoing !== undefined && Date.now() - outgoing.lastUse > OUTGOING_IDLE_MS) stopOutgoing()
  }, 5000)
  unref(idle)

  const serveVod = async (query: URLSearchParams, request: DirectoRequest): Promise<Response> => {
    const target = query.get("u") ?? ""
    const map = query.get("map")
    // Solo URL que el empalme ha publicado (el activo o, en un relevo, el de antes): no es un proxy abierto.
    const empalme = [active, outgoing].find((stream) =>
      stream?.empalme.knowsVodUrl(target),
    )?.empalme
    if (empalme === undefined || (map !== null && !empalme.knowsVodUrl(map))) {
      return reply(403, TEXT)
    }
    const desde = query.get("desde")
    if (desde !== null) {
      // Trozo recortado: el que se comprobó al publicarlo; si caducó, se recorta otra vez y debe empezar igual.
      let body = trimmed.get(`${target}|${desde}`)
      if (body === undefined) {
        const start = await trimVod(target, Number(desde), map)
        if (start !== null && Math.abs(start - Number(desde)) < 0.001)
          body = trimmed.get(`${target}|${start}`)
      }
      if (body === undefined) return reply(502, TEXT)
      return reply(200, map === null ? "video/mp2t" : "video/mp4", body)
    }
    const timeout = AbortSignal.timeout(20_000)
    const upstream = await red(target, {
      headers: request.range == null ? {} : { Range: request.range },
      redirect: "error",
      signal: request.signal === undefined ? timeout : AbortSignal.any([timeout, request.signal]),
    })
    const headers: Record<string, string> = {
      "cache-control": "no-store",
      "content-type": upstream.headers.get("content-type") ?? "video/mp2t",
    }
    for (const name of ["content-length", "content-range", "accept-ranges"]) {
      const value = upstream.headers.get(name)
      if (value !== null) headers[name] = value
    }
    return new Response(upstream.body, { headers, status: upstream.status })
  }

  const waitReady = async (
    stream: Active,
    done: () => boolean,
    signal: AbortSignal | undefined,
  ): Promise<void> => {
    const started = Date.now()
    while (
      !done() &&
      !stream.empalme.status().offline &&
      Date.now() - started < 20_000 &&
      signal?.aborted !== true &&
      (stream === active || stream === outgoing)
    ) {
      await stream.empalme.changed(Math.min(1000, 20_000 - (Date.now() - started)), signal)
    }
  }

  // Espera a que haya algo publicado (o a saber que el canal no emite) antes de responder: contesta en cuanto el
  // empalme cambia, sin sondear. Con ?ahora=1 contesta al instante con el estado actual (p. ej. espera de anuncio).
  const serveInfo = async (
    stream: Active,
    signal: AbortSignal | undefined,
    immediate = false,
  ): Promise<Response> => {
    const started = Date.now()
    if (!immediate) await waitReady(stream, () => stream.empalme.status().published > 0, signal)
    const status = stream.empalme.status()
    if (!immediate) {
      log({
        canal: stream.login,
        ev: "info",
        ms: Date.now() - started,
        publicados: status.published,
      })
    }
    return reply(
      200,
      "application/json; charset=utf-8",
      JSON.stringify({ ...status, segmentDuration: stream.empalme.liveSegmentDuration() }),
    )
  }

  // Lista maestra HLS multi-calidad para ABR nativo (Media3 y hls.js): contesta en cuanto usher abre las variantes,
  // sin esperar a la primera lista de medios. Cada variante apunta a /stream/<canal>/live.m3u8?…&abr=1.
  const serveMaster = async (
    stream: Active,
    query: URLSearchParams,
    signal: AbortSignal | undefined,
  ): Promise<Response> => {
    const started = Date.now()
    await waitReady(
      stream,
      () => stream.empalme.hasVariants?.() ?? stream.empalme.status().published > 0,
      signal,
    )
    stream.lastUse = Date.now()
    const status = stream.empalme.status()
    if (status.offline) return reply(404, TEXT)
    const visit = query.get("visita")
    const hueco = query.get("hueco")
    const buildUrl = (variant: Variant): string => {
      const params = new URLSearchParams({
        abr: "1",
        modo: stream.mode,
        q: `${variant.resolution}@${variant.fps}`,
      })
      if (visit !== null && VISIT.test(visit)) params.set("visita", visit)
      if (hueco !== null) params.set("hueco", hueco)
      return `/stream/${stream.login}/live.m3u8?${params}`
    }
    const prefer = query.get("q0")
    const preferId =
      prefer !== null && QUALITY.test(prefer) ? prefer : stream.empalme.status().quality
    const text = stream.empalme.masterPlaylist?.(buildUrl, preferId) ?? null
    if (text === null) return reply(503, TEXT)
    log({ canal: stream.login, ev: "master", ms: Date.now() - started })
    return reply(200, "application/vnd.apple.mpegurl", text)
  }

  // Recarga bloqueante: hls.js pide _HLS_msn=N y la respuesta espera a que exista el fragmento N. Sin _HLS_msn, si ese
  // mismo reproductor (visita) ya tiene lo último de esa calidad, también se espera a algo nuevo: es como pregunta hls.js
  // tras una respuesta sin novedades, y si vuelve a recibir la misma lista no pregunta otra vez hasta pasados 6,5 s.
  const servePlaylist = async (
    stream: Active,
    query: URLSearchParams,
    signal: AbortSignal | undefined,
    abrQuality: string | null = null,
  ): Promise<Response> => {
    const msn = Number(query.get("_HLS_msn"))
    const hasMsn = Number.isFinite(msn) && msn > 0
    const waitFirst = query.get("esperar") === "1" || abrQuality !== null
    if (abrQuality !== null) {
      const status = stream.empalme.status()
      const activeQ = status.playing ?? status.quality
      // Una recarga tardía con _HLS_msn de una variante anterior (dentro de la ventana breve tras el cambio) no debe
      // revertir un cambio ABR recién hecho.
      if (hasMsn && activeQ !== null && activeQ !== abrQuality) {
        const cached = stream.empalme.cachedPlaylistFor?.(abrQuality)
        if (cached !== null && cached !== undefined)
          return reply(200, "application/vnd.apple.mpegurl", cached)
      }
      const want = parseWant(abrQuality)
      if (want !== null) stream.empalme.switchQuality?.(want)
      // Si el cambio se aplazó (p. ej. durante un relleno VOD), nunca servimos los segmentos de otra calidad en esta URL.
      const afterSwitch = stream.empalme.status()
      const afterQ = afterSwitch.playing ?? afterSwitch.quality
      if (afterQ !== null && afterQ !== abrQuality) {
        const cached = stream.empalme.cachedPlaylistFor?.(abrQuality)
        return cached !== null && cached !== undefined
          ? reply(200, "application/vnd.apple.mpegurl", cached)
          : reply(503, TEXT)
      }
    }
    const beforeWait = abrQuality !== null ? stream.empalme.playlist() : null
    if (waitFirst && stream.empalme.status().published === 0) {
      await waitReady(stream, () => stream.empalme.status().published > 0, signal)
    }
    const visit = query.get("visita")
    if (hasMsn) await stream.empalme.waitFor(msn, BLOCK_MS, signal)
    else if (
      visit !== null &&
      stream.served?.visit === visit &&
      stream.served.quality === abrQuality
    ) {
      await stream.empalme.waitFor(stream.served.n + 1, BLOCK_MS, signal)
    }
    stream.lastUse = Date.now()
    // Si mientras esta petición bloqueante esperaba hubo un cambio ABR a otra variante, no devolvemos los segmentos de
    // la variante nueva en la URL de la anterior.
    if (abrQuality !== null) {
      const nowStatus = stream.empalme.status()
      const nowQ = nowStatus.playing ?? nowStatus.quality
      if (nowQ !== null && nowQ !== abrQuality) {
        const snapshot = stream.empalme.cachedPlaylistFor?.(abrQuality) ?? beforeWait
        return snapshot !== null
          ? reply(200, "application/vnd.apple.mpegurl", snapshot)
          : reply(503, TEXT)
      }
    }
    const text = stream.empalme.playlist()
    const n = stream.empalme.lastPublished()
    if (text === null || n === null) return reply(stream.empalme.status().offline ? 404 : 503, TEXT)
    if (visit !== null && VISIT.test(visit)) stream.served = { n, quality: abrQuality, visit }
    return reply(200, "application/vnd.apple.mpegurl", text)
  }

  const route = (url: URL, request: DirectoRequest): Promise<Response> => {
    const query = url.searchParams
    if (url.pathname === "/stream/vod") return serveVod(query, request)
    if (url.pathname === "/stream/precargar-tokens") {
      const logins = (query.get("canales") ?? "").split(",").filter((login) => LOGIN.test(login))
      if (query.get("listas") === "1") {
        void prepareStreams(
          logins.filter((login) => login !== active?.login && login !== warm?.login),
          red,
        )
      } else if (logins.length > 0) void prefetchTokens(logins, red)
      return Promise.resolve(reply(204, TEXT))
    }
    if (url.pathname === "/stream/conexiones") {
      conexiones.abrir({ gql: true })
      return Promise.resolve(reply(204, TEXT))
    }
    const [, , login = "", resource = ""] = url.pathname.split("/")
    if (
      !LOGIN.test(login) ||
      !["info", "live.m3u8", "master.m3u8", "precalentar"].includes(resource)
    ) {
      return Promise.resolve(reply(404, TEXT))
    }
    const q = query.get("q")
    const q0 = query.get("q0")
    const quality = q !== null && QUALITY.test(q) ? q : null
    const initialQuality = q0 !== null && QUALITY.test(q0) ? q0 : quality
    const mode = modeOf(query.get("modo"))
    const abr = query.get("abr") === "1"
    const visit = query.get("visita")
    const validVisit = visit !== null && VISIT.test(visit) ? visit : null
    if (validVisit !== null && retired.includes(validVisit))
      return Promise.resolve(reply(410, TEXT))
    if (resource === "precalentar") {
      prewarm(login, quality, mode, initialQuality, query, validVisit)
      return Promise.resolve(reply(204, TEXT))
    }
    if (resource === "master.m3u8") {
      const stream = ensure(login, null, mode, validVisit, initialQuality)
      return serveMaster(stream, query, request.signal)
    }
    if (resource === "live.m3u8" && abr && quality !== null) {
      // Una lista hija ABR con visita nunca debe reabrir un canal anterior ni tumbar otro canal recién abierto (410 Gone,
      // no 404 para no confundirlo con canal apagado). Tampoco debe deshacer un cambio de modo o un reintento
      // del mismo canal. Si caducó por inactividad o no tiene visita, sí puede volver a reclamarlo.
      if (validVisit !== null) {
        const existing =
          active !== undefined &&
          active.login === login &&
          active.mode === mode &&
          active.visit === validVisit
            ? active
            : outgoing !== undefined &&
                outgoing.login === login &&
                outgoing.mode === mode &&
                outgoing.visit === validVisit
              ? outgoing
              : undefined
        if (existing !== undefined) {
          existing.lastUse = Date.now()
          return servePlaylist(existing, query, request.signal, quality)
        }
        if (
          active !== undefined &&
          (active.login !== login || active.mode !== mode || active.visit !== null)
        ) {
          return Promise.resolve(reply(410, TEXT))
        }
      }
      const stream = ensure(login, null, mode, validVisit, quality)
      return servePlaylist(stream, query, request.signal, quality)
    }
    if (resource === "info" && query.get("ahora") === "1") {
      const existing =
        active !== undefined &&
        active.login === login &&
        (validVisit === null || active.visit === null || active.visit === validVisit)
          ? active
          : outgoing !== undefined &&
              outgoing.login === login &&
              (validVisit === null || outgoing.visit === null || outgoing.visit === validVisit)
            ? outgoing
            : undefined
      if (existing === undefined) return Promise.resolve(reply(404, TEXT))
      return serveInfo(existing, request.signal, true)
    }
    const stream = ensure(login, quality, mode, validVisit)
    return resource === "info"
      ? serveInfo(stream, request.signal)
      : servePlaylist(stream, query, request.signal)
  }

  const handle = async (url: URL, request: DirectoRequest = {}): Promise<Response> => {
    if (!url.pathname.startsWith("/stream/")) return reply(404, TEXT)
    try {
      return await route(url, request)
    } catch (error) {
      // Si quien pide ya no espera (hls.js canceló el trozo), nadie leerá la respuesta: no es un error del servidor.
      if (request.signal?.aborted !== true)
        log({ error: String(error).slice(0, 160), ev: "error-servidor" })
      // También 502 sin red: con un 500, Media3 descarta esa calidad durante un minuto en vez de repetir el trozo.
      return reply(error instanceof HttpError || sinRespuesta(error) ? 502 : 500, TEXT)
    }
  }

  return {
    abrirConexiones: () => conexiones.abrir({ gql: true }),
    cerrarVisita,
    handle,
    stop: () => {
      clearInterval(idle)
      stopActive()
      stopWarm()
      stopOutgoing()
    },
  }
}
