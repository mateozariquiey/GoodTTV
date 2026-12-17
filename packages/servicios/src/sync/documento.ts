import {
  type PinChange,
  PinChangeSchema,
  RECENTS_LIMIT,
  type RecentChannel,
  RecentChannelSchema,
  VOD_PROGRESS_LIMIT,
  type VodProgress,
  VodProgressSchema,
} from "@goodttv/contratos"

// Lo que comparten los dispositivos (D57) y cómo se junta. Cada dispositivo publica su documento entero, y quien lee
// los junta todos con el suyo: de cada canal y de cada vídeo, gana la versión más reciente. Juntar es conmutativo e
// idempotente, así que da igual el orden, las repeticiones o que un relay devuelva una copia vieja: todos acaban con lo
// mismo. (La foto o el nombre que un reciente hereda de una entrada anterior pueden depender de por dónde llegó cada
// una; en cuanto dos dispositivos se leen, el orden total los deja iguales.)

export type SyncDoc = {
  // Opcional para conservar el formato y el texto de la versión 1 cuando aún no se ha fijado nada.
  readonly pins?: readonly PinChange[]
  readonly recents: readonly RecentChannel[]
  readonly vods: readonly VodProgress[]
}

// Lo que llega con una fecha más allá de esto por delante de la hora de aquí se deja pasar: es de un reloj adelantado,
// y con «gana el más reciente» pisaría durante horas lo que se vea de verdad. Vuelve a llegar en cada ronda, y entra
// cuando la hora lo alcanza.
const FUTURE_MS = 10 * 60_000

// Las claves, en un orden fijo: dos documentos con lo mismo se escriben igual, y se comparan como texto.
const recentOf = (entry: RecentChannel): RecentChannel => ({
  displayName: entry.displayName,
  login: entry.login,
  ...(entry.profileImageUrl === undefined ? {} : { profileImageUrl: entry.profileImageUrl }),
  ...(entry.userId === undefined ? {} : { userId: entry.userId }),
  watchedAt: entry.watchedAt,
})

const vodOf = (entry: VodProgress): VodProgress => ({
  at: entry.at,
  createdAt: entry.createdAt,
  displayName: entry.displayName,
  id: entry.id,
  login: entry.login,
  seconds: entry.seconds,
  thumbnail: entry.thumbnail,
  title: entry.title,
  updatedAt: entry.updatedAt,
})

// Un orden total: con la misma fecha, decide el texto. Sin él, dos dispositivos podrían quedarse cada uno con la suya.
const newerFirst = <Entry>(date: (entry: Entry) => number) => {
  const texts = new Map<Entry, string>()
  const text = (entry: Entry): string => {
    const known = texts.get(entry)
    if (known !== undefined) return known
    const made = JSON.stringify(entry)
    texts.set(entry, made)
    return made
  }
  return (a: Entry, b: Entry): number => {
    if (date(a) !== date(b)) return date(b) - date(a)
    const [left, right] = [text(a), text(b)]
    return left < right ? 1 : left > right ? -1 : 0
  }
}

// Un canal abierto por su dirección lleva su nombre de usuario como nombre, y aún sin id, hasta que llegan sus datos
// (como en LocalStore.addRecent): ese nombre provisional no sustituye al de verdad.
const placeholder = (entry: RecentChannel): boolean =>
  entry.displayName === entry.login && entry.userId === undefined

// De cada canal, la entrada más reciente, con lo que le falte (la foto, el id, el nombre de verdad) de la anterior.
export const mergeRecents = (lists: readonly (readonly RecentChannel[])[]): RecentChannel[] => {
  const order = newerFirst<RecentChannel>((entry) => entry.watchedAt)
  const byLogin = new Map<string, RecentChannel>()
  for (const entry of lists.flat().map(recentOf).sort(order)) {
    const newer = byLogin.get(entry.login)
    byLogin.set(
      entry.login,
      newer === undefined
        ? entry
        : recentOf({
            ...entry,
            ...newer,
            displayName:
              placeholder(newer) && !placeholder(entry) ? entry.displayName : newer.displayName,
          }),
    )
  }
  return [...byLogin.values()].sort(order).slice(0, RECENTS_LIMIT)
}

