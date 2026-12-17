// Red con Twitch para el reproductor propio: token de reproducción como invitado, lista maestra, VOD en curso y
// lectura del tiempo del contenido de un fragmento. API privada del reproductor web (sin Client-Integrity). Cada
// petición sale por el fetch que se le dé (en Android, la red nativa); si no, por el global.
import { globalFetch } from "./comun"
import {
  type Bytes,
  firstVideoPts,
  fmp4FirstVideoTime,
  fmp4VideoTrack,
  type VideoTrack,
} from "./media-time"
import {
  attrs,
  broadcastIdOf,
  matchVariant,
  parseVariants,
  pickVariant,
  type Variant,
  type Want,
} from "./playlist"

const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko"
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"
const TOKEN_QUERY = `query($login: String!, $playerType: String!, $platform: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) { value signature }
}`
const VOD_ID_QUERY = `query($login: String!) { user(login: $login) { stream { archiveVideo { id recordedAt } } } }`
const VOD_TOKEN_QUERY = `query($id: ID!) {
  videoPlaybackAccessToken(id: $id, params: {platform: "web", playerBackend: "mediaplayer", playerType: "site"}) { value signature }
}`

// Por dónde salen las peticiones a Twitch. Por defecto, el fetch global en el momento de pedir (globalFetch).
export type Fetch = typeof fetch

export const deviceId = (): string =>
  Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")

// Error HTTP con su código: 404 en usher significa que el canal no emite.
export class HttpError extends Error {
  constructor(readonly status: number) {
    // La URL puede llevar credenciales, incluso en la ruta.
    super(`HTTP ${status}`)
  }
}

// Twitch dice que el canal no se puede ver ahora: no existe, o usher lo rechaza (404 sin emisión, 403 solo para
// suscriptores). Un fallo de la red o de Twitch (5xx, 429, gql sin datos) no dice nada del canal: se reintenta.
export class NotLiveError extends Error {}

export const getText = async (
  url: string,
  init: RequestInit = {},
  red: Fetch = globalFetch,
): Promise<string> => {
  const response = await red(url, {
    ...init,
    headers: { "User-Agent": USER_AGENT, ...init.headers },
    redirect: "error",
    signal: AbortSignal.timeout(8000),
  })
  if (!response.ok) throw new HttpError(response.status)
  return response.text()
}

const readBytes = async (url: string, red: Fetch, limit?: number): Promise<Bytes> => {
  const response = await red(url, {
    headers: {
      "User-Agent": USER_AGENT,
      ...(limit === undefined ? {} : { Range: `bytes=0-${limit - 1}` }),
    },
    redirect: "error",
    signal: AbortSignal.timeout(20_000),
  })
  if (!response.ok) throw new HttpError(response.status)
  return new Uint8Array(await response.arrayBuffer())
}

export const getBytes = (url: string, range = false, red: Fetch = globalFetch): Promise<Bytes> =>
  readBytes(url, red, range ? 256 * 1024 : undefined)

export type TokenData = { readonly signature: string; readonly value: string }

// Una consulta de invitado, una persistida (`extensions`) o un lote de consultas en un solo POST.
type GqlQuery = Readonly<Record<string, unknown>>
export const gqlRequest = async (
  body: GqlQuery | readonly GqlQuery[],
  device: string,
  red: Fetch = globalFetch,
): Promise<unknown> => {
  const text = await getText(
    "https://gql.twitch.tv/gql",
    {
      body: JSON.stringify(body),
      headers: { "Client-ID": CLIENT_ID, "Content-Type": "text/plain", "X-Device-Id": device },
      method: "POST",
    },
    red,
  )
  try {
    return JSON.parse(text)
  } catch {
    // El error de JSON.parse puede incluir parte de la respuesta, también si contiene un token.
    throw new Error("respuesta de gql ilegible")
  }
}

const gql = (
  query: string,
  variables: Record<string, string>,
  device: string,
  red: Fetch,
): Promise<unknown> => gqlRequest({ query, variables }, device, red)

export const pick = (value: unknown, ...path: string[]): unknown =>
  path.reduce<unknown>(
    (node, key) =>
      typeof node === "object" && node !== null
        ? (node as Record<string, unknown>)[key]
        : undefined,
    value,
  )

export const tokenOf = (value: unknown): TokenData | null => {
  const signature = pick(value, "signature")
  const tokenValue = pick(value, "value")
  return typeof signature === "string" && typeof tokenValue === "string"
    ? { signature, value: tokenValue }
    : null
}

