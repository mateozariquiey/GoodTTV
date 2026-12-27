import type { PinChange, RecentChannel, VodProgress } from "@goodttv/contratos"
import { describe, expect, it } from "vitest"
import { LocalStore, type TextStorage } from "../local-store"
import { deriveSyncKeys, openText, parseSyncCode } from "./codigo"
import { SYNC_PROBLEMS, Sync, type SyncVisibility } from "./motor"
import { RelayFalso, redFalsa } from "./relay-falso"
import { syncEvent, tagOf } from "./relays"

// Dos dispositivos de la misma persona (el navegador y el teléfono), cada uno con lo suyo guardado, y los relays que
// comparten. Los plazos son los de verdad, así que los grupos que los esperan van con describe.concurrent: cada prueba
// tiene sus propios relays, reloj y dispositivos (world), y una detrás de otra sumaban 16 s.

const memory = (storage?: { full: boolean }): TextStorage => {
  let text: string | undefined
  return {
    read: async () => text,
    write: async (next) => {
      if (storage?.full) throw new DOMException("Sin espacio", "QuotaExceededError")
      text = next
    },
  }
}

const recent = (login: string, watchedAt: number): RecentChannel => ({
  displayName: login,
  login,
  watchedAt,
})

const vod = (id: string, at: number, updatedAt: number): VodProgress => ({
  at,
  createdAt: "2026-11-01T10:00:00Z",
  displayName: "Canal",
  id,
  login: "canal",
  seconds: 3600,
  thumbnail: null,
  title: "Un vídeo",
  updatedAt,
})

const START = 1_800_000_000_000

const world = (names: readonly string[] = ["wss://uno", "wss://dos", "wss://tres"]) => {
  const relays = Object.fromEntries(names.map((name) => [name, new RelayFalso()]))
  const clock = { now: START }
  const device = (allowed?: () => Promise<boolean>, visible: boolean | SyncVisibility = false) => {
    const local = new LocalStore(memory())
    let vods: readonly VodProgress[] = []
    let pins: readonly PinChange[] = []
    const storage = { full: false }
    const settingsStorage = { full: false }
    const sync = new Sync({
      ...(allowed === undefined ? {} : { allowed }),
      ...(visible === false
        ? {}
        : {
            visibility:
              visible === true ? { onChange: () => undefined, visible: () => true } : visible,
          }),
      now: () => clock.now,
      open: redFalsa(relays),
      relays: names,
      settings: memory(settingsStorage),
      stores: {
        pins: {
          exclusive: async (run) => run(),
          read: () => pins,
          write: (list) => {
            if (storage.full) return false
            pins = list
            return true
          },
        },
        recents: (remote) => local.mergeRecents(remote),
        vods: {
          read: () => vods,
          write: (list) => {
            vods = list
          },
        },
      },
    })
    return {
      local,
      storage,
      settingsStorage,
      logins: async () => (await local.recents()).map((each) => each.login),
      pins: () => pins.filter((pin) => pin.pinned).map((pin) => pin.login),
      setPin: (login: string, pinned: boolean) => {
        pins = [
          { login, pinned, updatedAt: clock.now },
          ...pins.filter((pin) => pin.login !== login),
        ]
      },
      setVods: (list: readonly VodProgress[]) => {
        vods = list
      },
      sync,
      vods: () => vods,
    }
  }
  return { clock, device, relays: Object.values(relays) }
}

const codeOf = async (sync: Sync): Promise<string> => {
  const status = await sync.status()
  if (status.kind !== "on") throw new Error("sin activar")
  return status.code
}

