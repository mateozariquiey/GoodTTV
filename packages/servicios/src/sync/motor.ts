import type {
  PinChange,
  RecentChannel,
  SyncJoinResult,
  SyncStatus,
  VodProgress,
} from "@goodttv/contratos"
import { bytesToHex } from "@noble/hashes/utils.js"
import { z } from "zod"
import type { TextStorage } from "../local-store"
import {
  createSyncCode,
  deriveSyncKeys,
  formatSyncCode,
  openText,
  parseSyncCode,
  type SyncKeys,
  sealText,
} from "./codigo"
import { docText, mergePins, mergeVods, parseDoc, type SyncDoc, sameList } from "./documento"
import {
  browserSocket,
  connectRelay,
  deletionEvent,
  EXPIRES_S,
  groupEvent,
  type NostrEvent,
  type OpenSocket,
  type Relay,
  syncEvent,
  tagOf,
} from "./relays"

// La sincronización entre los dispositivos de una persona (D57): los canales fijados y «Seguir viendo»
// en la extensión y en Android, sin servidor propio. Va cifrado de extremo a extremo por relays públicos de
// Nostr (relays.ts), entre los dispositivos que comparten un código (codigo.ts).
//
// Funciona por rondas: se pregunta a los relays, lo de los demás dispositivos se junta con lo de este (documento.ts), y
// si este tiene algo que los relays no, lo publica en su dirección. Con la página a la vista, además, la conexión con
// la que la ronda lee de cada relay se queda abierta como suscripción: cuando otro dispositivo publica, el relay avisa
// y se lanza una ronda, así que lo del otro llega en un par de segundos. Como cada dispositivo
// guarda y publica su estado entero, que un relay pierda algo no pierde nada: el siguiente que publique lo repone.

// Los relays, elegidos el 28 de noviembre de 2026 entre los que aceptaron y devolvieron eventos de una clave recién
// creada: públicos, gratuitos, sin registro y de cuatro operadores distintos (D57).
export const SYNC_RELAYS: readonly string[] = [
  "wss://nos.lol",
  "wss://relay.primal.net",
  "wss://offchain.pub",
  "wss://nostr.mom",
  "wss://relay.nostr.net",
]

// Lo guardado en este dispositivo que se sincroniza. Lo de otros dispositivos entra con la misma operación de leer,
// juntar y escribir que usan las pantallas, para no pisar lo que cambie mientras la ronda habla con los relays.
export type SyncStores = {
  // El mismo bloqueo entre pestañas que al fijar o desfijar desde la ficha del canal.
  readonly pins: {
    readonly exclusive: <T>(run: () => T) => Promise<T>
    readonly read: () => readonly PinChange[]
    readonly write: (list: readonly PinChange[]) => boolean
  }
  // Junta estos recientes con los de aquí y devuelve los que quedan (LocalStore.mergeRecents).
  readonly recents: (remote: readonly RecentChannel[]) => Promise<{
    readonly changed: boolean
    readonly recents: readonly RecentChannel[]
  }>
  // Por dónde va cada VOD (vod-progress.ts, en @goodttv/interfaz): leer y escribir van seguidos, sin esperas en medio.
  readonly vods: {
    readonly read: () => readonly VodProgress[]
    readonly write: (list: readonly VodProgress[]) => void
  }
}

export type SyncOptions = {
  // Dónde se guardan el código y el estado: común a las pestañas de la extensión, con su bloqueo (TextStorage).
  readonly settings: TextStorage
  readonly stores: SyncStores
  // Si la plataforma deja sincronizar ahora (Firefox: el permiso de datos, que la persona puede retirar cuando quiera).
  // Sin él no sale nada de este dispositivo.
  readonly allowed?: () => Promise<boolean>
  readonly open?: OpenSocket
  readonly relays?: readonly string[]
  readonly now?: () => number
  // Si la página está a la vista, y cuándo cambia. Por defecto, la del documento; sin documento (las pruebas), nunca.
  readonly visibility?: SyncVisibility
}

