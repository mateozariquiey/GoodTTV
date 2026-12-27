import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createDirecto, type DirectoEmpalme, parseSimulatedPause } from "./directo"
import type { EmpalmeOptions, EmpalmeStatus } from "./empalme"
import type { OpenedVariant } from "./twitch-source"

// Empalme falso: lo que publica lo deciden las pruebas.
class FakeEmpalme implements DirectoEmpalme {
  status_: EmpalmeStatus = {
    filling: false,
    offline: false,
    playing: null,
    published: 0,
    qualities: [],
    quality: null,
    vodFills: 0,
    adWait: null,
  }
  text: string | null = null
  stopped = false
  visits = 0
  prepareSegment = vi.fn()
  standby = vi.fn()
  readonly waits: number[] = []
  readonly vodUrls = new Set<string>()
  constructor(readonly options: EmpalmeOptions) {}
  knowsVodUrl(url: string): boolean {
    return this.vodUrls.has(url)
  }
  last: number | null = null
  lastPublished(): number | null {
    return this.last ?? (this.text === null ? null : 0)
  }
  liveSegmentDuration(): number | null {
    return 2
  }
  newVisit(): void {
    this.visits++
  }
  playlist(): string | null {
    return this.text
  }
  variantsReady = false
  switchedTo: string[] = []
  cached = new Map<string, string>()
  hasVariants(): boolean {
    return this.variantsReady
  }
  masterPlaylist(
    buildUrl: (v: {
      bandwidth: number
      fps: number
      name: string
      resolution: string
      url: string
    }) => string,
    preferId?: string | null,
  ): string | null {
    if (!this.variantsReady) return null
    const all = [
      { bandwidth: 1_400_000, fps: 30, name: "480p30", resolution: "852x480", url: "u480" },
      { bandwidth: 6_800_000, fps: 60, name: "1080p60", resolution: "1920x1080", url: "u1080" },
    ]
    const ordered =
      preferId == null
        ? all
        : [
            ...all.filter((v) => `${v.resolution}@${v.fps}` === preferId),
            ...all.filter((v) => `${v.resolution}@${v.fps}` !== preferId),
          ]
    return [
      "#EXTM3U",
      ...ordered.flatMap((v) => [`#EXT-X-STREAM-INF:BANDWIDTH=${v.bandwidth}`, buildUrl(v)]),
    ].join("\n")
  }
  switchQuality(next: { fps: number; resolution: string }): boolean {
    const id = `${next.resolution}@${next.fps}`
    if (this.status_.quality === id) return false
    if (this.status_.quality !== null && this.text !== null) {
      this.cached.set(this.status_.quality, this.text)
    }
    this.switchedTo.push(id)
    this.status_ = { ...this.status_, playing: id, quality: id }
    return true
  }
  cachedPlaylistFor(id: string): string | null {
    return this.cached.get(id) ?? null
  }
  forHandoff = vi.fn<() => OpenedVariant | undefined>()
  start = vi.fn(async (_warm?: boolean, _handoff?: OpenedVariant): Promise<void> => {})
  status(): EmpalmeStatus {
    return this.status_
  }
  stop(): void {
    this.stopped = true
  }
  async waitFor(n: number): Promise<void> {
    this.waits.push(n)
  }
  private readonly listeners = new Set<() => void>()
  changed(timeoutMs: number, signal?: AbortSignal): Promise<void> {
    if (this.stopped) return Promise.resolve() // como el de verdad: parado, ya no hay nada que esperar
    return new Promise((done) => {
      const finish = (): void => {
        clearTimeout(timer)
        done()
      }
      const timer = setTimeout(finish, timeoutMs)
      signal?.addEventListener("abort", finish)
      this.listeners.add(finish)
    })
  }
  notify(): void {
    for (const listener of this.listeners) listener()
    this.listeners.clear()
  }
}

const url = (path: string): URL => new URL(path, "chrome-extension://abc/reproductor.html")

type Directo = ReturnType<typeof createDirecto>
let directo: Directo | undefined
const open = (
  onPrefetchSegment?: EmpalmeOptions["onPrefetchSegment"],
): { directo: Directo; empalmes: FakeEmpalme[]; events: string[] } => {
  const empalmes: FakeEmpalme[] = []
  const events: string[] = []
  directo = createDirecto({
    ...(onPrefetchSegment !== undefined ? { onPrefetchSegment } : {}),
    createEmpalme: (options) => {
      const empalme = new FakeEmpalme(options)
      empalmes.push(empalme)
      return empalme
    },
    log: (event) => events.push(event.ev),
  })
  return { directo, empalmes, events }
}

// Abrir un canal adelanta conexiones (conexiones.ts): sin esto, las pruebas saldrían a la red.
beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response()),
  )
})

