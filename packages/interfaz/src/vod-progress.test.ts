import type { VideoDetail } from "@goodttv/contratos"
import { describe, expect, it, vi } from "vitest"
import { vodDetail } from "./vod-cache"
import {
  isSeen,
  RESUME_BACK_S,
  resumeAt,
  saveVodProgress,
  unfinishedVods,
  vodProgress,
  vodProgressStore,
  vodTileProgress,
} from "./vod-progress"

const memory = (): Storage => {
  const items = new Map<string, string>()
  return {
    clear: () => items.clear(),
    getItem: (key) => items.get(key) ?? null,
    key: () => null,
    get length() {
      return items.size
    },
    removeItem: (key) => {
      items.delete(key)
    },
    setItem: (key, value) => {
      items.set(key, value)
    },
  }
}

const video = (id: string, seconds = 3600): VideoDetail => ({
  category: null,
  createdAt: "2026-10-18T17:34:21Z",
  id,
  owner: { avatar: null, displayName: "Ibai", id: "1", login: "ibai" },
  seconds,
  storyboard: null,
  thumbnail: null,
  title: `Vídeo ${id}`,
  views: 0,
})

describe("por dónde va cada VOD", () => {
  it("al cerrar un vídeo nuevo antes de recibir su ficha completa el último avance sin pisar uno posterior", async () => {
    const storage = memory()
    let finish: (value: VideoDetail) => void = () => undefined
    const get = () =>
      new Promise<VideoDetail>((resolve) => {
        finish = resolve
      })
    const changed = vi.fn()
    vi.stubGlobal("window", { api: { vods: { get }, sync: { changed } } })
    try {
      const first = vodDetail("71")
      saveVodProgress("71", 60, null, storage, 1000)
      saveVodProgress("71", 75, null, storage, 2000)
      expect(resumeAt("71", storage)).toBe(70)
      expect(resumeAt("71", memory())).toBe(0)
      finish(video("71"))
      await first
      await Promise.resolve()
      expect(vodProgress("71", storage)).toMatchObject({ at: 75, updatedAt: 2000 })
      expect(changed).toHaveBeenCalledOnce()

      const second = vodDetail("72")
      const other = memory()
      saveVodProgress(video("72"), 180, null, other, 4000)
      saveVodProgress("72", 50, null, storage, 3000)
      storage.setItem("vods-vistos", other.getItem("vods-vistos") ?? "")
      expect(resumeAt("72", storage)).toBe(175)
      finish(video("72"))
      await second
      await Promise.resolve()
      expect(vodProgress("72", storage)?.at).toBe(180)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it("al reintentar la ficha en pausa solo cede ante una posición igual o más reciente", async () => {
    const changed = vi.fn()
    const get = vi
      .fn()
      .mockRejectedValueOnce(new Error("sin red"))
      .mockImplementation(async (id: string) => video(id))
    vi.stubGlobal("window", { api: { vods: { get }, sync: { changed } } })
    try {
      await expect(vodDetail("73")).rejects.toThrow("sin red")
      for (const [id, updatedAt, expected] of [
        ["73", 1000, 900],
        ["74", 3000, 100],
      ] as const) {
        const storage = memory()
        const other = memory()
        saveVodProgress(video(id), 100, null, other, updatedAt)
        saveVodProgress(id, 900, 3600, storage, 3000)
        vodProgressStore(storage).write(vodProgressStore(other).read())
        expect(resumeAt(id, storage)).toBe(expected - RESUME_BACK_S)
        await vodDetail(id)
        expect(vodProgress(id, storage)?.at).toBe(expected)
      }
      expect(changed).toHaveBeenCalledOnce()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([
    { id: "77", updatedAt: 2000, expected: 8 },
    { id: "78", updatedAt: 3000, expected: 605 },
    { id: "79", updatedAt: 4000, expected: 605 },
  ])(
    "la vuelta al principio en 3000 y la sincronización de $updatedAt antes de la ficha",
    async ({ id, updatedAt, expected }) => {
      const storage = memory()
      const other = memory()
      vi.stubGlobal("window", { api: { vods: { get: async () => video(id) } } })
      try {
        saveVodProgress(video(id), 605, null, other, updatedAt)
        saveVodProgress(id, 2400, 3600, storage, 1000)
        saveVodProgress(id, 8, 3600, storage, 3000)
        expect(resumeAt(id, storage)).toBe(0)
        vodProgressStore(storage).write(vodProgressStore(other).read())
        await vodDetail(id)
        expect(vodProgress(id, storage)).toMatchObject({
          at: expected,
          updatedAt: Math.max(3000, updatedAt),
        })
      } finally {
        vi.unstubAllGlobals()
      }
    },
  )

  it("al crecer la grabación no recorta el avance a la duración antigua mientras llega la ficha", () => {
    const storage = memory()
    saveVodProgress({ ...video("75"), seconds: 1800 }, 605, null, storage)
    saveVodProgress("75", 2400, 3600, storage)
    expect(resumeAt("75", storage)).toBe(2395)
  })

  it("reanuda unos segundos antes de donde se dejó", () => {
    const storage = memory()
    saveVodProgress(video("1"), 1234, null, storage)
    expect(resumeAt("1", storage)).toBe(1234 - RESUME_BACK_S)
  })

  it("desde el principio si no se empezó, si apenas se vio o si ya se terminó", () => {
    const storage = memory()
    expect(resumeAt("1", storage)).toBe(0)
    saveVodProgress(video("2"), 8, null, storage)
    expect(vodProgress("2", storage)).toBeUndefined()
    saveVodProgress(video("3"), 3590, null, storage)
    const seen = vodProgress("3", storage)
    expect(seen !== undefined && isSeen(seen)).toBe(true)
    expect(resumeAt("3", storage)).toBe(0)
    saveVodProgress("76", 3590, 3600, storage)
    expect(resumeAt("76", storage)).toBe(0)
  })

  it("los vídeos a medias, del último que se vio al primero, sin los terminados", () => {
    const storage = memory()
    saveVodProgress(video("a"), 600, null, storage, 1000)
    saveVodProgress(video("b"), 900, null, storage, 3000)
    saveVodProgress(video("c"), 3599, null, storage, 2000)
    expect(unfinishedVods(storage).map((entry) => entry.id)).toEqual(["b", "a"])
  })

  it("volver a abrirlo y cerrarlo enseguida no borra por dónde iba", () => {
    const storage = memory()
    saveVodProgress(video("1"), 1800, null, storage)
    saveVodProgress(video("1"), 1795, null, storage)
    expect(vodProgress("1", storage)?.at).toBe(1795)
  })
})

describe("la tarjeta de un vídeo", () => {
  it("sin empezar, no dice nada", () => {
    expect(vodTileProgress("1", false, memory())).toEqual({ ratio: null, seen: false })
  })

  it("a medias, por dónde ibas", () => {
    const storage = memory()
    saveVodProgress(video("2", 3600), 900, null, storage)
    expect(vodTileProgress("2", false, storage)).toEqual({ ratio: 0.25, seen: false })
  })

  it("visto, sin barra", () => {
    const storage = memory()
    saveVodProgress(video("3", 3600), 3590, null, storage)
    expect(vodTileProgress("3", false, storage)).toEqual({ ratio: null, seen: true })
  })

  it("el que se está viendo, sin barra: dice «Viéndolo»", () => {
    const storage = memory()
    saveVodProgress(video("4", 3600), 900, null, storage)
    expect(vodTileProgress("4", true, storage).ratio).toBeNull()
  })
})

describe("lo guardado, para la sincronización", () => {
  it("da lo que tiene la forma que se sincroniza, y al escribir se queda lo de aquí que no la tiene", () => {
    const storage = memory()
    saveVodProgress(video("1"), 100, null, storage, 1000)
    // Guardado por la app, pero con una miniatura más larga de lo que se sincroniza: no sale, y no se pierde.
    saveVodProgress(
      { ...video("2"), thumbnail: `https://${"a".repeat(600)}` },
      200,
      null,
      storage,
      2000,
    )
    const store = vodProgressStore(storage)
    expect(store.read().map((entry) => entry.id)).toEqual(["1"])
    const other = { ...store.read()[0], at: 300, id: "3", updatedAt: 3000 }
    store.write([...store.read(), other] as never)
    expect(vodProgress("1", storage)?.at).toBe(100)
    expect(vodProgress("2", storage)?.at).toBe(200)
    expect(vodProgress("3", storage)?.at).toBe(300)
    // De fuera llega ese mismo vídeo: gana lo guardado más tarde, sea lo de aquí o lo de fuera.
    const same = { ...store.read()[0], id: "2" }
    store.write([{ ...same, at: 50, updatedAt: 1500 }] as never)
    expect(vodProgress("2", storage)?.at).toBe(200)
    store.write([{ ...same, at: 900, updatedAt: 2500 }] as never)
    expect(vodProgress("2", storage)?.at).toBe(900)
  })
})