describe("la sincronización entre dos dispositivos", () => {
  it("lo que se ve en uno aparece en el otro, en los dos sentidos", async () => {
    const { clock, device } = world()
    const [pc, phone] = [device(), device()]
    await pc.local.addRecent(recent("ibai", clock.now))
    pc.setVods([vod("1", 1800, clock.now)])
    await pc.sync.enable()

    await phone.local.addRecent(recent("rubius", clock.now - 1000))
    const joined = await phone.sync.join(await codeOf(pc.sync))
    expect(joined.joined).toBe(true)
    expect(await phone.logins()).toEqual(["ibai", "rubius"])
    expect(phone.vods().map((each) => [each.id, each.at])).toEqual([["1", 1800]])

    // El teléfono sigue el vídeo y abre otro canal: al volver al PC, está.
    clock.now += 60_000
    phone.setVods([vod("1", 2400, clock.now)])
    await phone.local.addRecent(recent("auronplay", clock.now))
    await phone.sync.now()
    await pc.sync.now()
    expect(await pc.logins()).toEqual(["auronplay", "ibai", "rubius"])
    expect(pc.vods()[0]?.at).toBe(2400)
  })

  it.each([false, true])(
    "recupera la baja al volver a tener espacio (ajustes llenos: %s)",
    async (full) => {
      const { clock, device } = world()
      const [pc, phone] = [device(), device()]
      pc.setPin("uno", true)
      await pc.sync.enable()
      await phone.sync.join(await codeOf(pc.sync))
      phone.storage.full = true
      phone.settingsStorage.full = full
      clock.now += 1000
      pc.setPin("uno", false)
      await pc.sync.now()
      expect(await phone.sync.now()).toMatchObject({ problem: SYNC_PROBLEMS.pins, syncedAt: START })
      expect(phone.pins()).toEqual(["uno"])
      phone.storage.full = false
      phone.settingsStorage.full = false
      expect(await phone.sync.now()).toMatchObject({ problem: null, syncedAt: clock.now })
      expect(phone.pins()).toEqual([])
    },
  )

  it("desfijar se conserva al volver otro que aún lo tenía fijado y fijó un canal distinto", async () => {
    const { clock, device } = world()
    const [pc, phone] = [device(), device()]
    pc.setPin("uno", true)
    await pc.sync.enable()
    const code = await codeOf(pc.sync)
    await phone.sync.join(code)
    expect(phone.pins()).toEqual(["uno"])
    clock.now += 1000
    phone.setPin("uno", false)
    pc.setPin("dos", true)
    await phone.sync.now()
    await pc.sync.now()
    expect(pc.pins()).toEqual(["dos"])
    const tablet = device()
    await tablet.sync.join(code)
    expect(tablet.pins()).toEqual(["dos"])
    clock.now += 1000
    tablet.setPin("uno", true)
    await tablet.sync.now()
    await phone.sync.now()
    expect(phone.pins()).toEqual(["uno", "dos"])
  })

  it("avisa de lo que trae de otro dispositivo, y no cuando no trae nada", async () => {
    const { clock, device } = world()
    const [pc, phone] = [device(), device()]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    const changes: string[] = []
    pc.sync.onChange((change) => changes.push(change))
    await pc.sync.now()
    expect(changes).toEqual(["estado"])
    clock.now += 1000
    await phone.local.addRecent(recent("ibai", clock.now))
    await phone.sync.now()
    await pc.sync.now()
    expect(changes).toEqual(["estado", "datos", "estado"])
  })

  it("dos que publican a la vez no se pisan: cada uno tiene su dirección", async () => {
    const { clock, device, relays } = world()
    const [pc, phone] = [device(), device()]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    await pc.local.addRecent(recent("uno", clock.now))
    await phone.local.addRecent(recent("dos", clock.now))
    await Promise.all([pc.sync.now(), phone.sync.now()])
    // Un tercero que llega después lo ve todo, aunque los otros dos no hayan vuelto a abrir.
    const tablet = device()
    await tablet.sync.join(await codeOf(pc.sync))
    expect((await tablet.logins()).sort()).toEqual(["dos", "uno"])
    expect(relays[0]?.events.size).toBe(3)
  })

  it("sin nada nuevo no publica, y a un relay que lo ha perdido le repone el mismo evento", async () => {
    const { device, relays } = world()
    const pc = device()
    await pc.local.addRecent(recent("ibai", START))
    await pc.sync.enable()
    const published = relays.map((relay) => relay.received.length)
    await pc.sync.now()
    expect(relays.map((relay) => relay.received.length)).toEqual(published)

    const [event] = [...(relays[0]?.events.values() ?? [])]
    relays[1]?.events.clear()
    await pc.sync.now()
    expect([...(relays[1]?.events.values() ?? [])]).toEqual([event])
    expect(relays[0]?.received.length).toBe(published[0])
  })

  it("lo que ve un relay no dice qué se ve ni de qué app es, y caduca solo", async () => {
    const { device, relays } = world()
    const pc = device()
    await pc.local.addRecent(recent("ibai", START))
    await pc.sync.enable()
    const [event] = [...(relays[0]?.events.values() ?? [])]
    expect(JSON.stringify(event)).not.toMatch(/ibai|goodttv/i)
    expect(tagOf(event as never, "d")).toMatch(/^[0-9a-f]{32}$/)
    expect(Number(tagOf(event as never, "expiration"))).toBe(START / 1000 + 90 * 24 * 3600)
    const secret = parseSyncCode(await codeOf(pc.sync))
    const keys = await deriveSyncKeys(secret ?? new Uint8Array())
    expect(await openText(keys, event?.content ?? "")).toContain("ibai")
  })

  it("un relay no puede colar un evento ni cambiarle la fecha a uno bueno", async () => {
    const { clock, device, relays } = world(["wss://uno"])
    const [pc, phone] = [device(), device()]
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.enable()
    const [relay] = relays
    const [good] = [...(relay?.events.values() ?? [])]
    if (relay === undefined || good === undefined) throw new Error("sin evento")
    // Con otra clave (quien no tiene el código) y con la buena pero retocado.
    const stranger = await deriveSyncKeys(new Uint8Array(15).fill(9))
    const forged = { ...syncEvent(stranger, "f".repeat(32), good.content, 5), pubkey: good.pubkey }
    relay.events.set("colado", forged)
    relay.events.set("retocado", { ...good, created_at: good.created_at + 999_999 })
    await phone.sync.join(await codeOf(pc.sync))
    expect(await phone.logins()).toEqual(["ibai"])
    // La fecha retocada no arrastra a la del teléfono.
    const mine = relay.received.at(-1)
    expect(mine?.created_at).toBe(Math.floor(clock.now / 1000))
  })

  it("lo publicado con el reloj adelantado se deja en su dirección, y se sigue en otra", async () => {
    const { clock, device, relays } = world(["wss://uno"])
    const pc = device()
    clock.now = START + 3 * 3_600_000
    await pc.sync.enable()
    const [relay] = relays
    const before = [...(relay?.events.keys() ?? [])]
    clock.now = START // el reloj, corregido
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.now()
    const after = [...(relay?.events.keys() ?? [])]
    expect(after).toHaveLength(2)
    expect(after).toContain(before[0])
    expect(relay?.received.at(-1)?.created_at).toBe(START / 1000)
    expect((await pc.sync.status()).kind).toBe("on")
  })
})

