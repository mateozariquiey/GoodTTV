import type { NostrEvent, OpenSocket, RelaySocket } from "./relays"

type Send = (message: unknown) => void

// Un relay de Nostr en memoria para las pruebas, con lo que usa la sincronización de NIP-01: guarda de cada autor y
// etiqueta «d» el evento más nuevo (con la misma fecha, el de id menor), devuelve los de un autor, avisa de los nuevos a
// las suscripciones abiertas y borra los que pide un evento de borrado (NIP-09). No comprueba firmas: eso lo hace quien
// lee.
export class RelayFalso {
  public readonly events = new Map<string, NostrEvent>()
  public down = false
  // Ni abre ni falla: como un servidor que no contesta.
  public mute = false
  // Lo que tarda en contestar a cada mensaje (ms), y si se calla ante lo que se le publica.
  public slowMs = 0
  public deaf = false
  // Repite el EOSE de cada consulta.
  public twice = false
  // Las conexiones que se le han abierto, y las consultas (REQ) que le han llegado.
  public opened = 0
  public requests = 0
  // Los eventos recibidos, también los rechazados, en orden.
  public readonly received: NostrEvent[] = []
  // Las suscripciones abiertas: a cada una le llega lo que se acepte después.
  readonly #subs = new Set<{
    readonly authors: readonly string[]
    readonly id: unknown
    readonly send: Send
  }>()

  public accept(event: NostrEvent): boolean {
    this.received.push(event)
    if (event.kind === 5) {
      for (const tag of event.tags) {
        const [, pubkey, d] = tag[0] === "a" ? (tag[1] ?? "").split(":") : []
        if (pubkey === event.pubkey) this.events.delete(`${pubkey}:${d}`)
      }
      return true
    }
    const d = event.tags.find((tag) => tag[0] === "d")?.[1]
    const key = `${event.pubkey}:${d}`
    const stored = this.events.get(key)
    const newer =
      stored === undefined ||
      event.created_at > stored.created_at ||
      (event.created_at === stored.created_at && event.id < stored.id)
    if (newer) {
      this.events.set(key, event)
      for (const sub of this.#subs) {
        if (sub.authors.includes(event.pubkey)) sub.send(["EVENT", sub.id, event])
      }
    }
    return newer
  }

  // Manda un evento a las suscripciones abiertas, como un relay que repite algo viejo.
  public replay(event: NostrEvent): void {
    for (const sub of this.#subs) sub.send(["EVENT", sub.id, event])
  }

  public socket(): RelaySocket {
    this.opened += 1
    const send: Send = (message) => {
      const deliver = (): void => socket.onmessage?.({ data: JSON.stringify(message) })
      if (this.slowMs > 0) setTimeout(deliver, this.slowMs)
      else queueMicrotask(deliver)
    }
    const unsubscribe = (id?: unknown): void => {
      for (const sub of this.#subs) {
        if (sub.send === send && (id === undefined || sub.id === id)) this.#subs.delete(sub)
      }
    }
    const socket: RelaySocket = {
      close: () => unsubscribe(),
      onclose: null,
      onerror: null,
      onmessage: null,
      onopen: null,
      send: (data) => {
        const [type, first, filter] = JSON.parse(data) as [
          string,
          unknown,
          { authors?: string[]; limit?: number },
        ]
        if (type === "REQ") {
          this.requests += 1
          // Con limit: 0, nada de lo guardado: solo lo que llegue después.
          for (const event of filter.limit === 0 ? [] : this.events.values()) {
            if (filter.authors?.includes(event.pubkey)) send(["EVENT", first, event])
          }
          send(["EOSE", first])
          if (this.twice) send(["EOSE", first])
          this.#subs.add({ authors: filter.authors ?? [], id: first, send })
        } else if (type === "CLOSE") {
          unsubscribe(first)
        } else if (type === "EVENT") {
          const event = first as NostrEvent
          const accepted = this.accept(event)
          if (!this.deaf) send(["OK", event.id, accepted, ""])
        }
      },
    }
    queueMicrotask(() => {
      if (this.mute) return
      if (this.down) socket.onerror?.()
      else socket.onopen?.()
    })
    return socket
  }
}

// Varios relays por su dirección, como los abre el motor.
export const redFalsa =
  (relays: Readonly<Record<string, RelayFalso>>): OpenSocket =>
  (url) => {
    const relay = relays[url]
    if (relay === undefined) throw new Error(`relay desconocido: ${url}`)
    return relay.socket()
  }
