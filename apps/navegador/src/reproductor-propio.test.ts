// @vitest-environment jsdom

// useHlsPlayer (@goodttv/interfaz) con un hls.js falso: la recuperación de errores de medios, el margen que sobra,
// retroceder dentro de la lista y el plazo de un canal que no arranca. Va aquí porque este paquete trae react-dom y jsdom.
import { type Platform, PlatformContext, useHlsPlayer } from "@goodttv/interfaz"
import { Events, FetchLoader } from "hls.js"
import { act, createElement, useRef } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

// Se define antes que los imports (vi.mock sube arriba del todo).
const { FakeHls, players } = vi.hoisted(() => {
  type Handler = (event: string, data: unknown) => void
  const players: InstanceType<typeof FakeHls>[] = []
  class FakeHls {
    static Events = {
      ERROR: "error",
      FRAG_BUFFERED: "fragBuffered",
      FRAG_LOADING: "fragLoading",
      LEVEL_LOADED: "levelLoaded",
      LEVEL_UPDATED: "levelUpdated",
      MANIFEST_PARSED: "manifestParsed",
    }
    static ErrorTypes = { MEDIA_ERROR: "mediaError", NETWORK_ERROR: "networkError" }
    readonly calls: string[] = []
    readonly handlers = new Map<string, Handler[]>()
    autoLevelCapping = -1
    loadLevel = -1
    readonly levels = [
      { height: 360, width: 640 },
      { height: 720, width: 1280 },
      { height: 1080, width: 1920 },
    ]
    latency = 0
    // El objetivo (5 s del final de la lista, con su edad), en 32.
    // Sin fragmentos: ← y → van al punto exacto (con ellos, al fotograma clave más cercano).
    latestLevelDetails: {
      age: number
      edge: number
      fragmentStart: number
      fragments: { start: number; startPTS?: number }[]
    } | null = {
      age: 0.5,
      edge: 36.5,
      fragmentStart: 0,
      fragments: [],
    }
    playingDate = null
    targetLatency: number | null = 5
    readonly config: {
      abrController?: unknown
      fLoader?: unknown
      startOnSegmentBoundary?: boolean
      liveMaxLatencyDuration?: number
      liveSyncDuration?: number
      progressive?: boolean
    }
    constructor(config: {
      liveMaxLatencyDuration?: number
      liveSyncDuration?: number
      progressive?: boolean
    }) {
      this.config = { ...config }
      players.push(this)
    }
    on(event: string, handler: Handler): void {
      this.handlers.set(event, [...(this.handlers.get(event) ?? []), handler])
    }
    off(event: string, handler: Handler): void {
      this.handlers.set(
        event,
        (this.handlers.get(event) ?? []).filter((each) => each !== handler),
      )
    }
    once(event: string, handler: Handler): void {
      const once: Handler = (...args) => {
        this.handlers.set(
          event,
          (this.handlers.get(event) ?? []).filter((each) => each !== once),
        )
        handler(...args)
      }
      this.on(event, once)
    }
    emit(event: string, data: unknown): void {
      for (const handler of [...(this.handlers.get(event) ?? [])]) handler(event, data)
    }
    attachMedia(): void {}
    source = ""
    loadSource(url: string): void {
      this.source = url
    }
    destroy(): void {
      this.calls.push("destroy")
    }
    recoverMediaError(): void {
      this.calls.push("recoverMediaError")
    }
    startLoad(position: number): void {
      this.calls.push(`startLoad ${position}`)
    }
    stopLoad(): void {
      this.calls.push("stopLoad")
    }
  }
  return { FakeHls, players }
})
vi.mock("hls.js", async (original) => {
  const lib = await original<typeof import("hls.js")>()
  return { ...lib, default: FakeHls, Events: { ...lib.Events, ...FakeHls.Events } }
})

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
let paused = false
let phase = ""
let current: ReturnType<typeof useHlsPlayer> | undefined
let mode: "adaptativo" | "directo" | "sin-paradas" = "adaptativo"
let canGoLive = true
const Player = ({ channel }: { readonly channel: string }) => {
  const surface = useRef<HTMLDivElement>(null)
  current = useHlsPlayer(surface, channel, true, mode, canGoLive)
  phase = current.state.phase
  return createElement("div", { ref: surface })
}
// Otro canal en el mismo reproductor, como al cambiar de canal sin salir de él.
const show = async (channel: string): Promise<void> => {
  await act(async () => root?.render(createElement(Player, { channel })))
}
const open = async (platform?: Platform) => {
  const container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  if (platform) {
    const app = createElement(
      PlatformContext,
      { value: platform },
      createElement(Player, { channel: "a" }),
    )
    await act(async () => root?.render(app))
  } else await show("a")
  const player = players.at(-1)
  const video = container.querySelector("video")
  if (player === undefined || video === null) throw new Error("sin reproductor")
  // jsdom no reproduce: el estado del <video>, a mano (10 s vistos, búfer hasta el 20).
  Object.defineProperties(video, {
    buffered: { configurable: true, value: { end: () => 20, length: 1, start: () => 0 } },
    currentTime: { value: 10, writable: true },
    paused: { get: () => paused },
    readyState: { value: 4 },
  })
  return { player, video }
}
const wait = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}
const second = (): void => wait(1000)
const fire = (video: HTMLVideoElement, type: string): void => {
  act(() => {
    video.dispatchEvent(new Event(type))
  })
}

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout", "performance"],
  })
  vi.stubGlobal("api", { player: { setWatching: async () => undefined } })
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      json: async () => ({
        filling: false,
        offline: false,
        qualities: [],
        quality: "1920x1080@60",
        segmentDuration: 2,
      }),
      ok: true,
    })),
  )
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
  paused = false
  mode = "adaptativo"
  canGoLive = true
})
afterEach(() => {
  act(() => root?.unmount())
  document.body.replaceChildren()
  players.length = 0
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it("al soltar hls.js retira la misma visita del motor de la página", async () => {
  const closeStream = vi.fn()
  const { player } = await open({ closeStream, hls: {} })
  expect(closeStream).not.toHaveBeenCalled()
  const id = new URL(player.source, "https://ejemplo.test").searchParams.get("visita")
  expect(id).toMatch(/^[a-z0-9]{32}$/)
  act(() => root?.render(null))
  expect(closeStream).toHaveBeenCalledExactlyOnceWith(id, 0)
})

describe("error fatal de medios", () => {
  it("reconecta el vídeo y vuelve a cargar donde iba (hls.js ya ha parado la carga)", async () => {
    const { player } = await open()
    player.emit("error", { fatal: true, type: "mediaError" })
    expect(player.calls).toEqual(["recoverMediaError", "startLoad 10"])
  })

  it("antes de empezar a reproducir, vuelve a cargar desde el principio", async () => {
    const { player, video } = await open()
    video.currentTime = 0
    player.emit("error", { fatal: true, type: "mediaError" })
    expect(player.calls).toEqual(["recoverMediaError", "startLoad -1"])
  })

  it("si falla antes de la primera lista, al llegar esta empieza en el objetivo, y solo esa vez", async () => {
    const { player, video } = await open()
    video.currentTime = 0
    player.emit("error", { fatal: true, type: "mediaError" })
    player.emit("levelLoaded", { details: { edge: 30, fragments: [] } }) // objetivo: 2,5 fragmentos de 2 s
    player.emit("levelLoaded", { details: { edge: 32, fragments: [] } })
    expect(player.calls).toEqual(["recoverMediaError", "startLoad -1", "startLoad 25"])
  })
})

describe("carga progresiva", () => {
  const extension = { hls: { loader: FetchLoader } }
  const live = { details: { fragments: [{ url: "live.ts" }], live: true } }

  it("aprovecha los primeros bytes en 360p manual sin cambiar a automático", async () => {
    await open(extension)
    try {
      act(() => current?.setQuality("640x360@30"))
      const manual = players.at(-1)
      manual?.emit("levelUpdated", live)
      expect(manual?.config.fLoader).toBeDefined()
      expect(manual?.config.startOnSegmentBoundary).toBe(true)
      expect(manual?.config.abrController).toBeUndefined()
    } finally {
      act(() => current?.setQuality(null))
    }
  })

  it("arranca con el comienzo del primer fragmento, una sola vez y sin esperar al final", async () => {
    const { player, video } = await open(extension)
    video.currentTime = 0
    let end = 2.01
    Object.defineProperty(video, "buffered", {
      value: { end: () => end, length: 1, start: () => 2 },
    })
    player.emit("levelUpdated", live)
    expect(player.config.fLoader).toBeDefined()
    expect(player.config.startOnSegmentBoundary).toBe(true)
    player.emit(Events.BUFFER_APPENDED, {})
    expect(video.currentTime).toBe(0)
    end = 2.3
    player.emit(Events.BUFFER_APPENDED, {})
    expect(video.currentTime).toBeCloseTo(2.03)
    video.currentTime = 0
    player.emit(Events.BUFFER_APPENDED, {})
    expect(video.currentTime).toBe(0)
  })

  it("no recoloca el vídeo si la persona ya se ha movido", async () => {
    const { player, video } = await open(extension)
    player.emit("levelUpdated", live)
    Object.defineProperty(video, "buffered", {
      value: { end: () => 19, length: 1, start: () => 5 },
    })
    player.emit(Events.BUFFER_APPENDED, {})
    expect(video.currentTime).toBe(10)
    expect(player.handlers.get(Events.BUFFER_APPENDED)).toHaveLength(0)
  })

  it("el atajo se desactiva al terminar el primer fragmento, también sin adelanto", async () => {
    const { player } = await open(extension)
    const initial = player.config.startOnSegmentBoundary
    player.emit("levelUpdated", live)
    player.emit(Events.FRAG_BUFFERED, { frag: { sn: 1, stats: {}, type: "main" } })
    expect(player.handlers.get(Events.BUFFER_APPENDED)).toHaveLength(0)
    expect(player.config.startOnSegmentBoundary).toBe(initial)
  })

  it("respeta el margen al arrancar con VOD aunque la lista siguiente ya sea de directo", async () => {
    const { player } = await open(extension)
    player.emit("levelUpdated", {
      details: { fragments: [{ sn: 1, url: "/stream/vod/a" }], live: true },
      level: 1,
    })
    expect(player.loadLevel).toBe(1)
    player.emit("levelUpdated", live)
    expect(player.loadLevel).toBe(-1)
    expect(player.config.fLoader).toBeDefined()
    expect(player.config.startOnSegmentBoundary).toBeUndefined()
  })

  it("en Sin paradas entrega bloques pequeños sin cambiar el punto de inicio", async () => {
    mode = "sin-paradas"
    const { player } = await open(extension)
    expect(player.config.fLoader).toBeDefined()
    player.emit("levelUpdated", live)
    expect(player.handlers.has(Events.BUFFER_APPENDED)).toBe(false)
    expect(player.config.startOnSegmentBoundary).toBeUndefined()
  })

  it("no descarta el último relleno aunque su lista ya anuncie el regreso del directo", async () => {
    const { player } = await open(extension)
    player.emit("levelUpdated", live)
    const fill = [
      { sn: 5, url: "live.ts" },
      { sn: 6, url: "/stream/vod?u=parte" },
    ]
    player.emit("levelUpdated", { details: { fragments: fill, live: true }, level: 2 })
    expect(player.loadLevel).toBe(2)
    const mixed = {
      details: {
        fragments: [
          ...fill,
          { sn: 7, url: "/stream/vod?u=ultima" },
          { sn: 8, url: "siguiente.ts" },
        ],
        live: true,
      },
      level: 2,
    }
    player.emit("levelUpdated", mixed)
    for (const sn of [5, 6, 7])
      player.emit("fragBuffered", { frag: { sn, stats: {}, type: "main" } })
    player.emit("fragBuffered", { frag: { sn: 8, type: "audio" } })
    expect(player.loadLevel).toBe(2)
    player.emit("fragBuffered", { frag: { sn: 8, stats: {}, type: "main" } })
    expect(player.loadLevel).toBe(-1)
    player.emit("levelUpdated", mixed)
    expect(player.loadLevel).toBe(-1)
    player.emit("levelUpdated", {
      details: { fragments: [{ sn: 9, url: "/stream/vod?u=de-nuevo" }] },
      level: 1,
    })
    expect(player.loadLevel).toBe(1)
  })

  it("al abrir en el VOD coloca la primera imagen sin reproducir antes los segundos que sobran", async () => {
    const { player, video } = await open(extension)
    video.currentTime = 0
    Object.defineProperty(video, "duration", { value: 20 })
    player.emit("levelLoaded", {
      details: { edge: 20, fragments: [{ duration: 10, url: "/stream/vod/a" }] },
    })
    fire(video, "loadedmetadata")
    expect(video.currentTime).toBe(4)
    video.currentTime = 0
    fire(video, "loadedmetadata")
    expect(video.currentTime).toBe(0)
  })

  it.each([
    ["adaptativo", 16],
    ["sin-paradas", 24],
  ] as const)(
    "no reinicia la descarga si el directo abre en el VOD (%s)",
    async (selected, target) => {
      mode = selected
      const { player } = await open(extension)
      act(() => {
        player.emit("manifestParsed", {
          firstLevel: 0,
          levels: [{ frameRate: 30, height: 360, width: 640 }],
        })
        const details = {
          edge: 30,
          fragments: [{ duration: 10, url: "/stream/vod/a" }],
          live: true,
          startTimeOffset: -target,
        }
        player.emit("levelUpdated", { details, level: 0 })
        player.emit("levelLoaded", { details })
      })
      expect(player.config.liveSyncDuration).toBe(target)
      expect(player.calls).toEqual(["startLoad -1"])
    },
  )

  it("se queda con fMP4 (EXT-X-MAP), con el mismo margen que con MPEG-TS (hls.js 1.7.4, REN-4)", async () => {
    const { player: fmp4 } = await open()
    expect(fmp4.config.progressive).toBe(true)
    fmp4.emit("levelLoaded", { details: { edge: 30, fragments: [{ initSegment: {} }] } })
    expect(fmp4.config.progressive).toBe(true)
    expect(fmp4.calls).toEqual(["startLoad 25"]) // 2,5 fragmentos de 2 s
    expect(fmp4.config.liveSyncDuration).toBe(5)

    await show("b")
    const ts = players.at(-1)
    if (ts === undefined) throw new Error("sin reproductor")
    ts.emit("levelLoaded", { details: { edge: 30, fragments: [{ initSegment: null }] } })
    expect(ts.config.progressive).toBe(true)
    expect(ts.calls).toEqual(["startLoad 25"]) // 2,5 fragmentos
  })
})

describe("margen que sobra", () => {
  it("salta el margen que sobra en los primeros segundos", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    player.latency = 7 // 2 s por encima del objetivo
    second()
    expect(video.currentTime).toBe(12)
  })

  // En Firefox y Zen, cada cambio de velocidad deja el sonido algo más atrás de la imagen, y no vuelve.
  it("también más tarde (una parada): lo salta, sin acelerar", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    wait(60_000)
    player.latency = 7
    second()
    expect(video.currentTime).toBe(12)
    expect(video.playbackRate).toBe(1)
  })

  const pauseFor = (video: HTMLVideoElement, ms = 5000): void => {
    paused = true
    fire(video, "pause")
    wait(ms)
    paused = false
    fire(video, "playing")
  }

  it("tras una pausa no salta lo que se pausó: lo conserva, como lo retrocedido, y sin acelerar", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    pauseFor(video)
    player.latency = 10 // los 5 s de la pausa
    second()
    expect(video.currentTime).toBe(10)
    expect(video.playbackRate).toBe(1)
    expect(current?.rewound).toBe(true)
    expect(player.config.liveMaxLatencyDuration).toBe(Number.POSITIVE_INFINITY)
  })

  it("una pausa de un instante no es retroceder: lo que sobra se salta", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    pauseFor(video, 300)
    player.latency = 7
    second()
    expect(video.currentTime).toBe(12)
    expect(current?.rewound).toBe(false)
  })

  it("una pausa de un instante justo después de una larga no la borra", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    pauseFor(video)
    pauseFor(video, 300) // antes de que lo mire el intervalo
    player.latency = 10
    second()
    expect(video.currentTime).toBe(10)
    expect(current?.rewound).toBe(true)
  })

  describe("una pausa larga", () => {
    const reservas = () =>
      vi
        .mocked(fetch)
        .mock.calls.map(([url]) => String(url))
        .filter((url) => url.includes("/precalentar?") && url.includes("volver=1"))

    it("a los 2 min deja de cargar con el motor en reserva, a los 5 no pide nada, y reanudar abre de nuevo", async () => {
      const closeStream = vi.fn()
      const { player, video } = await open({ closeStream, hls: {} })
      fire(video, "playing")
      paused = true
      fire(video, "pause")
      wait(119_000)
      expect(player.calls).not.toContain("stopLoad")
      expect(reservas()).toHaveLength(0)
      wait(2000)
      expect(player.calls).toContain("stopLoad")
      expect(reservas()).toHaveLength(1)
      expect(current?.seekBy(-10)).toBeNull()
      wait(180_000)
      const pedidas = reservas().length
      expect(pedidas).toBe(9) // cada 20 s
      wait(600_000)
      expect(reservas()).toHaveLength(pedidas)
      expect(players).toHaveLength(1)

      fire(video, "play")
      expect(players).toHaveLength(2)
      // El motor en reserva lo recoge la visita nueva: no se cierra.
      const reserva = new URL(reservas()[0] ?? "", "https://x.test").searchParams.get("visita")
      expect(closeStream.mock.calls.map(([visita]) => visita)).not.toContain(reserva)
    })

    it("con la imagen en imagen abierta sigue cargando: reanudar no debe cerrarla", async () => {
      const { player, video } = await open({ hls: {} })
      const pip = vi.fn<() => Element | null>(() => video)
      Object.defineProperty(document, "pictureInPictureElement", { configurable: true, get: pip })
      try {
        fire(video, "playing")
        paused = true
        fire(video, "pause")
        wait(600_000)
        expect(player.calls).not.toContain("stopLoad")
        pip.mockReturnValue(null)
        wait(120_000)
        expect(player.calls).toContain("stopLoad")
      } finally {
        Reflect.deleteProperty(document, "pictureInPictureElement")
      }
    })

    it("salir del canal cierra también la reserva", async () => {
      const closeStream = vi.fn()
      const { video } = await open({ closeStream, hls: {} })
      fire(video, "playing")
      paused = true
      fire(video, "pause")
      wait(125_000)
      const reserva = new URL(reservas()[0] ?? "", "https://x.test").searchParams.get("visita")
      act(() => root?.unmount())
      expect(closeStream.mock.calls.map(([visita]) => visita)).toContain(reserva)
      wait(60_000)
      expect(reservas()).toHaveLength(1)
    })

    it("si se reanuda antes, o sin «Ir al directo» (la TV), no cambia nada", async () => {
      const { player, video } = await open()
      fire(video, "playing")
      paused = true
      fire(video, "pause")
      wait(60_000)
      paused = false
      fire(video, "play")
      fire(video, "playing")
      wait(300_000)
      expect(player.calls).not.toContain("stopLoad")
      act(() => root?.unmount())
      canGoLive = false
      const tv = await open()
      fire(tv.video, "playing")
      paused = true
      fire(tv.video, "pause")
      wait(600_000)
      expect(tv.player.calls).not.toContain("stopLoad")
    })
  })

  // La TV no tiene «Ir al directo»: conservarlo la dejaría atrás para siempre.
  it("sin «Ir al directo», tras una pausa, lo salta", async () => {
    canGoLive = false
    const { player, video } = await open()
    fire(video, "playing")
    pauseFor(video)
    player.latency = 8
    second()
    expect(video.currentTime).toBe(13)
    expect(current?.rewound).toBe(false)
  })

  it("en el modo directo, tras una pausa, lo salta", async () => {
    mode = "directo"
    const { player, video } = await open()
    fire(video, "playing")
    pauseFor(video)
    player.latency = 8
    second()
    expect(video.currentTime).toBe(13)
    expect(current?.rewound).toBe(false)
  })

  // Un canal que entrega a trompicones (REN-2): lo que añade la parada es el margen que le faltaba.
  const stallFor = (video: HTMLVideoElement, ms: number): void => {
    fire(video, "waiting")
    wait(ms)
    fire(video, "playing")
  }

  it("tras una parada de unos segundos, en Adaptativo, conserva el retraso y la siguiente ya no para", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    wait(60_000)
    stallFor(video, 5000)
    player.latency = 10
    second()
    expect(video.currentTime).toBe(10)
    expect(player.targetLatency).toBe(10)
  })

  it("un tropiezo de menos de 1 s, o una pausa global sin VOD, no cambian el margen", async () => {
    for (const ms of [500, 30_000]) {
      const { player, video } = await open()
      fire(video, "playing")
      wait(60_000)
      stallFor(video, ms)
      player.latency = 8
      second()
      expect(video.currentTime, `${ms}`).toBe(13)
      expect(player.targetLatency, `${ms}`).toBe(5)
      act(() => root?.unmount())
    }
  })

  it("la espera del arranque, la de un salto y las del modo directo no cuentan como parada", async () => {
    const arranque = await open()
    stallFor(arranque.video, 5000) // aún no había empezado
    arranque.player.latency = 8
    second()
    expect(arranque.video.currentTime).toBe(13)
    act(() => root?.unmount())

    const salto = await open()
    fire(salto.video, "playing")
    fire(salto.video, "waiting")
    fire(salto.video, "seeking")
    wait(5000)
    fire(salto.video, "playing")
    salto.player.latency = 8
    second()
    expect(salto.video.currentTime).toBe(13)
    act(() => root?.unmount())

    canGoLive = false // sin esto, lo pausado se conserva como lo retrocedido, y no se vería
    const pausa = await open()
    fire(pausa.video, "playing")
    fire(pausa.video, "waiting")
    wait(100)
    fire(pausa.video, "pause") // la persona pausa en plena espera: esos segundos no son falta de datos
    wait(5000)
    fire(pausa.video, "playing")
    pausa.player.latency = 8
    second()
    expect(pausa.video.currentTime).toBe(13)
    act(() => root?.unmount())

    mode = "directo"
    const directo = await open()
    fire(directo.video, "playing")
    stallFor(directo.video, 5000)
    directo.player.latency = 8
    second()
    expect(directo.video.currentTime).toBe(13)
  })

  it("con la lista parada no salta: ese retraso no es margen que sobre", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    player.latestLevelDetails = { age: 8, edge: 36.5, fragmentStart: 0, fragments: [] }
    player.latency = 8
    second()
    expect(video.currentTime).toBe(10)
  })
})

