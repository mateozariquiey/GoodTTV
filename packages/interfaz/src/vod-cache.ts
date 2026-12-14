import type { VideoDetail } from "@goodttv/contratos"
import { completeVodProgress } from "./vod-progress"

// La lista maestra y los datos de cada VOD (VOD-1; la extensión y Android), pedidos en cuanto es probable que se abra
// (al pasar el ratón por su tarjeta o empezar a tocarla, o, para retroceder un directo, el VOD que lo graba): al abrirlo,
// el reproductor ya los tiene. Retroceder un directo esperaba ~0,24 s a los datos antes de crear el reproductor. El
// token de la lista dura horas; los dos se guardan 5 min. Lo que falla no se guarda: se vuelve a pedir.
const KEEP_MS = 5 * 60_000
// Cada cuánto renovarlos mientras pueden hacer falta (el canal con su VOD en curso, para retroceder): antes de que
// caduquen, para que nunca haya que esperarlos (renewVod).
export const VOD_WARM_MS = 4 * 60_000

type Cache<Value> = Map<string, { readonly at: number; readonly value: Promise<Value> }>

const fresh = <Value>(cache: Cache<Value>, id: string): Promise<Value> | undefined => {
  const entry = cache.get(id)
  return entry && Date.now() - entry.at < KEEP_MS ? entry.value : undefined
}

const cached = <Value>(
  cache: Cache<Value>,
  id: string,
  load: () => Promise<Value>,
): Promise<Value> => {
  const current = fresh(cache, id)
  if (current) return current
  // Lo caducado se suelta: pasar el ratón por muchos vídeos no los deja guardados para siempre.
  for (const [key, old] of cache) if (Date.now() - old.at >= KEEP_MS) cache.delete(key)
  const value = load()
  cache.set(id, { at: Date.now(), value })
  value.catch(() => {
    if (cache.get(id)?.value === value) cache.delete(id)
  })
  return value
}

// Pide otra vez sin esperar a que caduque; mientras llega, y si falla, sigue valiendo lo de antes.
const renew = <Value>(cache: Cache<Value>, id: string, value: Promise<Value>): void => {
  const previous = cache.get(id)
  value.then(
    () => {
      if (cache.get(id) === previous) cache.set(id, { at: Date.now(), value })
    },
    () => undefined,
  )
}

const urls: Cache<string> = new Map()
const details: Cache<VideoDetail | null> = new Map()
type AccessBatch = {
  readonly until: number
  readonly response: Promise<ReadonlyMap<string, string>>
}
const pending = new Map<string, AccessBatch>()

const vodsApi = () => {
  const vods = window.api.vods
  if (vods === undefined) throw new Error("sin VOD")
  return vods
}

const loadPlayback = async (id: string): Promise<string> => vodsApi().playback(id)
const loadDetail = async (id: string): Promise<VideoDetail | null> => {
  const video = await vodsApi().get(id)
  if (video?.id === id) completeVodProgress(video)
  return video
}

// Si se pulsa otra tarjeta al aparecer la fila, su acceso ya suele venir de camino.
// Un lote tarda unos 220 ms. Como en los directos, contar desde que salió, no desde el clic.
const openCard = async (id: string): Promise<string> => {
  const batch = pending.get(id)
  if (!batch) return loadPlayback(id)
  pending.delete(id) // El clic se hace cargo de esta URL, incluso si termina pidiéndola aparte.
  const remaining = batch.until - performance.now()
  if (remaining > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const received = await Promise.race([
        batch.response.catch(() => undefined),
        new Promise<undefined>((done) => {
          timer = setTimeout(() => done(undefined), remaining)
        }),
      ])
      const url = received?.get(id)
      if (url) return url
    } finally {
      clearTimeout(timer)
    }
  }
  return loadPlayback(id)
}

export const vodPlayback = (id: string, retry = false): Promise<string> => {
  // Reintentar tras un error de hls.js también descarta una lista inválida y su URL.
  if (retry) {
    pending.delete(id)
    urls.delete(id)
    masters.delete(id)
  }
  return cached(urls, id, () => openCard(id))
}

// Todas las tarjetas comparten el mismo plazo al pulsar. Solo la primera prepara las listas
// al recibir el lote. Si ya se abrió, la petición normal del reproductor se ocupa de ellas.
export const prefetchVodAccess = async (
  id: string,
  others: readonly string[],
): Promise<boolean> => {
  if (fresh(urls, id)) return true
  if (pending.has(id)) return false
  const missing = others.filter((other) => !fresh(urls, other) && !pending.has(other))
  if (missing.length === 0) return true
  const ids = [id, ...missing]
  const request = {
    until: performance.now() + 250,
    response: vodsApi().playbacks(id, missing),
  }
  for (const key of ids) pending.set(key, request)
  const batch = await request.response.catch(() => undefined)
  let prepare = false
  for (const key of ids) {
    if (pending.get(key) !== request) continue
    pending.delete(key)
    const url = batch?.get(key)
    if (!url) continue
    cached(urls, key, () => Promise.resolve(url))
    if (key === id) prepare = true
  }
  return prepare
}

export const vodDetail = (id: string): Promise<VideoDetail | null> =>
  cached(details, id, () => loadDetail(id))

// Si ha llegado otra dirección al reintentar o al renovar, no precargar la antigua en Media3.
const prepareCurrent = (
  id: string,
  playback: Promise<string>,
  prepare?: (url: string) => void,
): void => {
  playback
    .then((url) => {
      if (urls.get(id)?.value === playback) prepare?.(url)
    })
    .catch(() => undefined)
}

export const prefetchVod = (id: string, prepare?: (url: string) => void): void => {
  prepareCurrent(id, vodPlayback(id), prepare)
  vodDetail(id).catch(() => undefined)
}

// Para tenerlos siempre a mano mientras pueden hacer falta: cada VOD_WARM_MS.
export const renewVod = (id: string, prepare?: (url: string) => void): void => {
  // La lista debe salir de la URL nueva. Si leyera la de la caché, al retroceder un directo después de
  // cuatro minutos ya no coincidirían y hls.js tendría que descargarla de nuevo.
  const playback = loadPlayback(id)
  renew(urls, id, playback)
  prepareCurrent(id, playback, prepare)
  renew(details, id, loadDetail(id))
  if (masters.has(id)) renew(masters, id, playback.then(loadMaster))
}

// La lista maestra ya descargada, con la URL de la que salió: la extensión se la da a hls.js al abrir el VOD, que si no
// la pide entonces (~0,2-0,4 s a usher, y después aún la del VOD). Solo en la extensión: en Android la pide Media3, por
// la red del teléfono. renewVod la renueva si se ha pedido.
export type VodMaster = { readonly url: string; readonly text: string }
const masters: Cache<VodMaster> = new Map()

const loadMaster = async (url: string): Promise<VodMaster> => {
  const response = await fetch(url, { signal: AbortSignal.timeout(8000) })
  if (!response.ok) throw new Error(`HTTP ${response.status}`)
  return { text: await response.text(), url }
}

export const prefetchVodMaster = (id: string): void => {
  cached(masters, id, () => vodPlayback(id).then(loadMaster)).catch(() => undefined)
}

// La que ya está pedida (aunque aún no haya llegado), sin pedirla si no lo está.
export const prefetchedVodMaster = (id: string): Promise<VodMaster | undefined> => {
  return fresh(masters, id)?.catch(() => undefined) ?? Promise.resolve(undefined)
}
