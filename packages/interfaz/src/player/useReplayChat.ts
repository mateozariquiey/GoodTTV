import type { ReplayMessage } from "@goodttv/contratos"
import { useEffect, useMemo, useRef, useState } from "react"
import { type ChatView, chatWindowStart } from "./useChat"

// El chat de un VOD a la par de la imagen (VOD-1). Twitch solo lo da como invitado por posición (unos 50 mensajes desde
// un segundo, vods.ts): se piden por delante de lo que se ve y, al saltar fuera de lo pedido, desde el sitio nuevo. Se
// enseñan los que ya han pasado, como en el directo.

const AHEAD_S = 60 // pedir más cuando quede menos que esto por delante
const BEFORE_S = 20 // al saltar, también un poco de antes: el contexto
const EMPTY_STEP_S = 30 // sin mensajes en un tramo, se sigue desde más adelante
// Más allá de lo pedido, hasta esto se sigue pidiendo desde donde se quedó (un chat muy activo da 50 mensajes en unos
// segundos); más lejos, o antes de lo pedido, es un salto: se empieza desde el sitio nuevo.
const JUMP_S = 120
const RETRY_MS = 5000

type Startup = { readonly loading: boolean; readonly ahead?: number }

const initialDelay = (startup: Startup | undefined): number => {
  if (!startup) return 0
  if (startup.loading) return 12_000
  return startup.ahead !== undefined && startup.ahead < 5 ? 3000 : 0
}

type Loaded = {
  readonly messages: readonly ReplayMessage[] // por orden de posición, sin repetir
  readonly from: number
  readonly to: number // hasta dónde se ha pedido, s
}

const EMPTY: Loaded = { from: Number.POSITIVE_INFINITY, messages: [], to: Number.NEGATIVE_INFINITY }

// Primer mensaje que todavía no ha llegado a la imagen. También al retroceder.
const endAt = (messages: readonly ReplayMessage[], time: number): number => {
  let low = 0
  let high = messages.length
  while (low < high) {
    const middle = Math.floor((low + high) / 2)
    if ((messages[middle]?.offset ?? 0) <= time) low = middle + 1
    else high = middle
  }
  return low
}

const merge = (
  loaded: Loaded,
  from: number,
  list: readonly ReplayMessage[],
  second: number,
): Loaded => {
  // Dos minutos para rebobinar sin pedir nada y el chat que se veía entonces (con el segundo de
  // tolerancia de jumped). Descartar tandas enteras mantiene los mismos cortes al seguir viendo.
  const rewind = second - JUMP_S
  const start = chatWindowStart(endAt(loaded.messages, rewind - 1))

  // Twitch suele repetir el final de la página anterior. Solo esa cola puede solaparse con la nueva.
  const page = new Map<string, ReplayMessage>()
  let first = from
  let last = from
  for (const message of list) {
    page.set(message.id, message)
    first = Math.min(first, message.offset)
    last = Math.max(last, message.offset)
  }
  let split = loaded.messages.length
  while (split > start) {
    const message = loaded.messages[split - 1]
    if (message === undefined || message.offset < first) break
    page.delete(message.id)
    split--
  }
  const tail = [...loaded.messages.slice(split), ...page.values()].sort(
    (a, b) => a.offset - b.offset,
  )
  // Cada respuesta avanza al menos un segundo: la siguiente nunca repite la misma petición.
  return {
    from: start > 0 ? rewind : Math.min(loaded.from, from),
    messages: loaded.messages.slice(start, split).concat(tail),
    to: Math.max(loaded.to, list.length === 0 ? from + EMPTY_STEP_S : last, from + 1),
  }
}

export const useReplayChat = (
  videoId: string | undefined,
  channelId: string | undefined,
  time: number,
  enabled: boolean,
  startup?: Startup,
): ChatView => {
  const [chat, setChat] = useState<{ videoId: string; loaded: Loaded }>()
  // El primer render del vídeo nuevo aún tiene los datos del anterior, incluida la posición de la próxima página.
  const loaded = chat && chat.videoId === videoId ? chat.loaded : EMPTY
  const [status, setStatus] = useState<ChatView["status"]>("connecting")
  // Una petición a la vez; la de otro vídeo ya no cuenta (generation). No van atadas al efecto, que se repite cada
  // segundo con la imagen.
  const busy = useRef(false)
  const failedAt = useRef(0)
  const generation = useRef(0)
  const [releasedFor, setReleasedFor] = useState<string>()

  // biome-ignore lint/correctness/useExhaustiveDependencies: otro vídeo, desde cero.
  useEffect(() => {
    generation.current++
    busy.current = false
    failedAt.current = 0
    setChat(undefined)
    setReleasedFor(undefined)
    setStatus("connecting")
  }, [videoId])

  // En una conexión lenta los mensajes, insignias y emotes compiten con el primer fragmento.
  // Esperar solo al abrir el vídeo. En Chrome, si aún faltan datos, reservar hasta tres segundos
  // más para formar un búfer de cinco. Ni una pausa ni el bloqueo del autoplay deben ocultar el chat.
  const waitMs = enabled && loaded === EMPTY && releasedFor !== videoId ? initialDelay(startup) : 0
  useEffect(() => {
    if (!waitMs) return
    const timer = setTimeout(() => setReleasedFor(videoId), waitMs)
    return () => clearTimeout(timer)
  }, [waitMs, videoId])

  const second = Math.floor(time)
  useEffect(() => {
    const vods = window.api.vods
    if (
      waitMs ||
      !enabled ||
      videoId === undefined ||
      channelId === undefined ||
      vods === undefined
    )
      return
    if (busy.current || Date.now() - failedAt.current < RETRY_MS) return
    const jumped = second < loaded.from - 1 || second > loaded.to + JUMP_S
    if (!jumped && loaded.to - second > AHEAD_S) return
    // Sin saltos, se sigue desde lo último pedido; tras un salto, desde el sitio nuevo.
    const from = jumped ? Math.max(0, second - BEFORE_S) : Math.floor(loaded.to) + 1
    const asked = generation.current
    busy.current = true
    vods
      .comments({ channelId, offset: from, videoId })
      .then((list) => {
        if (asked !== generation.current) return
        setChat({ loaded: merge(jumped ? EMPTY : loaded, from, list, second), videoId })
        setStatus("connected")
      })
      .catch(() => {
        if (asked !== generation.current) return
        failedAt.current = Date.now()
        setStatus("error")
      })
      .finally(() => {
        if (asked === generation.current) busy.current = false
      })
  }, [channelId, enabled, loaded, second, videoId, waitMs])

  // Los que ya han pasado, los últimos CHAT_HISTORY, quitando los de arriba por tandas, como en el directo (useChat).
  const end = endAt(loaded.messages, time)
  const messages = useMemo(
    () => loaded.messages.slice(chatWindowStart(end), end),
    [loaded.messages, end],
  )

  return { delay: null, messages, status: enabled ? status : "off" }
}