export type SyncVisibility = {
  readonly visible: () => boolean
  readonly onChange: (listener: () => void) => void
}

const documentVisibility = (): SyncVisibility | undefined =>
  typeof document === "undefined"
    ? undefined
    : {
        onChange: (listener) => document.addEventListener("visibilitychange", listener),
        visible: () => document.visibilityState === "visible",
      }

const SettingsSchema = z.object({
  code: z.string(),
  // La última ronda que trajo algo de otro dispositivo (ms): las demás pestañas vuelven a pintar Inicio al cambiar.
  dataAt: z.number().nullable(),
  // La dirección de este dispositivo en los relays: al azar, sin nada que diga de qué app es.
  device: z.string().regex(/^[0-9a-f]{32}$/),
  problem: z.string().nullable(),
  syncedAt: z.number().nullable(),
})
type Settings = z.infer<typeof SettingsSchema>

export const SYNC_PROBLEMS = {
  denied: "Falta el permiso del navegador para sincronizar. Pulsa «Sincronizar ahora» para darlo.",
  pins: "No se pudieron guardar los canales fijados en este dispositivo.",
  rejected: "Ningún relay ha aceptado lo de este dispositivo. Se volverá a intentar sola.",
  unreachable: "No se pudo conectar con ningún relay. Se volverá a intentar sola.",
} as const

// Entre dos publicaciones seguidas de este dispositivo: lo urgente (abrir un canal, pausar o dejar un vídeo) casi no
// espera; el avance de un vídeo que suena, un minuto.
const URGENT_GAP_MS = 3000
const PACE_GAP_MS = 60_000
const READ_EVERY_MS = 5 * 60_000
// Quien va a abrir un VOD espera como mucho esto a la ronda en curso (settled).
const SETTLE_MS = 1500
// Lo que avisa una suscripción espera esto antes de la ronda: los cinco relays avisan de lo mismo casi a la vez.
const WATCH_WAIT_MS = 300
// Si ningún relay contesta (sin red), a la vista se vuelve a probar pasado esto, sin esperar a la ronda de los 5 min.
const RETRY_MS = 60_000
// Desde que contesta el primer relay, lo que se espera a los demás: uno lento o caído no retrasa la ronda.
const GRACE_MS = 600
// La fecha de un evento propio no puede ir más allá de esto por delante: los relays lo rechazan (15 min casi todos).
const AHEAD_S = 600
// Lo que caduca en menos de esto se vuelve a publicar aunque no haya cambiado.
const RENEW_S = EXPIRES_S / 3

type Change = "datos" | "estado"

// A cuáles relays se espera lo que tarden: a todos (unirse), o solo a los que han avisado de algo nuevo.
type Wait = "todos" | undefined

// Espera a las tareas, pero desde la primera que sale bien, solo GRACE_MS más: un relay lento o que no contesta no
// retrasa la ronda. A las «required» se las espera siempre, lo que tarden.
const settleSoon = async (
  tasks: readonly Promise<boolean>[],
  required: (index: number) => boolean = () => false,
): Promise<void> => {
  let hit = (): void => undefined
  const first = new Promise<void>((resolve) => {
    hit = resolve
  })
  const each = tasks.map(async (task) => {
    if (await task) hit()
  })
  const grace = first.then(
    () =>
      new Promise<void>((resolve) => {
        setTimeout(resolve, GRACE_MS)
      }),
  )
  const must = Promise.all(each.filter((_, index) => required(index)))
  await Promise.race([Promise.all(each), Promise.all([must, grace])])
}

const newDevice = (): string => bytesToHex(crypto.getRandomValues(new Uint8Array(16)))

const toStatus = (settings: Settings | undefined): SyncStatus =>
  settings === undefined
    ? { kind: "off" }
    : { code: settings.code, kind: "on", problem: settings.problem, syncedAt: settings.syncedAt }

