// Red con Twitch para el reproductor propio: token de reproducción como invitado, lista maestra, VOD en curso y
// lectura del tiempo del contenido de un fragmento. API privada del reproductor web (sin Client-Integrity). Cada
// petición sale por el fetch que se le dé (en Android, la red nativa); si no, por el global.
import { globalFetch, NUMERIC_ID, textOf } from "./comun"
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
  parseMedia,
  parseVariants,
  pickVariant,
  type Variant,
  type Want,
} from "./playlist"

const CLIENT_ID = "kimne78kx3ncx6brgo4mv6wki5h1ko"
const USER_AGENT = "Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0"
const ARCHIVE = "user(login: $login) { stream { id archiveVideo { id recordedAt } } }"
const tokenQuery = (
  archive: boolean,
) => `query($login: String!, $playerType: String!, $platform: String!) {
  streamPlaybackAccessToken(channelName: $login, params: {platform: $platform, playerBackend: "mediaplayer", playerType: $playerType}) { value signature }
  ${archive ? ARCHIVE : ""}
}`
const VOD_ID_QUERY = `query($login: String!) { ${ARCHIVE} }`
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

// Twitch no ha contestado: no hay red o se ha agotado el plazo.
export class NoNetworkError extends Error {}

// Lo dice usher (NoNetworkError) o, en las demás peticiones, fetch (TypeError o TimeoutError). Una respuesta con error
// (un 502, por ejemplo) es de Twitch y no cuenta.
export const sinRespuesta = (error: unknown): boolean =>
  error instanceof NoNetworkError ||
  error instanceof TypeError ||
  (error instanceof Error && error.name === "TimeoutError")

const pedir = (
  url: string,
  init: RequestInit = {},
  red: Fetch = globalFetch,
  timeoutMs = 8000,
): Promise<Response> =>
  red(url, {
    ...init,
    headers: { "User-Agent": USER_AGENT, ...init.headers },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  })

const textoDe = (response: Response): Promise<string> => {
  if (!response.ok) throw new HttpError(response.status)
  return response.text()
}

export const getText = async (
  url: string,
  init: RequestInit = {},
  red: Fetch = globalFetch,
  timeoutMs = 8000,
): Promise<string> => textoDe(await pedir(url, init, red, timeoutMs))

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
type StreamToken = TokenData & {
  readonly expires: number
  readonly archive?: {
    readonly broadcastId: string
    readonly id: string
    readonly recordedAt: string | null
  }
}
type Pending<T> = { readonly done: Promise<T>; readonly waitUntil: number }
type Preparation = {
  until: number
  master?: Pending<string>
  refreshing?: boolean
  source?: OpenedVariant
}
type CachedToken = {
  readonly expiresAt: number
  readonly token: StreamToken
  prepared?: Preparation
  replacement?: { readonly entry: CachedToken; readonly readyAt: number }
  rotating?: boolean
}
type TokenCache = {
  // Separar la sesión principal de los respaldos evita que abrir canales con anuncio
  // (4 sesiones cada uno) expulse los directos preparados de Inicio o la columna.
  readonly primary: Map<string, CachedToken>
  readonly backups: Map<string, CachedToken>
  readonly batches: Map<string, Pending<void>>
  readonly requests: Map<string, Promise<StreamToken>>
}
const TOKEN_MARGIN_MS = 60_000
const TOKEN_MAX_TTL_MS = 15 * 60_000
const MAX_PRIMARY_CACHE = 64
const MAX_BACKUP_CACHE = 40
const MAX_PREFETCH_BATCH = 6
export const PRIMARY_SOURCE = "mobile_feed@android"
const PREPARED_MS = 5 * 60_000
// A los ~3,5-4 min basta consultar la misma lista de medios para mantener viva la sesión
// sin provocar otro anuncio de entrada (medido en directo: 10/10 a los 240 y 480 s).
const REFRESH_BEFORE_MS = 90_000
// Antes de que caduque el token se prepara la sesión siguiente en segundo plano; mientras
// cumple un posible anuncio de entrada, la sesión anterior sigue sirviendo aperturas al instante.
const ROTATE_BEFORE_MS = 90_000
const ROTATE_PREROLL_MS = 25_000
const PREPARED_STALL_MS = 20_000
// Una ida y vuelta normal desde que salió el lote de GQL o la maestra. Un clic tardío no vuelve a esperar.
const PREFETCH_WAIT_MS = 250
const tokenCaches = new WeakMap<Fetch, TokenCache>()

