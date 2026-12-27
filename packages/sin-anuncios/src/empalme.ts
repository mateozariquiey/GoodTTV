// Empalme: mantiene varias sesiones de invitado de Twitch del mismo canal (playerType distintos), que reciben los
// anuncios por separado, y publica una lista HLS propia con, para cada fragmento, la versión en directo de cualquiera
// de ellas. Cuando todas están en anuncio a la vez («pausa global»), rellena el hueco con el VOD que Twitch graba del
// directo, que no lleva anuncios. Investigación privada: docs/decisiones.md (D11).
import { unwrap } from "./media-time"
import {
  type AdBreak,
  AUDIO_ONLY,
  type MediaSegment,
  matchVariant,
  parseMedia,
  type Variant,
  type Want,
} from "./playlist"
import {
  deviceId,
  type Fetch,
  getText,
  NotLiveError,
  type OpenedVariant,
  openVariant,
  PRIMARY_SOURCE,
  playlistDelayIncrease,
  preparedVariant,
  probeTime,
  sinRespuesta,
  Vod,
  type VodSegment,
  type VodSource,
  vodHour,
} from "./twitch-source"

const POLL_MS = 2000
// En los últimos segundos de un anuncio de entrada (sin directo publicado), consultar cada 500 ms
// ahorra hasta ~1,5 s de espera muerta al volver el directo.
const AD_FINAL_WINDOW_S = 3.5
const AD_FINAL_POLL_MS = 500
// Si al abrir un canal todas las sesiones caen en una pausa larga (MIDROLL de 60-180 s), se reabre
// una sesión de respaldo cada 10 s por turnos, conservando siempre la que menos anuncio tiene pendiente.
const LONG_AD_REMAINING_S = 20
const LONG_AD_ROTATE_MS = 10_000
// La principal también puede traer anuncio de entrada. En ese caso se adelantan los respaldos.
const SOURCES = [PRIMARY_SOURCE, "embed", "site", "popout"]
const HEDGE_OPEN_MS = 4000 // margen amplio para 3G/Metro: solo abre respaldos antes si la primaria tarda de verdad (o ante anuncio/error al instante)
// Si la lista de otra visita ya no responde, queda tiempo para abrir de nuevo antes de los respaldos.
const CHECK_PREPARED_MS = 1500
const BACKUP_DELAY_MS = 4500 // dejamos la red libre para que el reproductor arranque y estabilice el búfer inicial
const BACKUP_STEP_MS = 1200 // separación entre aperturas de respaldo en segundo plano para no saturar enlaces lentos
const VOD_DEFER_MS = 6000 // posponer la apertura del VOD hasta que el vídeo ya reproduzca
const CACHED_PLAYLIST_TTL_MS = 2500 // ventana breve para absorber recargas _HLS_msn en vuelo justo tras cambiar de calidad
const STALL_MS = 20_000 // una lista que no avanza en este tiempo (fin o reinicio de la emisión) se vuelve a abrir
// Tras un fallo al abrir una sesión, la espera se dobla hasta este tope. Si Twitch no ha contestado (casi siempre,
// sin red), el tope es corto: con el largo el directo tardaba hasta 30 s más en volver que la red.
const REOPEN_MAX_MS = 30_000
const REOPEN_NO_NETWORK_MAX_MS = 4000
const VOD_RETURN_WAIT_MS = 25_000 // al volver del relleno, cuánto se espera al VOD antes de saltarse lo que falte
// Con el directo por delante del cursor, cuánto se espera en total a que el VOD llegue a él, aunque siga creciendo
// (un VOD muy atrasado no alcanzaría nunca el directo que se conserva).
const RETURN_AHEAD_MAX_MS = 45_000
const VOD_TARGET = 13 // TARGETDURATION fija con relleno: cubre los trozos del VOD (hasta 12,5 s) y no cambia
// Segundos que abarca la lista publicada. Más de lo que el reproductor deja quedarse atrás antes de saltar al directo
// (liveMaxLatencyDuration en useHlsPlayer.ts: 84 s en el modo sin paradas). Si la posición se sale de la lista, hls.js
// la recoloca a saltos; con 20 fragmentos (40 s), bastaba con que se sumaran 16 s al margen de 24 s (una pausa de la
// persona, una parada). Los fragmentos en directo de Twitch se siguen pudiendo descargar minutos después.
const WINDOW_SECONDS = 100

type SessionState = "abriendo" | "abierta" | "anuncio" | "directo" | "error"

type LiveEntry = MediaSegment & { readonly index: number }

type Session = {
  device: string
  readonly priority: number
  readonly type: string
  adBreak: AdBreak | null
  adPolledAt: number
  adSince: number | null
  backoff: number
  changedAt: number
  live: Map<number, LiveEntry>
  lastSeq: number | null
  liveEdge: number | null
  offset: number | null
  reopenNow: boolean
  retryAt: number
  started: boolean
  state: SessionState
  url: string | null
  variants: readonly Variant[]
}

export type Published = {
  readonly discontinuity: boolean
  readonly duration: number
  readonly from: number | null // trozo del VOD recortado: tiempo de contenido donde empieza
  readonly map: string | null
  readonly n: number
  readonly pdt: string | null
  readonly seq: number | null // índice común; null en los trozos del VOD
  readonly source: string
  readonly url: string
}

type Fill = {
  readonly alive: () => boolean
  anchor: { readonly pdtMs: number; readonly time: number }
  cursor: number
  lastVodAt: number
  aheadSince: number | null // desde cuándo hay directo por delante del cursor
  probed: { readonly index: number; readonly time: number } | null
  published: number
  vodOffset: number | null
  origin: VodSegment | null // hasta que haga falta pasar del tiempo de la lista al del vídeo
}

export type EmpalmeEvent = { readonly ev: string } & Record<string, unknown>

export type EmpalmeOptions = {
  readonly channel: string
  readonly sources?: readonly string[]
  readonly want?: Want | null
  // Por dónde se pide a Twitch (en Android, la red nativa); si no, el fetch global.
  readonly fetch?: Fetch
  // Red, sustituible en las pruebas.
  readonly fetchPlaylist?: (url: string) => Promise<string>
  readonly openSession?: (
    channel: string,
    playerType: string,
    device: string,
    want: Want | null,
  ) => Promise<OpenedVariant>
  readonly probe?: (url: string, map: string | null) => Promise<number>
  readonly vodSource?: VodSource | null // fijo (pruebas); si no, se busca el VOD del canal
  readonly vod?: boolean
  // Recorta un trozo del VOD y devuelve dónde empieza de verdad (o null si no se puede). Solo se publica un trozo
  // recortado cuando ya está comprobado.
  readonly vodTrimmer?:
    | ((url: string, from: number, map: string | null) => Promise<number | null>)
    | null
  // Cómo se publica la URL de un trozo del VOD (el renderer no puede pedirlo a Twitch: no trae CORS).
  readonly vodUrl?: (url: string, from: number | null, map: string | null) => string
  readonly fillPollMs?: number
  readonly returnAheadMaxMs?: number
  readonly log?: (event: EmpalmeEvent) => void
  // La lista de variante de una sesión recién abierta (conexiones.ts).
  readonly onListOpened?: (url: string) => void
  // Primer fragmento listo para reproducir: permite empezar a descargarlo antes de que el reproductor pida la lista.
  // La extensión puede comprobar si la descarga sigue disponible al abrir la maestra.
  readonly onPrefetchSegment?: (url: string, map: string | null) => (() => boolean) | undefined
  // Abre primero la sesión principal y escalona las de respaldo una vez publicado el directo (reduce la contención en 3G/4G).
  readonly staggerBackups?: boolean
  // Pospone la búsqueda del VOD de respaldo hasta que el directo ya haya empezado (salvo si todas traen anuncio).
  readonly deferVod?: boolean
  // Solo para probar a demanda (GOODTTV_PAUSA_SIMULADA): cada «every» s, «length» s en que todas las sesiones se
  // tratan como en anuncio, para ver y oír el relleno con el VOD sin esperar una pausa global real.
  // Pruebas: pausas globales simuladas cada `every` s (0: ninguna periódica) y, con atStart, una al arrancar.
  readonly simulatedPause?: {
    readonly every: number
    readonly length: number
    readonly atStart?: boolean
  } | null
  // Holgura (s) por encima de un trozo del VOD antes de soltar el primero de un relleno (ver fillFromVod); null:
  // sin holgura (el reproductor ya va con margen, como en el modo sin paradas).
  readonly fillSlack?: number | null
  // Cuánto por detrás del borde empieza a publicar: por defecto, 3 fragmentos; en el modo sin paradas, segundos.
  readonly startBackSeconds?: number | null
  readonly startAtKeyframe?: boolean
}

export type EmpalmeStatus = {
  readonly offline: boolean
  readonly published: number
  readonly qualities: readonly { readonly id: string; readonly label: string }[]
  // La pedida (o la que fijó la primera sesión): con ella se compara una petición nueva, para no recrear el empalme.
  readonly quality: string | null
  // La que suena: otra si el canal no tiene la pedida (la de reserva de openVariant). La que enseña el menú.
  readonly playing: string | null
  // Publicando trozos del VOD (pausa global o arranque con todas las sesiones en anuncio): quien empiece a leer
  // ahora necesita más margen, porque el VOD crece a saltos de ~10 s.
  readonly filling: boolean
  readonly vodFills: number
  // Arranque retenido por un anuncio en todas las sesiones activas (sin VOD ni directo aún):
  // segundos restantes estimados (entero >= 1), 0 si hay anuncio sin duración conocida, o null si no espera anuncio.
  readonly adWait: number | null
}

const wantId = (want: Want): string => `${want.resolution}@${want.fps}`
const heightOf = (resolution: string): number => Number(resolution.split("x")[1] ?? 0)
const realisticBandwidth = (v: Variant): number => {
  const h = heightOf(v.resolution)
  const floor =
    h >= 1080
      ? v.fps >= 50
        ? 6_800_000
        : 4_500_000
      : h >= 720
        ? v.fps >= 50
          ? 3_500_000
          : 2_400_000
        : h >= 480
          ? 1_400_000
          : h >= 360
            ? 650_000
            : 250_000
  return Math.max(v.bandwidth, floor)
}
// Los BROADCAST-ID de Twitch son números que crecen con cada emisión (se comparan como texto: pueden ser largos).
const olderBroadcast = (id: string, than: string): boolean =>
  /^\d+$/.test(id) &&
  /^\d+$/.test(than) &&
  (id.length < than.length || (id.length === than.length && id < than))
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

