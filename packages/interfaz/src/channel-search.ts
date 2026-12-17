import { useEffect, useRef, useState } from "react"
import { type Channel, fromSearch } from "./channel"
import { searchChannels } from "./data"
import { type Idioma, idiomaActual, t } from "./idioma"

// Buscar canales al escribir, en las tres versiones: la extensión (Search.tsx), Android (pantallas/Busqueda.tsx) y la
// TV (screens/SearchScreen.tsx, en apps/tv). Cada una pinta la lista y decide qué hace Enter (o «Ir», o el mando).

export type ChannelSearch =
  | { readonly kind: "idle" }
  | { readonly kind: "loading"; readonly text: string }
  | { readonly kind: "ready"; readonly text: string; readonly channels: readonly Channel[] }
  | { readonly kind: "error"; readonly text: string }

// Al volver del canal o repetir la consulta, conservar solo la última lista de
// esta página durante unos segundos. La búsqueda es pública, también con cuenta.
const recent = new WeakMap<
  typeof window.api.catalog,
  { readonly until: number; readonly result: Extract<ChannelSearch, { kind: "ready" }> }
>()

// Lo escrito (text, ya sin espacios a los lados) se busca tras un momento sin escribir (delayMs), para no pedir una
// búsqueda por letra; con menos de minLength letras, nada. Cada consulta empieza sin los resultados de la anterior, y
// una respuesta que llega tarde (bien o mal) se descarta. flush adelanta la pendiente al confirmar
// con el teclado, sin pedir otra si ya salió. retry vuelve a pedir la misma.
export const useChannelSearch = (
  text: string,
  {
    delayMs,
    minLength = 1,
    remember = false,
  }: {
    readonly delayMs: number
    readonly minLength?: number
    readonly remember?: boolean
  },
): { readonly results: ChannelSearch; readonly retry: () => void; readonly flush: () => void } => {
  const [results, setResults] = useState<ChannelSearch>({ kind: "idle" })
  const [attempt, setAttempt] = useState(0)
  const pending = useRef<(() => void) | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt vuelve a buscar al reintentar.
  useEffect(() => {
    if (text.length < minLength) {
      setResults({ kind: "idle" })
      return undefined
    }
    const catalog = window.api.catalog
    const cached = remember ? recent.get(catalog) : undefined
    if (cached?.result.text === text && cached.until > Date.now()) {
      setResults(cached.result)
      return
    }
    setResults({ kind: "loading", text })
    let current = true
    const run = () => {
      pending.current = null
      clearTimeout(timer)
      searchChannels(text)
        .then((cards) => {
          if (!current) return
          const result = { channels: cards.map(fromSearch), kind: "ready" as const, text }
          if (remember && cards.length) recent.set(catalog, { result, until: Date.now() + 15_000 })
          setResults(result)
        })
        .catch(() => {
          if (current) setResults({ kind: "error", text })
        })
    }
    const timer = setTimeout(run, delayMs)
    pending.current = run
    return () => {
      pending.current = null
      current = false
      clearTimeout(timer)
    }
  }, [attempt, delayMs, minLength, remember, text])
  return {
    flush: () => pending.current?.(),
    results,
    retry: () => {
      if (remember) recent.delete(window.api.catalog)
      setAttempt((value) => value + 1)
    },
  }
}

const LOGIN = /^[a-zA-Z0-9_]{1,25}$/

// El canal con ese nombre tal cual, si puede ser un nombre de usuario de Twitch: para abrirlo sin buscar.
export const typedChannel = (text: string): Channel | undefined =>
  LOGIN.test(text) ? { displayName: text, login: text.toLowerCase() } : undefined

const followers: Partial<Record<Idioma, Intl.NumberFormat>> = {}
const formatFollowers = (count: number) => {
  const language = idiomaActual()
  followers[language] ??= new Intl.NumberFormat(language, {
    maximumFractionDigits: 1,
    notation: "compact",
  })
  return followers[language].format(count)
}

// La línea bajo el nombre de un canal encontrado: sus seguidores, abreviados con un decimal («12,3 mil»), y su
// categoría. Lo que no se sabe no sale.
export const channelSearchDetail = (channel: Channel): string =>
  [
    channel.followers === undefined
      ? null
      : t("{n} seguidores", { n: formatFollowers(channel.followers) }),
    channel.category || null,
  ]
    .filter((each) => each !== null)
    .join(", ")