const cacheFor = (red: Fetch): TokenCache => {
  let cache = tokenCaches.get(red)
  if (cache === undefined) {
    cache = { primary: new Map(), backups: new Map(), batches: new Map(), requests: new Map() }
    tokenCaches.set(red, cache)
  }
  return cache
}

const tokenMap = (cache: TokenCache, source: string): Map<string, CachedToken> =>
  source === PRIMARY_SOURCE ? cache.primary : cache.backups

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

const tokenExpiresAt = (token: StreamToken, now: number): number | null => {
  const expiresAt = Math.min(token.expires * 1000 - TOKEN_MARGIN_MS, now + TOKEN_MAX_TTL_MS)
  return Number.isFinite(token.expires) && expiresAt > now ? expiresAt : null
}

const storeEntry = (cache: TokenCache, source: string, key: string, entry: CachedToken): void => {
  const map = tokenMap(cache, source)
  const limit = source === PRIMARY_SOURCE ? MAX_PRIMARY_CACHE : MAX_BACKUP_CACHE
  map.delete(key)
  map.set(key, entry)
  if (map.size > limit) {
    const oldest = map.keys().next().value
    if (oldest !== undefined) map.delete(oldest)
  }
}

const readCachedToken = (cache: TokenCache, source: string, key: string): CachedToken | null => {
  const map = tokenMap(cache, source)
  const entry = map.get(key)
  if (entry === undefined) return null
  const now = Date.now()
  const replacement = entry.replacement
  if (
    replacement !== undefined &&
    (now >= replacement.readyAt ||
      now >= entry.expiresAt ||
      (entry.prepared !== undefined && now >= entry.prepared.until))
  ) {
    if (now < replacement.entry.expiresAt) {
      storeEntry(cache, source, key, replacement.entry)
      return replacement.entry
    }
    delete entry.replacement
  }
  if (now < entry.expiresAt) return entry
  map.delete(key)
  return null
}

const storeCachedToken = (
  cache: TokenCache,
  source: string,
  key: string,
  token: StreamToken,
): void => {
  const expiresAt = tokenExpiresAt(token, Date.now())
  if (expiresAt === null) return
  storeEntry(cache, source, key, { expiresAt, token })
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
    if (cache.batches.has(key) || cache.requests.has(key) || readCachedToken(cache, source, key))
      continue
    pending.set(key, login)
    if (pending.size >= MAX_PREFETCH_BATCH) break
  }
  if (pending.size === 0) return
  const { platform, playerType } = sessionKind(source)
  const queries = Array.from(pending.values(), (login) => ({
    query: tokenQuery(false),
    variables: { login, platform, playerType },
  }))
  const keys = Array.from(pending.keys())
  const batch: Pending<void> = {
    waitUntil: performance.now() + PREFETCH_WAIT_MS,
    done: gqlRequest(queries, deviceId(), red)
      .catch(() => null) // Es especulativo. Si falla, la apertura pide el token normal.
      .then((results) => {
        for (const [index, key] of keys.entries()) {
          // Si el clic ya lanzó su propia petición, este lote perdió ese canal, aunque llegue primero.
          if (cache.batches.get(key) !== batch) continue
          cache.batches.delete(key)
          if (!Array.isArray(results)) continue
          const token = streamTokenOf(pick(results[index], "data", "streamPlaybackAccessToken"))
          if (token !== null) storeCachedToken(cache, source, key, token)
        }
      }),
  }
  for (const key of keys) cache.batches.set(key, batch)
  return batch.done
}

const waitForPending = async <T>(pending: Pending<T>): Promise<T | undefined> => {
  const remaining = pending.waitUntil - performance.now()
  if (remaining <= 0) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      pending.done,
      new Promise<undefined>((done) => (timer = setTimeout(() => done(undefined), remaining))),
    ])
  } catch (error) {
    // Un corte o un 5xx al preparar la tarjeta no debe costarle al clic los 2 s
    // de espera hasta reabrir la sesión principal. Sí respetamos rechazos y límites.
    if (error instanceof HttpError && error.status < 500 && error.status !== 408) throw error
    return undefined
  } finally {
    clearTimeout(timer)
  }
}