export class Empalme {
  readonly channel: string
  private readonly sessions: Session[]
  private primary: OpenedVariant | undefined
  private readonly red: Fetch | undefined
  private readonly warmedHosts = new Set<string>()
  private readonly fetchPlaylist: (url: string, timeoutMs?: number) => Promise<string>
  private readonly openSession: NonNullable<EmpalmeOptions["openSession"]>
  private readonly probe: (url: string, map: string | null) => Promise<number>
  private readonly vodWanted: boolean
  private readonly vodInjected: boolean
  private readonly vodTrimmer: EmpalmeOptions["vodTrimmer"]
  private readonly vodUrl: (url: string, from: number | null, map: string | null) => string
  private readonly fillPollMs: number
  private readonly returnAheadMaxMs: number
  private readonly log: (event: EmpalmeEvent) => void
  private readonly onListOpened: NonNullable<EmpalmeOptions["onListOpened"]>
  private readonly onPrefetchSegment: EmpalmeOptions["onPrefetchSegment"]
  private readonly staggerBackups: boolean
  private readonly deferVod: boolean
  private want: Want | null
  private playing: Want | null = null
  private qualities: readonly { readonly id: string; readonly label: string }[] = []
  private availableVariants: readonly Variant[] = []
  private vodSource: VodSource | null
  private vodPrefetch: {
    readonly at: number
    readonly done: Promise<void>
    readonly source: VodSource
  } | null = null
  private vodOpening = false
  private vodScheduled = false
  private vodRetryAt = 0
  private fillErrorAt = 0
  private generation = 0 // cambia con cada reinicio de la línea de tiempo; lo pedido o empezado antes se descarta
  private variantGen = 0 // cambia al cambiar de calidad sin reabrir sesiones (ABR)
  private readonly lastPlaylistByQuality = new Map<
    string,
    { readonly at: number; readonly segments: readonly Published[]; text: string | null }
  >()
  private seqAnchor: { readonly n: number; readonly seq: number } | null = null
  private minNextN = 0
  private backupsScheduled = false
  private readonly backupTimers = new Set<ReturnType<typeof setTimeout>>()
  private prefetchedFirst = false
  private preparedForClick: (() => boolean) | undefined
  private pressed = false
  private prewarming = false
  private onStandby = false
  private broadcastId: string | null = null
  private targetDuration = 0
  private filling: Fill | null = null
  private pendingDiscontinuity = false
  private nextSeq: number | null = null // siguiente índice común por publicar
  private discontinuities = 0
  private readonly out: Published[] = []
  private readonly urls = new Map<number, { readonly path: string; readonly type: string }>()
  private readonly published = new Map<number, string>()
  // Reloj común: el PDT de cada sesión se desplaza con sus anuncios y deriva algo incluso sin ellos; se mide cada
  // sesión contra una de referencia sobre el mismo índice (encadenar medidas hace que se corrijan sin fin), que solo
  // cambia si su reloj se mueve o se queda solo (moveClockRef).
  private readonly clock = new Map<string, number>()
  private clockRef: string | null = null
  private readonly refPdt = new Map<number, number>()
  private readonly skippedSeqs = new Set<number>()
  private readonly waiters = new Set<() => void>()
  private readonly vodUrls = new Set<string>() // URL del VOD publicadas: lo único que se acepta servir
  private readonly timers = new Set<ReturnType<typeof setTimeout>>() // solo los pendientes
  private stopped = false
  // Sesiones que no han podido abrir desde la última que abrió: si son todas, el canal no emite. Por sesión y no por
  // intento, porque se abren a la vez y una puede reintentar antes de que otra termine de abrir.
  private readonly failedOpens = new Set<string>()
  private readonly simulatedPause: {
    readonly every: number
    readonly length: number
    readonly atStart?: boolean
  } | null
  private simulatedPauseUntil = 0
  private readonly fillSlack: number | null
  private readonly startBackSeconds: number | null
  private readonly startAtKeyframe: boolean
  private vodFills = 0
  private visitFills = 0 // rellenos desde que empezó la visita actual del reproductor (newVisit)
  private startedAt = Date.now() // origen de las fases de consulta de las sesiones
  private lastLongAdRotateAt = 0
  private longAdRotateCursor = 0

  constructor(options: EmpalmeOptions) {
    this.channel = options.channel
    this.sessions = (options.sources ?? SOURCES).map((type, priority) => ({
      adBreak: null,
      adPolledAt: 0,
      adSince: null,
      backoff: 0,
      changedAt: Date.now(),
      device: deviceId(),
      lastSeq: null,
      live: new Map(),
      liveEdge: null,
      offset: null,
      priority,
      reopenNow: false,
      retryAt: 0,
      started: false,
      state: "abriendo",
      type,
      url: null,
      variants: [],
    }))
    this.want = options.want ?? null
    const red = options.fetch
    this.red = red
    this.fetchPlaylist = options.fetchPlaylist ?? ((url, ms) => getText(url, {}, red, ms))
    this.onListOpened = options.onListOpened ?? (() => undefined)
    this.onPrefetchSegment = options.onPrefetchSegment
    this.staggerBackups = options.staggerBackups === true && this.sessions.length > 1
    this.deferVod = options.deferVod === true
    this.openSession =
      options.openSession ??
      ((channel, playerType, device, want) =>
        openVariant(channel, playerType, device, want, red, this.vodWanted))
    this.probe = options.probe ?? ((url, map) => probeTime(url, map, red))
    this.vodSource = options.vodSource ?? null
    this.vodInjected = options.vodSource != null
    this.vodWanted = options.vod === true || this.vodInjected
    this.vodTrimmer = options.vodTrimmer ?? null
    this.vodUrl = options.vodUrl ?? ((url) => url)
    this.fillPollMs = options.fillPollMs ?? 500
    this.returnAheadMaxMs = options.returnAheadMaxMs ?? RETURN_AHEAD_MAX_MS
    this.log = options.log ?? (() => undefined)
    this.simulatedPause = options.simulatedPause ?? null
    this.fillSlack = options.fillSlack === undefined ? 2 : options.fillSlack
    this.startBackSeconds = options.startBackSeconds ?? null
    this.startAtKeyframe = options.startAtKeyframe === true
  }

  // Al pasar de vídeo a audio o al volver, la sesión que ya suena tiene ambas variantes en la misma
  // maestra. Usarla una vez evita volver a pedirla justo cuando compiten los dos reproductores.
  forHandoff(next: Want | null): OpenedVariant | undefined {
    const source = this.primary
    if (
      this.stopped ||
      source === undefined ||
      this.sessions[0]?.state !== "directo" ||
      source.broadcastId === null ||
      source.broadcastId !== this.broadcastId ||
      !Number.isFinite(source.expires) ||
      source.expires * 1000 <= Date.now() + 60_000 ||
      (next?.resolution === AUDIO_ONLY) === (this.want?.resolution === AUDIO_ONLY)
    )
      return
    const variant = matchVariant(source.variants, next, source.audio)
    return variant === undefined ? undefined : { ...source, ...variant }
  }

  async start(prewarming = false, handoff?: OpenedVariant): Promise<void> {
    this.prewarming = prewarming && this.staggerBackups
    const pause = this.simulatedPause
    if (pause?.atStart === true) {
      this.simulatedPauseUntil = Date.now() + pause.length * 1000
      this.log({ ev: "pausa-simulada", segundos: pause.length })
    }
    this.startedAt = Date.now()
    this.lastLongAdRotateAt = this.startedAt
    if (pause !== null && pause.every > 0) {
      const timer = setInterval(() => {
        this.simulatedPauseUntil = Date.now() + pause.length * 1000
        this.log({ ev: "pausa-simulada", segundos: pause.length })
      }, pause.every * 1000)
      this.timers.add(timer)
    }
    if (this.staggerBackups) {
      // Arrancamos solo la sesión principal (mobile_feed@android) para minimizar la contención de red al abrir.
      // Si tarda más de HEDGE_OPEN_MS sin publicar, trae anuncio o falla, abrimos el resto inmediatamente.
      const primary = this.sessions[0]
      if (primary !== undefined) void this.startSession(primary, handoff)
      const hedge = setTimeout(() => {
        this.timers.delete(hedge)
        if (!this.stopped && this.out.length === 0) this.launchBackups(false)
      }, HEDGE_OPEN_MS)
      this.timers.add(hedge)
      return
    }
    // Sin escalonado (pruebas o pausa simulada al arranque): todas las sesiones se abren a la vez.
    this.backupsScheduled = true
    await Promise.all(this.sessions.map((session) => this.startSession(session)))
  }

  private async startSession(session: Session, handoff?: OpenedVariant): Promise<void> {
    if (session.started || this.stopped) return
    session.started = true
    // Antes de ofrecer calidades de una maestra preparada, comprobar que la emisión
    // sigue ahí. Si el canal reinició, puede que la nueva ya no tenga esas calidades.
    const prepared =
      !handoff && session.type === PRIMARY_SOURCE && this.red
        ? preparedVariant(this.channel, this.want, this.red)
        : undefined
    let first: string | undefined
    if (prepared) {
      const text = await this.fetchPlaylist(prepared.url, CHECK_PREPARED_MS).catch(() => "")
      if (this.stopped) return
      if (
        text.includes("#EXTINF:") &&
        !text.includes("#EXT-X-ENDLIST") &&
        playlistDelayIncrease(prepared, text) <= STALL_MS
      )
        first = text
    }
    await this.open(session, first ? prepared : handoff)
    if (!this.stopped) this.loop(session, session.url === prepared?.url ? first : undefined)
  }