// El token de invitado de un VOD, para pedir su lista a usher; null si Twitch no lo da. Lo piden el relleno del empalme
// (Vod) y los VOD que se ven (vods.ts).
export const vodToken = async (
  id: string,
  device: string,
  red: Fetch = globalFetch,
): Promise<TokenData | null> =>
  tokenOf(pick(await gql(VOD_TOKEN_QUERY, { id }, device, red), "data", "videoPlaybackAccessToken"))

// Como vodToken, pero Twitch responde a todas las consultas en orden en el mismo POST.
export const vodTokens = async (
  ids: readonly string[],
  red: Fetch,
): Promise<(TokenData | null)[]> => {
  const queries = ids.map((id) => ({ query: VOD_TOKEN_QUERY, variables: { id } }))
  const results = await gqlRequest(queries, deviceId(), red)
  if (!Array.isArray(results) || results.length !== ids.length) return []
  return results.map((item) => {
    const token = tokenOf(pick(item, "data", "videoPlaybackAccessToken"))
    return token?.signature && token.value ? token : null
  })
}

// La lista maestra de un VOD en usher, con su token de invitado: usher no les inserta anuncios.
export const vodMasterOf = (id: string, token: TokenData): string => {
  const params = new URLSearchParams({
    allow_source: "true",
    p: String(Math.floor(Math.random() * 1e7)),
    platform: "web",
    player_backend: "mediaplayer",
    playlist_include_framerate: "true",
    sig: token.signature,
    supported_codecs: "h264",
    token: token.value,
  })
  return `https://usher.ttvnw.net/vod/${id}.m3u8?${params}`
}

export type OpenedVariant = Variant & {
  readonly audio?: Variant
  readonly broadcastId: string | null
  readonly expires: number
  readonly variants: readonly Variant[]
}

// Tipo de sesión «tipo» o «tipo@plataforma» (por ejemplo, mobile_feed@android); sin plataforma, la web.
export const sessionKind = (
  source: string,
): { readonly platform: string; readonly playerType: string } => {
  const [playerType = source, platform = "web"] = source.split("@")
  return { platform, playerType }
}

// El token y la lista preparada son de un mismo canal y tipo de sesión, por red.
// Las peticiones en curso van aparte para que el límite de la caché no las expulse.
type StreamToken = TokenData & { readonly expires: number }
type TokenBatch = { readonly done: Promise<void>; readonly waitUntil: number }
type Preparation = { readonly until: number; source?: OpenedVariant }
type CachedToken = {
  readonly expiresAt: number
  readonly token: StreamToken
  prepared?: Preparation
}
type TokenCache = {
  readonly ready: Map<string, CachedToken>
  readonly batches: Map<string, TokenBatch>
  readonly requests: Map<string, Promise<StreamToken>>
}
const TOKEN_MARGIN_MS = 60_000
const TOKEN_MAX_TTL_MS = 15 * 60_000
const MAX_PREFETCH_BATCH = 6
export const PRIMARY_SOURCE = "mobile_feed@android"
const PREPARED_MS = 5 * 60_000
// Una ida y vuelta normal de GQL (~190 ms) desde que salió el lote. Un clic tardío no vuelve a esperar.
const BATCH_WAIT_MS = 250
const tokenCaches = new WeakMap<Fetch, TokenCache>()

const cacheFor = (red: Fetch): TokenCache => {
  let cache = tokenCaches.get(red)
  if (cache === undefined) {
    cache = { ready: new Map(), batches: new Map(), requests: new Map() }
    tokenCaches.set(red, cache)
  }
  return cache
}

const tokenKey = (channel: string, source: string): string => `${channel.toLowerCase()}:${source}`

const streamTokenOf = (data: unknown): StreamToken | null => {
  const token = tokenOf(data)
  if (token === null || token.signature === "") return null
  try {
    const expires = Number(pick(JSON.parse(token.value) as unknown, "expires") ?? 0)
    return { ...token, expires }
  } catch {
    return null
  }
}

const readCachedToken = (cache: TokenCache, key: string): CachedToken | null => {
  const entry = cache.ready.get(key)
  if (entry === undefined) return null
  if (Date.now() < entry.expiresAt) return entry
  cache.ready.delete(key)
  return null
}