// De cada vídeo, la posición guardada más tarde.
export const mergeVods = (lists: readonly (readonly VodProgress[])[]): VodProgress[] => {
  const order = newerFirst<VodProgress>((entry) => entry.updatedAt)
  const byId = new Map<string, VodProgress>()
  for (const entry of lists.flat().map(vodOf).sort(order)) {
    if (!byId.has(entry.id)) byId.set(entry.id, entry)
  }
  return [...byId.values()].sort(order).slice(0, VOD_PROGRESS_LIMIT)
}

// Una decisión por canal, también si se desfijó. A igual fecha, quitar tiene prioridad.
export const mergePins = (lists: readonly (readonly PinChange[])[]): PinChange[] => {
  const byLogin = new Map<string, PinChange>()
  for (const list of lists) {
    for (const pin of list) {
      const known = byLogin.get(pin.login)
      if (
        !known ||
        pin.updatedAt > known.updatedAt ||
        (pin.updatedAt === known.updatedAt && !pin.pinned)
      ) {
        byLogin.set(pin.login, pin)
      }
    }
  }
  return [...byLogin.values()].sort(
    (a, b) => b.updatedAt - a.updatedAt || (a.login < b.login ? -1 : 1),
  )
}

export const sameList = (a: readonly unknown[], b: readonly unknown[]): boolean =>
  JSON.stringify(a) === JSON.stringify(b)

// Tope de decisiones por dispositivo en el documento cifrado, incluidas las bajas. No recorta lo guardado aquí.
const SYNC_PIN_LIMIT = 2048

// Lo que se publica, siempre igual para lo mismo.
export const docText = (doc: SyncDoc): string =>
  JSON.stringify({
    ...(doc.pins?.length ? { pins: doc.pins.slice(0, SYNC_PIN_LIMIT) } : {}),
    recents: doc.recents.map(recentOf),
    v: 1,
    vods: doc.vods.map(vodOf),
  })

const https = (url: string): boolean => url.startsWith("https://")

// Solo los campos que conoce esta versión: RecentChannelSchema no admite otros, y una versión posterior que añada
// alguno no debe dejar sin recientes a esta.
const knownFields = (item: unknown): unknown =>
  typeof item === "object" && item !== null
    ? Object.fromEntries(Object.entries(item).filter(([key]) => key in RecentChannelSchema.shape))
    : item

const items = (value: unknown): readonly unknown[] =>
  Array.isArray(value) ? value.slice(0, 4 * VOD_PROGRESS_LIMIT) : []

// Lo que publicó otro dispositivo, ya descifrado: solo lo que tiene la forma de lo que guarda la app, sin lo que venga
// del futuro (FUTURE_MS). Quien lo escribió tiene el código, pero puede ser otra versión de GoodTTV o tener el reloj
// mal. undefined si no es un documento o es de una versión posterior, con otro formato.
export const parseDoc = (text: string, now: number): SyncDoc | undefined => {
  let json: unknown
  try {
    json = JSON.parse(text)
  } catch {
    return undefined
  }
  if (typeof json !== "object" || json === null || !("v" in json) || json.v !== 1) return undefined
  const limit = now + FUTURE_MS
  const recents = items("recents" in json ? json.recents : []).flatMap((item) => {
    const parsed = RecentChannelSchema.safeParse(knownFields(item))
    if (!parsed.success || parsed.data.watchedAt > limit) return []
    const { profileImageUrl, ...rest } = parsed.data
    return [recentOf(profileImageUrl !== undefined && https(profileImageUrl) ? parsed.data : rest)]
  })
  const vods = items("vods" in json ? json.vods : []).flatMap((item) => {
    const parsed = VodProgressSchema.safeParse(item)
    if (!parsed.success || parsed.data.updatedAt > limit) return []
    const { thumbnail } = parsed.data
    return [
      vodOf({
        ...parsed.data,
        thumbnail: thumbnail !== null && https(thumbnail) ? thumbnail : null,
      }),
    ]
  })
  const pins =
    "pins" in json && Array.isArray(json.pins)
      ? json.pins.slice(0, SYNC_PIN_LIMIT).flatMap((item: unknown) => {
          const parsed = PinChangeSchema.safeParse(item)
          return parsed.success && parsed.data.updatedAt <= limit ? [parsed.data] : []
        })
      : []
  return { ...(pins.length > 0 ? { pins } : {}), recents, vods }
}