// Lo que ha contestado un relay, ya comprobado.
type Answer = { readonly events: readonly NostrEvent[]; readonly relay: Relay }

export class Sync {
  readonly #settings: TextStorage
  readonly #stores: SyncStores
  readonly #open: OpenSocket
  readonly #relays: readonly string[]
  readonly #now: () => number
  readonly #allowed: (() => Promise<boolean>) | undefined
  readonly #visibility: SyncVisibility | undefined
  // Las conexiones que se han quedado abiertas como suscripción, por relay. Una ronda las deja ahí cuando ya ha
  // acabado con ellas. #watchEpoch cambia cada vez que se cierran todas: las que una ronda tuviera a medias entonces
  // ya no se quedan, ni atienden lo que les llegue.
  readonly #watchers = new Map<string, Relay>()
  #watchEpoch = 0
  // Los relays que han avisado de algo nuevo: la ronda que lanzan los espera.
  readonly #notified = new Set<string>()
  // La fecha del último evento conocido de cada dirección del grupo (su etiqueta «d»), por una ronda o por un aviso.
  // Un aviso solo cuenta si trae algo más nuevo: ni el eco de lo que publica este dispositivo ni un relay que repita
  // eventos viejos lanzan rondas.
  readonly #newest = new Map<string, number>()
  #newestOf: string | undefined // de qué grupo son
  // Hay una ronda pedida por un aviso que aún no ha empezado: como mucho una en espera.
  #poked = false
  #poke: ReturnType<typeof setTimeout> | undefined
  #retry: ReturnType<typeof setTimeout> | undefined
  readonly #listeners = new Set<(change: Change) => void>()
  #keys: { readonly code: string; readonly keys: SyncKeys } | undefined
  #operations: Promise<unknown> = Promise.resolve()
  #timer: { readonly at: number; readonly id: ReturnType<typeof setTimeout> } | undefined
  #pinFailureDevice: string | undefined
  #lastRoundAt = 0
  #started = false

  public constructor(options: SyncOptions) {
    this.#settings = options.settings
    this.#stores = options.stores
    this.#open = options.open ?? browserSocket
    this.#relays = options.relays ?? SYNC_RELAYS
    this.#now = options.now ?? Date.now
    this.#allowed = options.allowed
    this.#visibility = options.visibility ?? documentVisibility()
  }