afterEach(() => {
  directo?.stop()
  directo = undefined
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("conexiones por adelantado", () => {
  it("al abrir un canal, usher, sin repetir enseguida; al abrir la página, también gql", async () => {
    const fetch = vi.fn(async () => new Response())
    vi.stubGlobal("fetch", fetch)
    const { directo } = open()
    const heads = () => fetch.mock.calls.map((call: unknown[]) => call[0])
    await directo.handle(url("/stream/canal/live.m3u8"))
    expect(heads()).toEqual(["https://usher.ttvnw.net/"])
    await directo.handle(url("/stream/otro/live.m3u8"))
    expect(heads()).toEqual(["https://usher.ttvnw.net/"])
    directo.abrirConexiones()
    expect(heads()).toEqual(["https://usher.ttvnw.net/", "https://gql.twitch.tv/"])
  })
})

describe("parseSimulatedPause", () => {
  it("lee cada, duración y arranque", () => {
    expect(parseSimulatedPause("150,45")).toEqual({ atStart: false, every: 150, length: 45 })
    expect(parseSimulatedPause("0,20,1")).toEqual({ atStart: true, every: 0, length: 20 })
  })
  it("sin duración, o sin cada ni arranque, no hay pausa", () => {
    expect(parseSimulatedPause("")).toBeNull()
    expect(parseSimulatedPause("150,0")).toBeNull()
    expect(parseSimulatedPause("0,20")).toBeNull()
  })
})

describe("createDirecto", () => {
  it("rechaza rutas desconocidas y nombres de canal no válidos", async () => {
    const { directo, empalmes } = open()
    expect((await directo.handle(url("/otra"))).status).toBe(404)
    expect((await directo.handle(url("/stream/Mayus/live.m3u8"))).status).toBe(404)
    expect((await directo.handle(url("/stream/canal/otra"))).status).toBe(404)
    expect(empalmes).toHaveLength(0)
  })

  it("elige el modo y la calidad del empalme por la consulta", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?modo=sin-paradas&q=1920x1080@60"))
    expect(empalmes[0]?.options).toMatchObject({
      channel: "canal",
      fillSlack: null,
      startBackSeconds: 24,
      vod: true,
      want: { fps: 60, resolution: "1920x1080" },
    })
    await directo.handle(url("/stream/canal/live.m3u8?modo=inventado"))
    expect(empalmes[0]?.stopped).toBe(true)
    expect(empalmes[1]?.options).toMatchObject({ fillSlack: 2, startBackSeconds: null, vod: true })
  })

  it("en solo audio, sin el relleno con el VOD", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?modo=adaptativo&q=audio_only@0"))
    expect(empalmes[0]?.options).toMatchObject({
      vod: false,
      want: { fps: 0, resolution: "audio_only" },
    })
  })

  it("sin calidad (la automática) no reutiliza uno abierto con otra pedida, pero pedir la que eligió sí", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&q=1280x720@60"))
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo"))
    expect(empalmes[0]?.stopped).toBe(true)
    expect(empalmes[1]?.options.want).toBeNull()
    const auto = empalmes[1]
    if (auto === undefined) throw new Error("sin empalme")
    auto.status_ = { ...auto.status_, quality: "1920x1080@60" }
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&q=1920x1080@60"))
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo"))
    expect(empalmes).toHaveLength(2)
  })

  it("reutiliza el empalme del mismo canal y modo, y avisa de cada visita nueva", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&visita=a1"))
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&visita=a1"))
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&visita=b2"))
    expect(empalmes).toHaveLength(1)
    expect(empalmes[0]?.visits).toBe(1)
    await directo.handle(url("/stream/otro/live.m3u8?modo=directo"))
    expect(empalmes).toHaveLength(2)
    expect(empalmes[0]?.stopped).toBe(true)
  })

  it("al pasar a audio aprovecha la maestra y omite la descarga de un segmento de arranque a otra hora", async () => {
    const prefetch = vi.fn()
    const { directo, empalmes } = open(prefetch)
    const audio = {
      bandwidth: 160_000,
      fps: 0,
      name: "audio_only",
      resolution: "audio_only",
      url: "https://v.example/audio.m3u8",
      broadcastId: "1",
      expires: 9_999_999_999,
      variants: [],
    }
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&visita=a1"))
    empalmes[0]?.forHandoff.mockReturnValue(audio)
    expect(empalmes[0]?.options.onPrefetchSegment).toBe(prefetch)
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&q=audio_only@0&visita=b2"))
    expect(empalmes[0]?.forHandoff).toHaveBeenCalledWith({ resolution: "audio_only", fps: 0 })
    expect(empalmes[1]?.start).toHaveBeenCalledWith(false, audio)
    expect(empalmes[1]?.options.onPrefetchSegment).toBeUndefined()
    await directo.handle(url("/stream/otro/live.m3u8?modo=directo&visita=c3"))
    expect(empalmes[1]?.forHandoff).not.toHaveBeenCalled()
    expect(empalmes[2]?.options.onPrefetchSegment).toBe(prefetch)
  })

  it("otra calidad del mismo canal para otro reproductor: el de antes sigue con el suyo hasta que deja de pedir", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    const video = "/stream/canal/live.m3u8?modo=directo&visita=a1"
    await directo.handle(url(video))
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&q=audio_only@0&visita=b2"))
    expect(empalmes.map((e) => [e.options.want?.resolution ?? null, e.stopped])).toEqual([
      [null, false],
      ["audio_only", false],
    ])
    // El reproductor de antes pide su lista: el suyo, sin volver a cambiar el activo.
    await directo.handle(url(video))
    await directo.handle(url("/stream/canal/live.m3u8?modo=directo&q=audio_only@0&visita=b2"))
    expect(empalmes).toHaveLength(2)
    expect(empalmes.map((e) => e.stopped)).toEqual([false, false])
    // Sin peticiones suyas, se para; el nuevo sigue.
    await vi.advanceTimersByTimeAsync(16_000)
    expect(empalmes.map((e) => e.stopped)).toEqual([true, false])
  })

  it("al cambiar de calidad, el de antes se para si es el mismo reproductor, sin visita u otro canal", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1"))
    await directo.handle(url("/stream/canal/live.m3u8?q=audio_only@0&visita=a1"))
    expect(empalmes.map((e) => e.stopped)).toEqual([true, false])
    await directo.handle(url("/stream/canal/live.m3u8?q=1280x720@60"))
    expect(empalmes.map((e) => e.stopped)).toEqual([true, true, false])
    await directo.handle(url("/stream/canal/live.m3u8?visita=c3"))
    await directo.handle(url("/stream/canal/live.m3u8?q=audio_only@0&visita=d4"))
    expect(empalmes.map((e) => e.stopped)).toEqual([true, true, true, false, false])
    await directo.handle(url("/stream/otro/live.m3u8?visita=e5"))
    expect(empalmes.map((e) => e.stopped)).toEqual([true, true, true, true, true, false])
  })

  it("al entregar al audio, retira el vídeo sin esperar al temporizador ni reabrirlo por una petición tardía", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1"))
    await directo.handle(url("/stream/canal/live.m3u8?visita=b2&q=audio_only@0"))
    expect(empalmes.map((e) => e.stopped)).toEqual([false, false])
    directo.cerrarVisita("a1")
    expect(empalmes.map((e) => e.stopped)).toEqual([true, false])
    for (const resource of [
      "master.m3u8?visita=a1",
      "live.m3u8?visita=a1&q=640x360@30",
      "live.m3u8?visita=a1&abr=1&q=640x360@30",
      "info?visita=a1",
    ]) {
      expect((await directo.handle(url(`/stream/canal/${resource}`))).status).toBe(410)
    }
    await directo.handle(url("/stream/canal/live.m3u8?visita=b2&q=audio_only@0"))
    expect(empalmes.map((e) => e.stopped)).toEqual([true, false])
  })

  it("si se cancela, recupera el vídeo que seguía sonando, también para el siguiente intento", async () => {
    const { directo, empalmes } = open()
    const video = url("/stream/canal/live.m3u8?visita=a1&q=640x360@30")
    await directo.handle(video)
    const audio = (id: string) => url(`/stream/canal/live.m3u8?visita=${id}&q=audio_only@0`)
    await directo.handle(audio("b2"))
    directo.cerrarVisita("b2")
    expect(empalmes.map((e) => e.stopped)).toEqual([false, true])
    await directo.handle(video)
    expect(empalmes[0]?.visits).toBe(0)
    await directo.handle(audio("c3"))
    directo.cerrarVisita("b2")
    expect((await directo.handle(audio("b2"))).status).toBe(410)
    expect(empalmes.map((e) => e.stopped)).toEqual([false, true, false])
    directo.cerrarVisita("a1")
    expect(empalmes.map((e) => e.stopped)).toEqual([true, true, false])
  })

  it("si se cancela antes de abrir o tras cambiar de canal, no interrumpe al que está en pantalla", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1"))
    directo.cerrarVisita("b2")
    const tarde = url("/stream/canal/live.m3u8?visita=b2&q=audio_only@0")
    expect((await directo.handle(tarde)).status).toBe(410)
    expect(empalmes.map((e) => e.stopped)).toEqual([false])
    await directo.handle(url("/stream/otro/live.m3u8?visita=c3"))
    directo.cerrarVisita("a1")
    expect((await directo.handle(tarde)).status).toBe(410)
    expect(empalmes.map((e) => e.stopped)).toEqual([true, false])
  })

  it("la lista espera al fragmento pedido y responde según lo publicado", async () => {
    const { directo, empalmes } = open()
    const first = await directo.handle(url("/stream/canal/live.m3u8"))
    expect(first.status).toBe(503)
    const empalme = empalmes[0]
    if (empalme === undefined) throw new Error("sin empalme")
    empalme.text = "#EXTM3U\n"
    const second = await directo.handle(url("/stream/canal/live.m3u8?_HLS_msn=42"))
    expect(empalme.waits).toEqual([42])
    expect(second.status).toBe(200)
    expect(second.headers.get("content-type")).toBe("application/vnd.apple.mpegurl")
    expect(await second.text()).toBe("#EXTM3U\n")
    empalme.text = null
    empalme.status_ = { ...empalme.status_, offline: true }
    expect((await directo.handle(url("/stream/canal/live.m3u8"))).status).toBe(404)
  })

  it("/info?ahora=1 responde al instante sin esperar ni recrear el empalme", async () => {
    const { directo, empalmes } = open()
    expect((await directo.handle(url("/stream/canal/info?ahora=1"))).status).toBe(404)
    expect(empalmes).toHaveLength(0)

    await directo.handle(url("/stream/canal/live.m3u8?visita=a1"))
    const empalme = empalmes[0]
    if (empalme === undefined) throw new Error("sin empalme")
    empalme.status_ = { ...empalme.status_, adWait: 12 }

    const res = await directo.handle(url("/stream/canal/info?visita=a1&ahora=1"))
    expect(res.status).toBe(200)
    expect(await res.json()).toMatchObject({ adWait: 12, published: 0 })
    expect(empalmes).toHaveLength(1)
    expect((await directo.handle(url("/stream/canal/info?visita=otra&ahora=1"))).status).toBe(404)
  })

  it("precalentar abre otro empalme sin parar el que suena, y al abrir ese canal pasa a activo", async () => {
    const { directo, empalmes, events } = open()
    await directo.handle(url("/stream/uno/live.m3u8?visita=a1"))
    const warm = await directo.handle(url("/stream/dos/precalentar?modo=adaptativo"))
    expect(warm.status).toBe(204)
    expect(empalmes.map((e) => [e.options.channel, e.stopped])).toEqual([
      ["uno", false],
      ["dos", false],
    ])
    expect(events).toContain("precalentado")
    await directo.handle(url("/stream/dos/live.m3u8?visita=b2"))
    expect(empalmes).toHaveLength(2) // el precalentado, ya en marcha
    expect(empalmes[0]?.stopped).toBe(true)
    expect(empalmes[1]?.visits).toBe(1)
  })

  it("al empezar a pulsar prepara el vídeo sin cortar lo que suena ni dar el clic por hecho", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/live.m3u8"))
    await directo.handle(url("/stream/dos/precalentar"))
    const dos = empalmes[1]
    expect(dos?.prepareSegment).not.toHaveBeenCalled()
    await directo.handle(url("/stream/dos/precalentar?pulsado=1"))
    expect(dos?.prepareSegment).toHaveBeenCalledOnce()
    expect(dos?.visits).toBe(0)
    expect(empalmes[0]?.stopped).toBe(false)
    await directo.handle(url("/stream/dos/live.m3u8?visita=b2"))
    expect(dos?.visits).toBe(1)
    expect(empalmes).toHaveLength(2)
  })

  it("solo hay un precalentado, y precalentar el que suena no abre otro", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/live.m3u8"))
    await directo.handle(url("/stream/uno/precalentar"))
    expect(empalmes).toHaveLength(1)
    await directo.handle(url("/stream/dos/precalentar"))
    await directo.handle(url("/stream/dos/precalentar"))
    await directo.handle(url("/stream/tres/precalentar"))
    expect(empalmes.map((e) => [e.options.channel, e.stopped])).toEqual([
      ["uno", false],
      ["dos", true],
      ["tres", false],
    ])
    // Otro modo es otro empalme: el precalentado no sirve.
    await directo.handle(url("/stream/tres/live.m3u8?modo=directo"))
    expect(empalmes.map((e) => e.stopped)).toEqual([true, true, false, false])
  })

  it("retroceder conserva el activo en espera hasta que se vuelve con otra visita", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/live.m3u8?visita=a1"))
    await directo.handle(url("/stream/uno/precalentar"))
    expect(empalmes[0]?.standby).not.toHaveBeenCalled()
    await directo.handle(url("/stream/uno/precalentar?volver=1"))
    expect(empalmes[0]?.standby).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(20_000)
    await directo.handle(url("/stream/uno/live.m3u8?visita=b2"))
    expect(empalmes).toHaveLength(1)
    expect(empalmes[0]?.visits).toBe(1)
  })

  it("al cerrar la página se detienen los sondeos y una petición tardía no los reinicia", async () => {
    const { directo, empalmes } = open()
    const request = url("/stream/uno/live.m3u8?visita=a1")
    await directo.handle(request)
    directo.cerrarVisita("a1")
    expect(empalmes[0]?.stopped).toBe(true)
    expect((await directo.handle(request)).status).toBe(410)
    expect(empalmes).toHaveLength(1)
  })

  it("en la extensión el DVR toma el relevo y devuelve el mismo empalme al directo", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/live.m3u8?visita=a1"))
    await directo.handle(url("/stream/uno/precalentar?volver=1&visita=dvr"))
    directo.cerrarVisita("a1")
    expect(empalmes[0]?.standby).toHaveBeenCalledOnce()
    expect(empalmes[0]?.stopped).toBe(false)
    await directo.handle(url("/stream/uno/live.m3u8?visita=b2"))
    directo.cerrarVisita("dvr")
    expect(empalmes).toHaveLength(1)
    expect(empalmes[0]?.stopped).toBe(false)
    expect(empalmes[0]?.visits).toBe(1)
    directo.cerrarVisita("b2")
    expect(empalmes[0]?.stopped).toBe(true)
  })

  it("también suelta la preparación al cerrar un enlace al DVR", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/precalentar?volver=1&visita=dvr"))
    directo.cerrarVisita("dvr")
    expect(empalmes[0]?.stopped).toBe(true)
  })

  it("al cerrar el DVR tras volver del fondo retira también la preparación recreada y sus avisos tardíos", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/live.m3u8?visita=a1"))
    const aviso = url("/stream/uno/precalentar?volver=1&visita=a1")
    await directo.handle(aviso)
    await vi.advanceTimersByTimeAsync(40_000)
    expect(empalmes[0]?.stopped).toBe(true)
    await directo.handle(aviso)
    expect(empalmes[1]?.stopped).toBe(false)
    directo.cerrarVisita("a1")
    expect(empalmes[1]?.stopped).toBe(true)
    expect((await directo.handle(aviso)).status).toBe(410)
    expect(empalmes).toHaveLength(2)
  })

  it("desde un enlace al DVR conserva la lista entre avisos y la suelta al salir", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    const dvr = () => directo.handle(url("/stream/uno/precalentar?volver=1"))
    await dvr()
    await vi.advanceTimersByTimeAsync(20_000)
    await dvr()
    await vi.advanceTimersByTimeAsync(20_000)
    expect(empalmes).toHaveLength(1)
    expect(empalmes[0]?.stopped).toBe(false)
    await vi.advanceTimersByTimeAsync(15_000)
    expect(empalmes[0]?.stopped).toBe(true)
  })

  it("deja de sondear el canal que nadie abrió sin parar el que suena", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/uno/live.m3u8"))
    await directo.handle(url("/stream/dos/precalentar"))
    await vi.advanceTimersByTimeAsync(5000)
    expect(empalmes.map((e) => e.stopped)).toEqual([false, false])
    await vi.advanceTimersByTimeAsync(5000)
    expect(empalmes.map((e) => e.stopped)).toEqual([false, true])
  })

  it("sin _HLS_msn, el reproductor que ya tiene lo último espera a algo nuevo; uno nuevo, no", async () => {
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1"))
    const empalme = empalmes[0]
    if (empalme === undefined) throw new Error("sin empalme")
    empalme.text = "#EXTM3U\n"
    empalme.last = 41
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1")) // la primera lista que recibe
    expect(empalme.waits).toEqual([])
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1")) // tras una sin novedades
    expect(empalme.waits).toEqual([42])
    await directo.handle(url("/stream/canal/live.m3u8?visita=b2")) // otro reproductor: enseguida
    expect(empalme.waits).toEqual([42])
  })

  it("info espera a que haya algo publicado", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    let answered = false
    const pending = directo.handle(url("/stream/canal/info")).then((response) => {
      answered = true
      return response
    })
    await vi.advanceTimersByTimeAsync(1000)
    expect(answered).toBe(false)
    const empalme = empalmes[0]
    if (empalme === undefined) throw new Error("sin empalme")
    empalme.status_ = { ...empalme.status_, published: 3, quality: "1280x720@30" }
    empalme.notify() // responde en cuanto el empalme publica, sin esperar a ningún temporizador
    await vi.advanceTimersByTimeAsync(0)
    const response = await pending
    expect(await response.json()).toMatchObject({
      published: 3,
      quality: "1280x720@30",
      segmentDuration: 2,
    })
  })

  it("info deja de esperar, sin bloquear la página, si su empalme se para por otro canal", async () => {
    const { directo, empalmes } = open()
    const started = Date.now()
    const pending = directo.handle(url("/stream/uno/info"))
    await directo.handle(url("/stream/dos/live.m3u8"))
    expect(empalmes[0]?.stopped).toBe(true)
    // Si el bucle de info no cediera el hilo, este temporizador correría tarde. undefined: aún no ha corrido (con
    // Date.now(), lo que tarda puede ser 0 ms).
    let timer: number | undefined
    setTimeout(() => (timer = Date.now() - started), 0)
    expect((await pending).status).toBe(200)
    await new Promise((done) => setTimeout(done, 10))
    expect(timer).toBeDefined()
    expect(timer).toBeLessThan(1000)
  })

  it("info deja de esperar si quien pide se va", async () => {
    vi.useFakeTimers()
    const { directo } = open()
    const gone = new AbortController()
    const pending = directo.handle(url("/stream/canal/info"), { signal: gone.signal })
    gone.abort()
    await vi.advanceTimersByTimeAsync(250)
    expect((await pending).status).toBe(200)
  })

  it("solo sirve trozos del VOD que el empalme ha publicado, con su Range", async () => {
    const fetch = vi.fn(
      async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          headers: { "content-range": "bytes 0-2/10", "content-type": "video/mp2t", "x-otra": "1" },
          status: 206,
        }),
    )
    vi.stubGlobal("fetch", fetch)
    const { directo, empalmes } = open()
    const vod = "https://d1.cloudfront.net/v/1.ts"
    const path = `/stream/vod?${new URLSearchParams({ u: vod })}`
    expect((await directo.handle(url(path))).status).toBe(403) // sin empalme
    await directo.handle(url("/stream/canal/live.m3u8"))
    expect((await directo.handle(url(path))).status).toBe(403) // no publicado
    empalmes[0]?.vodUrls.add(vod)
    const response = await directo.handle(url(path), { range: "bytes=0-2" })
    expect(fetch).toHaveBeenCalledWith(
      vod,
      expect.objectContaining({ headers: { Range: "bytes=0-2" } }),
    )
    expect(response.status).toBe(206)
    expect(response.headers.get("content-range")).toBe("bytes 0-2/10")
    expect(response.headers.get("x-otra")).toBeNull()
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([1, 2, 3]))
    // Tras cambiar de calidad, lo que publicó el de antes sigue valiendo para su reproductor.
    await directo.handle(url("/stream/canal/live.m3u8?visita=a1"))
    await directo.handle(url("/stream/canal/live.m3u8?q=audio_only@0&visita=b2"))
    expect(empalmes.map((e) => e.stopped)).toEqual([false, false])
    expect((await directo.handle(url(path))).status).toBe(206)
  })

  it("pide a Twitch por el fetch que se le da, no por el global, y se lo pasa al empalme", async () => {
    const global = vi.fn(async () => new Response(null, { status: 599 }))
    vi.stubGlobal("fetch", global)
    const red = vi.fn(async () => new Response(new Uint8Array([7]), { status: 200 }))
    const empalmes: FakeEmpalme[] = []
    directo = createDirecto({
      createEmpalme: (options) => {
        const empalme = new FakeEmpalme(options)
        empalmes.push(empalme)
        return empalme
      },
      fetch: red,
    })
    const vod = "https://d1.cloudfront.net/v/3.ts"
    await directo.handle(url("/stream/canal/live.m3u8"))
    expect(empalmes[0]?.options.fetch).toBe(red)
    empalmes[0]?.vodUrls.add(vod)
    const response = await directo.handle(url(`/stream/vod?${new URLSearchParams({ u: vod })}`))
    expect(response.status).toBe(200)
    expect(red).toHaveBeenCalledWith(vod, expect.anything())
    expect(global).not.toHaveBeenCalled()
  })

  it("un fallo de red da 502, para que Media3 repita el trozo, y se registra", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("sin red")
      }),
    )
    const { directo, empalmes, events } = open()
    const vod = "https://d1.cloudfront.net/v/2.ts"
    await directo.handle(url("/stream/canal/live.m3u8"))
    empalmes[0]?.vodUrls.add(vod)
    const response = await directo.handle(url(`/stream/vod?${new URLSearchParams({ u: vod })}`))
    expect(response.status).toBe(502)
    expect(events).toContain("error-servidor")
  })

  it("una petición abandonada no se registra como error del servidor", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        init.signal?.throwIfAborted()
        return new Response()
      }),
    )
    const { directo, empalmes, events } = open()
    const vod = "https://d1.cloudfront.net/v/3.ts"
    await directo.handle(url("/stream/canal/live.m3u8"))
    empalmes[0]?.vodUrls.add(vod)
    const gone = new AbortController()
    gone.abort()
    await directo.handle(url(`/stream/vod?${new URLSearchParams({ u: vod })}`), {
      signal: gone.signal,
    })
    expect(events).not.toContain("error-servidor")
  })

  it("para el empalme tras 30 s sin peticiones", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    await directo.handle(url("/stream/canal/live.m3u8"))
    await vi.advanceTimersByTimeAsync(31_000)
    expect(empalmes[0]?.stopped).toBe(false) // aún no ha pasado la revisión siguiente
    await vi.advanceTimersByTimeAsync(5000)
    expect(empalmes[0]?.stopped).toBe(true)
  })

  it("sirve master.m3u8 con q0 primero y cambia de calidad con abr=1 sin recrear el empalme", async () => {
    vi.useFakeTimers()
    const { directo, empalmes } = open()
    const masterReq = directo.handle(
      url("/stream/canal/master.m3u8?modo=adaptativo&visita=v1&q0=852x480@30"),
    )
    const e = empalmes[0]
    if (e === undefined) throw new Error("sin empalme")
    e.variantsReady = true
    e.status_ = { ...e.status_, playing: "852x480@30", published: 1, quality: "852x480@30" }
    e.text = "#EXTM3U\n# 480p\n"
    e.notify()

    const masterRes = await masterReq
    expect(masterRes.status).toBe(200)
    const masterText = await masterRes.text()
    const variantUrls = masterText.split("\n").filter((l) => l.includes("/live.m3u8"))
    expect(variantUrls[0]).toContain("q=852x480%4030")
    expect(variantUrls[0]).toContain("abr=1")

    // ABR pide 1080p60: cambia en caliente sin recrear el empalme.
    const upRes = await directo.handle(
      url("/stream/canal/live.m3u8?modo=adaptativo&visita=v1&q=1920x1080@60&abr=1"),
    )
    expect(upRes.status).toBe(200)
    expect(empalmes).toHaveLength(1)
    expect(e.switchedTo).toEqual(["1920x1080@60"])

    // Una recarga rezagada (_HLS_msn) de la variante anterior no revierte el cambio ABR y se consume una sola vez.
    const staleRes = await directo.handle(
      url("/stream/canal/live.m3u8?modo=adaptativo&visita=v1&q=852x480@30&abr=1&_HLS_msn=5"),
    )
    expect(staleRes.status).toBe(200)
    expect(await staleRes.text()).toContain("# 480p")
    expect(e.switchedTo).toEqual(["1920x1080@60"])

    // Al reintentar en el mismo canal, la lista hija de la visita anterior tampoco puede
    // imponer la calidad vieja ni volver a empezar el margen del reproductor nuevo.
    const retry = await directo.handle(url("/stream/canal/master.m3u8?modo=adaptativo&visita=v3"))
    expect(retry.status).toBe(200)
    const late = await directo.handle(
      url("/stream/canal/live.m3u8?modo=adaptativo&visita=v1&q=852x480@30&abr=1"),
    )
    expect(late.status).toBe(410)
    expect(e.visits).toBe(1)
    expect(e.switchedTo).toEqual(["1920x1080@60"])

    // Una petición tardía de otro canal (visita vieja) no tumba el canal nuevo.
    const otherReq = directo.handle(url("/stream/otro/master.m3u8?modo=adaptativo&visita=v2"))
    const e2 = empalmes[1]
    if (e2 === undefined) throw new Error("sin segundo empalme")
    e2.variantsReady = true
    e2.notify()
    await otherReq
    const oldVisitRes = await directo.handle(
      url("/stream/canal/live.m3u8?modo=adaptativo&visita=v1&q=1920x1080@60&abr=1"),
    )
    expect(oldVisitRes.status).toBe(410)
    expect(e2.stopped).toBe(false)

    // Si el empalme caducó por inactividad (active === undefined), la lista hija ABR reabre en vez de dar 404.
    await vi.advanceTimersByTimeAsync(36_000)
    expect(e2.stopped).toBe(true)
    const reopenReq = directo.handle(
      url("/stream/otro/live.m3u8?modo=adaptativo&visita=v2&q=852x480@30&abr=1"),
    )
    const e3 = empalmes[2]
    if (e3 === undefined) throw new Error("sin tercer empalme")
    e3.status_ = { ...e3.status_, playing: "852x480@30", published: 1, quality: "852x480@30" }
    e3.text = "#EXTM3U\n# 480p\n"
    e3.notify()
    expect((await reopenReq).status).toBe(200)
  })

  it.each([
    "lote",
    "último",
    "otro",
    "cerrado",
    "404",
    "fin",
    "vacía",
    "renovada",
    "sin respuesta",
    "congelada",
    "con retraso",
  ])(
    "reutiliza la preparación y comprueba la emisión antes de ofrecer calidades (%s)",
    async (caso) => {
      vi.useFakeTimers()
      const restart = ["404", "fin", "vacía", "renovada", "sin respuesta", "congelada"].includes(
        caso,
      )
      const timed = caso === "congelada" || caso === "con retraso"
      const before = Date.now()
      if (caso === "sin respuesta") {
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
          const controller = new AbortController()
          setTimeout(() => controller.abort(), ms)
          return controller.signal
        })
      }
      let masters = 0
      let lists = 0
      const fetch: typeof globalThis.fetch = async (input, init) => {
        if (init?.method === "HEAD") return new Response()
        const host = new URL(String(input)).hostname
        if (host === "gql.twitch.tv") {
          const token = {
            data: {
              streamPlaybackAccessToken: {
                signature: "s",
                value: JSON.stringify({ expires: Date.now() / 1000 + 600 }),
              },
            },
          }
          return Response.json(Array.isArray(JSON.parse(String(init?.body))) ? [token] : token)
        }
        if (host === "usher.ttvnw.net") {
          if (String(input).includes("/dos.m3u8")) return new Response("", { status: 404 })
          const resolution = ++masters === 1 ? "1920x1080" : "1280x720"
          return new Response(`#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=4000000,RESOLUTION=${resolution},FRAME-RATE=60
https://v.example/${resolution}.m3u8`)
        }
        lists++
        if (timed && String(input).includes("1080")) {
          // Un directo con 40 s de retardo real avanza. Al reiniciarse la emisión
          // la lista anterior aún puede responder con 200 y los últimos trozos.
          const now = caso === "congelada" ? before : Date.now()
          const segments = [1, 2, 3, 4].map((i) => {
            const date = new Date(now - 40_000 - (4 - i) * 2000).toISOString()
            return `#EXT-X-PROGRAM-DATE-TIME:${date}\n#EXTINF:2,live\nhttps://v.example/${i}.ts`
          })
          return new Response(`#EXTM3U\n#EXT-X-TWITCH-LIVE-SEQUENCE:100\n${segments.join("\n")}`)
        }
        if (lists === 1 && caso !== "cerrado")
          return new Response("#EXTM3U\n#EXTINF:2,anuncio\nad.ts")
        if (restart && String(input).includes("1080")) {
          if (caso === "fin") return new Response("#EXTM3U\n#EXTINF:2,live\nold.ts\n#EXT-X-ENDLIST")
          if (caso === "vacía") return new Response("#EXTM3U\n")
          if (caso === "sin respuesta") {
            return new Promise((_, reject) => {
              init?.signal?.addEventListener("abort", () => reject(new Error("sin respuesta")))
            })
          }
          return new Response("", { status: 404 })
        }
        return new Response(
          [
            "#EXTM3U",
            "#EXT-X-TWITCH-LIVE-SEQUENCE:100",
            ...[1, 2, 3, 4].map((i) => `#EXTINF:2,live\nhttps://v.example/${i}.ts`),
          ].join("\n"),
        )
      }
      const engine = createDirecto({ fetch })
      directo = engine
      if (caso === "cerrado" || timed) {
        await engine.handle(url("/stream/uno/master.m3u8?visita=antes"))
        await vi.advanceTimersByTimeAsync(0)
        engine.cerrarVisita("antes")
        if (timed) await vi.advanceTimersByTimeAsync(90_000)
      } else {
        if (["último", "otro", "renovada"].includes(caso)) {
          await engine.handle(url("/stream/uno/precalentar"))
        }
        await engine.handle(url("/stream/precargar-tokens?canales=uno&listas=1"))
      }
      await vi.advanceTimersByTimeAsync(0)
      expect(lists).toBe(1)
      if (caso === "lote") {
        await engine.handle(url("/stream/uno/precalentar"))
        await vi.advanceTimersByTimeAsync(0)
        expect(lists).toBe(2)
      }
      if (caso === "último") {
        await vi.advanceTimersByTimeAsync(15_000)
      } else if (["otro", "lote", "renovada"].includes(caso)) {
        await engine.handle(url("/stream/dos/precalentar"))
      }
      const opening = engine.handle(url("/stream/uno/master.m3u8?visita=x"))
      if (caso === "sin respuesta") {
        await vi.advanceTimersByTimeAsync(1500)
        expect(masters).toBe(2)
      }
      const master = await opening
      const child = (await master.text()).split("\n").find((line) => line.startsWith("/stream/"))
      expect(child).toContain(restart ? "1280x720" : "1920x1080")
      const response = await engine.handle(url(child ?? ""))
      expect(response.status).toBe(200)
      expect(await response.text()).toContain("https://v.example/4.ts")
      expect(masters).toBe(restart ? 2 : 1)
    },
  )

  it("atiende /stream/conexiones y /stream/precargar-tokens con 204", async () => {
    const { directo } = open()
    const connRes = await directo.handle(url("/stream/conexiones"))
    expect(connRes.status).toBe(204)
    const tokRes = await directo.handle(url("/stream/precargar-tokens?canales=uno,dos"))
    expect(tokRes.status).toBe(204)
  })
})
