import { afterEach, describe, expect, it, vi } from "vitest"
import {
  prefetchedVodMaster,
  prefetchVod,
  prefetchVodAccess,
  prefetchVodMaster,
  renewVod,
  VOD_WARM_MS,
  vodDetail,
  vodPlayback,
} from "./vod-cache"

const detail = { id: "1", title: "Un vídeo" }

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

describe("los VOD pedidos de antemano (vod-cache.ts)", () => {
  it("el lote solo prepara la lista de la primera y reutiliza los accesos hasta que caducan", async () => {
    vi.useFakeTimers()
    const fetch = vi.fn(async () => new Response("#EXTM3U"))
    const playback = vi.fn(async (id: string) => `individual-${id}`)
    const playbacks = vi.fn(
      async () =>
        new Map([
          ["40", "primera"],
          ["41", "segunda"],
        ]),
    )
    const get = vi.fn()
    vi.stubGlobal("window", { api: { vods: { get, playback, playbacks } } })
    vi.stubGlobal("fetch", fetch)
    await vodPlayback("43")
    expect(await prefetchVodAccess("40", ["41", "42", "43"])).toBe(true)
    prefetchVodMaster("40")
    expect((await prefetchedVodMaster("40"))?.url).toBe("primera")
    expect(await prefetchedVodMaster("41")).toBeUndefined()
    expect(get).not.toHaveBeenCalled()
    expect(fetch).toHaveBeenCalledOnce()
    prefetchVodAccess("41", ["44"]) // Ya tiene acceso, no abre otro lote.
    expect(playbacks.mock.calls).toEqual([["40", ["41", "42"]]])
    expect(await vodPlayback("41")).toBe("segunda")
    expect(await vodPlayback("42")).toBe("individual-42")
    expect(playback.mock.calls).toEqual([["43"], ["42"]])
    vi.advanceTimersByTime(5 * 60_000)
    prefetchVodAccess("40", ["41"])
    expect(playbacks).toHaveBeenLastCalledWith("40", ["41"])
    expect(await vodPlayback("40")).toBe("primera")
    expect(await vodPlayback("41", true)).toBe("individual-41")
  })

  it("al pulsar enseguida aprovecha el lote en curso, salvo si se vuelve a pedir el acceso", async () => {
    vi.useFakeTimers()
    const playback = vi.fn(async () => "individual")
    const playbacks = vi.fn(
      async () =>
        new Map([
          ["45", "primera"],
          ["46", "otra"],
          ["47", "antigua"],
        ]),
    )
    vi.stubGlobal("window", { api: { vods: { playback, playbacks } } })
    prefetchVodAccess("45", ["46", "47", "48"])
    const second = vodPlayback("46")
    const retry = vodPlayback("47", true)
    const missing = vodPlayback("48")
    expect(await second).toBe("otra")
    expect(await retry).toBe("individual")
    expect(await vodPlayback("47")).toBe("individual")
    expect(await missing).toBe("individual")
    expect(playback.mock.calls).toEqual([["47"], ["48"]])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("el plazo de un lote lento cuenta desde que salió y no pisa un reintento", async () => {
    vi.useFakeTimers()
    let finish: (urls: Map<string, string>) => void = () => undefined
    const playbacks = () =>
      new Promise<Map<string, string>>((done) => {
        finish = done
      })
    const playback = vi.fn(async (id: string) => `clic-${id}`)
    vi.stubGlobal("window", { api: { vods: { playback, playbacks } } })
    const warm = prefetchVodAccess("50", ["51", "52"])
    const first = vodPlayback("50")
    expect(vodPlayback("50")).toBe(first)
    vi.advanceTimersByTime(180)
    const second = vodPlayback("51")
    expect(vodPlayback("51")).toBe(second)
    await vi.advanceTimersByTimeAsync(69)
    expect(playback).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(await second).toBe("clic-51")
    expect(await first).toBe("clic-50")
    playback.mockResolvedValueOnce("reintento")
    expect(await vodPlayback("51", true)).toBe("reintento")
    finish(
      new Map([
        ["50", "primera"],
        ["51", "tarde"],
        ["52", "tercera"],
      ]),
    )
    expect(await warm).toBe(false)
    expect(await vodPlayback("52")).toBe("tercera")
    expect(await vodPlayback("50")).toBe("clic-50")
    expect(await vodPlayback("51")).toBe("reintento")
    expect(playback).toHaveBeenCalledTimes(3)
  })

  it("si falla el lote, al abrir vuelve a pedir una sola", async () => {
    const playback = vi.fn(async () => "individual")
    const playbacks = vi.fn().mockRejectedValue(new Error("sin red"))
    vi.stubGlobal("window", { api: { vods: { playback, playbacks } } })
    prefetchVodAccess("60", ["61"])
    const second = vodPlayback("61")
    expect(await vodPlayback("60")).toBe("individual")
    expect(await second).toBe("individual")
    expect(await vodPlayback("60")).toBe("individual")
    expect(await vodPlayback("61")).toBe("individual")
    expect(playbacks).toHaveBeenCalledOnce()
    expect(playback).toHaveBeenCalledTimes(2)
  })

  it("prefetchVod pide la lista y los datos una vez, y al abrir ya están", async () => {
    const api = {
      vods: { get: vi.fn(async () => detail), playback: vi.fn(async () => "https://usher/1.m3u8") },
    }
    vi.stubGlobal("window", { api })
    prefetchVod("10")
    expect(await vodDetail("10")).toEqual(detail)
    expect(await vodPlayback("10")).toBe("https://usher/1.m3u8")
    expect(api.vods.get).toHaveBeenCalledTimes(1)
    expect(api.vods.playback).toHaveBeenCalledTimes(1)
  })

  it("lo que falla no se guarda: se vuelve a pedir", async () => {
    const get = vi.fn().mockRejectedValueOnce(new Error("gql")).mockResolvedValueOnce(detail)
    vi.stubGlobal("window", { api: { vods: { get, playback: vi.fn() } } })
    await expect(vodDetail("11")).rejects.toThrow("gql")
    expect(await vodDetail("11")).toEqual(detail)
    expect(get).toHaveBeenCalledTimes(2)
  })

  it("un reintento gana a una URL tardía, también para la precarga nativa", async () => {
    let finish: (url: string) => void = () => undefined
    const playback = vi
      .fn()
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve
        }),
      )
      .mockResolvedValueOnce("actual")
    const prepare = vi.fn()
    vi.stubGlobal("window", { api: { vods: { get: vi.fn(async () => detail), playback } } })
    prefetchVod("25", prepare)
    const previous = vodPlayback("25")
    expect(await vodPlayback("25", true)).toBe("actual")
    finish("antigua")
    await previous
    expect(prepare).not.toHaveBeenCalled()
  })

  it("renovados cada VOD_WARM_MS, nunca caducan mientras se ve el canal", async () => {
    vi.useFakeTimers()
    const get = vi.fn(async () => detail)
    vi.stubGlobal("window", {
      api: { vods: { get, playback: vi.fn(async () => "https://usher/2.m3u8") } },
    })
    prefetchVod("13")
    for (let minute = 1; minute <= 3; minute++) {
      await vi.advanceTimersByTimeAsync(VOD_WARM_MS)
      renewVod("13")
      await vi.advanceTimersByTimeAsync(0)
    }
    // A los 13 min (más que lo que vale uno: 5), sigue sin tener que esperar a pedirlo.
    await vi.advanceTimersByTimeAsync(60_000)
    const calls = get.mock.calls.length
    await vodDetail("13")
    expect(get.mock.calls.length).toBe(calls)
  })

  it("la lista maestra, descargada solo si se pide antes, con la URL de la que salió", async () => {
    const fetch = vi.fn(async () => new Response("#EXTM3U\nhttps://cdn/1080p60/index-dvr.m3u8\n"))
    vi.stubGlobal("fetch", fetch)
    vi.stubGlobal("window", {
      api: { vods: { get: vi.fn(), playback: vi.fn(async () => "https://usher/20.m3u8") } },
    })
    expect(await prefetchedVodMaster("20")).toBeUndefined() // sin pedirla antes, no la pide
    expect(fetch).not.toHaveBeenCalled()
    prefetchVodMaster("20")
    expect(await prefetchedVodMaster("20")).toEqual({
      text: "#EXTM3U\nhttps://cdn/1080p60/index-dvr.m3u8\n",
      url: "https://usher/20.m3u8",
    })
    expect(fetch).toHaveBeenCalledWith("https://usher/20.m3u8", { signal: expect.any(AbortSignal) })
  })

  it("renueva la lista con la URL nueva y, al reintentar, descarta las dos", async () => {
    vi.useFakeTimers()
    let version = 0
    const playback = vi.fn(async () => `https://usher/${++version}.m3u8`)
    const fetch = vi.fn(async () => new Response("#EXTM3U"))
    vi.stubGlobal("window", { api: { vods: { get: vi.fn(), playback } } })
    vi.stubGlobal("fetch", fetch)
    prefetchVodMaster("22")
    expect((await prefetchedVodMaster("22"))?.url).toBe("https://usher/1.m3u8")
    await vi.advanceTimersByTimeAsync(VOD_WARM_MS)
    renewVod("22")
    await vi.advanceTimersByTimeAsync(0)
    expect(await vodPlayback("22")).toBe("https://usher/2.m3u8")
    expect((await prefetchedVodMaster("22"))?.url).toBe(await vodPlayback("22"))
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(await vodPlayback("22", true)).toBe("https://usher/3.m3u8")
    expect(await prefetchedVodMaster("22")).toBeUndefined()
  })

  it("una lista maestra que falla (un VOD solo para suscriptores) no se da: la pide hls.js", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("", { status: 403 })),
    )
    vi.stubGlobal("window", {
      api: { vods: { get: vi.fn(), playback: vi.fn(async () => "https://usher/21.m3u8") } },
    })
    prefetchVodMaster("21")
    expect(await prefetchedVodMaster("21")).toBeUndefined()
  })

  it("sin VOD en la plataforma (la TV), falla", async () => {
    vi.stubGlobal("window", { api: {} })
    await expect(vodDetail("12")).rejects.toThrow("sin VOD")
  })
})