  // Al cargar la página: una primera ronda, otra al volver a verse y, a la vista, una cada 5 min por si una suscripción
  // se ha quedado muda. Oculta, las suscripciones se cierran: nadie mira.
  public start(): void {
    if (this.#started) return
    this.#started = true
    void this.#round()
    const visibility = this.#visibility
    if (visibility === undefined) return
    visibility.onChange(() => {
      // Al volver, lo del otro dispositivo. Al ocultarse, lo que estuviera esperando su turno sale ya.
      if (visibility.visible() || this.#timer !== undefined) {
        clearTimeout(this.#timer?.id)
        this.#timer = undefined
        void this.#round()
      }
      if (!visibility.visible()) this.#unwatch()
    })
    setInterval(() => {
      if (visibility.visible()) void this.#round()
    }, READ_EVERY_MS)
  }

  public onChange(listener: (change: Change) => void): () => void {
    this.#listeners.add(listener)
    return () => {
      this.#listeners.delete(listener)
    }
  }

  public async status(): Promise<SyncStatus> {
    const settings = await this.#load()
    // Desactivada (quizá desde otra pestaña) o sin permiso: las suscripciones de esta no se quedan abiertas.
    if (settings === undefined || !(await this.#permitted())) this.#unwatch()
    return toStatus(settings)
  }

  // Lo guardado aquí ha cambiado: se publica enseguida (urgent: al abrir un canal, o al pausar o dejar un vídeo) o al
  // ritmo de la reproducción (el avance de un vídeo que suena). Sin sincronización activada, la ronda no hace nada.
  public changed(urgent: boolean): void {
    const now = this.#now()
    // Math.min: si el reloj ha ido hacia atrás, la última ronda no queda en el futuro.
    const last = Math.min(this.#lastRoundAt, now)
    const at = Math.max(now + 200, last + (urgent ? URGENT_GAP_MS : PACE_GAP_MS))
    if (this.#timer !== undefined && this.#timer.at <= at) return
    clearTimeout(this.#timer?.id)
    const id = setTimeout(() => {
      this.#timer = undefined
      void this.#round()
    }, at - now)
    this.#timer = { at, id }
  }

  // Cuando acaba lo que haya en curso, o tras un plazo corto: quien va a decidir dónde reanudar un VOD espera a que
  // llegue lo del otro dispositivo, sin quedarse colgado si los relays tardan.
  public settled(): Promise<void> {
    const done = this.#operations.then(
      () => undefined,
      () => undefined,
    )
    return Promise.race([
      done,
      new Promise<void>((resolve) => {
        setTimeout(resolve, SETTLE_MS)
      }),
    ])
  }

  // Activa la sincronización en este dispositivo con un código nuevo, y publica ya lo de aquí: el otro dispositivo,
  // al unirse, tiene que encontrar algo.
  public enable(): Promise<SyncStatus> {
    return this.#serialize(async () => {
      const current = await this.#load()
      if (current !== undefined) return toStatus(current)
      await this.#save({
        code: createSyncCode(),
        dataAt: null,
        device: newDevice(),
        problem: null,
        syncedAt: null,
      })
      await this.#sync()
      this.#emit("estado")
      return toStatus(await this.#load())
    })
  }

  // Se une con el código de otro dispositivo, si algún relay tiene algo publicado con él: una errata o un código de
  // un grupo que ya no existe no dejan a este dispositivo sincronizando con nadie.
  public join(text: string): Promise<SyncJoinResult> {
    return this.#serialize(async (): Promise<SyncJoinResult> => {
      const secret = parseSyncCode(text)
      if (secret === undefined) return { joined: false, reason: "codigo" }
      // Ya activada (desde otra pestaña, mientras tanto): se queda con el grupo que tiene.
      const current = await this.#load()
      if (current !== undefined) return { joined: true, status: toStatus(current) }
      const code = formatSyncCode(secret)
      const keys = await this.#keysFor(code)
      // Sin prisa, a todos los relays: lo publicado puede estar solo en el más lento. Y sin dejar nada abierto: aún
      // no es de este grupo.
      const asked = await this.#ask(keys, "todos", false)
      try {
        if (asked.answers.length === 0) return { joined: false, reason: "red" }
        const docs = await this.#docs(asked.answers, keys)
        if (docs.size === 0) return { joined: false, reason: "vacio" }
      } finally {
        asked.close()
      }
      await this.#save({ code, dataAt: null, device: newDevice(), problem: null, syncedAt: null })
      // La primera ronda, también sin prisa: trae ya todo lo del grupo.
      await this.#sync("todos")
      this.#emit("estado")
      return { joined: true, status: toStatus(await this.#load()) }
    })
  }

  // Deja de sincronizar en este dispositivo: olvida el código y pide a los relays que borren lo que publicó. Lo
  // guardado aquí se queda, y los demás dispositivos siguen entre ellos.
  public disable(): Promise<SyncStatus> {
    return this.#serialize(async () => {
      this.#unwatch()
      const current = await this.#load()
      if (current === undefined) return toStatus(undefined)
      await this.#settings.write("")
      this.#emit("estado")
      const keys = await this.#keysFor(current.code)
      const relays = await this.#connect()
      const event = deletionEvent(keys, current.device, Math.floor(this.#now() / 1000))
      await Promise.all(relays.map((relay) => relay.publish(event)))
      for (const relay of relays) relay.close()
      return toStatus(undefined)
    })
  }

  // «Sincronizar ahora», desde Ajustes.
  public async now(): Promise<SyncStatus> {
    await this.#round()
    return this.status()
  }

  #emit(change: Change): void {
    for (const listener of this.#listeners) listener(change)
  }

  #round(wait?: Wait): Promise<void> {
    return this.#serialize(() => this.#sync(wait)).catch(() => undefined)
  }

  // Una ronda. Dentro de #serialize: una a la vez, también entre las pestañas de la extensión.
  async #sync(wait?: Wait): Promise<void> {
    // También sin activar: así, el avance de un VOD pregunta una vez por minuto, y no a cada guardado.
    this.#lastRoundAt = this.#now()
    this.#poked = false
    // Los relays que han avisado, hasta ahora: esta ronda los espera.
    const notified = new Set(this.#notified)
    this.#notified.clear()
    const settings = await this.#load()
    // Las claves, antes de mirar el permiso: entre comprobarlo y conectar no queda ninguna espera.
    const keys = settings === undefined ? undefined : await this.#keysFor(settings.code)
    if (settings === undefined || keys === undefined || !(await this.#permitted())) {
      this.#unwatch()
      if (settings !== undefined) await this.#finish({ ...settings, problem: SYNC_PROBLEMS.denied })
      return
    }
    // Lo último conocido de cada dirección y las suscripciones son de un grupo: con otro código, se empieza de cero.
    if (this.#newestOf !== keys.publicKey) {
      this.#unwatch()
      this.#newest.clear()
      this.#newestOf = keys.publicKey
    }
    const { answers, close, keep } = await this.#ask(keys, wait === "todos" ? "todos" : notified)
    try {
      if (answers.length === 0) {
        const kept = await this.#finish({ ...settings, problem: SYNC_PROBLEMS.unreachable })
        if (!kept) this.#unwatch()
        else this.#retryLater()
        return
      }
      for (const event of answers.flatMap((answer) => answer.events)) this.#isNews(event)
      const docs = await this.#docs(answers, keys)
      const remote = [...docs.values()].map((each) => each.doc)
      // Lo de los demás entra en lo de aquí, y lo que queda es lo que este dispositivo publica.
      const recents = await this.#stores.recents(remote.flatMap((doc) => doc.recents))
      // Lo de aquí, en el mismo orden que lo juntado, para ver si cambia.
      const localVods = mergeVods([this.#stores.vods.read()])
      const vods = mergeVods([localVods, ...remote.map((doc) => doc.vods)])
      const vodsChanged = !sameList(localVods, vods)
      if (vodsChanged) this.#stores.vods.write(vods)
      const store = this.#stores.pins
      const pins = await store.exclusive(() => {
        const local = store.read()
        const merged = mergePins([local, ...remote.map((doc) => doc.pins ?? [])])
        if (!sameList(local, merged) && !store.write(merged)) return undefined
        return merged
      })
      // Los fijados avisan directamente al escribir, sin volver a cargar recientes y vídeos.
      const changed = recents.changed || vodsChanged

      if (pins === undefined) {
        await this.#finish(
          {
            ...settings,
            dataAt: changed ? this.#now() : settings.dataAt,
            problem: SYNC_PROBLEMS.pins,
          },
          changed,
        )
        this.#retryLater()
        return
      }
      const text = docText({ pins, recents: recents.recents, vods })
      const nowS = Math.floor(this.#now() / 1000)
      let { device } = settings
      // Lo último que este dispositivo tiene publicado, en cualquier relay.
      let own = answers
        .flatMap((answer) => answer.events)
        .filter((event) => tagOf(event, "d") === device)
        .sort((a, b) => b.created_at - a.created_at)[0]
      // Publicado con el reloj adelantado: para sustituirlo haría falta una fecha aún más futura, que los relays
      // rechazan. Este dispositivo pasa a otra dirección, y lo de la vieja caduca solo.
      if (own !== undefined && own.created_at > nowS + AHEAD_S) {
        device = newDevice()
        own = undefined
      }
      // Si no ha cambiado ni está cerca de caducar, el mismo evento, solo a los relays que no lo tengan. Si no, uno
      // nuevo a todos.
      const current =
        own !== undefined &&
        docs.get(own.id)?.text === text &&
        Number(tagOf(own, "expiration")) - nowS > RENEW_S
          ? own
          : undefined
      const event =
        current ??
        syncEvent(
          keys,
          device,
          await sealText(keys, text),
          Math.max(nowS, (own?.created_at ?? 0) + 1),
        )
      const behind = answers.filter((answer) => !answer.events.some((each) => each.id === event.id))
      // El permiso, otra vez justo antes de enviar: pueden haberlo retirado mientras la ronda leía.
      if (behind.length > 0 && !(await this.#permitted())) {
        this.#unwatch()
        await this.#finish({ ...settings, problem: SYNC_PROBLEMS.denied }, changed)
        return
      }
      // Lo que se va a publicar ya es conocido: su eco por las suscripciones no pide otra ronda.
      this.#isNews(event)
      let accepted = false
      await settleSoon(
        behind.map(async (answer) => {
          const ok = await answer.relay.publish(event)
          accepted ||= ok
          return ok
        }),
      )
      const published = behind.length < answers.length || accepted
      const saved = await this.#finish(
        {
          ...settings,
          dataAt: changed ? this.#now() : settings.dataAt,
          device,
          problem: published ? null : SYNC_PROBLEMS.rejected,
          syncedAt: this.#now(),
        },
        changed,
      )
      // Mientras tanto se ha dejado de sincronizar o cambiado de código: esas suscripciones ya no valen. Si no, las
      // conexiones de esta ronda se quedan abiertas como suscripción, ahora que ya ha publicado por ellas.
      if (!saved) this.#unwatch()
      else keep()
    } finally {
      close()
    }
  }

  // Sin relays (sin red, o se han caído todas las suscripciones), a la vista se vuelve a probar al minuto.
  #retryLater(): void {
    if (this.#visibility?.visible() !== true) return
    this.#retry ??= setTimeout(() => {
      this.#retry = undefined
      if (this.#visibility?.visible() === true) void this.#round()
    }, RETRY_MS)
  }

  // Si el evento es más nuevo que lo último conocido de su dirección, y lo apunta.
  #isNews(event: NostrEvent): boolean {
    const address = tagOf(event, "d") ?? ""
    const known = this.#newest.get(address)
    // Una dirección por dispositivo emparejado. Con muchas más, las nuevas no cuentan como noticia: las leerá una ronda.
    if (known === undefined ? this.#newest.size >= 64 : event.created_at <= known) return false
    this.#newest.set(address, event.created_at)
    return true
  }

  // Lo que llega por una suscripción. Un evento del grupo más nuevo que lo conocido lanza una ronda, que espera al
  // relay que ha avisado. false si no es del grupo: ese relay se queda sin suscripción hasta la siguiente ronda.
  #notice(url: string, keys: SyncKeys, value: unknown): boolean {
    const event = groupEvent(value, keys.publicKey)
    if (event === undefined) return false
    const expired = Number(tagOf(event, "expiration")) <= Math.floor(this.#now() / 1000)
    if (expired || !this.#isNews(event)) return true
    this.#notified.add(url)
    if (this.#poked || this.#poke !== undefined) return true
    this.#poked = true
    this.#poke = setTimeout(() => {
      this.#poke = undefined
      void this.#round()
    }, WATCH_WAIT_MS)
    return true
  }

  // Cierra las suscripciones y olvida lo que tuvieran pendiente.
  #unwatch(): void {
    this.#watchEpoch += 1
    clearTimeout(this.#poke)
    this.#poke = undefined
    this.#poked = false
    clearTimeout(this.#retry)
    this.#retry = undefined
    this.#notified.clear()
    for (const relay of this.#watchers.values()) relay.close()
    this.#watchers.clear()
  }

  // Guarda cómo fue la ronda, salvo que mientras tanto se haya dejado de sincronizar o cambiado de código.
  async #finish(next: Settings, changed = false): Promise<boolean> {
    const current = await this.#load()
    if (current?.code !== next.code) return false
    try {
      await this.#save(next)
      this.#pinFailureDevice = undefined
    } catch (error) {
      // En Android los ajustes comparten espacio con los fijados. Si ni siquiera cabe el aviso,
      // Ajustes lo muestra de memoria hasta que se pueda guardar la siguiente ronda.
      if (next.problem !== SYNC_PROBLEMS.pins) throw error
      this.#pinFailureDevice = next.device
    }
    if (changed) this.#emit("datos")
    this.#emit("estado")
    return true
  }

  async #permitted(): Promise<boolean> {
    return this.#allowed === undefined || (await this.#allowed())
  }

  async #connect(): Promise<readonly Relay[]> {
    const relays = await Promise.all(this.#relays.map((url) => connectRelay(url, this.#open)))
    return relays.filter((relay) => relay !== undefined)
  }

  // Lo que tiene cada relay del grupo: solo de los que contestan, y solo eventos comprobados y sin caducar. Desde la
  // primera respuesta, los demás tienen un plazo corto (GRACE_MS): el que tarda se queda fuera de esta ronda, y se
  // pondrá al día en otra (wait: a quiénes se espera lo que tarden).
  // Con la página a la vista (y watch), la consulta a cada relay que aún no tiene suscripción se queda abierta: el
  // relay sigue avisando por ella de lo que llegue después de lo leído, sin hueco. Esas conexiones no pasan a
  // #watchers hasta keep(), cuando la ronda ha acabado de publicar por ellas, así que ocultar la página a media ronda
  // no se las cierra. Las de un relay que contesta tarde se quedan cuando contesta, con lo que traiga como aviso.
  // close cierra las demás, también las que lleguen tarde.
  async #ask(
    keys: SyncKeys,
    wait: "todos" | ReadonlySet<string>,
    watch = true,
  ): Promise<{
    readonly answers: readonly Answer[]
    readonly close: () => void
    readonly keep: () => void
  }> {
    const nowS = Math.floor(this.#now() / 1000)
    const epoch = this.#watchEpoch
    // Si esta conexión puede seguir (o quedarse) como suscripción: nada las ha cerrado todas y la página se ve.
    const current = (): boolean =>
      epoch === this.#watchEpoch && this.#visibility?.visible() === true
    const relays: Relay[] = []
    const candidates: {
      readonly relay: Relay
      readonly state: { lost: boolean }
      readonly url: string
    }[] = []
    const answers: Answer[] = []
    const settle = (url: string, relay: Relay, state: { readonly lost: boolean }): boolean => {
      if (state.lost || !current() || this.#watchers.has(url)) return false
      this.#watchers.set(url, relay)
      return true
    }
    let done = false
    await settleSoon(
      this.#relays.map(async (url) => {
        const live = watch && current() && !this.#watchers.has(url)
        const state = { lost: false }
        const held: { relay?: Relay } = {}
        const relay = await connectRelay(url, this.#open, () => {
          state.lost = true
          if (held.relay === undefined || this.#watchers.get(url) !== held.relay) return
          this.#watchers.delete(url)
          // Sin ninguna suscripción en pie, no se espera a la ronda de los 5 min.
          if (this.#watchers.size === 0) this.#retryLater()
        })
        if (relay === undefined) return false
        held.relay = relay
        // Las que solo leen las cierra la ronda al acabar. Las que pueden quedarse, quien decida que no se quedan.
        if (!live) relays.push(relay)
        // El permiso, otra vez justo antes de preguntar: pueden haberlo retirado mientras se abría la conexión.
        const allowed = await this.#permitted()
        // O ha llegado tarde y ya no hace falta: la ronda acabó y no se va a quedar (no es de las que se quedan, las
        // suscripciones se han cerrado mientras tanto, o ese relay ya tiene una). Se mira después del permiso, sin
        // ninguna espera hasta preguntar: si mientras tanto se ha dejado de sincronizar, no sale ni la pregunta.
        if (!allowed || (done && (!live || !current() || this.#watchers.has(url)))) {
          relay.close()
          return false
        }
        const found = await relay.query(
          keys.publicKey,
          live ? (value) => (current() ? this.#notice(url, keys, value) : true) : undefined,
        )
        if (found === undefined) {
          relay.close()
          return false
        }
        if (done) {
          // Ha contestado tarde: la ronda ya no cuenta con ella, pero se queda como suscripción, y lo que traía
          // guardado se mira como un aviso (si es nuevo, lanza otra ronda).
          if (!live || !settle(url, relay, state)) relay.close()
          else for (const value of found) this.#notice(url, keys, value)
          return false
        }
        const events = found.flatMap((value) => {
          const event = groupEvent(value, keys.publicKey)
          // Un relay que no borra lo caducado (NIP-40) no lo devuelve a la vida.
          return event === undefined || Number(tagOf(event, "expiration")) <= nowS ? [] : [event]
        })
        if (live) candidates.push({ relay, state, url })
        answers.push({ events, relay })
        return true
      }),
      (index) => wait === "todos" || wait.has(this.#relays[index] ?? ""),
    )
    done = true
    let kept: readonly Relay[] = []
    return {
      answers: [...answers],
      close: () => {
        for (const relay of relays) relay.close()
        for (const { relay } of candidates) if (!kept.includes(relay)) relay.close()
      },
      keep: () => {
        kept = candidates
          .filter(({ relay, state, url }) => settle(url, relay, state))
          .map(({ relay }) => relay)
        // Si todas se han caído mientras la ronda publicaba, no se espera a la ronda de los 5 min.
        if (current() && this.#watchers.size === 0) this.#retryLater()
      },
    }
  }

  // Los documentos que hay en los relays, por evento: lo que se descifra con el código y tiene la forma esperada.
  async #docs(
    answers: readonly Answer[],
    keys: SyncKeys,
  ): Promise<ReadonlyMap<string, { readonly doc: SyncDoc; readonly text: string }>> {
    const docs = new Map<string, { readonly doc: SyncDoc; readonly text: string }>()
    for (const event of answers.flatMap((answer) => answer.events)) {
      if (docs.has(event.id)) continue
      const text = await openText(keys, event.content)
      const doc = text === undefined ? undefined : parseDoc(text, this.#now())
      if (text !== undefined && doc !== undefined) docs.set(event.id, { doc, text })
    }
    return docs
  }

  async #keysFor(code: string): Promise<SyncKeys> {
    if (this.#keys?.code === code) return this.#keys.keys
    const secret = parseSyncCode(code)
    // No llega: lo guardado solo vale con un código de verdad (#load), y join lo comprueba antes.
    if (secret === undefined) throw new TypeError("sync")
    const keys = await deriveSyncKeys(secret)
    this.#keys = { code, keys }
    return keys
  }

  async #load(): Promise<Settings | undefined> {
    const text = await this.#settings.read()
    if (text === undefined || text === "") return undefined
    try {
      const parsed = SettingsSchema.safeParse(JSON.parse(text))
      // Sin un código de verdad (lo guardado, dañado), como sin activar.
      if (!parsed.success || parseSyncCode(parsed.data.code) === undefined) return undefined
      return parsed.data.device === this.#pinFailureDevice
        ? { ...parsed.data, problem: SYNC_PROBLEMS.pins }
        : parsed.data
    } catch {
      return undefined
    }
  }

  #save(settings: Settings): Promise<void> {
    return this.#settings.write(JSON.stringify(settings))
  }

  #serialize<Result>(operation: () => Promise<Result>): Promise<Result> {
    const exclusive = this.#settings.exclusive
    const run = exclusive === undefined ? operation : () => exclusive(operation)
    const result = this.#operations.then(run, run)
    this.#operations = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }
}