const storeCachedToken = (cache: TokenCache, key: string, token: StreamToken): void => {
  const now = Date.now()
  const expiresAt = Math.min(token.expires * 1000 - TOKEN_MARGIN_MS, now + TOKEN_MAX_TTL_MS)
  if (!Number.isFinite(token.expires) || expiresAt <= now) return
  cache.ready.set(key, { expiresAt, token })
  if (cache.ready.size > 40) {
    const oldest = cache.ready.keys().next().value
    if (oldest !== undefined) cache.ready.delete(oldest)
  }
}

export const prefetchTokens = async (
  channels: readonly string[],
  red: Fetch = globalFetch,
  source = PRIMARY_SOURCE,
): Promise<void> => {
  const cache = cacheFor(red)
  const pending = new Map<string, string>()
  for (const raw of channels) {
    const login = raw.toLowerCase()
    const key = tokenKey(login, source)
    if (cache.batches.has(key) || cache.requests.has(key) || readCachedToken(cache, key)) continue
    pending.set(key, login)
    if (pending.size >= MAX_PREFETCH_BATCH) break
  }
  if (pending.size === 0) return
  const { platform, playerType } = sessionKind(source)
  const queries = Array.from(pending.values(), (login) => ({
    query: TOKEN_QUERY,
    variables: { login, platform, playerType },
  }))
  const keys = Array.from(pending.keys())
  const batch: TokenBatch = {
    waitUntil: performance.now() + BATCH_WAIT_MS,
    done: gqlRequest(queries, deviceId(), red)
      .catch(() => null) // Es especulativo. Si falla, la apertura pide el token normal.
      .then((results) => {
        for (const [index, key] of keys.entries()) {
          // Si el clic ya lanzó su propia petición, este lote perdió ese canal, aunque llegue primero.
          if (cache.batches.get(key) !== batch) continue
          cache.batches.delete(key)
          if (!Array.isArray(results)) continue
          const token = streamTokenOf(pick(results[index], "data", "streamPlaybackAccessToken"))
          if (token !== null) storeCachedToken(cache, key, token)
        }
      }),
  }
  for (const key of keys) cache.batches.set(key, batch)
  return batch.done
}

const waitForBatch = async (batch: TokenBatch): Promise<void> => {
  const remaining = batch.waitUntil - performance.now()
  if (remaining <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await Promise.race([
      batch.done,
      new Promise<void>((done) => (timer = setTimeout(done, remaining))),
    ])
  } finally {
    clearTimeout(timer)
  }
}

const fetchStreamToken = async (
  channel: string,
  platform: string,
  playerType: string,
  device: string,
  red: Fetch,
): Promise<StreamToken> => {
  const result = await gql(TOKEN_QUERY, { login: channel, platform, playerType }, device, red)
  const data = pick(result, "data", "streamPlaybackAccessToken")
  // Un canal que no existe da null sin más (comprobado el 5 nov). Con errors, es Twitch quien ha fallado y no dice nada del canal.
  if (data === null && pick(result, "errors") !== undefined) throw new Error("gql con errores")
  if (data === null) throw new NotLiveError("el canal no existe")
  const token = streamTokenOf(data)
  if (token === null) throw new Error("sin token de reproducción")
  return token
}

const fetchMasterWithToken = async (
  channel: string,
  platform: string,
  token: TokenData,
  red: Fetch,
): Promise<string> => {
  const params = new URLSearchParams({
    allow_audio_only: "true",
    allow_source: "true",
    fast_bread: "true",
    p: String(Math.floor(Math.random() * 1e7)),
    platform,
    player_backend: "mediaplayer",
    playlist_include_framerate: "true",
    sig: token.signature,
    supported_codecs: "h264",
    token: token.value,
  })
  return getText(
    `https://usher.ttvnw.net/api/channel/hls/${channel.toLowerCase()}.m3u8?${params}`,
    {},
    red,
  )
}

// Twitch empieza a contar el anuncio de entrada al pedir la primera lista de medios.
// Basta una consulta en cualquier calidad. No guardamos los trozos de esa lista:
// el empalme pedirá el directo actualizado en la calidad que elija el reproductor.
export const prepareStreams = async (channels: readonly string[], red: Fetch): Promise<void> => {
  const logins = [...new Set(channels)].slice(0, MAX_PREFETCH_BATCH)
  await prefetchTokens(logins, red)
  const cache = cacheFor(red)
  await Promise.all(
    logins.map(async (login) => {
      const entry = readCachedToken(cache, tokenKey(login, PRIMARY_SOURCE))
      if (!entry || (entry.prepared && entry.prepared.until > Date.now())) return
      const preparation: Preparation = { until: Date.now() + PREPARED_MS }
      entry.prepared = preparation
      try {
        const master = await fetchMasterWithToken(
          login,
          sessionKind(PRIMARY_SOURCE).platform,
          entry.token,
          red,
        )
        const source = fromMaster(master, entry.token.expires, null)
        if (entry.prepared !== preparation) return
        await getText(source.url, {}, red)
        preparation.source = source
      } catch {
        // Si falla, el clic sigue el camino normal, incluida la renovación del token.
        if (entry.prepared === preparation) delete entry.prepared
      }
    }),
  )
}

