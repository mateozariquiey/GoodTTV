import {
  type VideoDetail,
  VOD_PROGRESS_LIMIT,
  type VodProgress,
  VodProgressSchema,
} from "@goodttv/contratos"
import { pageStorage, readStored, writeStored } from "./page-storage"

// Por dónde va cada VOD (VOD-1; la extensión y Android): para reanudar donde se dejó y marcar en las listas lo visto.
// En el localStorage de la página, como Inicio de la última vez: se lee sin esperar, y las pestañas de la extensión lo
// comparten. Sin datos de la cuenta: solo vídeos públicos y posiciones.

const KEY = "vods-vistos"
const LIMIT = VOD_PROGRESS_LIMIT // los más recientes; los demás se olvidan
// Cerca del final (o pasado el 97 %) cuenta como visto: volver a abrirlo empieza desde el principio.
const END_SLACK_S = 45
const SEEN_RATIO = 0.97
// Al reanudar, unos segundos antes de donde se dejó, para retomar el hilo.
export const RESUME_BACK_S = 5
// Una visita breve no crea historial. Un salto manual sí puede corregir el que ya existe.
export const MIN_PROGRESS_S = 15

// Con la forma y los límites de VodProgressSchema (@goodttv/contratos), que es como se sincroniza (D57).
export type { VodProgress }

type Store = Readonly<Record<string, VodProgress>>

// Lo último leído, mientras no cambie: cada tarjeta de una lista de vídeos pregunta por el suyo, y la lista se vuelve a
// pintar a menudo (con el chat o la posición del vídeo). Parsear las 100 entradas para cada tarjeta costaba.
let lastRead: { readonly raw: string; readonly storage: Storage; readonly store: Store } | null =
  null

const read = (storage: Storage | undefined): Store => {
  try {
    const raw = readStored(KEY, storage) ?? "{}"
    if (storage !== undefined && lastRead?.storage === storage && lastRead.raw === raw)
      return lastRead.store
    const parsed: unknown = JSON.parse(raw)
    const store = typeof parsed === "object" && parsed !== null ? (parsed as Store) : {}
    if (storage !== undefined) lastRead = { raw, storage, store }
    return store
  } catch {
    return {}
  }
}

const valid = (entry: VodProgress | undefined): entry is VodProgress =>
  entry !== undefined &&
  typeof entry.id === "string" &&
  Number.isFinite(entry.at) &&
  Number.isFinite(entry.seconds) &&
  entry.seconds > 0

export const isSeen = (entry: Pick<VodProgress, "at" | "seconds">): boolean =>
  entry.at >= entry.seconds - END_SLACK_S || entry.at >= entry.seconds * SEEN_RATIO

// Una fracción de segundo también cuenta si hace aparecer o desaparecer la
// grabación de «Seguir viendo». El resto de avisos de la pausa pueden repetirse.
export const crossesVodThreshold = (from: number, at: number, seconds: number | null): boolean =>
  (from < MIN_PROGRESS_S && at >= MIN_PROGRESS_S) ||
  (seconds !== null && !isSeen({ at: from, seconds }) && isSeen({ at, seconds }))

export const vodProgress = (id: string, storage = pageStorage()): VodProgress | undefined => {
  const entry = read(storage)[id]
  return valid(entry) ? entry : undefined
}

// Lo que dice la tarjeta de un vídeo en las listas: si ya lo viste, y si no, por dónde ibas (ratio, de 0 a 1; null si no
// lo has empezado). En el que se está viendo (current), ni lo uno ni lo otro: la tarjeta dice «Viéndolo».
export const vodTileProgress = (
  id: string,
  current: boolean,
  storage = pageStorage(),
): { readonly ratio: number | null; readonly seen: boolean } => {
  const progress = vodProgress(id, storage)
  const seen = progress !== undefined && isSeen(progress)
  const ratio =
    progress === undefined || seen || current ? null : progress.at / Math.max(1, progress.seconds)
  return { ratio, seen }
}

// Al cerrar antes de recibir la primera ficha o al reintentarla con el vídeo
// pausado, aún falta el título y el canal. Guardar solo la última posición.
type Pending = { at: number; now: number; duration: number | null; storage: Storage }
type Waiting = {
  progress?: Pending
  link?: Pending & { duration: number; maxSeconds: number }
}
const waiting = new Map<string, Waiting>()

const remember = (id: string, entry: Waiting): void => {
  waiting.delete(id)
  waiting.set(id, entry)
  if (waiting.size > LIMIT) {
    const first = waiting.keys().next()
    if (!first.done) waiting.delete(first.value)
  }
}

// La lista sola no distingue un enlace que pide un segundo inexistente de una
// descarga incompleta. Conservar también el último punto seguro hasta saberlo.
export const deferVodLink = (
  id: string,
  link: { at: number; now: number; duration: number; maxSeconds: number },
): typeof link | null => {
  const storage = pageStorage()
  // Un arranque breve o una lista truncada al reintentar no deben borrar el
  // último punto útil, aunque tampoco se haya podido confirmar todavía.
  if (!storage || link.at < MIN_PROGRESS_S) return null
  const entry = waiting.get(id)
  if (entry?.link && link.maxSeconds < entry.link.duration) return null
  remember(id, { ...entry, link: { ...link, storage } })
  return link
}

