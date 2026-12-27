import { describe, expect, it, vi } from "vitest"
import { createRedNativa } from "./red-nativa"

const origin = "https://appassets.androidplatform.net"
const lista = "https://d1.cloudfront.net/a/chunked/index-dvr.m3u8"

describe("la red nativa de Android", () => {
  it("devuelve como 304 el «no ha cambiado» que la app solo puede mandar como 204", async () => {
    const app = vi.fn(
      async () => new Response(null, { headers: { "x-goodttv-estado": "304" }, status: 204 }),
    )
    const response = await createRedNativa(app as unknown as typeof fetch, origin)(lista)
    expect(response.status).toBe(304)
  })

  it("sin red falla como fetch, y un 502 o un 204 de Twitch pasan tal cual con su URL", async () => {
    const pide = (status: number, headers = {}) =>
      createRedNativa(
        vi.fn(async () => new Response(null, { headers, status })) as unknown as typeof fetch,
        origin,
      )(lista)
    await expect(pide(502, { "x-goodttv-estado": "sin-red" })).rejects.toThrow(TypeError)
    expect((await pide(502)).status).toBe(502)
    const response = await pide(204)
    expect(response.status).toBe(204)
    expect(response.url).toBe(lista)
  })
})