// Consultar no consume la sesión. Al pasar por varias tarjetas con el ratón, un
// precalentamiento sustituye al anterior y al volver interesa la misma sesión.
export const preparedVariant = (
  channel: string,
  want: Want | null,
  red: Fetch,
): OpenedVariant | undefined => {
  const entry = readCachedToken(cacheFor(red), tokenKey(channel, PRIMARY_SOURCE))
  const prepared = entry?.prepared
  if (!prepared?.source || prepared.until <= Date.now()) return
  const source = prepared.source
  const variant = matchVariant(source.variants, want, source.audio)
  return variant && { ...source, ...variant }
}

// Abre una sesión de invitado de un tipo de reproductor (site, embed, popout, mobile_feed@android…) y elige la
// variante pedida. Si ya hay un token precargado y vigente, se salta GQL; si usher lo rechaza, reintenta con uno nuevo.
export const openVariant = async (
  channel: string,
  source: string,
  device: string,
  want: Want | null,
  red: Fetch = globalFetch,
): Promise<OpenedVariant> => {
  const { platform, playerType } = sessionKind(source)
  const cache = cacheFor(red)
  const key = tokenKey(channel, source)
  const batch = cache.batches.get(key)
  if (batch !== undefined) await waitForBatch(batch)

  const request = (): Promise<StreamToken> => {
    const current = cache.requests.get(key)
    if (current !== undefined) return current
    cache.batches.delete(key)
    const pending = fetchStreamToken(channel, platform, playerType, device, red)
      .then((token) => {
        storeCachedToken(cache, key, token)
        return token
      })
      .finally(() => cache.requests.delete(key))
    cache.requests.set(key, pending)
    return pending
  }

  let token: StreamToken
  let master: string
  for (let attempt = 0; ; attempt++) {
    // También al reintentar: otra apertura puede haber renovado ya el token rechazado.
    const cached = readCachedToken(cache, key)
    token = cached?.token ?? (await request())
    // Se abrió por su cuenta. No recuperar después una preparación fallida o tardía.
    if (cached) delete cached.prepared
    try {
      master = await fetchMasterWithToken(channel, platform, token, red)
      break
    } catch (error) {
      // Un error de red puede incluir la URL completa de usher.
      if (!(error instanceof HttpError)) throw new Error("fallo de red en usher")
      const { status } = error
      if (status === 400 || status === 401 || status === 403) {
        if (cache.ready.get(key)?.token === token) cache.ready.delete(key)
        if (cached !== null && attempt === 0) continue
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new NotLiveError(error.message)
      }
      throw error
    }
  }
  return fromMaster(master, token.expires, want)
}

const fromMaster = (master: string, expires: number, want: Want | null): OpenedVariant => {
  const { audio, variants } = parseVariants(master)
  const variant = matchVariant(variants, want, audio)
  if (variant === undefined) throw new NotLiveError("la lista maestra no tiene vídeo")
  return {
    ...variant,
    broadcastId: broadcastIdOf(master),
    expires,
    ...(audio === undefined ? {} : { audio }),
    variants,
  }
}

export type VodSegment = {
  readonly duration: number
  readonly elapsed: number
  readonly map: string | null
  // Hora real de su principio, si la lista del VOD la trae (casi siempre; es la misma que la del directo). Un trozo
  // sin ella sigue la del anterior más su duración, como en HLS, salvo tras una discontinuidad.
  readonly pdt?: string | null
  readonly url: string
}

export interface VodSource {
  readonly segments: readonly VodSegment[]
  // Cuándo empezó a grabarse (ms desde 1970), para los trozos sin hora.
  readonly recordedAt?: number | null
  refresh(): Promise<void>
}

// Hora real (ms) del principio de un trozo del VOD: la de su lista o, si no la trae, cuándo empezó a grabarse más su
// posición, que en octubre de 2026 caía 1,6-2,4 s por detrás de la real (siete canales). null si no se sabe.
export const vodHour = (source: VodSource, segment: VodSegment): number | null => {
  const pdt = segment.pdt == null ? Number.NaN : Date.parse(segment.pdt)
  if (Number.isFinite(pdt)) return pdt
  return source.recordedAt == null ? null : source.recordedAt + segment.elapsed * 1000
}

