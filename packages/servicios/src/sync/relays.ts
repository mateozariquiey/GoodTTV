import { schnorr } from "@noble/curves/secp256k1.js"
import { sha256 } from "@noble/hashes/sha2.js"
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js"
import { z } from "zod"
import type { SyncKeys } from "./codigo"

// Lo mínimo de Nostr para usar sus relays públicos como almacén (D57; NIP-01): un evento es un JSON firmado, y un relay,
// un servidor WebSocket que los guarda y los devuelve. Lo sincronizado va en eventos «reemplazables por dirección»
// (NIP-78, kind 30078): de cada autor y etiqueta «d», el relay conserva solo el último. Cada dispositivo publica en su
// propia dirección, así que ninguno pisa lo de otro.

export const SYNC_KIND = 30078
const DELETION_KIND = 5 // NIP-09: pide a los relays que borren lo de una dirección
// Lo publicado caduca solo en los relays (NIP-40) si nadie lo renueva: un grupo abandonado no se queda ahí para siempre.
export const EXPIRES_S = 90 * 24 * 3600
const MAX_CONTENT = 400_000 // un documento cifrado ocupa unas decenas de KB

const HEX64 = /^[0-9a-f]{64}$/
const EventSchema = z.object({
  content: z.string().max(MAX_CONTENT),
  created_at: z.number().int().nonnegative(),
  id: z.string().regex(HEX64),
  kind: z.number().int(),
  pubkey: z.string().regex(HEX64),
  sig: z.string().regex(/^[0-9a-f]{128}$/),
  tags: z.array(z.array(z.string().max(200)).max(8)).max(8),
})
export type NostrEvent = z.infer<typeof EventSchema>

const utf8 = new TextEncoder()

// El id de un evento es el SHA-256 de sus campos en este orden, y la firma (Schnorr, BIP-340) va sobre el id.
const eventId = (event: Omit<NostrEvent, "id" | "sig">): Uint8Array =>
  sha256(
    utf8.encode(
      JSON.stringify([0, event.pubkey, event.created_at, event.kind, event.tags, event.content]),
    ),
  )

const sign = (keys: SyncKeys, draft: Omit<NostrEvent, "id" | "pubkey" | "sig">): NostrEvent => {
  const unsigned = { ...draft, pubkey: keys.publicKey }
  const id = eventId(unsigned)
  return { ...unsigned, id: bytesToHex(id), sig: bytesToHex(schnorr.sign(id, keys.secretKey)) }
}

// El documento de un dispositivo (su dirección es la etiqueta «d», al azar: nada en el evento dice de qué app es).
export const syncEvent = (
  keys: SyncKeys,
  device: string,
  content: string,
  createdAt: number,
): NostrEvent =>
  sign(keys, {
    content,
    created_at: createdAt,
    kind: SYNC_KIND,
    tags: [
      ["d", device],
      ["expiration", String(createdAt + EXPIRES_S)],
    ],
  })

export const deletionEvent = (keys: SyncKeys, device: string, createdAt: number): NostrEvent =>
  sign(keys, {
    content: "",
    created_at: createdAt,
    kind: DELETION_KIND,
    tags: [
      ["a", `${SYNC_KIND}:${keys.publicKey}:${device}`],
      ["k", String(SYNC_KIND)],
    ],
  })

export const tagOf = (event: NostrEvent, name: string): string | undefined =>
  event.tags.find((tag) => tag[0] === name)?.[1]

// Un evento del grupo tal como lo devuelve un relay, comprobado: de su autor, con su id y su firma. Un relay no puede
// inventarse uno ni cambiarle la fecha a otro. undefined si no lo es.
export const groupEvent = (value: unknown, publicKey: string): NostrEvent | undefined => {
  const parsed = EventSchema.safeParse(value)
  if (!parsed.success) return undefined
  const event = parsed.data
  if (event.pubkey !== publicKey || event.kind !== SYNC_KIND || tagOf(event, "d") === undefined)
    return undefined
  try {
    const id = eventId(event)
    return bytesToHex(id) === event.id &&
      schnorr.verify(hexToBytes(event.sig), id, hexToBytes(event.pubkey))
      ? event
      : undefined
  } catch {
    return undefined
  }
}

// Lo que se usa de un WebSocket: el del navegador (browserSocket), o uno falso en las pruebas.
export type RelaySocket = {
  onclose: (() => void) | null
  onerror: (() => void) | null
  onmessage: ((event: { readonly data: unknown }) => void) | null
  onopen: (() => void) | null
  readonly close: () => void
  readonly send: (data: string) => void
}
export type OpenSocket = (url: string) => RelaySocket

export const browserSocket: OpenSocket = (url) => {
  const socket = new WebSocket(url)
  const relay: RelaySocket = {
    close: () => socket.close(),
    onclose: null,
    onerror: null,
    onmessage: null,
    onopen: null,
    send: (data) => socket.send(data),
  }
  socket.onclose = () => relay.onclose?.()
  socket.onerror = () => relay.onerror?.()
  socket.onmessage = (event) => relay.onmessage?.(event)
  socket.onopen = () => relay.onopen?.()
  return relay
}