  private launchBackups(staggered: boolean): void {
    if (this.stopped || this.prewarming) return
    const pending = this.sessions.slice(1).filter((s) => !s.started)
    if (pending.length === 0) return
    if (!staggered) {
      // Ante anuncio, error o retraso de la primaria, cancelamos las esperas y arrancamos todos los respaldos al instante.
      for (const timer of this.backupTimers) {
        clearTimeout(timer)
        this.timers.delete(timer)
      }
      this.backupTimers.clear()
      this.backupsScheduled = true
      for (const session of pending) void this.startSession(session)
      return
    }
    if (this.backupsScheduled) return
    this.backupsScheduled = true
    pending.forEach((session, idx) => {
      const timer = setTimeout(
        () => {
          this.timers.delete(timer)
          this.backupTimers.delete(timer)
          if (!this.stopped) void this.startSession(session)
        },
        BACKUP_DELAY_MS + idx * BACKUP_STEP_MS,
      )
      this.timers.add(timer)
      this.backupTimers.add(timer)
    })
  }

  private scheduleVod(): void {
    if (this.vodScheduled || !this.vodWanted || this.vodInjected || this.vodSource !== null) return
    this.vodScheduled = true
    const timer = setTimeout(() => {
      this.timers.delete(timer)
      if (!this.stopped) this.openVod()
    }, VOD_DEFER_MS)
    this.timers.add(timer)
  }

  // Ya se está pulsando. Ganamos el tiempo hasta el clic sin abrir las sesiones de apoyo ni el VOD
  // si se suelta fuera. Si la lista aún no llegó, advance se ocupa cuando llegue.
  prepareSegment(): void {
    if (!this.prewarming || this.stopped) return
    this.pressed = true
    if (this.out.length > 0) this.prefetchFirst()
  }

  // Se está viendo la grabación. Basta con seguir una lista para poder volver al directo.
  standby(): void {
    this.onStandby = true
  }

  // Otro reproductor empieza a leer este empalme (se volvió al canal antes de que se parase): arranca con el margen
  // corto, así que el próximo relleno vuelve a ser el primero de la visita.
  newVisit(): void {
    this.onStandby = false
    this.visitFills = 0
    if (!this.prewarming) this.preparedForClick = undefined
    if (!this.prewarming || this.stopped) return
    this.prewarming = false
    // Hasta el clic solo se pidió la sesión principal. Recuperamos también un anuncio, un error o un
    // arranque lento que hayan ocurrido mientras el ratón estaba encima.
    const primary = this.sessions[0]
    if (
      primary?.state === "error" ||
      primary?.state === "anuncio" ||
      (this.out.length === 0 && Date.now() - this.startedAt >= HEDGE_OPEN_MS)
    )
      this.launchBackups(false)
    this.advance()
  }

  stop(): void {
    this.stopped = true
    this.filling = null
    this.lastPlaylistByQuality.clear()
    this.backupTimers.clear()
    for (const timer of this.timers) clearTimeout(timer) // también vale para setInterval
    this.notify()
  }

  private startupAdWait(): number | null {
    if (this.out.length > 0 || this.filling !== null) return null
    const active = this.sessions.filter((session) => session.state !== "error")
    if (active.length === 0 || active.some((session) => session.state !== "anuncio")) return null
    const now = Date.now()
    let min: number | null = null
    for (const session of active) {
      const rem = this.remainingAdSeconds(session, now)
      if (rem !== null && (min === null || rem < min)) min = rem
    }
    return min === null ? 0 : Math.ceil(min)
  }

  // Estado para la interfaz: si el canal no emite, calidades disponibles y la elegida.
  status(): EmpalmeStatus {
    return {
      // También con lo publicado: al terminar la emisión, quien vuelve a preguntar debe saber que ya no está.
      offline: this.failedOpens.size >= this.sessions.length,
      published: this.out.length,
      qualities: this.qualities,
      quality: this.want === null ? null : wantId(this.want),
      playing: this.playing === null ? null : wantId(this.playing),
      filling: this.filling !== null,
      vodFills: this.vodFills,
      adWait: this.startupAdWait(),
    }
  }

  // Número del último fragmento publicado (el de la recarga bloqueante), o null si aún no hay ninguno.
  lastPublished(): number | null {
    return this.out.at(-1)?.n ?? null
  }

  hasVariants(): boolean {
    return this.availableVariants.length > 0
  }

  // Lista maestra HLS multi-calidad para ABR nativo en Media3 y hls.js, apuntando cada variante a /stream/<canal>/live.m3u8.
  // Si se pasa preferId (q0), esa variante va la primera: Media3 siempre abre la primera de la lista maestra antes de
  // que entre ABR, evitando un cambio de calidad innecesario justo al arrancar.
  masterPlaylist(
    buildUrl: (variant: Variant) => string,
    preferId: string | null = null,
  ): string | null {
    if (this.availableVariants.length === 0) return null
    // Si preferId no existe exactamente (p. ej. canales sin transcodificación que solo emiten en 1080p60), priorizamos
    // la variante que ya abrió el empalme (this.playing) para que Media3/hls.js arranquen sin cambio innecesario.
    const current =
      this.playing === null ? undefined : matchVariant(this.availableVariants, this.playing)
    const requested = this.availableVariants.find((v) => wantId(v) === preferId)
    // Entre el puntero y el clic puede mejorar la estimación de red. Aprovechar el
    // fragmento que ya se pidió y dejar la subida al ABR. Una bajada sí se respeta.
    const available = this.preparedForClick?.()
    this.preparedForClick = undefined
    const preferred =
      available &&
      current &&
      requested &&
      heightOf(current.resolution) < heightOf(requested.resolution)
        ? current
        : (requested ?? current)
    const ordered =
      preferred === undefined
        ? this.availableVariants
        : [preferred, ...this.availableVariants.filter((v) => v !== preferred)]
    const lines = ["#EXTM3U", "#EXT-X-VERSION:6", "#EXT-X-INDEPENDENT-SEGMENTS"]
    for (const v of ordered) {
      const attrs = [
        `BANDWIDTH=${realisticBandwidth(v)}`,
        `RESOLUTION=${v.resolution}`,
        ...(v.fps > 0 ? [`FRAME-RATE=${v.fps.toFixed(3)}`] : []),
        ...(v.codecs === undefined ? [] : [`CODECS="${v.codecs}"`]),
      ]
      lines.push(`#EXT-X-STREAM-INF:${attrs.join(",")}`, buildUrl(v))
    }
    return `${lines.join("\n")}\n`
  }

  cachedPlaylistFor(qualityId: string): string | null {
    const entry = this.lastPlaylistByQuality.get(qualityId)
    if (entry === undefined) return null
    const text = entry.text
    entry.text = null
    return Date.now() - entry.at <= CACHED_PLAYLIST_TTL_MS ? text : null
  }

  // Cambia de calidad en caliente reutilizando las sesiones ya abiertas de usher (sin GQL ni usher) y conservando la
  // numeración EXT-X-MEDIA-SEQUENCE para que Media3/hls.js cambien de variante sin corte.
  switchQuality(next: Want): boolean {
    // Durante un relleno con el VOD no vaciamos la ventana ni interrumpimos el relleno: se queda en curso hasta volver al directo.
    if (this.filling !== null) return false
    const nextId = wantId(next)
    if (this.playing !== null && wantId(this.playing) === nextId) {
      this.want = next
      return false
    }
    if (this.want !== null && wantId(this.want) === nextId) return false
    const prevId =
      this.playing !== null ? wantId(this.playing) : this.want !== null ? wantId(this.want) : null
    const prevText = this.playlist()
    if (prevId !== null && prevText !== null) {
      this.lastPlaylistByQuality.set(prevId, {
        at: Date.now(),
        segments: this.out.slice(),
        text: prevText,
      })
    }
    // Las etiquetas EXT-X-DISCONTINUITY que salen al vaciar `out` pasan a DISCONTINUITY-SEQUENCE para no retrocederla.
    for (const segment of this.out) {
      if (!segment.discontinuity) continue
      this.discontinuities++
      // Antes de este punto los fragmentos llevaban otro número de discontinuidad.
      this.minNextN = Math.max(this.minNextN, segment.n)
    }
    const lastOut = this.out.at(-1)
    const lastLive = [...this.out].reverse().find((s) => s.seq !== null)
    const lastVod = [...this.out].reverse().find((s) => s.source === "vod")
    // Nunca reutilizamos números MEDIA-SEQUENCE que ya identificaron trozos del VOD en esta URL.
    if (lastVod !== undefined) this.minNextN = Math.max(this.minNextN, lastVod.n + 1)
    if (lastLive !== undefined && lastLive.seq !== null) {
      this.seqAnchor = { n: lastLive.n, seq: lastLive.seq }
    } else if (lastOut !== undefined) {
      this.minNextN = Math.max(this.minNextN, lastOut.n + 1)
    }
    this.want = next
    this.variantGen++
    this.out.length = 0
    this.urls.clear()
    this.published.clear()
    this.skippedSeqs.clear()
    this.nextSeq = null
    if (!this.vodInjected) {
      this.vodSource = null
      this.vodPrefetch = null
      this.vodScheduled = false
      this.vodRetryAt = 0
    }
    let switched: Variant | undefined
    for (const session of this.sessions) {
      session.live.clear()
      session.lastSeq = null
      session.liveEdge = null
      session.offset = null
      if (session.variants.length > 0) {
        const matched = matchVariant(session.variants, next)
        if (matched !== undefined) {
          session.url = matched.url
          switched ??= matched
          this.onListOpened(matched.url)
          void this.pollNow(session)
        }
      }
    }
    this.playing =
      switched !== undefined ? { fps: switched.fps, resolution: switched.resolution } : null
    this.log({ calidad: nextId, ev: "cambio-calidad" })
    this.notify()
    return true
  }

  knowsVodUrl(url: string): boolean {
    return this.vodUrls.has(url)
  }

  // Duración típica de los fragmentos del directo publicados (mediana, sin trozos del VOD).
  liveSegmentDuration(): number | null {
    const durations = this.out
      .filter((o) => o.source !== "vod")
      .map((o) => o.duration)
      .sort((a, b) => a - b)
    return durations[Math.floor(durations.length / 2)] ?? null
  }

