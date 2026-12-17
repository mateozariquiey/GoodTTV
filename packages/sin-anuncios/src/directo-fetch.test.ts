import { describe, expect, it, vi } from "vitest"
import type { Directo } from "./directo"
import { createDirectoFetch, createSegmentPrefetcher } from "./directo-fetch"

const ORIGIN = "chrome-extension://abc"

const setup = (handle: Directo["handle"]) => {
  const directo: Directo = {
    abrirConexiones: () => undefined,
    cerrarVisita: vi.fn(),
    handle: vi.fn(handle),
    stop: () => undefined,
  }
  const native = vi.fn(async () => new Response("red"))
  return { directo, fetch: createDirectoFetch(directo, ORIGIN, native), native }
}

describe("createDirectoFetch", () => {
  it("atiende /stream/ de la propia página con el directo, con su Range y la URL de la respuesta", async () => {
    const { directo, fetch, native } = setup(async () => new Response("#EXTM3U\n"))
    const response = await fetch(new Request(`${ORIGIN}/stream/canal/live.m3u8?modo=directo`), {
      headers: { Range: "bytes=0-9" },
    })
    expect(await response.text()).toBe("#EXTM3U\n")
    expect(response.url).toBe(`${ORIGIN}/stream/canal/live.m3u8?modo=directo`)
    expect(native).not.toHaveBeenCalled()
    const [url, request] = vi.mocked(directo.handle).mock.calls[0] ?? []
    expect(url?.href).toBe(`${ORIGIN}/stream/canal/live.m3u8?modo=directo`)
    expect(request?.range).toBe("bytes=0-9")
  })

  it("deja pasar lo demás al fetch del navegador", async () => {
    const { directo, fetch, native } = setup(async () => new Response())
    await fetch("https://video-edge.ttvnw.net/v1/segment/1.ts")
    await fetch(`${ORIGIN}/reproductor.html`)
    await fetch("https://otro.example/stream/canal/live.m3u8")
    expect(native).toHaveBeenCalledTimes(3)
    expect(directo.handle).not.toHaveBeenCalled()
  })

  it("falla como un fetch cancelado aunque el directo siga esperando", async () => {
    const { fetch } = setup(() => new Promise<Response>(() => undefined))
    const controller = new AbortController()
    const pending = fetch(`${ORIGIN}/stream/canal/live.m3u8?_HLS_msn=9`, {
      signal: controller.signal,
    })
    controller.abort()
    await expect(pending).rejects.toMatchObject({ name: "AbortError" })
  })

  it("si se cancela mientras llega el cuerpo, la lectura falla", async () => {
    // Un trozo del VOD que aún se está descargando: un trozo y la descarga sigue abierta.
    const downloading = new ReadableStream<Uint8Array>({
      start: (controller) => controller.enqueue(new Uint8Array(1024)),
    })
    const { fetch } = setup(async () => new Response(downloading))
    const controller = new AbortController()
    const response = await fetch(`${ORIGIN}/stream/vod?u=x`, { signal: controller.signal })
    controller.abort()
    await expect(response.arrayBuffer()).rejects.toMatchObject({ name: "AbortError" })
  })

  it("pasa la señal al directo para que deje de esperar", async () => {
    let seen: AbortSignal | undefined
    const { fetch } = setup(async (_url, request) => {
      seen = request?.signal
      return new Response()
    })
    const controller = new AbortController()
    await fetch(`${ORIGIN}/stream/canal/info`, { signal: controller.signal })
    controller.abort()
    expect(seen?.aborted).toBe(true)
  })

  it("cancela el cuerpo de la precarga rechazada antes de volver a descargar", async () => {
    const { directo } = setup(async () => new Response())
    const url = "https://video-edge.ttvnw.net/v1/segment/42.ts"
    let signal: AbortSignal | undefined
    const prefetcher = createSegmentPrefetcher(async (_url, init) => {
      signal = init?.signal ?? undefined
      return new Response(new ReadableStream(), { status: 503 })
    })
    const fetch = createDirectoFetch(
      directo,
      ORIGIN,
      async () => {
        expect(signal?.aborted).toBe(true)
        return new Response("red")
      },
      prefetcher.take,
    )
    prefetcher.prefetch(url, null)
    expect(await (await fetch(url)).text()).toBe("red")
  })

  it("una respuesta fallida deja de contar sin retirar una precarga posterior de la misma URL", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("sin red"))
      .mockResolvedValueOnce(new Response("vídeo"))
    const cache = createSegmentPrefetcher(fetch)
    const available = cache.prefetch("primera", null)
    await Promise.resolve()
    expect(available()).toBe(false)
    expect(cache.take("primera")).toBeNull()

    cache.prefetch("otra", null)
    const previous = cache.take("otra")
    const ready = cache.prefetch("otra", null)
    await expect(previous?.promise).rejects.toThrow("sin red")
    expect(ready()).toBe(true)
    expect(cache.take("otra")).not.toBeNull()
  })

  it("si no caben el mapa y el fragmento juntos, deja terminar las otras celdas", async () => {
    const native = vi.fn(async () => new Response("parte"))
    const cache = createSegmentPrefetcher(native)
    const available = cache.prefetch("uno", "mapa1")
    expect(available()).toBe(true)
    expect(cache.prefetch("dos", "mapa2")()).toBe(false)
    expect(native).toHaveBeenCalledTimes(2)
    expect(cache.take("mapa1")).not.toBeNull()
    cache.prefetch("dos", "mapa2")
    expect(cache.take("uno")).not.toBeNull()
    expect(available()).toBe(false)
    expect(cache.take("mapa2")).not.toBeNull()
    expect(cache.take("dos")).not.toBeNull()
  })

  it("consume un fragmento precargado una sola vez sin repetir la descarga de red", async () => {
    const native = vi.fn(async () => new Response("ts-bytes"))
    const prefetcher = createSegmentPrefetcher(native)
    const directo: Directo = {
      abrirConexiones: () => undefined,
      cerrarVisita: vi.fn(),
      handle: vi.fn(async () => new Response()),
      stop: () => undefined,
    }
    const fetch = createDirectoFetch(directo, ORIGIN, native, prefetcher.take)
    const segUrl = "https://video-edge.ttvnw.net/v1/segment/42.ts"
    prefetcher.prefetch(segUrl, null)
    expect(native).toHaveBeenCalledTimes(1)

    const first = await fetch(segUrl)
    expect(await first.text()).toBe("ts-bytes")
    expect(native).toHaveBeenCalledTimes(1)

    // Una segunda petición de la misma URL ya va a la red (el caché es de un solo uso).
    await fetch(segUrl)
    expect(native).toHaveBeenCalledTimes(2)

    // Una petición con Range no consume la precarga y pasa directa al fetch nativo.
    prefetcher.prefetch(segUrl, null)
    expect(native).toHaveBeenCalledTimes(3)
    await fetch(segUrl, { headers: { Range: "bytes=0-3" } })
    expect(native).toHaveBeenCalledTimes(4)
  })
})