const fetchStreamToken = async (
  channel: string,
  source: string,
  device: string,
  red: Fetch,
  withVod: boolean,
): Promise<StreamToken> => {
  // En una apertura sin preparación el VOD puede dar la primera imagen. Saber su id
  // con el token ahorra una consulta en serie. Los lotes y los respaldos no lo piden.
  const archive = withVod && source === PRIMARY_SOURCE
  const variables = { login: channel, ...sessionKind(source) }
  let result = await gql(tokenQuery(archive), variables, device, red)
  // Si Twitch rechaza el campo opcional, el directo aún puede funcionar por sí solo.
  if (archive && pick(result, "errors") && !pick(result, "data", "streamPlaybackAccessToken"))
    result = await gql(tokenQuery(false), variables, device, red)
  const data = pick(result, "data", "streamPlaybackAccessToken")
  // Un canal que no existe da null sin más (comprobado el 5 nov). Con errors, es Twitch quien ha fallado y no dice nada del canal.
  if (data === null && pick(result, "errors") !== undefined) throw new Error("gql con errores")
  if (data === null) throw new NotLiveError("el canal no existe")
  const token = streamTokenOf(data)
  if (token === null) throw new Error("sin token de reproducción")
  const stream = pick(result, "data", "user", "stream")
  const broadcastId = textOf(pick(stream, "id"))
  const id = textOf(pick(stream, "archiveVideo", "id"))
  if (!broadcastId || !id || !NUMERIC_ID.test(id)) return token
  const recordedAt = textOf(pick(stream, "archiveVideo", "recordedAt"))
  return { ...token, archive: { broadcastId, id, recordedAt } }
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

// Algunas emisiones ya llegan con decenas de segundos de retraso. Comparamos
// cuánto ha aumentado desde la primera lista de ESTA maestra (todas sus calidades
// comparten variants). Si no hay hora fiable, siguen las comprobaciones normales.
const initialDelay = new WeakMap<readonly Variant[], number>()
export const playlistDelayIncrease = (source: OpenedVariant, text: string): number => {
  const tag = "#EXT-X-PROGRAM-DATE-TIME:"
  const at = text.lastIndexOf(tag)
  if (at < 0) return 0
  const time = Date.parse(
    text
      .slice(at + tag.length)
      .split("\n", 1)[0]
      ?.trim() ?? "",
  )
  if (!Number.isFinite(time)) return 0
  const delay = Date.now() - time
  const first = initialDelay.get(source.variants)
  if (first !== undefined) return delay - first
  initialDelay.set(source.variants, delay)
  return 0
}

const hasLiveMedia = (text: string): boolean => {
  if (!text.includes("#EXTINF:") || text.includes("#EXT-X-ENDLIST")) return false
  const last = parseMedia(text, false).segments.at(-1)
  return last !== undefined && !last.ad
}

const refreshPrepared = async (
  cache: TokenCache,
  key: string,
  entry: CachedToken,
  prepared: Preparation,
  source: OpenedVariant,
  red: Fetch,
): Promise<void> => {
  if (prepared.refreshing) return
  prepared.refreshing = true
  try {
    const text = await getText(source.url, {}, red)
    if (entry.prepared !== prepared) return
    if (hasLiveMedia(text) && playlistDelayIncrease(source, text) <= PREPARED_STALL_MS) {
      prepared.until = Math.min(Date.now() + PREPARED_MS, entry.expiresAt)
      // Mantener en la parte reciente de la caché los canales activos.
      if (cache.primary.get(key) === entry) storeEntry(cache, PRIMARY_SOURCE, key, entry)
    } else {
      // Un midroll, el final de la emisión o una lista congelada dejan la sesión sin servir.
      delete entry.prepared
    }
  } catch (error) {
    if (entry.prepared === prepared) delete entry.prepared
    if (
      error instanceof HttpError &&
      (error.status === 400 || error.status === 401 || error.status === 403) &&
      cache.primary.get(key) === entry
    ) {
      cache.primary.delete(key)
    }
  } finally {
    prepared.refreshing = false
  }
}

const rotatePrepared = async (
  cache: TokenCache,
  key: string,
  login: string,
  entry: CachedToken,
  red: Fetch,
): Promise<void> => {
  if (entry.rotating || entry.replacement !== undefined) return
  entry.rotating = true
  try {
    const token = await fetchStreamToken(login, PRIMARY_SOURCE, deviceId(), red, false)
    if (cache.primary.get(key) !== entry) return
    const expiresAt = tokenExpiresAt(token, Date.now())
    if (expiresAt === null) return
    const master = await fetchMasterWithToken(
      login,
      sessionKind(PRIMARY_SOURCE).platform,
      token,
      red,
    )
    if (cache.primary.get(key) !== entry) return
    const source = fromMaster(master, token.expires, null)
    const text = await getText(source.url, {}, red)
    if (cache.primary.get(key) !== entry) return
    const now = Date.now()
    const nextEntry: CachedToken = {
      expiresAt,
      token,
      prepared: { until: Math.min(now + PREPARED_MS, expiresAt), source },
    }
    const hasCurrent = entry.prepared?.source !== undefined && entry.prepared.until > now
    if (hasLiveMedia(text) || !hasCurrent) {
      if (hasLiveMedia(text)) playlistDelayIncrease(source, text)
      storeEntry(cache, PRIMARY_SOURCE, key, nextEntry)
    } else {
      // Si la sesión nueva entra con anuncio, dejarla madurar mientras la anterior sigue limpia.
      entry.replacement = { entry: nextEntry, readyAt: now + ROTATE_PREROLL_MS }
    }
  } catch {
    // La sesión vigente sigue sirviendo hasta su vencimiento.
  } finally {
    entry.rotating = false
  }
}

// Twitch empieza a contar el anuncio de entrada al pedir la primera lista de medios.
// Basta una consulta en cualquier calidad. No guardamos los trozos de esa lista:
// el empalme pedirá el directo actualizado en la calidad que elija el reproductor.
export const prepareStreams = async (channels: readonly string[], red: Fetch): Promise<void> => {
  const logins = [...new Set(channels.map((raw) => raw.toLowerCase()))].slice(0, MAX_PREFETCH_BATCH)
  await prefetchTokens(logins, red)
  const cache = cacheFor(red)
  await Promise.all(
    logins.map(async (login) => {
      const key = tokenKey(login, PRIMARY_SOURCE)
      const entry = readCachedToken(cache, PRIMARY_SOURCE, key)
      if (!entry) return
      const now = Date.now()
      if (now >= entry.expiresAt - ROTATE_BEFORE_MS) {
        await rotatePrepared(cache, key, login, entry, red)
        return
      }
      const current = entry.prepared
      if (current && current.until > now) {
        if (current.source && now >= current.until - REFRESH_BEFORE_MS) {
          await refreshPrepared(cache, key, entry, current, current.source, red)
        }
        return
      }
      const preparation: Preparation = { until: Math.min(now + PREPARED_MS, entry.expiresAt) }
      entry.prepared = preparation
      try {
        preparation.master = {
          done: fetchMasterWithToken(login, sessionKind(PRIMARY_SOURCE).platform, entry.token, red),
          waitUntil: performance.now() + PREFETCH_WAIT_MS,
        }
        const master = await preparation.master.done
        delete preparation.master
        if (entry.prepared !== preparation) return // la reclamó el clic
        const source = fromMaster(master, entry.token.expires, null)
        // El clic ya puede pedir la calidad que necesita sin esperar a esta lista ni repetir la maestra.
        preparation.source = source
        const text = await getText(source.url, {}, red)
        if (hasLiveMedia(text)) playlistDelayIncrease(source, text)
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
  const entry = readCachedToken(cacheFor(red), PRIMARY_SOURCE, tokenKey(channel, PRIMARY_SOURCE))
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
  withVod = false,
): Promise<OpenedVariant> => {
  const { platform } = sessionKind(source)
  const cache = cacheFor(red)
  const key = tokenKey(channel, source)
  const batch = cache.batches.get(key)
  if (batch !== undefined) await waitForPending(batch)

  const request = (): Promise<StreamToken> => {
    const current = cache.requests.get(key)
    if (current !== undefined) return current
    cache.batches.delete(key)
    const pending = fetchStreamToken(channel, source, device, red, withVod)
      .then((token) => {
        storeCachedToken(cache, source, key, token)
        return token
      })
      .finally(() => cache.requests.delete(key))
    cache.requests.set(key, pending)
    return pending
  }

  for (let attempt = 0; ; attempt++) {
    // También al reintentar: otra apertura puede haber renovado ya el token rechazado.
    const cached = readCachedToken(cache, source, key)
    const token = cached?.token ?? (await request())
    const entry = cached ?? readCachedToken(cache, source, key)
    // También sirven el último canal de Inicio y el que se ha abierto con el ratón o el dedo. Al
    // cerrar solo queda la maestra, durante el mismo plazo que la de una tarjeta. startSession
    // siempre comprueba una lista de medios actual antes de volver a ofrecer sus calidades.
    const pending = entry?.token === token ? entry.prepared?.master : undefined
    const preparation: Preparation = {
      until: entry ? Math.min(Date.now() + PREPARED_MS, entry.expiresAt) : Date.now() + PREPARED_MS,
    }
    if (source === PRIMARY_SOURCE && entry?.token === token) entry.prepared = preparation
    try {
      const shared = pending && (await waitForPending(pending))
      const master = shared ?? (await fetchMasterWithToken(channel, platform, token, red))
      const variant = fromMaster(master, token.expires, want)
      preparation.source = variant
      return variant
    } catch (error) {
      if (entry?.prepared === preparation) delete entry.prepared
      if (error instanceof NotLiveError) throw error
      // Un error de red puede incluir la URL completa de usher.
      if (!(error instanceof HttpError)) throw new NoNetworkError("fallo de red en usher")
      const { status } = error
      if (status === 400 || status === 401 || status === 403) {
        const map = tokenMap(cache, source)
        if (map.get(key)?.token === token) map.delete(key)
        if (cached !== null && attempt === 0) continue
      }
      if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
        throw new NotLiveError(error.message)
      }
      throw error
    }
  }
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

// Solo se calcula si el siguiente trozo no trae su propia hora y no hay discontinuidad.
const nextPdt = (previous: VodSegment | undefined): string | null => {
  if (!previous?.pdt) return null
  const end = Date.parse(previous.pdt) + previous.duration * 1000
  return Number.isFinite(end) ? new Date(end).toISOString() : null
}

// El VOD que Twitch graba del directo: sin anuncios insertados y unos segundos por detrás del borde. Sus trozos son
// varios fragmentos del directo seguidos, con el mismo tiempo de contenido. Solo existe si el canal guarda VOD
// públicos.
export class Vod implements VodSource {
  id: string | null = null
  recordedAt: number | null = null
  segments: readonly VodSegment[] = []
  private url: string | null = null
  private lastPlaylist: string | null = null
  private etag: string | null = null

  constructor(
    private readonly channel: string,
    private readonly want: Want | null,
    private readonly red: Fetch = globalFetch,
  ) {}

  async open(broadcastId?: string | null): Promise<void> {
    const device = deviceId()
    const cache = cacheFor(this.red)
    const archive = readCachedToken(cache, PRIMARY_SOURCE, tokenKey(this.channel, PRIMARY_SOURCE))
      ?.token.archive
    // Un token puede durar más que la emisión. Solo vale si la maestra confirma la misma.
    const video =
      archive && archive.broadcastId === broadcastId
        ? archive
        : pick(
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
    this.lastPlaylist = null
    this.etag = null
    this.id = id
    this.recordedAt = Number.isFinite(recordedAt) ? recordedAt : null
  }

  async refresh(): Promise<void> {
    if (this.url === null) return
    // Durante un relleno se consulta cada medio segundo, pero un trozo suele durar diez. Con el ETag de la última,
    // Twitch contesta 304 y sin cuerpo si no ha cambiado: en una emisión larga la lista pasa de 500 KB, y ni Android ni
    // la TV tienen una caché que lo haga por su cuenta (Chrome sí).
    const headers: HeadersInit = this.etag === null ? {} : { "If-None-Match": this.etag }
    const response = await pedir(this.url, { headers }, this.red)
    if (this.etag !== null && response.status === 304) return
    const text = await textoDe(response)
    this.etag = response.headers.get("etag")
    // Si llega entera y es la misma, tampoco se reconstruyen miles de entradas.
    if (text === this.lastPlaylist) return
    const base = this.url.split("?")[0]?.replace(/[^/]*$/, "") ?? ""
    const absolute = (name: string): string => (name.startsWith("http") ? name : base + name)
    const segments: VodSegment[] = []
    let elapsed = 0
    let duration = 0
    let map: string | null = null
    let pdt: string | null | undefined = null
    for (const line of text.split("\n")) {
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
          pdt: pdt === undefined ? nextPdt(segments.at(-1)) : pdt,
          url: absolute(line.trim().replace(/-unmuted\.ts$/, "-muted.ts")),
        })
        elapsed += duration
        pdt = undefined
      }
    }
    this.segments = segments
    this.lastPlaylist = text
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
