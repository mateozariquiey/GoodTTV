// @vitest-environment jsdom
import Hls, { Events, Fragment, M3U8Parser, PlaylistLevelType } from "hls.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { alignBufferedEnd, LiveAbrController, pacedByEncoder } from "./live-abr"

class Controller extends LiveAbrController {
  load(frag: Fragment) {
    frag.stats.loading.start = performance.now()
    this.onFragLoading(Events.FRAG_LOADING, { frag, targetBufferTime: null })
  }

  finish(frag: Fragment, ms: number) {
    frag.stats.loading.end = frag.stats.parsing.end = frag.stats.loading.start + ms
    this.onFragBuffered(Events.FRAG_BUFFERED, {
      frag,
      id: frag.type,
      part: null,
      stats: frag.stats,
    })
  }
}

const fragment = (sn = 9) => {
  const frag = new Fragment(PlaylistLevelType.MAIN, "https://cdn.example/")
  frag.relurl = `${sn}.ts`
  frag.sn = sn
  frag.duration = 2
  frag.level = 1
  frag.start = 100
  frag.stats.loaded = 102_400
  return frag
}

describe("final de lo ya descargado al cambiar de calidad", () => {
  const playlist = () => {
    const details = M3U8Parser.parseLevelPlaylist(
      "#EXTM3U\n#EXT-X-MEDIA-SEQUENCE:9\n#EXTINF:2.001,\n9.ts\n#EXTINF:2,\n10.ts\n",
      "https://cdn.example/otra.m3u8",
      0,
      PlaylistLevelType.MAIN,
      0,
      null,
    )
    const [same, next] = details.fragments
    if (!same || !next) throw new Error("lista incompleta")
    same.setStart(100)
    next.setStart(same.end)
    return { details, next, same }
  }

  it("no vuelve a pedir dos segundos de vídeo por un milisegundo de redondeo", () => {
    const { details, same, next } = playlist()
    alignBufferedEnd(fragment(), details, 102)
    expect(same.end).toBe(102)
    expect(next.start).toBeCloseTo(102.001)
    expect(next.duration).toBe(2)
  })

  it.each(["parcial", "discontinuidad", "hueco", "otro", "relleno", "alejado"])(
    "no retoca el segmento si es %s",
    (reason) => {
      const { details, same } = playlist()
      const buffered = fragment()
      if (reason === "discontinuidad") same.cc++
      if (reason === "hueco") same.gap = true
      if (reason === "otro") same.sn++
      if (reason === "relleno") same.relurl = "/stream/vod?u=trozo"
      if (reason === "alejado") buffered.setStart(101)
      alignBufferedEnd(buffered, details, reason === "parcial" ? 101.5 : 102)
      expect(same.end).toBeCloseTo(102.001, 4)
    },
  )
})

