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
// Lo que no llega a esto no se guarda: abrirlo y cerrarlo no lo deja «a medias».
const MIN_PROGRESS_S = 15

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

export const isSeen = (entry: VodProgress): boolean =>
  entry.at >= entry.seconds - END_SLACK_S || entry.at >= entry.seconds * SEEN_RATIO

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

// Dónde empezar: unos segundos antes de donde se dejó; desde el principio si no se empezó o ya se vio.
export const resumeAt = (entry: VodProgress | undefined): number =>
  entry === undefined || isSeen(entry) || entry.at < MIN_PROGRESS_S
    ? 0
    : Math.max(0, entry.at - RESUME_BACK_S)

export const saveVodProgress = (
  video: VideoDetail,
  at: number,
  storage = pageStorage(),
  now = Date.now(),
): void => {
  if (storage === undefined || !Number.isFinite(at)) return
  const seconds = video.seconds > 0 ? video.seconds : at
  const store = { ...read(storage) }
  const previous = store[video.id]
  if (at < MIN_PROGRESS_S && (previous === undefined || previous.at < MIN_PROGRESS_S)) return
  store[video.id] = {
    at: Math.min(at, seconds),
    createdAt: video.createdAt,
    displayName: video.owner.displayName,
    id: video.id,
    login: video.owner.login,
    seconds,
    thumbnail: video.thumbnail,
    title: video.title.slice(0, 200),
    updatedAt: now,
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