describe.concurrent("con la página a la vista", () => {
  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

  const opened = (relays: readonly RelayFalso[]): number =>
    relays.reduce((total, relay) => total + relay.opened, 0)

  it("lo que publica otro dispositivo llega solo, con una sola ronda", async () => {
    const { clock, device, relays } = world()
    const [pc, phone] = [device(), device(undefined, true)]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    const changes: string[] = []
    phone.sync.onChange((change) => changes.push(change))
    clock.now += 60_000
    await pc.local.addRecent(recent("ibai", clock.now))
    const before = opened(relays)
    await pc.sync.now()
    await wait(500)
    await phone.sync.settled()
    expect(await phone.logins()).toEqual(["ibai"])
    expect(changes).toContain("datos")
    // Una ronda del PC y una del teléfono, de tres conexiones cada una. El teléfono publica lo juntado, y ni su eco ni
    // los tres avisos del mismo evento piden más.
    await wait(500)
    expect(opened(relays) - before).toBe(6)
  })

  it("al unirse, con el otro recién publicado, no hace rondas de más", async () => {
    const { clock, device, relays } = world()
    const [pc, phone] = [device(), device(undefined, true)]
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.enable()
    const before = opened(relays)
    await phone.sync.join(await codeOf(pc.sync))
    await wait(600)
    // La consulta de unirse y la primera ronda, cuyas tres conexiones se quedan abiertas como suscripción.
    expect(opened(relays) - before).toBe(6)
    expect(await phone.logins()).toEqual(["ibai"])
  })

  it("lo que publica este dispositivo no le pide otra ronda al volverle por la suscripción", async () => {
    const { clock, device, relays } = world()
    const phone = device(undefined, true)
    await phone.sync.enable()
    clock.now += 60_000
    await phone.local.addRecent(recent("ibai", clock.now))
    const before = opened(relays)
    await phone.sync.now()
    await wait(500)
    expect(opened(relays) - before).toBe(3)
  })

  it("un relay que repite eventos viejos o ajenos no consigue rondas", async () => {
    const { clock, device, relays } = world()
    const [pc, phone] = [device(), device(undefined, true)]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    const [relay] = relays
    const [old] = [...(relay?.events.values() ?? [])]
    if (relay === undefined || old === undefined) throw new Error("sin evento")
    clock.now += 60_000
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.now()
    await wait(500)
    await phone.sync.settled()
    const before = opened(relays)
    for (let i = 0; i < 20; i++) relay.replay(old)
    await wait(600)
    expect(opened(relays) - before).toBe(0)
    // Con algo que no es del grupo, además, se queda sin suscripción (y no se reabre hasta pasado un minuto).
    relay.replay({ ...old, pubkey: "f".repeat(64) })
    await wait(400)
    clock.now += 60_000
    await pc.local.addRecent(recent("rubius", clock.now))
    await pc.sync.now()
    await wait(500)
    await phone.sync.settled()
    expect(await phone.logins()).toEqual(["rubius", "ibai"])
  })

  it("un relay que repite el final de la consulta sigue avisando", async () => {
    const { clock, device, relays } = world(["wss://uno"])
    const [pc, phone] = [device(), device(undefined, true)]
    for (const relay of relays) relay.twice = true
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    clock.now += 60_000
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.now()
    await wait(600)
    await phone.sync.settled()
    expect(await phone.logins()).toEqual(["ibai"])
  })

  it("al dejar de sincronizar se cierran las suscripciones", async () => {
    const { clock, device } = world()
    const [pc, phone] = [device(), device(undefined, true)]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    await phone.sync.disable()
    clock.now += 60_000
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.now()
    await wait(500)
    expect(await phone.logins()).toEqual([])
  })
})