  // Espera (como mucho timeoutMs) a que se publique el fragmento de salida n: recarga bloqueante. Si el cliente
  // cierra la conexión (signal), deja de esperar.
  waitFor(n: number, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    const ready = (): boolean => (this.out.at(-1)?.n ?? -1) >= n || this.stopped
    return ready() ? Promise.resolve() : this.waitUntil(ready, timeoutMs, signal)
  }

  // Espera (como mucho timeoutMs) al próximo cambio: un fragmento publicado, una sesión que no abre o el final.
  changed(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    return this.stopped ? Promise.resolve() : this.waitUntil(() => true, timeoutMs, signal)
  }

  private waitUntil(ready: () => boolean, timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted === true) return Promise.resolve()
    return new Promise((done) => {
      const finish = (): void => {
        this.waiters.delete(waiter)
        clearTimeout(timer)
        signal?.removeEventListener("abort", finish)
        done()
      }
      const waiter = (): void => {
        if (ready()) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      signal?.addEventListener("abort", finish)
      this.waiters.add(waiter)
    })
  }

  // El mismo comienzo para Media3, hls.js y la descarga adelantada. Sin EXT-X-START los dos reproductores
  // se guían por TARGETDURATION (13 s para admitir el VOD) y arrancan demasiado atrás, sobre todo al volver.
  private startMargin(): number {
    // Con 2,5 fragmentos Media3 redondea a tres y se queda a 5-6 s del directo. Elegimos el principio
    // del penúltimo, un milisegundo dentro para que el redondeo de EXTINF no nos mande al anterior.
    if (this.startAtKeyframe && this.startBackSeconds === null && this.filling === null) {
      const ms = this.out.slice(-2).reduce((sum, item) => sum + Math.round(1000 * item.duration), 0)
      return Math.max(1, ms - 1) / 1000
    }
    return Math.max(
      this.startBackSeconds ?? (this.filling !== null ? 16 : 0),
      2.5 * (this.liveSegmentDuration() ?? 2),
    )
  }

  playlist(): string | null {
    if (this.out.length === 0) return null
    // TARGETDURATION no debe cambiar en la vida de la lista: con relleno se fija desde el principio.
    this.targetDuration = Math.max(
      this.targetDuration,
      this.vodWanted ? VOD_TARGET : 0,
      Math.ceil(Math.max(...this.out.map((s) => s.duration))),
    )
    const first = this.out[0]
    const version = this.out.some((s) => s.map !== null) ? 6 : 3
    const lines = [
      "#EXTM3U",
      `#EXT-X-VERSION:${version}`,
      `#EXT-X-TARGETDURATION:${this.targetDuration}`,
      `#EXT-X-MEDIA-SEQUENCE:${first?.n ?? 0}`,
      `#EXT-X-DISCONTINUITY-SEQUENCE:${this.discontinuities}`,
      "#EXT-X-SERVER-CONTROL:CAN-BLOCK-RELOAD=YES",
      `#EXT-X-START:TIME-OFFSET=-${this.startMargin().toFixed(3)}`,
    ]
    let map: string | null = null
    for (const s of this.out) {
      if (s.discontinuity) lines.push("#EXT-X-DISCONTINUITY")
      if (s.map !== null && s.map !== map) {
        lines.push(
          `#EXT-X-MAP:URI="${s.source === "vod" ? this.vodUrl(s.map, null, null) : s.map}"`,
        )
      }
      map = s.map
      if (s.pdt !== null) lines.push(`#EXT-X-PROGRAM-DATE-TIME:${s.pdt}`)
      lines.push(
        `#EXTINF:${s.duration.toFixed(3)},live`,
        s.source === "vod" ? this.vodUrl(s.url, s.from, s.map) : s.url,
      )
    }
    return `${lines.join("\n")}\n`
  }

  // --- Sesiones ---------------------------------------------------------------------------------------------

  private async open(session: Session, handoff?: OpenedVariant): Promise<void> {
    try {
      let variant =
        handoff ?? (await this.openSession(this.channel, session.type, session.device, this.want))
      if (this.stopped) return
      // Las sesiones se abren a la vez: si otra fijó ya la calidad, esta usa la misma (los fragmentos de una misma
      // variante comparten la ruta en todas las sesiones). Si el canal no la tiene (se eligió en otro canal, o la
      // emisión nueva viene con otras), se queda la de reserva de openVariant, la misma en todas las sesiones.
      const want = this.want
      if (want !== null && wantId(variant) !== wantId(want)) {
        const same = variant.variants.find((v) => wantId(v) === wantId(want))
        if (same !== undefined) variant = { ...variant, ...same }
      }
      this.want ??= { fps: variant.fps, resolution: variant.resolution }
      Object.assign(session, {
        backoff: 0,
        state: "abierta",
        url: variant.url,
        variants: variant.variants,
      })
      if (session.priority === 0) this.primary = variant
      this.onListOpened(variant.url)
      this.failedOpens.clear()
      this.log({ broadcastId: variant.broadcastId, ev: "abierta", type: session.type })
      if (
        variant.broadcastId !== null &&
        this.broadcastId !== null &&
        variant.broadcastId !== this.broadcastId
      ) {
        // Una apertura lenta puede traer la emisión anterior cuando otra sesión ya abrió la nueva: se reintenta.
        if (olderBroadcast(variant.broadcastId, this.broadcastId)) {
          throw new Error(`emisión anterior ${variant.broadcastId}`)
        }
        this.resetTimeline(`BROADCAST-ID ${variant.broadcastId}`, session)
      }
      // La que suena y las que hay, de la primera sesión que abre en esta emisión. Si otra no tiene la misma (no se ha
      // visto en Twitch), usa la más parecida (pickVariant) y lo que publique esa sesión irá en otra calidad.
      if (this.playing === null) {
        this.playing = { fps: variant.fps, resolution: variant.resolution }
        this.availableVariants = variant.variants
        this.qualities = variant.variants.map((v) => ({ id: wantId(v), label: v.name }))
        this.notify() // master.m3u8 puede responder ya sin esperar a la primera lista de medios
      }
      if (variant.broadcastId !== null) this.broadcastId = variant.broadcastId
      if (!this.deferVod) this.openVod() // en arranque rápido se pospone unos segundos tras empezar a publicar
    } catch (error) {
      // Canal sin emisión u otro fallo: se reintenta con espera creciente (2, 4, 8… hasta su tope). Solo si lo dice Twitch
      // cuenta como que no emite: sin red o con Twitch fallando, la interfaz no debe decir que el canal está apagado.
      if (error instanceof NotLiveError) this.failedOpens.add(session.type)
      else this.failedOpens.delete(session.type)
      session.state = "error"
      session.url = null
      session.variants = []
      session.backoff = Math.min(
        sinRespuesta(error) ? REOPEN_NO_NETWORK_MAX_MS : REOPEN_MAX_MS,
        (session.backoff || 1000) * 2,
      )
      session.retryAt = Date.now() + session.backoff
      this.log({ error: String(error).slice(0, 160), ev: "error-abrir", type: session.type })
      if (this.staggerBackups) this.launchBackups(false)
      this.notify() // quien espera el primer fragmento puede saber ya que el canal no emite
    }
  }

  private async pollNow(session: Session, initial?: string): Promise<void> {
    if (session.url === null || this.stopped) return
    const generation = this.generation
    const variantGen = this.variantGen
    try {
      this.receive(
        session,
        initial ?? (await this.fetchPlaylist(session.url)),
        generation,
        variantGen,
      )
    } catch (error) {
      if (generation === this.generation && variantGen === this.variantGen) {
        this.log({ error: String(error).slice(0, 120), ev: "error-lista", type: session.type })
        session.state = "error"
        if (this.staggerBackups) this.launchBackups(false)
      }
    }
  }

  // En el DVR basta una lista para volver. En solo audio el reproductor sigue sonando: mantenemos
  // dos listas, separadas medio ciclo. Si cualquiera deja de avanzar, falla o entra en anuncio,
  // las demás vuelven a consultar en su turno, sin esperar al timeout de la petición bloqueada.
  private canSkipPoll(session: Session, now: number): boolean {
    const primary = this.sessions[0]
    if (session === primary || primary?.state !== "directo") return false
    if (this.onStandby) return now - primary.changedAt < 2 * POLL_MS
    if (this.want?.resolution !== AUDIO_ONLY) return false
    const backup = this.sessions[Math.floor(this.sessions.length / 2)]
    if (session === backup || backup?.state !== "directo") return false
    return now - Math.min(primary.changedAt, backup.changedAt) < 1.5 * POLL_MS
  }

  // Cada sesión consulta en cuanto abre y luego cada POLL_MS a hora fija, con las fases repartidas entre las
  // sesiones.
  private loop(session: Session, first?: string): void {
    const phase = this.startedAt + (session.priority * POLL_MS) / this.sessions.length
    const slot = (from: number): number => phase + Math.ceil((from - phase) / POLL_MS) * POLL_MS
    const tick = async (initial?: string): Promise<void> => {
      const startedAt = Date.now()
      if (this.stopped) return
      if (this.canSkipPoll(session, startedAt)) {
        schedule(slot(startedAt + POLL_MS / 2))
        return
      }
      // Solo se reabre ante un error (o si la rotación de pausas largas la marcó para reabrir).
      if (session.state === "error" && Date.now() >= session.retryAt) {
        session.reopenNow = false
        await this.open(session)
      }
      if (session.url !== null && !this.stopped) await this.pollNow(session, initial)
      if (this.stopped) return
      const now = Date.now()
      if (session.reopenNow) {
        schedule(now + 50)
        return
      }
      if (
        this.out.length === 0 &&
        !this.prewarming &&
        this.filling === null &&
        session.state === "anuncio"
      ) {
        const rem = this.remainingAdSeconds(session, now)
        if (rem !== null && rem <= AD_FINAL_WINDOW_S) {
          schedule(Math.max(now, startedAt + AD_FINAL_POLL_MS))
          return
        }
      }
      // La siguiente, en su fase y al menos medio periodo después (la primera, al abrir, no va en fase).
      schedule(slot(Math.max(now, startedAt + POLL_MS / 2)))
    }
    const schedule = (at: number): void => {
      const timer = setTimeout(() => {
        this.timers.delete(timer)
        void tick()
      }, at - Date.now())
      this.timers.add(timer)
    }
    void tick(first)
  }

