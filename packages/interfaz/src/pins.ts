import { LoginSchema, type PinChange, PinChangeSchema } from "@goodttv/contratos"
import { pageStorage, readStored } from "./page-storage"

const KEY = "canales-fijados"
export const PIN_SAVE_FAILED = "goodttv-error-fijados"
const CHANGE = "goodttv-fijados"

// La extensión comparte la lista entre pestañas. El gesto y la sincronización usan el mismo bloqueo
// corto, sin esperar a la red dentro, para no sobrescribir una decisión tomada en otra pestaña.
const exclusive = async <T>(run: () => T): Promise<T> =>
  navigator.locks ? navigator.locks.request("goodttv-fijados", run) : run()

const parsePins = (text: string | null): PinChange[] => {
  if (!text) return []
  try {
    const list: unknown = JSON.parse(text)
    if (!Array.isArray(list)) return []
    return list.flatMap((item) => {
      const parsed = PinChangeSchema.safeParse(item)
      return parsed.success ? [parsed.data] : []
    })
  } catch {
    return []
  }
}

export const pinStore = (storage = pageStorage()) => ({
  exclusive,
  read: () => parsePins(readStored(KEY, storage)),
  write: (list: readonly PinChange[]): boolean => {
    try {
      if (!storage) throw new Error("Sin almacenamiento")
      storage.setItem(KEY, JSON.stringify(list))
    } catch {
      window.dispatchEvent(new Event(PIN_SAVE_FAILED))
      return false
    }
    window.dispatchEvent(new Event(CHANGE))
    return true
  },
})

// Solo los canales fijados, del último al primero. useSyncExternalStore necesita la misma referencia
// mientras la lista no cambie, también si de otro dispositivo llega una baja de hace tiempo.
let last: string | null = null
let active: string[] = []
export const readPins = (): string[] => {
  const text = readStored(KEY, pageStorage())
  if (text !== last) {
    last = text
    const next = parsePins(text)
      .filter((entry) => entry.pinned)
      .map((entry) => entry.login)
    if (next.length !== active.length || next.some((login, i) => login !== active[i])) active = next
  }
  return active
}

export const subscribePins = (listener: () => void): (() => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === KEY || event.key === null) listener()
  }
  window.addEventListener("storage", onStorage)
  window.addEventListener(CHANGE, listener)
  return () => {
    window.removeEventListener("storage", onStorage)
    window.removeEventListener(CHANGE, listener)
  }
}

export const setPinned = (channel: string, pinned: boolean): void => {
  const parsed = LoginSchema.safeParse(channel)
  if (!parsed.success) return
  const login = parsed.data
  const store = pinStore()
  void store.exclusive(() => {
    const list = store.read()
    const previous = list.find((entry) => entry.login === login)
    if ((previous?.pinned ?? false) === pinned) return
    // Incluso si el último cambio vino de un dispositivo con el reloj algo adelantado.
    const updatedAt = Math.max(Date.now(), (list[0]?.updatedAt ?? 0) + 1)
    const saved = store.write([
      { login, pinned, updatedAt },
      ...list.filter((entry) => entry.login !== login),
    ])
    if (saved) window.api.sync?.changed(true)
  })
}
