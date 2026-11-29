import type { VideoDetail } from "@goodttv/contratos"
import { describe, expect, it } from "vitest"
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
  it("reanuda unos segundos antes de donde se dejó", () => {
    const storage = memory()
    saveVodProgress(video("1"), 1234, storage)
    expect(resumeAt(vodProgress("1", storage))).toBe(1234 - RESUME_BACK_S)
  })

  it("desde el principio si no se empezó, si apenas se vio o si ya se terminó", () => {
    const storage = memory()
    expect(resumeAt(vodProgress("1", storage))).toBe(0)
    saveVodProgress(video("2"), 8, storage)
    expect(vodProgress("2", storage)).toBeUndefined()
    saveVodProgress(video("3"), 3590, storage)
    const seen = vodProgress("3", storage)
    expect(seen !== undefined && isSeen(seen)).toBe(true)
    expect(resumeAt(seen)).toBe(0)
  })

  it("los vídeos a medias, del último que se vio al primero, sin los terminados", () => {
    const storage = memory()
    saveVodProgress(video("a"), 600, storage, 1000)
    saveVodProgress(video("b"), 900, storage, 3000)
    saveVodProgress(video("c"), 3599, storage, 2000)
    expect(unfinishedVods(storage).map((entry) => entry.id)).toEqual(["b", "a"])
  })

  it("volver a abrirlo y cerrarlo enseguida no borra por dónde iba", () => {
    const storage = memory()
    saveVodProgress(video("1"), 1800, storage)
    saveVodProgress(video("1"), 1795, storage)
    expect(vodProgress("1", storage)?.at).toBe(1795)
  })
})

describe("la tarjeta de un vídeo", () => {
  it("sin empezar, no dice nada", () => {
    expect(vodTileProgress("1", false, memory())).toEqual({ ratio: null, seen: false })
  })

  it("a medias, por dónde ibas", () => {
    const storage = memory()
    saveVodProgress(video("2", 3600), 900, storage)
    expect(vodTileProgress("2", false, storage)).toEqual({ ratio: 0.25, seen: false })
  })

  it("visto, sin barra", () => {
    const storage = memory()
    saveVodProgress(video("3", 3600), 3590, storage)
    expect(vodTileProgress("3", false, storage)).toEqual({ ratio: null, seen: true })
  })

  it("el que se está viendo, sin barra: dice «Viéndolo»", () => {
    const storage = memory()
    saveVodProgress(video("4", 3600), 900, storage)
    expect(vodTileProgress("4", true, storage).ratio).toBeNull()
  })
})

describe("lo guardado, para la sincronización", () => {
  it("da lo que tiene la forma que se sincroniza, y al escribir se queda lo de aquí que no la tiene", () => {
    const storage = memory()
    saveVodProgress(video("1"), 100, storage, 1000)
    // Guardado por la app, pero con una miniatura más larga de lo que se sincroniza: no sale, y no se pierde.
    saveVodProgress({ ...video("2"), thumbnail: `https://${"a".repeat(600)}` }, 200, storage, 2000)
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