describe.concurrent("la ronda que lanza un aviso", () => {
  const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms))

  it("ocultar la página a media ronda no le corta la publicación", async () => {
    const { clock, device, relays } = world()
    let shown = true
    const listeners: (() => void)[] = []
    const phone = device(undefined, {
      onChange: (listener) => listeners.push(listener),
      visible: () => shown,
    })
    phone.sync.start()
    await phone.sync.settled()
    for (const relay of relays) relay.slowMs = 100
    await phone.local.addRecent(recent("ibai", clock.now))
    const enabling = phone.sync.enable()
    // Ha leído (100 ms) y está publicando (otros 100) cuando la página se oculta.
    await wait(150)
    shown = false
    for (const listener of listeners) listener()
    expect(await enabling).toMatchObject({ kind: "on", problem: null })
    expect(relays.map((relay) => relay.events.size)).toEqual([1, 1, 1])
  })

  it("un relay que contesta tarde se queda también con su suscripción", async () => {
    const { clock, device, relays } = world(["wss://uno", "wss://dos"])
    let shown = false
    const [pc, phone] = [
      device(),
      device(undefined, { onChange: () => undefined, visible: () => shown }),
    ]
    const [fast, slow] = relays
    if (fast === undefined || slow === undefined) throw new Error("sin relays")
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync)) // con la página oculta: sin suscripciones
    // A la vista, con un relay lento: la ronda no lo espera (600 ms), pero su conexión se queda al contestar.
    shown = true
    slow.slowMs = 900
    const started = performance.now()
    await phone.sync.now()
    expect(performance.now() - started).toBeLessThan(900)
    await wait(600)
    // Lo que el PC publica ahora solo llega al relay lento, y el teléfono se entera por él.
    fast.down = true
    clock.now += 60_000
    await pc.local.addRecent(recent("ibai", clock.now))
    void pc.sync.now()
    const since = performance.now()
    while ((await phone.logins()).length === 0 && performance.now() - since < 6000) await wait(100)
    expect(await phone.logins()).toEqual(["ibai"])
  }, 15_000)

  it("no espera a un relay que no abre: solo al que ha avisado", async () => {
    const { clock, device, relays } = world()
    const [pc, phone] = [device(), device(undefined, true)]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    const [, , hung] = relays
    if (hung !== undefined) hung.mute = true
    clock.now += 60_000
    await pc.local.addRecent(recent("ibai", clock.now))
    void pc.sync.now()
    const started = performance.now()
    while ((await phone.logins()).length === 0 && performance.now() - started < 3500) await wait(50)
    expect(await phone.logins()).toEqual(["ibai"])
    expect(performance.now() - started).toBeLessThan(2500)
  })
})