describe("calidad automática en el último fragmento de un directo", () => {
  let player: Hls
  let controller: Controller
  let network: { downlink: number; saveData: boolean }
  let buffer: { len: number; end: number }

  beforeEach(() => {
    vi.useFakeTimers()
    network = { downlink: 1.8, saveData: false }
    vi.stubGlobal("navigator", { connection: network })
    buffer = { len: 1.45, end: 100.5 }
    player = new Hls({ enableWorker: false })
    Object.defineProperties(player, {
      latestLevelDetails: { value: { live: true, endSN: 10 } },
      levels: {
        value: [
          { bitrate: 350_000, height: 160 },
          { bitrate: 6_000_000, height: 1080 },
        ],
      },
      mainForwardBufferInfo: { value: buffer },
      bandwidthEstimate: { get: () => controller.bwEstimator.getEstimate() },
    })
    controller = new Controller(player)
    controller.bwEstimator.sample(1000, 225_000)
  })

  afterEach(() => {
    controller.destroy()
    player.destroy()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it("espera a tener la cabecera fMP4 antes de poder abortar el fragmento en paralelo", () => {
    const frag = fragment()
    const init = fragment()
    init.sn = "initSegment"
    Object.defineProperty(init, "loader", { value: {} })
    frag.initSegment = init
    const start = vi.spyOn(window, "setInterval")
    controller.load(frag)
    vi.advanceTimersByTime(2700)
    expect(start).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    init.data = new Uint8Array([0])
    vi.advanceTimersByTime(100)
    expect(start).toHaveBeenCalledTimes(2)
    controller.clearTimer()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("cuenta desde el principio del vídeo aunque la cabecera llegue 200 ms después", () => {
    const frag = fragment()
    const init = fragment()
    init.sn = "initSegment"
    Object.defineProperty(init, "loader", { value: {} })
    frag.initSegment = init
    const start = vi.spyOn(window, "setInterval")
    controller.load(frag)
    vi.advanceTimersByTime(180)
    init.data = new Uint8Array([0])
    vi.advanceTimersByTime(720)
    // A los 900 ms solo queda la alarma que devolverá el control a hls.js.
    expect(vi.getTimerCount()).toBe(1)
    expect(start).toHaveBeenCalledTimes(2)
    vi.advanceTimersByTime(1200)
    expect(start).toHaveBeenCalledTimes(3)
  })

  it.each(["error", "cancelación", "descarga completa", "otro fragmento"])(
    "no deja una alarma pendiente al esperar la cabecera si hay %s",
    (reason) => {
      const frag = fragment()
      const init = fragment()
      init.sn = "initSegment"
      frag.initSegment = init
      if (reason !== "error") Object.defineProperty(init, "loader", { value: {} })
      controller.load(frag)
      if (reason === "cancelación") init.stats.aborted = true
      if (reason === "descarga completa") frag.stats.loading.end = 20
      if (reason === "otro fragmento") {
        controller.load(fragment())
        controller.clearTimer()
      }
      vi.advanceTimersByTime(1000)
      expect(vi.getTimerCount()).toBe(0)
    },
  )

  it("da tiempo a que Twitch lo grabe y vuelve a comprobar si la descarga se atasca", () => {
    const start = vi.spyOn(window, "setInterval")
    controller.load(fragment())
    vi.advanceTimersByTime(900)
    expect(vi.getTimerCount()).toBe(1)
    expect(start).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1200)
    expect(start).toHaveBeenCalledTimes(2)
    controller.clearTimer()
    expect(vi.getTimerCount()).toBe(0)
  })

  it("distingue un comienzo con pocos bytes de una bajada de caudal sin alargar el plazo total", () => {
    const frag = fragment()
    frag.stats.loaded = 225_700
    buffer.end = frag.start
    buffer.len = 0.54
    const start = vi.spyOn(window, "setInterval")
    controller.load(frag)
    vi.advanceTimersByTime(900)
    frag.stats.loaded = 361_120
    buffer.len = 0.34
    vi.advanceTimersByTime(1199)
    expect(start).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it.each(["se frena", "sigue lento", "se agota el búfer"])(
    "devuelve el control a hls.js en la segunda comprobación si %s",
    (reason) => {
      const frag = fragment()
      frag.stats.loaded = 171_140
      buffer.end = frag.start
      const start = vi.spyOn(window, "setInterval")
      controller.load(frag)
      vi.advanceTimersByTime(900)
      expect(start).toHaveBeenCalledTimes(1)
      if (reason === "sigue lento") frag.stats.loaded += 60_000
      if (reason === "se agota el búfer") {
        frag.stats.loaded += 160_000
        buffer.len = 0.25
      }
      vi.advanceTimersByTime(200)
      expect(start).toHaveBeenCalledTimes(2)
    },
  )

  it("una caída a 1,8 Mb/s recupera el control de hls.js en la primera comprobación", () => {
    const frag = fragment()
    // Los 134 kB recibidos en la prueba de red lenta aún no se pueden reproducir.
    frag.stats.loaded = 133_824
    buffer.end = frag.start
    const start = vi.spyOn(window, "setInterval")
    controller.load(frag)
    vi.advanceTimersByTime(900)
    expect(start).toHaveBeenCalledTimes(2)
  })

  it("una comprobación tardía en segundo plano no compite con el abandono de hls.js ni alarga el plazo", () => {
    const schedule = globalThis.setTimeout
    // En una pestaña oculta, los 900 ms de espera se convirtieron en más de 1400 ms.
    vi.spyOn(window, "setTimeout").mockImplementationOnce((fn) => schedule(fn, 1480))
    const start = vi.spyOn(window, "setInterval")
    controller.load(fragment())
    vi.advanceTimersByTime(1428)
    expect(vi.getTimerCount()).toBe(1)
    vi.advanceTimersByTime(671)
    expect(start).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(start).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(1)
  })

  it("al cambiar de fragmento, cancelar o salir no quedan comprobaciones de la descarga anterior", () => {
    const start = vi.spyOn(window, "setInterval")
    controller.load(fragment())
    vi.advanceTimersByTime(910)
    controller.load(fragment(2))
    vi.advanceTimersByTime(2000)
    expect(start).toHaveBeenCalledTimes(2)
    controller.load(fragment())
    vi.advanceTimersByTime(920)
    controller.clearTimer()
    vi.advanceTimersByTime(2000)
    expect(start).toHaveBeenCalledTimes(3)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(["poco margen", "sin datos", "ya grabado", "relleno"])(
    "mantiene la protección de hls.js si hay %s",
    (reason) => {
      const frag = fragment(reason === "ya grabado" ? 6 : 10)
      if (reason === "sin datos") frag.stats.loaded = 0
      if (reason === "poco margen") buffer.len = 0.1
      if (reason === "relleno") frag.relurl = "/stream/vod?u=trozo"
      const start = vi.spyOn(window, "setInterval")
      controller.load(frag)
      vi.advanceTimersByTime(900)
      const deferred = reason === "poco margen" || reason === "sin datos"
      expect(start).toHaveBeenCalledTimes(deferred ? 2 : 1)
      expect(vi.getTimerCount()).toBe(1)
    },
  )

  it("mantiene la identidad de cada descarga si antes de incorporarla ya se está pidiendo otra", () => {
    const edge = fragment()
    const old = fragment(1)
    const sample = vi.spyOn(controller.bwEstimator, "sample")
    controller.load(edge)
    controller.load(old)
    controller.finish(edge, 1950)
    expect(sample).not.toHaveBeenCalled()
    controller.finish(old, 1950)
    expect(sample).toHaveBeenCalledOnce()
  })

  it("una espera antes del primer byte del directo no reduce por sí sola el caudal estimado", () => {
    const sample = vi.spyOn(controller.bwEstimator, "sample")
    const frag = fragment()
    controller.load(frag)
    frag.stats.loading.first = frag.stats.loading.start + 245
    controller.finish(frag, 2340)
    expect(sample).not.toHaveBeenCalled()
    const slow = fragment(10)
    controller.load(slow)
    slow.stats.loading.first = slow.stats.loading.start + 245
    controller.finish(slow, 2700)
    expect(sample).toHaveBeenCalledOnce()
  })

  const firstBlock = (ms: number, sn = 9) => {
    const frag = fragment(sn)
    frag.level = 0
    frag.stats.loading.first = 50
    frag.stats.parsing.start = 50 + ms
    controller.load(frag)
    controller.finish(frag, 1950)
  }

  it("sin aviso de red, prueba una subida solo tras un bloque lento y dos rápidos seguidos", () => {
    const reset = vi.spyOn(controller, "resetEstimator")
    firstBlock(1)
    firstBlock(1)
    firstBlock(42)
    firstBlock(2)
    firstBlock(17)
    firstBlock(2)
    expect(reset).not.toHaveBeenCalled()
    firstBlock(1)
    expect(reset).toHaveBeenCalledExactlyOnceWith(9_000_000)
    // Si la subida no cuaja, no oscilar cada pocos segundos.
    controller.bwEstimator.sample(1000, 225_000)
    firstBlock(46)
    firstBlock(1)
    firstBlock(2)
    expect(reset).toHaveBeenCalledOnce()
  })

  it.each(["cuadrícula", "ahorro", "margen justo", "lejos del borde", "manual"])(
    "no extrapola la velocidad de los primeros bloques con %s",
    (reason) => {
      const reset = vi.spyOn(controller, "resetEstimator")
      if (reason === "ahorro") network.saveData = true
      if (reason === "margen justo") buffer.len = 1.1
      if (reason === "cuadrícula") player.autoLevelCapping = 1
      if (reason === "manual") Object.defineProperty(player, "autoLevelEnabled", { value: false })
      firstBlock(36)
      firstBlock(1, reason === "lejos del borde" ? 1 : 9)
      firstBlock(1)
      expect(reset).not.toHaveBeenCalled()
    },
  )

  it("al volver una red rápida, las muestras del codificador no anulan la recuperación", () => {
    const frag = fragment()
    controller.load(frag)
    network.downlink = 10
    controller.finish(frag, 1970)
    expect(player.bandwidthEstimate).toBe(10_000_000)
    const next = fragment(10)
    controller.load(next)
    controller.finish(next, 1980)
    expect(player.bandwidthEstimate).toBe(10_000_000)
    const slow = fragment(11)
    controller.load(slow)
    controller.finish(slow, 3400)
    expect(player.bandwidthEstimate).toBeLessThan(1_000_000)
  })

  it.each(["cuadrícula", "ahorro", "poco margen", "cambio pequeño"])(
    "no fuerza la subida con %s",
    (reason) => {
      const frag = fragment()
      controller.load(frag)
      const reset = vi.spyOn(controller, "resetEstimator")
      network.downlink = reason === "cambio pequeño" ? 2 : 10
      if (reason === "ahorro") network.saveData = true
      if (reason === "poco margen") buffer.len = 0.2
      if (reason === "cuadrícula") player.autoLevelCapping = 1
      controller.finish(frag, 1950)
      expect(reset).not.toHaveBeenCalled()
    },
  )
})

describe("fragmentos que Twitch entrega mientras los graba", () => {
  it("una espera del codificador no mide la velocidad de la red", () => {
    expect(pacedByEncoder(1900, 2, 1.8)).toBe(true)
    expect(pacedByEncoder(950, 1, 0.9)).toBe(true)
  })

  it("cuenta las descargas rápidas y las lentas, y las que dejan el vídeo sin margen", () => {
    expect(pacedByEncoder(180, 2, 2)).toBe(false)
    expect(pacedByEncoder(2540, 2, 2)).toBe(false)
    expect(pacedByEncoder(2950, 2, 2, 900)).toBe(false)
    expect(pacedByEncoder(2340, 2, 0.2, 245)).toBe(false)
    expect(pacedByEncoder(1900, 2, 0.2)).toBe(false)
    expect(pacedByEncoder(1900, 0, 1)).toBe(false)
  })
})