export type Relay = {
  readonly url: string
  // Los eventos que tiene de ese autor (sin comprobar: groupEvent). undefined si no contesta a tiempo o no quiere.
  // Con «live», la consulta se queda abierta como suscripción: el relay avisa por ella de cada evento nuevo del grupo
  // en cuanto le llega, sin hueco entre lo leído y lo que venga después. live recibe el evento sin comprobar y dice si
  // era del grupo: si no, la conexión se cierra y se da por perdida.
  readonly query: (
    publicKey: string,
    live?: (value: unknown) => boolean,
  ) => Promise<readonly unknown[] | undefined>
  // Si lo ha aceptado.
  readonly publish: (event: NostrEvent) => Promise<boolean>
  readonly close: () => void
}

const TIMEOUT_MS = 4000
const QUERY_LIMIT = 50 // un evento por dispositivo emparejado: sobra

// Una conexión con un relay: se abre, se pregunta, se publica y se cierra al acabar la ronda, o se queda abierta como
// suscripción (query con live). undefined si no se abre a tiempo. Nada lanza: un relay caído o que contesta otra cosa
// es un relay menos en esa ronda. onLost: la conexión, ya abierta, se ha caído sola (no por close).
export const connectRelay = (
  url: string,
  open: OpenSocket,
  onLost?: () => void,
  timeoutMs = TIMEOUT_MS,
): Promise<Relay | undefined> =>
  new Promise((resolve) => {
    let socket: RelaySocket
    try {
      socket = open(url)
    } catch {
      resolve(undefined)
      return
    }
    // Lo que se espera del relay: el final de una consulta («sub») o la respuesta a un evento publicado (su id).
    const waiting = new Map<string, (answer: unknown) => void>()
    let closed = false
    let opened = false
    const end = (lost: boolean): void => {
      if (closed) return
      closed = true
      clearTimeout(opening)
      for (const settle of waiting.values()) settle(undefined)
      waiting.clear()
      try {
        socket.close()
      } catch {
        // Ya cerrado.
      }
      resolve(undefined) // sin efecto si ya se abrió
      if (lost && opened) onLost?.()
    }
    const opening = setTimeout(() => end(true), timeoutMs)
    // La respuesta a «key», o undefined si no llega a tiempo o se cierra antes.
    const wait = (key: string): Promise<unknown> =>
      new Promise((settle) => {
        const timer = setTimeout(() => {
          waiting.delete(key)
          settle(undefined)
        }, timeoutMs)
        waiting.set(key, (answer) => {
          clearTimeout(timer)
          waiting.delete(key)
          settle(answer)
        })
      })
    const send = (message: unknown): boolean => {
      if (closed) return false
      try {
        socket.send(JSON.stringify(message))
        return true
      } catch {
        return false
      }
    }
    const found: unknown[] = []
    // La suscripción que se queda abierta, desde que el relay acaba de mandar lo guardado (EOSE): se pasa de «armed»
    // a «live» en ese mismo momento, para que nada de lo que llegue después se quede sin atender.
    let armed: ((value: unknown) => boolean) | undefined
    let live: ((value: unknown) => boolean) | undefined
    socket.onmessage = ({ data }) => {
      if (closed) return
      const text = String(data)
      // Más de lo que ocupa un evento del grupo no se mira.
      if (text.length > MAX_CONTENT + 2000) return
      let message: unknown
      try {
        message = JSON.parse(text)
      } catch {
        return
      }
      if (!Array.isArray(message)) return
      const [type, key, value] = message
      if (type === "EVENT" && key === "sub") {
        if (live !== undefined) {
          if (!live(value)) end(true)
        } else if (found.length < QUERY_LIMIT) found.push(value)
      } else if (type === "EOSE" && key === "sub") {
        // Solo la primera vez: un EOSE repetido no deja la suscripción sin atender.
        if (armed !== undefined) {
          live = armed
          armed = undefined
        }
        waiting.get("sub")?.(true)
      } else if (type === "CLOSED" && key === "sub") {
        if (live === undefined) waiting.get("sub")?.(false)
        else end(true)
      } else if (type === "OK" && typeof key === "string") waiting.get(key)?.(value === true)
    }
    socket.onerror = () => end(true)
    socket.onclose = () => end(true)
    socket.onopen = () => {
      opened = true
      clearTimeout(opening)
      resolve({
        close: () => end(false),
        publish: async (event) => {
          if (!send(["EVENT", event])) return false
          return (await wait(event.id)) === true
        },
        query: async (publicKey, watch) => {
          found.length = 0
          const filter = { authors: [publicKey], kinds: [SYNC_KIND], limit: QUERY_LIMIT }
          armed = watch
          if (!send(["REQ", "sub", filter])) return undefined
          const complete = (await wait("sub")) === true
          if (!complete) return undefined
          if (watch === undefined) send(["CLOSE", "sub"])
          return [...found]
        },
        url,
      })
    }
  })