// El VOD que Twitch graba del directo: sin anuncios insertados y unos segundos por detrás del borde. Sus trozos son
// varios fragmentos del directo seguidos, con el mismo tiempo de contenido. Solo existe si el canal guarda VOD
// públicos.
export class Vod implements VodSource {
  id: string | null = null
  recordedAt: number | null = null
  segments: readonly VodSegment[] = []
  private url: string | null = null

  constructor(
    private readonly channel: string,
    private readonly want: Want | null,
    private readonly red: Fetch = globalFetch,
  ) {}

  async open(): Promise<void> {
    const device = deviceId()
    const video = pick(
      await gql(VOD_ID_QUERY, { login: this.channel }, device, this.red),
      "data",
      "user",
      "stream",
      "archiveVideo",
    )
    const id = pick(video, "id")
    if (typeof id !== "string") throw new Error("el canal no tiene VOD en curso")
    const recordedAt = Date.parse(String(pick(video, "recordedAt")))
    const token = await vodToken(id, device, this.red)
    if (token === null) throw new Error("sin token del VOD")
    const variant = pickVariant(await getText(vodMasterOf(id, token), {}, this.red), this.want)
    if (variant === undefined) throw new Error("el VOD no tiene vídeo")
    this.url = variant.url
    this.id = id
    this.recordedAt = Number.isFinite(recordedAt) ? recordedAt : null
  }

  async refresh(): Promise<void> {
    if (this.url === null) return
    const base = this.url.split("?")[0]?.replace(/[^/]*$/, "") ?? ""
    const absolute = (name: string): string => (name.startsWith("http") ? name : base + name)
    const segments: VodSegment[] = []
    let elapsed = 0
    let duration = 0
    let map: string | null = null
    let pdt: string | null = null
    for (const line of (await getText(this.url, {}, this.red)).split("\n")) {
      if (line.startsWith("#EXT-X-MAP:")) {
        const uri = attrs(line.slice(11))["URI"]
        map = uri === undefined ? null : absolute(uri)
      } else if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) pdt = line.slice(25).trim()
      else if (line.startsWith("#EXT-X-DISCONTINUITY")) pdt = null
      else if (line.startsWith("#EXTINF:")) duration = Number(line.slice(8).split(",")[0])
      else if (line !== "" && !line.startsWith("#")) {
        // Los trozos «-unmuted» no se pueden descargar: Twitch sirve la versión silenciada.
        segments.push({
          duration,
          elapsed,
          map,
          pdt,
          url: absolute(line.trim().replace(/-unmuted\.ts$/, "-muted.ts")),
        })
        elapsed += duration
        // El siguiente, si no trae la suya, empieza donde acaba este.
        const start: number = pdt === null ? Number.NaN : Date.parse(pdt)
        pdt = Number.isFinite(start) ? new Date(start + duration * 1000).toISOString() : null
      }
    }
    this.segments = segments
  }
}

// Pistas de vídeo de los segmentos de inicialización fMP4 ya leídos.
const tracks = new Map<string, VideoTrack | null>()
export const videoTrackOf = async (
  map: string,
  red: Fetch = globalFetch,
): Promise<VideoTrack | null> => {
  if (!tracks.has(map)) tracks.set(map, fmp4VideoTrack(await getBytes(map, false, red)))
  return tracks.get(map) ?? null
}

// Tiempo del contenido al principio de un fragmento: PTS en TS, tfdt en fMP4 (map: su segmento de inicialización).
// El reloj suele estar en los primeros 2 KiB. Si no alcanza, se conserva la sonda de 256 KiB.
export const probeTime = async (
  url: string,
  map: string | null,
  red: Fetch = globalFetch,
): Promise<number> => {
  const limit = 8 * 1024
  const [bytes, track] = await Promise.all([
    readBytes(url, red, limit),
    map === null ? null : videoTrackOf(map, red),
  ])
  if (map !== null && track === null) throw new Error("sin pista de vídeo")
  const read = (part: Bytes): number | null =>
    track === null ? firstVideoPts(part) : fmp4FirstVideoTime(part, track)
  let time = read(bytes)
  if (time === null && bytes.length === limit) time = read(await getBytes(url, true, red))
  if (time === null || !Number.isFinite(time)) throw new Error("fragmento sin tiempo de vídeo")
  return time
}