  // Los hosts de los fragmentos de Twitch tienen TTL 0 y su DNS tarda ~0,3 s, con cualquier resolvedor (4 nov, REN-3): es
  // casi todo lo que tarda el primer fragmento de un host nuevo (~350 ms, frente a ~45 con la conexión hecha). Con la
  // lista ya se sabe el host, así que se abre la conexión antes de que el reproductor la pida, por la misma red (en
  // Android, la de Media3). No hay nada que aprovechar de la respuesta: si falla, el fragmento hará lo de siempre.
  private warmHost(url: string | undefined): void {
    if (url === undefined || this.red === undefined) return
    let host: string
    try {
      host = new URL(url).host
    } catch {
      return
    }
    if (this.warmedHosts.has(host)) return
    this.warmedHosts.add(host)
    void this.red(url, {
      method: "HEAD",
      redirect: "error",
      signal: AbortSignal.timeout(5000),
    }).catch(() => undefined)
  }

  private warmConnection(segments: readonly MediaSegment[]): void {
    this.warmHost(segments.filter((segment) => !segment.prefetch && !segment.ad).at(-1)?.url)
  }

  // Una respuesta pedida antes de un reinicio de la línea de tiempo (o de un cambio de calidad) se descarta.
  receive(
    session: Session,
    text: string,
    generation = this.generation,
    variantGen = this.variantGen,
  ): void {
    if (generation !== this.generation || variantGen !== this.variantGen || this.stopped) return
    if (session.priority === 0 && session.lastSeq === null && this.primary)
      playlistDelayIncrease(this.primary, text)
    const parsed = parseMedia(text, true)
    const { adBreak, liveSequence } = parsed
    const segments =
      Date.now() < this.simulatedPauseUntil
        ? parsed.segments.map((segment) => ({ ...segment, ad: true, title: "pausa-simulada" }))
        : parsed.segments
    session.adBreak = Date.now() < this.simulatedPauseUntil ? null : adBreak
    session.adPolledAt = Date.now()
    // Lista parada (sin error): pasa al terminar o reiniciarse la emisión. Se reabre la sesión.
    const lastSeq = segments.at(-1)?.seq ?? null
    if (lastSeq !== session.lastSeq) Object.assign(session, { changedAt: Date.now(), lastSeq })
    if (Date.now() - session.changedAt > STALL_MS) {
      this.log({ ev: "lista-parada", type: session.type })
      session.state = "error"
      session.lastSeq = null
      return
    }
    this.ingest(session, segments, liveSequence)
    // Si ya se precargó el primer fragmento (GET), warmConnection no duplica el HEAD sobre el mismo host.
    this.warmConnection(parsed.segments)
  }

  // Emisión nueva: su numeración común empieza de cero. Se descarta lo situado, se empieza de nuevo con
  // discontinuidad, se reabren las demás sesiones y se busca el VOD de la emisión nueva.
  private resetTimeline(reason: string, keep: Session | null): void {
    this.generation++
    this.log({ ev: "nueva-emision", motivo: reason })
    for (const s of this.sessions) {
      Object.assign(s, { lastSeq: null, live: new Map(), liveEdge: null, offset: null })
      if (s !== keep) Object.assign(s, { retryAt: 0, state: "error", url: null })
    }
    this.nextSeq = null
    this.seqAnchor = null
    this.lastPlaylistByQuality.clear()
    this.urls.clear()
    this.refPdt.clear()
    this.clock.clear()
    this.published.clear()
    this.skippedSeqs.clear()
    this.clockRef = null
    this.filling = null
    this.fillErrorAt = 0
    this.pendingDiscontinuity = true
    this.playing = null // la emisión nueva puede venir con otras calidades
    this.availableVariants = []
    this.prefetchedFirst = false
    this.preparedForClick = undefined
    if (!this.vodInjected) {
      this.vodSource = null
      this.vodPrefetch = null
      this.vodRetryAt = 0
      this.openVod()
    }
  }

  // Busca el VOD de la emisión actual; si falla, se reintenta como pronto en un minuto (lo pide advance).
  // Durante el precalentamiento al pasar el ratón solo se adelanta si la primaria ya devolvió anuncio.
  private openVod(allowPrewarm = false): void {
    if (!this.vodWanted || this.vodInjected || this.vodSource !== null || this.vodOpening) return
    if (Date.now() < this.vodRetryAt || this.stopped || (this.prewarming && !allowPrewarm)) return
    this.vodOpening = true
    const generation = this.generation
    const variantGen = this.variantGen
    const vod = new Vod(this.channel, this.want, this.red)
    vod
      .open(this.broadcastId)
      .then(
        () => {
          if (generation !== this.generation || variantGen !== this.variantGen || this.stopped)
            return
          this.vodSource = vod
          this.log({ ev: "vod", id: vod.id })
          // Si todavía no se ha publicado directo, encadenar ya la lista del VOD en paralelo
          // a los respaldos y calentar la conexión al CDN del VOD (sin descargar vídeo).
          if (this.out.length === 0) {
            const done = vod
              .refresh()
              .then(() => {
                if (
                  generation !== this.generation ||
                  variantGen !== this.variantGen ||
                  this.stopped
                )
                  return
                this.warmHost(vod.segments.at(-2)?.url ?? vod.segments.at(-1)?.url)
              })
              .catch(() => undefined)
            this.vodPrefetch = { at: Date.now(), done, source: vod }
          }
          if (!this.prewarming) this.advance() // por si esperaba al VOD para arrancar
        },
        (error: unknown) => {
          if (generation === this.generation && variantGen === this.variantGen) {
            this.vodRetryAt = Date.now() + 60_000
          }
          this.log({ error: String(error).slice(0, 160), ev: "vod-error" })
        },
      )
      .finally(() => {
        this.vodOpening = false
        if (generation !== this.generation || variantGen !== this.variantGen) this.openVod()
      })
  }

  // --- Numeración común ---------------------------------------------------------------------------------------
  // Cada anuncio desplaza MEDIA-SEQUENCE de forma distinta en cada sesión. Twitch da en LIVE-SEQUENCE el índice
  // común del primer fragmento en directo de la lista; con él se sitúa el tramo en directo que empieza ahí. La ruta
  // de cada fragmento normal se contrasta con la ya vista para ese índice.
  ingest(session: Session, segments: readonly MediaSegment[], given: number | null): void {
    const last = segments.at(-1)
    let liveSequence = given
    const anchor = segments.findIndex((s) => !s.prefetch && s.title === "live")
    const anchorSegment = segments[anchor]
    // Si otra sesión (o esta) ya vio el fragmento ancla, su índice es el de esa ruta, diga lo que diga LIVE-SEQUENCE.
    // Al entrar en un anuncio, una sesión que ya tuvo uno de entrada puede traer LIVE-SEQUENCE 0 (D34), y tras una
    // emisión nueva los índices son tan pequeños que ese 0 no queda lo bastante por detrás para descartarlo abajo.
    const byPath = anchorSegment === undefined ? null : this.offsetByPath(anchorSegment)
    if (anchorSegment !== undefined && byPath !== null) liveSequence = anchorSegment.seq - byPath
    if (liveSequence !== null && this.nextSeq !== null && liveSequence < this.nextSeq - 150) {
      // Al entrar en un anuncio, la lista de una sesión que ya tuvo uno de entrada puede traer LIVE-SEQUENCE 0 (29 oct,
      // opoartstudy). No es una emisión nueva: reiniciar la línea de tiempo saltaba miles de índices y el vídeo daba un
      // salto de 30-40 s. Esa lista no sirve para numerar; su tramo en directo sigue la numeración de antes.
      if (last?.ad === true) liveSequence = null
      else this.resetTimeline(`LIVE-SEQUENCE ${liveSequence}`, session)
    }
    const wasAd = session.state === "anuncio"
    session.state = last?.ad === true ? "anuncio" : "directo"
    if (session.state === "anuncio" && !wasAd) {
      session.adSince = Date.now()
      this.log({
        ev: "anuncio",
        ...(session.adBreak?.rollType ? { roll: session.adBreak.rollType } : {}),
        ...(session.adBreak?.remainingS != null
          ? { restanteS: Math.round(session.adBreak.remainingS) }
          : {}),
        type: session.type,
      })
      if (this.staggerBackups) this.launchBackups(false)
      if (this.clockRef === session.type) this.moveClockRef()
    } else if (wasAd && session.state === "directo") {
      session.adSince = null
      session.adBreak = null
      this.log({ ev: "fin-anuncio", type: session.type })
    }
    if (anchorSegment !== undefined && liveSequence !== null) {
      const offset = anchorSegment.seq - liveSequence
      if (session.offset !== null && offset !== session.offset) {
        this.log({
          ahora: offset,
          antes: session.offset,
          ev: "nueva-numeracion",
          type: session.type,
        })
        this.clock.delete(session.type) // el anuncio también le movió el reloj
      }
      session.offset = offset
    }
    // Los prefetch solo valen mientras la lista actual los siga dando por directo.
    const stale = [...session.live].filter(([, entry]) => entry.prefetch).map(([index]) => index)
    for (const index of stale) session.live.delete(index)
    const rejected = new Set<number>()
    const offset = session.offset
    if (offset !== null && anchor >= 0) {
      // Tras un anuncio en medio de la lista, el tramo de después lleva otra numeración (su LIVE-SEQUENCE no llega:
      // parseMedia da la del primero). Se sitúa por la ruta de su primer fragmento, si otra sesión ya lo vio; si no,
      // espera, como antes, a que el tramo de antes salga de la lista.
      let tramo: number | null = offset
      for (const segment of segments.slice(anchor)) {
        if (segment.prefetch && segment.ad) break
        if (!segment.prefetch && segment.title !== "live") {
          tramo = null
          continue
        }
        tramo ??= this.offsetByPath(segment)
        if (tramo === null) break
        const index = segment.seq - tramo
        session.liveEdge = Math.max(session.liveEdge ?? index, index)
        if (segment.ad) continue
        if (!segment.prefetch && !this.acceptsSegment(session, segment, index)) {
          session.live.delete(index)
          rejected.add(index)
          continue
        }
        session.live.set(index, { ...segment, index })
        if (this.skippedSeqs.delete(index))
          this.log({ ev: "tardio", seq: index, type: session.type })
      }
    }
    for (const index of stale) {
      if (session.live.has(index) || rejected.has(index)) continue
      this.log({
        ev: "reclasificado",
        publicado: this.published.get(index) === session.type,
        seq: index,
        type: session.type,
      })
    }
    const edge = session.liveEdge ?? Number.NEGATIVE_INFINITY
    for (const index of session.live.keys()) if (index < edge - 60) session.live.delete(index)
    for (const index of this.skippedSeqs) if (index < edge - 60) this.skippedSeqs.delete(index)
    for (const index of this.urls.keys()) if (index < edge - 200) this.urls.delete(index)
    for (const index of this.refPdt.keys()) if (index < edge - 200) this.refPdt.delete(index)
    for (const index of this.published.keys())
      if (index < (this.nextSeq ?? 0) - 200) this.published.delete(index)
    this.advance()
  }