describe.concurrent("relays que fallan o mienten", () => {
  it("uno que no contesta no retrasa la ronda: quien espera recibe lo del otro a tiempo", async () => {
    const { clock, device, relays } = world()
    const [pc, phone] = [device(), device()]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    clock.now += 1000
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.now()
    const [mute] = relays
    if (mute !== undefined) mute.mute = true
    const started = performance.now()
    void phone.sync.now()
    await phone.sync.settled()
    expect(await phone.logins()).toEqual(["ibai"])
    expect(performance.now() - started).toBeLessThan(1400)
  })

  it("uno que no confirma lo publicado tampoco: basta con que otro lo acepte", async () => {
    const { clock, device, relays } = world()
    const pc = device()
    await pc.sync.enable()
    const [deaf] = relays
    if (deaf !== undefined) deaf.deaf = true
    await pc.local.addRecent(recent("ibai", clock.now))
    const started = performance.now()
    expect(await pc.sync.now()).toMatchObject({ problem: null })
    expect(performance.now() - started).toBeLessThan(1400)
  })

  it("unirse espera también al relay lento: lo publicado puede estar solo en él", async () => {
    const { clock, device, relays } = world(["wss://uno", "wss://dos"])
    const [pc, phone] = [device(), device()]
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.enable()
    const [empty, slow] = relays
    empty?.events.clear()
    if (slow !== undefined) slow.slowMs = 800
    expect((await phone.sync.join(await codeOf(pc.sync))).joined).toBe(true)
    expect(await phone.logins()).toEqual(["ibai"])
  })

  it("lo caducado no vuelve, aunque un relay lo conserve", async () => {
    const { clock, device } = world()
    const [pc, phone] = [device(), device()]
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.enable()
    const code = await codeOf(pc.sync)
    clock.now += 91 * 24 * 3_600_000
    expect(await phone.sync.join(code)).toEqual({ joined: false, reason: "vacio" })
  })
})

describe.concurrent("activar, unirse y dejarlo", () => {
  it("unirse con otro código estando ya activada no cambia de grupo", async () => {
    const { clock, device, relays } = world()
    const [pc, other, phone] = [device(), device(), device()]
    await pc.local.addRecent(recent("ibai", clock.now))
    await pc.sync.enable()
    await other.sync.enable()
    const first = await codeOf(pc.sync)
    await phone.sync.join(first)
    const published = relays.map((relay) => relay.received.length)
    // La segunda petición llega con el dispositivo ya unido (dos pestañas con Ajustes abierto).
    const again = await phone.sync.join(await codeOf(other.sync))
    expect(again.joined && again.status.kind === "on" && again.status.code).toBe(first)
    expect(relays.map((relay) => relay.received.length)).toEqual(published)
  })

  it("una conexión que aún miraba el permiso al dejar de sincronizar ya no pregunta", async () => {
    const { device, relays } = world()
    let calls = Number.POSITIVE_INFINITY
    let release = (): void => undefined
    // De la ronda siguiente, la cuarta comprobación (la de la conexión con el último relay) se queda sin contestar.
    const pc = device(() => {
      calls += 1
      if (calls !== 4) return Promise.resolve(true)
      return new Promise((resolve) => {
        release = () => resolve(true)
      })
    }, true)
    // El último relay estaba caído al activar: no tiene suscripción, y la ronda siguiente quiere dejarle una.
    const last = relays.at(-1)
    if (last === undefined) throw new Error("sin relay")
    last.down = true
    await pc.sync.enable()
    last.down = false
    calls = 0
    // La ronda acaba con los otros dos relays, sin esperar al tercero.
    await pc.sync.now()
    await pc.sync.disable()
    const asked = relays.map((relay) => relay.requests)
    release()
    await new Promise((done) => setTimeout(done, 50))
    expect(relays.map((relay) => relay.requests)).toEqual(asked)
  })

  it("sin el permiso del navegador no sale nada, y lo dice", async () => {
    const { clock, device, relays } = world()
    let granted = true
    const pc = device(async () => granted)
    await pc.sync.enable()
    const published = relays.map((relay) => relay.received.length)
    granted = false
    await pc.local.addRecent(recent("ibai", clock.now))
    expect(await pc.sync.now()).toMatchObject({ kind: "on", problem: SYNC_PROBLEMS.denied })
    expect(relays.map((relay) => relay.received.length)).toEqual(published)
    granted = true
    expect(await pc.sync.now()).toMatchObject({ problem: null })
  })

  it("si retiran el permiso mientras la ronda lee, tampoco publica", async () => {
    const { clock, device, relays } = world()
    // Una ronda lo mira cinco veces: al empezar, antes de preguntar a cada uno de los tres relays y antes de publicar.
    // Aquí está concedido hasta que la segunda ronda va a publicar.
    let checks = 0
    const pc = device(async () => {
      checks += 1
      return checks !== 10
    })
    await pc.sync.enable()
    expect(checks).toBe(5)
    const published = relays.map((relay) => relay.received.length)
    await pc.local.addRecent(recent("ibai", clock.now))
    expect(await pc.sync.now()).toMatchObject({ problem: SYNC_PROBLEMS.denied })
    expect(relays.map((relay) => relay.received.length)).toEqual(published)
  })

  it("unirse dice por qué no: el código no es uno, no hay nada con él, o no hay red", async () => {
    const { device, relays } = world()
    const [pc, phone] = [device(), device()]
    await pc.sync.enable()
    const code = await codeOf(pc.sync)
    expect(await phone.sync.join("no es un código")).toEqual({ joined: false, reason: "codigo" })
    const other = device()
    await other.sync.enable() // otro código, sin publicar aquí
    for (const relay of relays) relay.events.clear()
    expect(await phone.sync.join(code)).toEqual({ joined: false, reason: "vacio" })
    for (const relay of relays) relay.down = true
    expect(await phone.sync.join(code)).toEqual({ joined: false, reason: "red" })
    expect(await phone.sync.status()).toEqual({ kind: "off" })
  })

  it("sin relays, la ronda lo dice y lo guardado sigue igual; al volver, se publica", async () => {
    const { device, relays } = world()
    const pc = device()
    for (const relay of relays) relay.down = true
    await pc.local.addRecent(recent("ibai", START))
    const status = await pc.sync.enable()
    expect(status).toMatchObject({ kind: "on", problem: SYNC_PROBLEMS.unreachable, syncedAt: null })
    expect(await pc.logins()).toEqual(["ibai"])
    for (const relay of relays) relay.down = false
    expect(await pc.sync.now()).toMatchObject({ problem: null, syncedAt: START })
    expect(relays[0]?.events.size).toBe(1)
  })

  it("con un solo relay en pie, sigue funcionando", async () => {
    const { device, relays } = world()
    const [pc, phone] = [device(), device()]
    for (const relay of relays.slice(1)) relay.down = true
    await pc.local.addRecent(recent("ibai", START))
    await pc.sync.enable()
    expect((await phone.sync.join(await codeOf(pc.sync))).joined).toBe(true)
    expect(await phone.logins()).toEqual(["ibai"])
  })

  it("dejarlo borra lo publicado por este dispositivo y olvida el código; lo guardado aquí se queda", async () => {
    const { device, relays } = world()
    const [pc, phone] = [device(), device()]
    await pc.local.addRecent(recent("ibai", START))
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    expect(await phone.sync.disable()).toEqual({ kind: "off" })
    expect(relays.map((relay) => relay.events.size)).toEqual([1, 1, 1])
    expect(await phone.logins()).toEqual(["ibai"])
    // Ya no sincroniza: lo nuevo del PC no llega.
    await pc.local.addRecent(recent("rubius", START + 1))
    await pc.sync.now()
    await phone.sync.now()
    expect(await phone.logins()).toEqual(["ibai"])
  })

  it("sin activar, nada sale de este dispositivo", async () => {
    const { device, relays } = world()
    const pc = device()
    await pc.local.addRecent(recent("ibai", START))
    expect(await pc.sync.now()).toEqual({ kind: "off" })
    pc.sync.changed(true)
    await pc.sync.settled()
    expect(relays.map((relay) => relay.received.length)).toEqual([0, 0, 0])
  })
})

