import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react"
import { type Channel, fromStream } from "./channel"
import { t } from "./idioma"
import { pageStorage, readStored, writeStored } from "./page-storage"
import { readPins, setPinned, subscribePins } from "./pins"

// La lista viaja con la sincronización. El plegado es de esta instalación y se comparte
// entre Inicio, la columna y todas las pestañas. Quedarse sin directos no lo cambia.
const COLLAPSED = "fijados-plegados"
const collapsed = () => readStored(COLLAPSED, pageStorage()) === "1"
const subscribeCollapsed = (notify: () => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === COLLAPSED || event.key === null) notify()
  }
  addEventListener("storage", onStorage)
  addEventListener(COLLAPSED, notify)
  return () => {
    removeEventListener("storage", onStorage)
    removeEventListener(COLLAPSED, notify)
  }
}
const toggleCollapsed = () => {
  writeStored(COLLAPSED, collapsed() ? "0" : "1", pageStorage())
  dispatchEvent(new Event(COLLAPSED))
}

export const usePins = () => ({
  collapsed: useSyncExternalStore(subscribeCollapsed, collapsed),
  logins: useSyncExternalStore(subscribePins, readPins),
  setPinned,
  toggleCollapsed,
})

export const usePinSection = (
  pinned: readonly Channel[],
  pinsStatus: "ready" | "error" | "loading",
) => {
  const { logins, collapsed, toggleCollapsed } = usePins()
  const status =
    pinsStatus === "loading"
      ? t("Cargando…")
      : pinsStatus === "error"
        ? t("No se pudo cargar.")
        : t("{n} en directo", { n: pinned.length })
  const expanded = !collapsed && pinned.length > 0
  return {
    expanded,
    // También sin cuenta hay que evitar duplicados, aunque Populares llegue antes.
    excluded: pinsStatus === "ready" ? logins : pinned.map((pin) => pin.login),
    // Al desplegar se preparan las miniaturas y los directos recién visibles.
    listKey: (loadedAt: number | undefined) =>
      expanded ? `${loadedAt}:${pinned.map((channel) => channel.login).join(",")}` : loadedAt,
    status,
    toggleCollapsed,
    hasPins: logins.length > 0,
  }
}

type Result = {
  readonly logins: readonly string[]
  readonly status: "ready" | "error"
  readonly channels: readonly Channel[]
}

const EMPTY: readonly Channel[] = []

// La consulta no retrasa Inicio. Se renueva con la lista de directos o al cambiar los
// fijados, también desde otra pestaña. Una respuesta anterior no puede deshacer ese cambio.
export const usePinnedStreams = (following: readonly Channel[], popular: readonly Channel[]) => {
  const logins = useSyncExternalStore(subscribePins, readPins)
  const [result, setResult] = useState<Result>()
  const latest = useRef(0)
  const refreshPins = useCallback(async () => {
    const current = ++latest.current
    if (logins.length === 0) {
      setResult(undefined)
      return
    }
    try {
      const live = window.api.catalog.live
      if (!live) throw new Error("Catálogo de fijados no disponible")
      const streams = await live(logins)
      if (latest.current === current)
        setResult({ logins, channels: streams.map(fromStream), status: "ready" })
    } catch {
      if (latest.current === current) setResult({ logins, channels: EMPTY, status: "error" })
    }
  }, [logins])
  useEffect(() => {
    void refreshPins()
    return () => {
      latest.current += 1
    }
  }, [refreshPins])

  const pinsStatus =
    logins.length === 0 ? "ready" : result?.logins === logins ? result.status : "loading"
  const pinned = useMemo(() => {
    if (!logins.length) return EMPTY
    // Hasta recibir la consulta o si falla, seguimos ofreciendo los directos que ya
    // conocemos. Una respuesta correcta sustituye incluso a los datos en caché de Inicio.
    const known = pinsStatus === "ready" ? (result?.channels ?? EMPTY) : [...following, ...popular]
    const byLogin = new Map(known.map((channel) => [channel.login, channel]))
    return logins.flatMap((login) => byLogin.get(login) ?? [])
  }, [following, logins, pinsStatus, popular, result])
  return { logins, pinned, pinsStatus, refreshPins } as const
}