  private offsetByPath(segment: MediaSegment): number | null {
    const path = new URL(segment.url).pathname
    for (const [index, known] of this.urls) if (known.path === path) return segment.seq - index
    return null
  }

  // Contraste por ruta (sin host ni consulta) y medida del reloj de la sesión contra la de referencia.
  private acceptsSegment(session: Session, segment: MediaSegment, index: number): boolean {
    const { pathname } = new URL(segment.url)
    const known = this.urls.get(index)
    if (known !== undefined && known.path !== pathname) {
      this.log({ ev: "url-distinta", index, otra: known.type, type: session.type })
      return false
    }
    if (known === undefined) this.urls.set(index, { path: pathname, type: session.type })
    const pdt = segment.pdt === null ? null : Date.parse(segment.pdt)
    if (pdt !== null) {
      this.clockRef ??= session.type
      const ref = this.refPdt.get(index)
      const before = session.live.get(index - 1)
      const jumped =
        before?.pdt != null &&
        !before.prefetch &&
        Math.abs(pdt - Date.parse(before.pdt) - before.duration * 1000) > 100
      // Si salta el reloj de la referencia (respecto de su fragmento anterior o, tras un hueco, del de otra sesión),
      // arrastraría la hora común: pasa a serlo otra.
      const moved = before === undefined ? this.otherPdtAfter(session, index - 1) : null
      if (
        session.type === this.clockRef &&
        ref === undefined &&
        (jumped || (moved != null && Math.abs(pdt - moved) > 100))
      )
        this.moveClockRef(true)
      if (session.type === this.clockRef) {
        this.refPdt.set(index, pdt)
        this.clock.set(session.type, 0)
      } else if (ref !== undefined) this.clock.set(session.type, pdt - ref)
      else if (
        jumped ||
        (moved != null && Math.abs(pdt - (this.clock.get(session.type) ?? 0) - moved) > 100)
      )
        // Su hora salta respecto del fragmento anterior, o tras un hueco no casa con la de otra sesión (un anuncio le
        // movió el reloj): lo medido ya no vale hasta que la de referencia llegue a este índice.
        this.clock.delete(session.type)
    }
    return true
  }

  // La de referencia entra en un anuncio con un reloj que no tiene ninguna otra en directo (a 0,25 s o más), o su reloj
  // acaba de moverse (force): pasa a serlo la otra en directo con el reloj más cercano, y la hora común, la suya.
  private moveClockRef(force = false): void {
    const live = this.sessions.flatMap((s) => {
      const shift = this.clock.get(s.type)
      return s.state === "directo" && s.type !== this.clockRef && shift !== undefined
        ? [{ s, shift }]
        : []
    })
    if (!force && live.some((x) => Math.abs(x.shift) < 250)) return
    const group = (x: { shift: number }): number =>
      live.filter((y) => Math.abs(y.shift - x.shift) < 250).length
    const next = live.sort(
      (a, b) => group(b) - group(a) || Math.abs(a.shift) - Math.abs(b.shift),
    )[0]
    if (next === undefined) return
    this.clockRef = next.s.type
    for (const [type, value] of this.clock) this.clock.set(type, value - next.shift)
    for (const [index, value] of this.refPdt) this.refPdt.set(index, value + next.shift)
  }

  // Publica en orden. Un índice sin directo en ninguna sesión se salta con discontinuidad, salvo en una pausa
  // global, que se rellena con el VOD.
  private advance(): void {
    const active = this.sessions.filter((s) => s.url !== null && s.state !== "error")
    // Durante un relleno manda el relleno; también el de arranque, que fija el primer índice al volver.
    if (this.filling !== null) return
    if (this.nextSeq === null) {
      const entries = active.flatMap((s) => [...s.live.values()])
      if (entries.length === 0) {
        // Si solo llegan anuncios de entrada, preparar la maestra del VOD mientras abren
        // las demás sesiones. Para empezar a reproducirlo hay que esperar a todas:
        // cualquiera de ellas aún podría traer el directo.
        if (
          this.out.length === 0 &&
          active.length > 0 &&
          active.every((s) => s.state === "anuncio")
        ) {
          if (this.prewarming) this.openVod(true)
          else if (this.sessions.some((s) => s.state === "abriendo")) this.openVod()
          else if (this.canFill()) void this.fill()
          else this.maybeRotateLongAd(active)
        }
        return
      }
      const indices = entries.map((e) => e.index)
      // Al abrir en Android, el primer punto de un relevo puede quedar bastante atrás tras una
      // parada. Publicamos las referencias de toda la ventana disponible. EXT-X-START sigue
      // indicando el fotograma de arranque y no se descargan los fragmentos anteriores.
      const durations = entries.map((e) => e.duration).sort((a, b) => a - b)
      const typical = durations[Math.floor(durations.length / 2)] ?? 2
      const back = this.startBackSeconds === null ? 3 : Math.ceil(this.startBackSeconds / typical)
      // Al cambiar de calidad (seqAnchor), emitimos toda la ventana disponible desde el primer seq con n >= 0 para que
      // la numeración MEDIA-SEQUENCE de cada seq coincida exactamente con la calidad anterior y no salte fuera de ventana.
      this.nextSeq =
        this.seqAnchor !== null
          ? Math.max(
              Math.min(...indices),
              this.seqAnchor.seq - Math.max(0, this.seqAnchor.n - this.minNextN),
            )
          : this.startAtKeyframe
            ? Math.min(...indices)
            : Math.max(Math.min(...indices), Math.max(...indices) - back)
    }
    for (;;) {
      const seq: number = this.nextSeq
      // Mejor la versión normal que el prefetch de otra sesión: su duración es la real, no la supuesta.
      const candidates = active.map((s) => ({ s, segment: s.live.get(seq) }))
      const found =
        candidates.find((x) => x.segment?.prefetch === false) ??
        candidates.find((x) => x.segment !== undefined)
      // Hueco: todas tienen directo situado más allá (una sesión en anuncio no cuenta), o alguna lo tiene 3 o más
      // fragmentos por delante (para no esperar a una sesión atrasada).
      const liveAhead = Math.max(-1, ...active.flatMap((s) => [...s.live.keys()]))
      const allBehind = active.every((s) => s.liveEdge !== null && s.liveEdge > seq)
      const lost = active.length > 0 && (allBehind || liveAhead >= seq + 3)
      const globalPause =
        active.length > 0 && active.every((s) => s.state === "anuncio") && this.out.length > 0
      if (found?.segment !== undefined) this.emit(found.segment, found.s.type)
      else if (globalPause && this.canFill()) {
        void this.fill()
        return
      } else if (lost) {
        this.skippedSeqs.add(seq)
        this.pendingDiscontinuity = true
        this.log({ ev: "hueco", motivo: allBehind ? "todas-atras" : "directo-por-delante", seq })
      } else break
      this.nextSeq = seq + 1
    }
    if (this.out.length === 0) return
    if (!this.prewarming) {
      if (this.staggerBackups) this.launchBackups(true)
      if (this.deferVod) this.scheduleVod()
    }
    if (!this.prewarming || this.pressed) this.prefetchFirst()
  }

  private prefetchFirst(): void {
    if (this.prefetchedFirst || this.onPrefetchSegment === undefined) return
    this.prefetchedFirst = true
    // Solo el fragmento donde arrancará la reproducción. El primero de la lista puede quedar atrás
    // y su descarga competiría con la que va a usarse, especialmente en una red móvil.
    let margin = this.startMargin()
    let target: Published | undefined
    for (let i = this.out.length - 1; i >= 0; i--) {
      target = this.out[i]
      if (target === undefined) break
      margin -= target.duration
      if (margin <= 0.001) break
    }
    // Si Twitch aún lo está grabando, tanto Media3 como hls.js pueden leerlo mientras llega.
    if (target?.seq != null) {
      try {
        this.warmedHosts.add(new URL(target.url).host)
      } catch {
        // URL no estándar en pruebas.
      }
      const available = this.onPrefetchSegment(target.url, target.map)
      if (this.prewarming) this.preparedForClick = available ?? (() => true)
    }
  }

  private remainingAdSeconds(session: Session, now: number): number | null {
    if (session.state !== "anuncio" || session.adBreak?.remainingS == null) return null
    const elapsedS = Math.max(0, (now - session.adPolledAt) / 1000)
    return Math.max(0, session.adBreak.remainingS - elapsedS)
  }