describe.concurrent("cuándo se publica", () => {
  it("lo urgente sale enseguida, y quien espera a la ronda en curso recibe lo del otro", async () => {
    const { clock, device } = world()
    const [pc, phone] = [device(), device()]
    await pc.sync.enable()
    await phone.sync.join(await codeOf(pc.sync))
    clock.now += 10_000
    await pc.local.addRecent(recent("ibai", clock.now))
    pc.sync.changed(true)
    await new Promise((done) => setTimeout(done, 300))
    await pc.sync.settled()
    // El teléfono vuelve a verse: empieza una ronda, y quien va a abrir un vídeo la espera.
    void phone.sync.now()
    await phone.sync.settled()
    expect(await phone.logins()).toEqual(["ibai"])
  })
})

describe("LocalStore.mergeRecents", () => {
  it("junta sin perder un reciente que se añade a la vez", async () => {
    const local = new LocalStore(memory())
    await local.addRecent(recent("uno", 5))
    const [merged] = await Promise.all([
      local.mergeRecents([recent("dos", 9), recent("uno", 1)]),
      local.addRecent(recent("tres", 12)),
    ])
    expect(merged.changed).toBe(true)
    expect((await local.recents()).map((each) => each.login).sort()).toEqual(["dos", "tres", "uno"])
    expect((await local.mergeRecents([recent("dos", 9)])).changed).toBe(false)
  })
})