// Al volver antes de que llegue la ficha, el avance de esta página aún puede no estar en el
// historial. Igual que al completarlo, manda el más reciente. Al reanudar, volver un poco atrás.
export const resumeAt = (id: string, storage = pageStorage()): number => {
  const saved = vodProgress(id, storage)
  const pending = waiting.get(id)?.progress
  if (pending && pending.storage === storage && (!saved || saved.updatedAt < pending.now)) {
    const { at, duration } = pending
    if (at < MIN_PROGRESS_S) return 0
    if (duration !== null && duration >= at && isSeen({ at, seconds: duration })) return 0
    return Math.max(0, at - RESUME_BACK_S)
  }
  if (!saved || isSeen(saved) || saved.at < MIN_PROGRESS_S) return 0
  return Math.max(0, saved.at - RESUME_BACK_S)
}

export const completeVodProgress = (video: VideoDetail): void => {
  const entry = waiting.get(video.id)
  if (!entry) return
  waiting.delete(video.id)
  const { progress, link } = entry
  const pending =
    link &&
    video.seconds > 0 &&
    video.seconds <= link.maxSeconds &&
    (!progress || link.now > progress.now)
      ? link
      : progress
  if (!pending) return
  const { now, storage } = pending
  // Una ronda de sincronización puede haber terminado mientras llegaba la ficha.
  const current = vodProgress(video.id, storage)
  if (current && current.updatedAt >= now) return
  writeProgress(video, pending)
  window.api.sync?.changed(true)
}

export const saveVodProgress = (
  video: VideoDetail | string,
  at: number,
  duration: number | null = null,
  storage = pageStorage(),
  now = Date.now(),
): void => {
  if (storage === undefined || !Number.isFinite(at)) return
  const id = typeof video === "string" ? video : video.id
  // Los dos reproductores ya descartan las aperturas breves. Volver al principio
  // a mano puede sustituir un avance, aunque aún falte la ficha para escribirlo.
  // La decisión se toma ahora, una sola vez, con la fecha del gesto.
  if (at < MIN_PROGRESS_S) {
    const pending = waiting.get(id)
    if (
      !vodProgress(id, storage) &&
      pending?.progress?.storage !== storage &&
      pending?.link?.storage !== storage
    ) {
      return
    }
  }
  waiting.delete(id)
  writeProgress(video, { at, duration, storage, now })
}

const writeProgress = (video: VideoDetail | string, point: Pending): void => {
  const { at, now, storage, duration } = point
  const id = typeof video === "string" ? video : video.id
  const store = { ...read(storage) }
  const previous = store[id]
  // Las grabaciones en curso crecen. La duración de la ficha o de la tarjeta
  // anterior puede quedar por detrás incluso del punto que se acaba de ver.
  const known = typeof video === "string" ? previous?.seconds : video.seconds
  const seconds = Math.max(
    known ?? 0,
    duration !== null && Number.isFinite(duration) ? duration : 0,
  )
  if (typeof video === "string") {
    if (!valid(previous) || at > seconds) {
      remember(id, { progress: point })
      return
    }
    store[id] = { ...previous, at, seconds, updatedAt: now }
  } else {
    store[id] = {
      at: Math.min(at, seconds || at),
      createdAt: video.createdAt,
      displayName: video.owner.displayName,
      id,
      login: video.owner.login,
      seconds: seconds || at,
      thumbnail: video.thumbnail,
      title: video.title.slice(0, 200),
      updatedAt: now,
    }
  }
  const kept = Object.values(store)
    .filter(valid)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, LIMIT)
  // Sin sitio, se pierde esta posición, no el vídeo.
  writeStored(
    KEY,
    JSON.stringify(Object.fromEntries(kept.map((entry) => [entry.id, entry]))),
    storage,
  )
}

// Los vídeos a medias, del último que se vio al primero (para «Seguir viendo»).
export const unfinishedVods = (storage = pageStorage()): readonly VodProgress[] =>
  Object.values(read(storage))
    .filter(valid)
    .filter((entry) => entry.at >= MIN_PROGRESS_S && !isSeen(entry))
    .sort((a, b) => b.updatedAt - a.updatedAt)

// Para la sincronización con los otros dispositivos (D57; el motor está en @goodttv/servicios): todo lo guardado con
// la forma que se sincroniza, y sustituirlo por lo que queda al juntarlo con lo de los demás. Lo de aquí que no tenga
// esa forma (un campo más largo de lo previsto) no sale, pero se queda. Quien lo usa lee y escribe seguido, sin esperas
// en medio, para no pisar una posición que se guarde mientras tanto.
export const vodProgressStore = (storage = pageStorage()) => ({
  read: (): readonly VodProgress[] =>
    Object.values(read(storage)).flatMap((entry) => {
      const parsed = VodProgressSchema.safeParse(entry)
      return parsed.success ? [parsed.data] : []
    }),
  write: (list: readonly VodProgress[]): void => {
    const next = new Map(list.map((entry) => [entry.id, entry]))
    for (const entry of Object.values(read(storage))) {
      if (!valid(entry) || VodProgressSchema.safeParse(entry).success) continue
      // Lo de aquí que no sale: se queda, salvo que de fuera llegue ese mismo vídeo guardado más tarde.
      const remote = next.get(entry.id)
      if (remote === undefined || entry.updatedAt >= remote.updatedAt) next.set(entry.id, entry)
    }
    writeStored(KEY, JSON.stringify(Object.fromEntries(next)), storage)
  },
})