describe("retroceder dentro de la lista", () => {
  const seekBy = (seconds: number, orStart = false): number | null => {
    let moved: number | null = null
    act(() => {
      moved = current?.seekBy(seconds, orStart) ?? null
    })
    return moved
  }

  it("lo retrocedido se conserva: no acelera, no salta el margen y hls.js no vuelve al directo", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    video.currentTime = 30 // el objetivo, en 32
    expect(seekBy(-10)).toBe(-10) // lo que se ha movido
    expect(video.currentTime).toBe(20)
    expect(current?.rewound).toBe(true)
    expect(player.config.liveMaxLatencyDuration).toBe(Number.POSITIVE_INFINITY)
    player.latency = 17 // 12 s por encima del objetivo, en el arranque
    second()
    expect(video.currentTime).toBe(20)
    expect(video.playbackRate).toBe(1)
  })

  it("hacia delante, como mucho hasta el objetivo; al llegar, todo como antes", async () => {
    const { player, video } = await open()
    video.currentTime = 30
    seekBy(-10)
    expect(seekBy(10)).not.toBeNull()
    expect(video.currentTime).toBe(30)
    expect(current?.rewound).toBe(true)
    expect(seekBy(Number.POSITIVE_INFINITY)).not.toBeNull()
    expect(video.currentTime).toBe(32)
    expect(current?.rewound).toBe(false)
    expect(player.config.liveMaxLatencyDuration).toBe(65) // objetivo + 60
  })

  it("← y → caen en el fotograma clave más cercano; Fin y lo que llega al objetivo, exactos", async () => {
    const { player, video } = await open()
    // Fragmentos de 2 s; el de 20 empieza (según hls.js) un poco antes de su fotograma clave.
    player.latestLevelDetails = {
      age: 0.5,
      edge: 36.5,
      fragmentStart: 0,
      fragments: Array.from({ length: 18 }, (_, index) => ({
        start: index * 2,
        startPTS: index * 2 - 0.02,
      })),
    }
    video.currentTime = 30.7
    expect(seekBy(-10)).toBeCloseTo(-10.62) // 20,08: el de 20, algo después de su principio
    expect(video.currentTime).toBeCloseTo(20.08)
    expect(current?.rewound).toBe(true)
    seekBy(11.5) // 31,58 está a menos de 1 s del objetivo (32): exacto
    expect(video.currentTime).toBeCloseTo(31.58)
    video.currentTime = 25.9
    seekBy(-10) // 15,9: el de 16 (16,08)
    expect(video.currentTime).toBeCloseTo(16.08)
    seekBy(Number.POSITIVE_INFINITY)
    expect(video.currentTime).toBe(32)
  })

  it("más atrás de la lista no se mueve, salvo que se pida su principio (3 fragmentos dentro)", async () => {
    const { video } = await open()
    video.currentTime = 30
    expect(seekBy(-40)).toBeNull()
    expect(video.currentTime).toBe(30)
    expect(seekBy(-40, true)).not.toBeNull()
    expect(video.currentTime).toBe(6)
  })

  it("con la lista aún corta, retroceder no adelanta aunque su principio quede por delante", async () => {
    const { player, video } = await open()
    player.latestLevelDetails = { age: 0.5, edge: 8, fragmentStart: 0, fragments: [] } // el objetivo, en 3,5; el principio, en 6
    video.currentTime = 3.5
    expect(seekBy(-10)).toBeNull()
    expect(seekBy(-10, true)).not.toBeNull()
    expect(video.currentTime).toBe(3.5)
    expect(current?.rewound).toBe(false)
  })

  it("si hls.js vuelve al directo por su cuenta, deja de contar como retrocedido", async () => {
    const { player, video } = await open()
    fire(video, "playing")
    video.currentTime = 30
    seekBy(-10)
    player.latency = 5.5
    second()
    expect(current?.rewound).toBe(false)
  })
})

