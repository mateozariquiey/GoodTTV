// @vitest-environment jsdom

import { prefetchedVodMaster, renewVod, VOD_WARM_MS, vodPlayback } from "@goodttv/interfaz"
import { LoaderContextType } from "hls.js"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { prepareRewind, vodRequest } from "./vod-start"

const high = "https://vod.cloudfront.net/high/index-dvr.m3u8"
const low = "https://vod.ttvnw.net/low/index-dvr.m3u8"
const master = `#EXTM3U
#EXT-X-STREAM-INF:BANDWIDTH=7200000,RESOLUTION=1920x1080,FRAME-RATE=60
${high}
#EXT-X-STREAM-INF:BANDWIDTH=600000,RESOLUTION=640x360,FRAME-RATE=30
${low}
`
const event = `#EXTM3U
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-TARGETDURATION:10
${Array.from({ length: 10 }, (_, n) => `#EXTINF:10,\n${n}.ts\n`).join("")}`
const level = (url: string) => ({ type: LoaderContextType.LEVEL, responseType: "text", url })

describe("la lista de medios para retroceder un directo", () => {
  let id = 100
  let stop: (() => void) | undefined
  const get = vi.fn(
    async (url: string) => new Response(url.startsWith("https://usher/") ? master : event),
  )
  const prepare = async (quality: string | null = null) => {
    stop = prepareRewind(String(id), quality)
    await vi.advanceTimersByTimeAsync(2000)
    return await prefetchedVodMaster(String(id))
  }
  beforeEach(() => {
    id++
    vi.useFakeTimers()
    stop = undefined
    get.mockClear()
    vi.stubGlobal("api", {
      vods: { playback: async () => `https://usher/${id}.m3u8`, get: async () => null },
    })
    vi.stubGlobal("fetch", get)
  })
  afterEach(async () => {
    stop?.()
    await vi.advanceTimersByTimeAsync(3001)
    vi.useRealTimers()
    vi.unstubAllGlobals()
    localStorage.clear()
  })

  it("el VOD normal sigue pidiendo el trozo silenciado", async () => {
    const request = vodRequest(undefined, 0)
    const source = await request(
      {
        type: LoaderContextType.MEDIA_FRAGMENT,
        url: "https://cdn/high/5-unmuted.ts?v=2",
        responseType: "arraybuffer",
      },
      {},
    )
    expect(source.url).toBe("https://cdn/high/5-muted.ts?v=2")
  })
  it("al cambiar enseguida de canal solo pide la maestra", async () => {
    stop = prepareRewind(String(id), null)
    await vi.advanceTimersByTimeAsync(1500)
    stop?.()
    await vi.advanceTimersByTimeAsync(VOD_WARM_MS)
    expect(get).toHaveBeenCalledTimes(1)
  })
  it("si la pestaña se oculta antes, no adelanta la lista", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true)
    try {
      await prepare()
      expect(get).toHaveBeenCalledTimes(1)
    } finally {
      hidden.mockRestore()
    }
  })
  it("con ahorro de datos no la pide", async () => {
    vi.stubGlobal("navigator", { connection: { saveData: true } })
    await prepare()
    expect(get).toHaveBeenCalledTimes(1)
  })
  it("una maestra no puede adelantar una petición a un dominio ajeno al vídeo", async () => {
    const other = "https://vod.ttvnw.net.example/high/index-dvr.m3u8"
    get.mockResolvedValueOnce(new Response(master.replace(high, other)))
    await prepare()
    expect(get).toHaveBeenCalledTimes(1)
  })
  it.each([
    [null, high],
    ["640x360@30", low],
  ])(
    "con calidad %s la pide una vez y la siguiente recarga ya va a la red",
    async (quality, url) => {
      const current = await prepare(quality)
      expect(get.mock.calls.map(([url]) => url)).toEqual([`https://usher/${id}.m3u8`, url])
      stop?.()
      const request = vodRequest(current, 50)
      const source = await request(level(url), {})
      expect(decodeURIComponent(source.url.split(",").slice(1).join(","))).toBe(event)
      expect((await request(level(url), {})).url).toBe(url)
    },
  )
  it("con red lenta la calidad anticipada coincide con la inicial", async () => {
    vi.stubGlobal("navigator", { connection: { effectiveType: "3g", downlink: 1.5 } })
    const request = vodRequest(await prepare(), 10)
    expect((await request(level(low), {})).url.startsWith("data:")).toBe(true)
  })
  it("al pedir el final actualizado o cambiar de calidad no usa la anterior", async () => {
    const request = vodRequest(await prepare(), 70)
    expect((await request(level(high), {})).url).toBe(high)
    stop?.()
    const changed = vodRequest(await prepare(), 20)
    expect((await changed(level(low), {})).url).toBe(low)
    expect((await changed(level(high), {})).url).toBe(high)
  })
  it("al renovar prepara la lista nueva y al reintentar descarta la anterior", async () => {
    const previous = await prepare()
    await vi.advanceTimersByTimeAsync(VOD_WARM_MS - 2000)
    renewVod(String(id))
    await vi.advanceTimersByTimeAsync(2000)
    expect(get.mock.calls.filter(([url]) => url === high)).toHaveLength(2)
    const current = await prefetchedVodMaster(String(id))
    expect(current).not.toBe(previous)
    await vodPlayback(String(id), true)
    const request = vodRequest(await prefetchedVodMaster(String(id)), 30)
    expect((await request(level(high), {})).url).toBe(high)
  })
  it("ni otra URL de la calidad ni una maestra distinta aprovechan la lista", async () => {
    const current = await prepare()
    const changed = `${high}?v=2`
    const request = vodRequest(current, 10)
    expect((await request(level(changed), {})).url).toBe(changed)
    stop?.()
    await prepare()
    const next = vodRequest({ url: "https://usher/otra", text: master }, 10)
    expect((await next(level(high), {})).url).toBe(high)
  })
  it("suelta la lista al dejar el canal sin retroceder", async () => {
    const current = await prepare()
    stop?.()
    await vi.advanceTimersByTimeAsync(4000)
    expect((await vodRequest(current, 10)(level(high), {})).url).toBe(high)
  })
  it("si el salto coincide con la descarga, la comparte", async () => {
    let finish: (value: Response) => void = () => undefined
    const pending = new Promise<Response>((resolve) => {
      finish = resolve
    })
    get.mockResolvedValueOnce(new Response(master)).mockReturnValueOnce(pending)
    const request = vodRequest(await prepare(), 10)
    const result = request(level(high), {})
    finish(new Response(event))
    expect((await result).url.startsWith("data:")).toBe(true)
    expect(get).toHaveBeenCalledTimes(2)
  })
  it("después de un error de red sigue disponible la URL original", async () => {
    get
      .mockResolvedValueOnce(new Response(master))
      .mockRejectedValueOnce(new DOMException("plazo", "TimeoutError"))
    const request = vodRequest(await prepare(), 10)
    expect((await request(level(high), {})).url).toBe(high)
  })
  it.each(["error", "grande", "otra lista"])("si falla (%s), hls.js usa su URL", async (reason) => {
    get
      .mockResolvedValueOnce(new Response(master))
      .mockResolvedValueOnce(
        reason === "error"
          ? new Response("", { status: 403 })
          : new Response(reason === "grande" ? event + " ".repeat(256 * 1024) : master),
      )
    const request = vodRequest(await prepare(), 20)
    expect((await request(level(high), {})).url).toBe(high)
  })
})