  // En una pausa larga al abrir (MIDROLL de 60-180 s sin VOD), abrir una sesión nueva suele escapar
  // antes que esperar todo el bloque. Se rota un respaldo cada 10 s y siempre se conserva la sesión
  // a la que le quede menos anuncio.
  private maybeRotateLongAd(active: readonly Session[]): void {
    if (
      this.prewarming ||
      this.stopped ||
      this.vodOpening ||
      this.sessions.length < 2 ||
      active.length < 2 ||
      Date.now() < this.simulatedPauseUntil
    )
      return
    const now = Date.now()
    if (this.lastLongAdRotateAt === 0) this.lastLongAdRotateAt = now
    if (now - this.lastLongAdRotateAt < LONG_AD_ROTATE_MS) return
    const scored = active.map((s) => ({
      rem: this.remainingAdSeconds(s, now),
      session: s,
    }))
    const known = scored.filter((x): x is { rem: number; session: Session } => x.rem !== null)
    const longByMeta =
      known.length === scored.length && known.every((x) => x.rem > LONG_AD_REMAINING_S)
    const longByAge =
      known.length === 0 &&
      active.every((s) => s.adSince !== null && now - s.adSince >= LONG_AD_REMAINING_S * 1000)
    if (!longByMeta && !longByAge) return
    // Conservar siempre la sesión con menor tiempo restante (o la más antigua si no hay metadatos).
    const keeper = scored.slice().sort((a, b) => {
      const ra = a.rem ?? Number.POSITIVE_INFINITY
      const rb = b.rem ?? Number.POSITIVE_INFINITY
      if (ra !== rb) return ra - rb
      return (
        (a.session.adSince ?? Number.POSITIVE_INFINITY) -
          (b.session.adSince ?? Number.POSITIVE_INFINITY) || a.session.priority - b.session.priority
      )
    })[0]?.session
    const candidates = active.filter((s) => s !== keeper)
    if (candidates.length === 0) return
    const chosen = candidates[this.longAdRotateCursor % candidates.length]
    if (chosen === undefined) return
    this.longAdRotateCursor++
    this.lastLongAdRotateAt = now
    const rem = this.remainingAdSeconds(chosen, now)
    this.log({
      ev: "reabrir-pausa-larga",
      ...(rem === null ? {} : { restanteS: Math.round(rem) }),
      type: chosen.type,
    })
    Object.assign(chosen, {
      adBreak: null,
      adPolledAt: 0,
      adSince: null,
      backoff: 0,
      device: deviceId(),
      lastSeq: null,
      live: new Map(),
      liveEdge: null,
      offset: null,
      reopenNow: true,
      retryAt: 0,
      state: "error" as SessionState,
      url: null,
    })
  }

  private canFill(): boolean {
    if (this.vodSource === null) {
      this.openVod()
      return false
    }
    return Date.now() - this.fillErrorAt > 5000
  }

  private emit(segment: LiveEntry, source: string): void {
    const previous = this.out.at(-1)
    const discontinuity = this.pendingDiscontinuity
    // Hora en el reloj común; si aún no se conoce el de esta sesión, se deduce de otra que sí lo tenga, y si no, sigue
    // la del fragmento anterior.
    const shift = this.clock.get(source)
    let pdt = segment.pdt
    const guessed = segment.prefetch || shift === undefined ? this.derivedPdt(segment.index) : null
    if (guessed !== null) pdt = new Date(guessed).toISOString()
    else if (pdt !== null && shift !== undefined)
      pdt = new Date(Date.parse(pdt) - shift).toISOString()
    else if (previous?.pdt != null && !discontinuity) {
      pdt = new Date(Date.parse(previous.pdt) + previous.duration * 1000).toISOString()
    }
    // Si falló el relleno, no hay corte por PTS. La lista puede traer de golpe medio minuto
    // que ya hemos publicado. Descartar solo los trozos enteros cubiertos según la hora común.
    if (
      this.fillErrorAt !== 0 &&
      previous?.source === "vod" &&
      previous.pdt !== null &&
      pdt !== null
    ) {
      const covered = Date.parse(previous.pdt) + previous.duration * 1000
      const end = Date.parse(pdt) + segment.duration * 1000
      if (end <= covered + 100 && end > covered - WINDOW_SECONDS * 1000) return
    }
    const n =
      previous !== undefined
        ? previous.n + 1
        : this.seqAnchor !== null
          ? Math.max(this.minNextN, this.seqAnchor.n + (segment.index - this.seqAnchor.seq))
          : this.minNextN
    this.seqAnchor = null
    // Al volver a una calidad ya vista, el mismo trozo puede venir de otra sesión o pasar de
    // PREFETCH a definitivo con otra ruta. hls.js rechaza toda la lista si cambia la URI de un
    // número ya publicado. Se conserva solo si coinciden también la calidad y el índice del directo.
    const previousList =
      this.playing === null ? undefined : this.lastPlaylistByQuality.get(wantId(this.playing))
    const media =
      previousList?.segments.find((s) => s.n === n && s.seq === segment.index) ?? segment
    this.push({
      discontinuity,
      duration: segment.duration,
      from: null,
      map: media.map,
      n,
      pdt,
      seq: segment.index,
      source,
      url: media.url,
    })
    this.published.set(segment.index, source)
  }

  // Hora común del final de un índice según otra sesión que lo tenga como fragmento normal y con el reloj medido.
  private otherPdtAfter(session: Session, index: number): number | undefined {
    for (const other of this.sessions) {
      const entry = other.live.get(index)
      const shift = this.clock.get(other.type)
      if (other === session || entry?.pdt == null || entry.prefetch || shift === undefined) continue
      return Date.parse(entry.pdt) - shift + entry.duration * 1000
    }
    return undefined
  }

  // Hora común de un prefetch (o de un fragmento de una sesión sin reloj medido). parseMedia suma a todos los prefetch
  // la duración del último normal de su lista, que puede ser de 1 s: la hora saltaba hasta 2 s y volvía. Se cuenta
  // desde el último fragmento normal de cualquier sesión, con la duración típica para los que aún son prefetch.
  private derivedPdt(index: number): number | null {
    // Primero la de referencia: su hora es la común sin desfase medido que pueda haberse quedado viejo.
    const sessions = [...this.sessions].sort(
      (a, b) => Number(b.type === this.clockRef) - Number(a.type === this.clockRef),
    )
    for (let known = index - 1; known >= index - 40; known--) {
      for (const session of sessions) {
        const entry = session.live.get(known)
        const shift = this.clock.get(session.type)
        if (entry === undefined || entry.prefetch || entry.pdt === null || shift === undefined)
          continue
        // Si los dos últimos duran lo mismo, esa es la típica aunque no sea la de la ventana: el emisor se reconectó
        // con otra configuración (de 2 a 4 s). Uno suelto distinto no cambia nada.
        const before = session.live.get(known - 1)
        const typical =
          before?.prefetch === false && Math.abs(before.duration - entry.duration) < 0.01
            ? entry.duration
            : (this.liveSegmentDuration() ?? 2)
        const ahead = entry.duration + (index - known - 1) * typical
        return Date.parse(entry.pdt) - shift + ahead * 1000
      }
    }
    return null
  }

  private push(entry: Published): void {
    this.out.push(entry)
    this.pendingDiscontinuity = false
    // Se quita el más antiguo mientras el resto siga abarcando la ventana.
    let rest = this.out.reduce((total, each) => total + each.duration, 0)
    for (;;) {
      const first = this.out[0]
      if (first === undefined || rest - first.duration < WINDOW_SECONDS) break
      this.out.shift()
      if (first.discontinuity) this.discontinuities++
      rest -= first.duration
    }
    this.notify()
  }

  private notify(): void {
    for (const waiter of [...this.waiters]) waiter()
  }

  // --- Relleno con el VOD -------------------------------------------------------------------------------------
  // Desde el tiempo final del último fragmento publicado, publica los trozos del VOD que lo continúan y vuelve al
  // directo en el fragmento cuyo tiempo llega al final de lo publicado. Tras cada espera se comprueba que el relleno
  // sigue vigente: un reinicio de la emisión o el final del relleno lo anulan.
  private async fill(): Promise<void> {
    const last = this.out.at(-1)
    const generation = this.generation
    const fill: Fill = {
      alive: () => this.filling === fill && this.generation === generation && !this.stopped,
      anchor: { pdtMs: Date.parse(last?.pdt ?? ""), time: 0 },
      cursor: 0,
      lastVodAt: Date.now(),
      aheadSince: null,
      probed: null,
      published: 0,
      vodOffset: null,
      origin: null,
    }
    this.filling = fill
    this.fillErrorAt = 0
    this.log({ ev: last === undefined ? "arranque-vod" : "relleno-inicio", seq: this.nextSeq })
    try {
      if (last === undefined) await this.startFromVod(fill)
      else {
        // Si lo último publicado era un trozo del VOD recortado, empieza en el recorte.
        const time = last.from ?? (await this.probe(last.url, last.map))
        if (!fill.alive()) return
        fill.anchor = { pdtMs: Date.parse(last.pdt ?? ""), time }
        // Si se publicó como prefetch, su duración era supuesta: la real, si ya la da alguna sesión. Con la supuesta, el
        // VOD empezaba unas décimas antes o después del final de lo publicado, sin discontinuidad.
        const seq = last.seq
        const real = this.sessions
          .map((s) => (seq === null ? undefined : s.live.get(seq)))
          .find((entry) => entry !== undefined && !entry.prefetch)
        fill.cursor = time + (real?.duration ?? last.duration)
      }
      // Al arrancar desde el VOD, startFromVod ya acaba de pedir la lista. En las siguientes
      // vueltas sí hay que actualizarla, incluso si aún no había margen para empezar.
      let refresh = last !== undefined
      let retried = false
      while (fill.alive()) {
        try {
          if (await this.tryReturn(fill)) return
          if (!fill.alive()) return
          await this.fillFromVod(fill, refresh)
        } catch (error) {
          // Si ya se ha publicado VOD, volver sin su cursor puede repetir lo que acaba de sonar.
          // Conservarlo un sondeo más si el VOD todavía avanzaba hace poco.
          if (retried || fill.published === 0 || Date.now() - fill.lastVodAt >= VOD_RETURN_WAIT_MS)
            throw error
          if (!fill.alive()) return
          retried = true
          this.log({ ev: "relleno-reintento" })
        }
        refresh = true
        if (fill.alive()) await sleep(this.fillPollMs)
      }
    } catch (error) {
      if (!fill.alive()) return
      this.log({ error: String(error).slice(0, 160), ev: "relleno-error" })
      this.filling = null
      this.fillErrorAt = Date.now()
      if (this.out.length > 0) this.pendingDiscontinuity = true
      this.advance()
    }
  }