describe("canal que no arranca", () => {
  it("el plazo es de cada canal, también si se cambia mientras el anterior sigue cargando", async () => {
    await open()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(19_000)
    })
    await show("b")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(phase).toBe("loading")
    await act(async () => {
      await vi.advanceTimersByTimeAsync(18_000)
    })
    expect(phase).toBe("stalled")
  })

  it("mientras el empalme informa un anuncio al arrancar, muestra la espera y no lo da por colgado a los 20 s", async () => {
    let adWait: number | null = 25
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        json: async () => ({
          adWait,
          filling: false,
          offline: false,
          qualities: [],
          quality: "1920x1080@60",
          segmentDuration: 2,
        }),
        ok: true,
      })),
    )
    const { video } = await open()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    expect(phase).toBe("loading")
    expect(current?.state.adWait).toBe(25)
    adWait = 10
    await act(async () => {
      await vi.advanceTimersByTimeAsync(24_000)
    })
    expect(phase).toBe("loading")
    expect(current?.state.adWait).toBe(10)
    fire(video, "playing")
    expect(phase).toBe("ready")
    expect(current?.state.adWait).toBeNull()
  })
})

// Entrar y salir de la cuadrícula sin cortar el vídeo (EXT-6, D42).
describe("el reproductor cambia de pantalla", () => {
  const hook = { current: undefined as ReturnType<typeof useHlsPlayer> | undefined }
  let resized: (() => void) | undefined
  beforeEach(() => {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(fn: () => void) {
          resized = fn
        }
        observe() {}
        disconnect() {
          resized = undefined
        }
      },
    )
  })
  // Lo que esté esperando a que lo recojan se destruye: si no, lo recogería la prueba siguiente.
  afterEach(() => {
    act(() => root?.unmount())
    root = undefined
    wait(0)
  })
  const Screen = ({
    channel,
    grid,
    tag,
  }: {
    readonly channel: string
    readonly grid: boolean
    readonly tag: "article" | "section"
  }) => {
    const surface = useRef<HTMLElement>(null)
    hook.current = useHlsPlayer(
      surface,
      channel,
      true,
      "adaptativo",
      true,
      grid ? { hueco: 0, inCell: tag === "section", silent: false } : undefined,
    )
    return createElement(tag, { ref: surface })
  }
  // Dos componentes distintos, como ChannelView y GridView: React quita uno y monta el otro en el mismo commit.
  const Solo = (props: { readonly channel: string; readonly grid: boolean }) =>
    createElement(Screen, { ...props, tag: "article" })
  const Celda = (props: { readonly channel: string; readonly grid: boolean }) =>
    createElement(Screen, { ...props, tag: "section" })
  const render = async (kind: typeof Solo, channel: string, grid: boolean): Promise<void> => {
    await act(async () => root?.render(createElement(kind, { channel, grid })))
  }
  const start = async (grid = true): Promise<HTMLVideoElement> => {
    root = createRoot(document.body.appendChild(document.createElement("div")))
    await render(Solo, "a", grid)
    const video = document.querySelector("video")
    if (video === null) throw new Error("sin vídeo")
    return video
  }

  it("sigue el mismo <video> y el mismo hls.js, en la nueva pantalla", async () => {
    const video = await start()
    await render(Celda, "a", true)
    wait(1000)
    expect(document.querySelector("section video")).toBe(video)
    expect(players).toHaveLength(1)
    expect(players[0]?.calls).not.toContain("destroy")
  })

  it("al entrar en una celda adapta la calidad a su tamaño y al salir quita el límite", async () => {
    const video = await start()
    const player = players[0]
    let width = 400
    vi.spyOn(video, "getBoundingClientRect").mockImplementation(
      () => new DOMRect(0, 0, width, width / 2),
    )
    expect(player?.autoLevelCapping).toBe(-1)
    await render(Celda, "a", true)
    expect(player?.autoLevelCapping).toBe(0)
    width = 960
    resized?.()
    expect(player?.autoLevelCapping).toBe(1)
    await render(Solo, "a", true)
    expect(resized).toBeUndefined()
    expect(player?.autoLevelCapping).toBe(-1)
    expect(players).toHaveLength(1)
  })

  it("lo que hace después llega a la pantalla nueva", async () => {
    const video = await start()
    await render(Celda, "a", true)
    fire(video, "playing")
    expect(hook.current?.state.phase).toBe("ready")
    expect(hook.current?.state.playing).toBe(true)
  })

  it("y de vuelta, también", async () => {
    const video = await start()
    await render(Celda, "a", true)
    await render(Solo, "a", true)
    wait(1000)
    expect(document.querySelector("article video")).toBe(video)
    expect(players).toHaveLength(1)
  })

  it("otro canal en la pantalla nueva: el de antes se destruye y hay otro", async () => {
    await start()
    await render(Celda, "b", true)
    wait(0)
    expect(players[0]?.calls).toContain("destroy")
    expect(players).toHaveLength(2)
  })

  it("si nadie lo recoge, se destruye en la tarea siguiente", async () => {
    await start()
    act(() => root?.render(null))
    expect(players[0]?.calls).not.toContain("destroy")
    wait(0)
    expect(players[0]?.calls).toContain("destroy")
  })

  it("sin la cuadrícula, ni espera: se destruye al desmontar y hay otro <video>", async () => {
    const video = await start(false)
    await render(Celda, "a", false)
    expect(players[0]?.calls).toContain("destroy")
    expect(document.querySelector("section video")).not.toBe(video)
    expect(players).toHaveLength(2)
  })
})