  // Arranque desde el VOD: dos trozos antes de su final (~20 s), lo que ya cubre la holgura del primer relleno. Sin
  // fragmento en directo que seguir, la hora (PDT) de los trozos sale de la del VOD (vodHour): Media3 la necesita en la
  // primera lista, y la latencia y el chat salen bien desde el principio. Si no se sabe, van sin ella y hls.js la
  // deduce hacia atrás desde el primer fragmento en directo.
  private async startFromVod(fill: Fill): Promise<void> {
    const source = this.vodSource
    if (source === null) throw new Error("sin VOD")
    const prefetch = this.vodPrefetch
    this.vodPrefetch = null
    let fresh = false
    if (prefetch !== null && prefetch.source === source && Date.now() - prefetch.at < 10_000) {
      await prefetch.done
      if (!fill.alive()) return
      fresh = source.segments.length > 0
    }
    if (!fresh) await source.refresh()
    const start = source.segments.at(-2)
    if (!fill.alive()) return
    if (start === undefined) throw new Error("el VOD aún es demasiado corto")
    // Hasta que se pueda volver al directo basta con el reloj de la lista. Así no se pide
    // la cabecera del mismo trozo que el reproductor va a empezar a descargar ahora.
    fill.origin = start
    fill.cursor = start.elapsed
    fill.vodOffset = 0
    fill.anchor = { pdtMs: vodHour(source, start) ?? Number.NaN, time: start.elapsed }
  }

  // El cursor puede haber avanzado varios trozos. Trasladar tanto el cursor como su referencia
  // conserva la hora de lo ya publicado, aunque el PTS no empiece en cero.
  private async alignVod(fill: Fill): Promise<void> {
    const start = fill.origin
    if (start === null) return
    const time = await this.probe(start.url, start.map)
    // La otra lectura en paralelo puede haber fallado y estar ya reintentándose.
    if (!fill.alive() || fill.origin !== start) return
    fill.vodOffset = time - start.elapsed
    fill.cursor += fill.vodOffset
    fill.anchor = { pdtMs: fill.anchor.pdtMs, time }
    fill.origin = null
  }

  private async fillFromVod(fill: Fill, refresh: boolean): Promise<void> {
    const source = this.vodSource
    if (source === null) return
    if (refresh) await source.refresh()
    if (!fill.alive()) return
    const segments = source.segments
    const ref = segments.at(-1)
    if (ref === undefined) return
    if (fill.vodOffset === null) {
      const time = await this.probe(ref.url, ref.map)
      if (!fill.alive()) return
      fill.vodOffset = unwrap(time, fill.cursor) - ref.elapsed
    }
    for (;;) {
      const offset = fill.vodOffset
      const at = segments.findIndex((s) => s.elapsed + offset + s.duration > fill.cursor + 0.05)
      let segment: VodSegment | undefined = segments[at]
      if (segment === undefined) return // el VOD aún no llega al cursor
      // Una sola parada: en el primer relleno de la visita, el primer trozo no se suelta hasta que el VOD cubre, por
      // delante del cursor, un trozo entero más la holgura (fillSlack). El VOD llega en trozos de ~10 s y solo cuando
      // están completos; sin esa holgura el reproductor iría pegado a su borde y se pararía varias veces. En los
      // rellenos siguientes de la visita no hace falta: el reproductor conserva el margen del primero (modo
      // adaptativo).
      const availableEnd = ref.elapsed + offset + ref.duration
      const slack = (): boolean =>
        this.fillSlack === null ||
        fill.published > 0 ||
        this.visitFills > 0 ||
        availableEnd - fill.cursor >= (segment?.duration ?? 10) + this.fillSlack
      if (!slack()) return
      const start = segment.elapsed + offset
      const end = start + segment.duration
      // El cursor cae dentro: se recorta en el corte comprobado (normalmente, el cursor).
      if (this.vodTrimmer != null && start < fill.cursor - 0.05 && end - fill.cursor > 0.5) {
        if (fill.origin !== null) {
          await this.alignVod(fill)
          if (!fill.alive()) return
          continue // recalcular los bordes antes de recortar por PTS
        }
        const { map, url } = segment
        const trimmer = this.vodTrimmer
        const trim = (from: number): Promise<number | null> =>
          trimmer(url, from, map).catch(() => null)
        // Sin fotograma clave en el cursor (el fragmento que empieza ahí no lo vio ninguna sesión y su borde no cae
        // donde se suponía), se prueba en el siguiente borde de fragmento: el trozo son fragmentos del directo
        // seguidos desde su principio, de la duración típica. Se pierde menos que saltando al trozo siguiente.
        const typical = this.liveSegmentDuration() ?? 2
        const cut =
          (await trim(fill.cursor)) ??
          (await trim(start + Math.ceil((fill.cursor - start) / typical) * typical))
        if (!fill.alive()) return
        if (cut !== null && Number.isFinite(cut) && cut > fill.cursor - 0.1 && cut < end - 0.5) {
          if (Math.abs(cut - fill.cursor) > 0.1) this.pendingDiscontinuity = true
          this.emitVod({ ...segment, duration: end - cut }, cut, fill, cut - fill.cursor, cut)
          fill.cursor = end
          if ((await this.tryReturn(fill)) || !fill.alive()) return
          continue
        }
        this.log({ desde: fill.cursor, ev: "recorte-fallido" })
      }
      // Si no, se salta al siguiente: repetir lo que ya se vio se nota más que perder un trozo.
      if (start < fill.cursor - 0.05) {
        segment = segments[at + 1]
        if (segment === undefined || !slack()) return // esperar al siguiente
      }
      const segmentStart = segment.elapsed + offset
      const jump = segmentStart - fill.cursor
      if (Math.abs(jump) > 0.1) this.pendingDiscontinuity = true
      this.emitVod(segment, segmentStart, fill, jump, null)
      fill.cursor = segmentStart + segment.duration
      if ((await this.tryReturn(fill)) || !fill.alive()) return
    }
  }

  // ¿Hay ya directo en el punto del cursor? Se lee el tiempo del primer índice en directo pendiente y se avanza
  // con las duraciones. Si el directo reaparece por delante, se espera al siguiente trozo del VOD (los bordes casan)
  // y solo se salta si el VOD no avanza en 25 s.
  private async tryReturn(fill: Fill): Promise<boolean> {
    if (!fill.alive()) return true
    const active = this.sessions.filter((s) => s.url !== null && s.state !== "error")
    const entry = (index: number): LiveEntry | undefined =>
      active.map((s) => s.live.get(index)).find((e) => e !== undefined)
    const pending = active
      .flatMap((s) => [...s.live.keys()])
      .filter((i) => i >= (this.nextSeq ?? 0))
    if (pending.length === 0) return false
    const first = Math.min(...pending)
    const firstEntry = entry(first)
    if (firstEntry === undefined) return false
    if (fill.probed?.index !== first) {
      const [time] = await Promise.all([
        this.probe(firstEntry.url, firstEntry.map),
        this.alignVod(fill),
      ])
      if (!fill.alive()) return true
      fill.probed = { index: first, time: unwrap(time, fill.cursor) }
    }
    let time = fill.probed.time
    for (let index = first; ; index++) {
      const current = entry(index)
      if (current === undefined) return false
      if (time >= fill.cursor - 0.1) {
        const gap = time - fill.cursor
        if (gap > 0.1) fill.aheadSince ??= Date.now()
        const waitVod =
          Date.now() - fill.lastVodAt < VOD_RETURN_WAIT_MS &&
          Date.now() - (fill.aheadSince ?? Date.now()) < this.returnAheadMaxMs
        if (gap > 0.1 && waitVod) return false
        const previous = this.out.at(-1)
        if (previous !== undefined && (Math.abs(gap) > 0.1 || current.map !== previous.map))
          this.pendingDiscontinuity = true
        this.log({
          ev: "relleno-fin",
          fragmentosVod: fill.published,
          saltoS: +gap.toFixed(2),
          seq: index,
        })
        // Solo cuenta como relleno si llegó a publicar VOD (el reproductor no ha visto ninguno si no).
        if (fill.published > 0) {
          this.vodFills++
          this.visitFills++
        }
        this.filling = null
        this.nextSeq = index
        this.advance()
        return true
      }
      time += current.duration
    }
  }

  private emitVod(
    segment: VodSegment,
    start: number,
    fill: Fill,
    jump: number,
    from: number | null,
  ): void {
    const previous = this.out.at(-1)
    if (segment.map !== (previous?.map ?? null)) this.pendingDiscontinuity = true
    // La hora se deriva del tiempo de contenido a partir del último fragmento en directo publicado.
    const pdt = Number.isFinite(fill.anchor.pdtMs)
      ? new Date(fill.anchor.pdtMs + (start - fill.anchor.time) * 1000).toISOString()
      : null
    const n = previous === undefined ? this.minNextN : previous.n + 1
    this.minNextN = Math.max(this.minNextN, n + 1)
    this.push({
      discontinuity: this.pendingDiscontinuity,
      duration: segment.duration,
      from,
      map: segment.map,
      n,
      pdt,
      seq: null,
      source: "vod",
      url: segment.url,
    })
    fill.published++
    fill.lastVodAt = Date.now()
    for (const url of [segment.url, segment.map]) if (url !== null) this.vodUrls.add(url)
    if (this.vodUrls.size > 500) {
      const oldest = this.vodUrls.values().next().value
      if (oldest !== undefined) this.vodUrls.delete(oldest)
    }
    this.log({ ev: "pub-vod", recorte: from !== null, saltoS: +jump.toFixed(2) })
  }

  // Solo para pruebas: lo publicado.
  get publishedForTests(): readonly Published[] {
    return this.out
  }

  get sessionsForTests(): readonly Session[] {
    return this.sessions
  }
}
