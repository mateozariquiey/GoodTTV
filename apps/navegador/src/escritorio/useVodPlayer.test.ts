// @vitest-environment jsdom

import type { VideoDetail } from "@goodttv/contratos"
import { resumeAt, saveVodProgress, vodDetail, vodProgress } from "@goodttv/interfaz"
import Hls, { type HlsListeners, type LevelLoadedData, type ManifestParsedData } from "hls.js"
import { act, createElement, useRef } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { masterSource, useVodPlayer } from "./useVodPlayer"
import { levelFor, startEstimate } from "./vod-start"

// Los niveles de un VOD de Twitch, como los da hls.js (sin el de solo audio, de alto 0).
const levels = [
  { bitrate: 9_000_000, frameRate: 60, height: 1080 },
  { bitrate: 3_400_000, frameRate: 60, height: 720 },
  { bitrate: 2_000_000, frameRate: 30, height: 720 },
  { bitrate: 1_400_000, frameRate: 30, height: 480 },
  { bitrate: 160_000, frameRate: 0, height: 0 },
]

describe("calidad inicial del VOD", () => {
  afterEach(() => {
    localStorage.clear()
    vi.unstubAllGlobals()
  })
  it("una estimación baja de Chrome por sí sola no rebaja diez segundos de vídeo", () => {
    vi.stubGlobal("navigator", { connection: { effectiveType: "4g", downlink: 1.5, rtt: 100 } })
    expect(startEstimate()).toBeGreaterThan(10_000_000)
    localStorage.setItem("vod-ancho-de-banda", "900000")
    expect(startEstimate()).toBe(900_000)
  })
  it("deja margen al chat si el enlace ni siquiera llega a 1 Mb/s", () => {
    vi.stubGlobal("navigator", { connection: { effectiveType: "3g", downlink: 0.85, rtt: 260 } })
    expect(startEstimate()).toBe(552_500)
  })
  it.each([
    { effectiveType: "4g", downlink: 1.8, rtt: 200 },
    { effectiveType: "3g" },
    { saveData: true },
  ])("sí baja con red lenta o ahorro de datos (%o)", (connection) => {
    vi.stubGlobal("navigator", { connection })
    expect(startEstimate()).toBeLessThan(2_000_000)
  })
})

describe("levelFor: la calidad del directo en un VOD", () => {
  it("la misma, si la tiene", () => {
    expect(levelFor(levels, "1280x720@30")).toBe(2)
    expect(levelFor(levels, "1280x720@60")).toBe(1)
  })

  it("si no, la de la misma altura y, si tampoco, la mejor que no pase de ella", () => {
    expect(levelFor(levels, "1920x1080@30")).toBe(0)
    expect(levelFor(levels, "640x360@30")).toBe(-1)
    expect(levelFor(levels, "1600x900@60")).toBe(1)
  })
})

describe("la lista maestra ya descargada (masterSource)", () => {
  const url = "https://usher.ttvnw.net/vod/1.m3u8?token=x"
  const text = "#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\nhttps://cdn/chunked/index-dvr.m3u8\n"

  it("se le da a hls.js como data:, con su contenido", () => {
    const source = masterSource(url, { text, url })
    expect(source.startsWith("data:application/vnd.apple.mpegurl;base64,")).toBe(true)
    expect(atob(source.split(",")[1] ?? "")).toBe(text)
  })

  it("si no hay, es de otra URL o tiene variantes relativas, la URL de siempre", () => {
    expect(masterSource(url, undefined)).toBe(url)
    expect(masterSource(url, { text, url: "https://usher.ttvnw.net/vod/1.m3u8?token=y" })).toBe(url)
    expect(masterSource(url, { text: "#EXTM3U\nchunked/index-dvr.m3u8\n", url })).toBe(url)
  })
})

describe("el VOD mientras llega su ficha", () => {
  const detail: VideoDetail = {
    id: "61",
    title: "Prueba",
    seconds: 1800,
    createdAt: "2026-01-01",
    views: 1,
    category: null,
    thumbnail: null,
    storyboard: null,
    owner: { id: "1", displayName: "Canal", login: "canal", avatar: null },
  }
  let root: Root
  let actions: ReturnType<typeof useVodPlayer>
  let seek: (time: number) => void
  const Player = ({
    id,
    video,
    at,
  }: {
    id: string | null
    video: VideoDetail | null
    at?: number
  }) => {
    const surface = useRef<HTMLDivElement>(null)
    actions = useVodPlayer(surface, id, video, at)
    seek = actions.seek
    return createElement("div", { ref: surface })
  }
  const show = async (id: string | null, video: VideoDetail | null) => {
    await act(async () => root.render(createElement(Player, { id, video })))
  }

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })
    root = createRoot(document.body.appendChild(document.createElement("div")))
    vi.stubGlobal("api", {
      vods: { playback: async (id: string) => `https://usher/${id}.m3u8`, get: async () => detail },
    })
    vi.spyOn(Hls.prototype, "attachMedia").mockImplementation(() => undefined)
    vi.spyOn(Hls.prototype, "loadSource").mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
  })
  afterEach(() => {
    act(() => root.unmount())
    document.body.replaceChildren()
    localStorage.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  it("espera a la sincronización, empieza sin la ficha y al cambiar de vídeo guarda el anterior", async () => {
    await show(null, null)
    expect(document.querySelector("video")).toBeNull()
    saveVodProgress(detail, 612)
    await show(detail.id, null)
    expect(Hls.prototype.loadSource).toHaveBeenCalledWith("https://usher/61.m3u8")
    const media = document.querySelector("video")
    if (media === null) throw new Error("sin vídeo")
    Object.defineProperties(media, { duration: { value: 1800 }, readyState: { value: 1 } })
    media.dispatchEvent(new Event("loadedmetadata"))
    expect(media.currentTime).toBe(607)
    await show(detail.id, detail)
    expect(document.querySelector("video")).toBe(media)
    expect(Hls.prototype.loadSource).toHaveBeenCalledTimes(1)
    act(() => {
      media.dispatchEvent(new Event("playing"))
    })
    media.currentTime = 625
    await show("62", null)
    expect(vodProgress(detail.id)?.at).toBe(625)
    expect(vodProgress("62")).toBeUndefined()
  })

  it("cerrarlo durante la carga no pisa el progreso con el segundo cero", async () => {
    saveVodProgress(detail, 612)
    await show(detail.id, detail)
    const media = document.querySelector("video")
    if (media === null) throw new Error("sin vídeo")
    Object.defineProperty(media, "readyState", { value: 1 })
    await show(null, null)
    expect(vodProgress(detail.id)?.at).toBe(612)
  })

  it("si la ficha llega tarde, al salir guarda el salto con los datos que ya teníamos", async () => {
    saveVodProgress(detail, 605)
    await show(detail.id, null)
    const media = document.querySelector("video")
    if (!media) throw new Error("sin vídeo")
    Object.defineProperties(media, { duration: { value: 1800 }, readyState: { value: 3 } })
    act(() => {
      media.currentTime = 600
      media.dispatchEvent(new Event("playing"))
      seek(90)
      media.dispatchEvent(new Event("seeked"))
    })
    await show(null, null)
    expect(vodProgress(detail.id)?.at).toBe(90)
  })

  it("respeta el volumen elegido durante la espera de la sincronización", async () => {
    await show(null, null)
    act(() => actions.setVolume(0))
    await show(detail.id, null)
    expect(document.querySelector("video")?.volume).toBe(0)
  })

  it("respeta el silencio elegido antes de crear el vídeo", async () => {
    await show(null, null)
    act(() => actions.toggleMuted())
    await show(detail.id, null)
    expect(document.querySelector("video")?.muted).toBe(true)
  })

  it("al reintentar busca la calidad manual en la lista nueva y deja Auto si ya no está", async () => {
    const on = vi.spyOn(Hls.prototype, "on")
    vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined)
    vi.spyOn(Hls.prototype, "currentLevel", "set").mockImplementation(() => undefined)
    vi.spyOn(Hls.prototype, "startLevel", "set").mockImplementation(() => undefined)
    const manifest = (variants: typeof levels) => {
      vi.spyOn(Hls.prototype, "levels", "get").mockReturnValue(variants as Hls["levels"])
      const parsed = on.mock.calls
        .slice()
        .reverse()
        .find(([event]) => event === Hls.Events.MANIFEST_PARSED)?.[1] as
        | HlsListeners[typeof Hls.Events.MANIFEST_PARSED]
        | undefined
      if (!parsed) throw new Error("sin maestra")
      act(() =>
        parsed(Hls.Events.MANIFEST_PARSED, {
          levels: variants as Hls["levels"],
        } as ManifestParsedData),
      )
    }
    await show(detail.id, detail)
    manifest(levels)
    act(() => actions.setQuality(1))
    expect(actions.state.quality).toBe(1)
    await act(async () => actions.retry())
    manifest([...levels].reverse())
    expect(actions.state.quality).toBe(3)
    await act(async () => actions.retry())
    manifest(levels.filter((_, index) => index !== 1))
    expect(actions.state.quality).toBe(-1)
  })

  it("al reintentar un enlace conserva el salto manual, incluso si falla antes de tener imagen", async () => {
    await act(async () =>
      root.render(createElement(Player, { id: detail.id, video: detail, at: 600 })),
    )
    const media = document.querySelector("video")
    if (!media) throw new Error("sin vídeo")
    Object.defineProperties(media, { duration: { value: 1800 }, readyState: { value: 1 } })
    act(() => seek(90))
    await act(async () => actions.retry())
    expect(actions.state.time).toBe(90)
    await act(async () => actions.retry())
    expect(actions.state.time).toBe(90)
    await show("62", null)
    expect(actions.state.time).toBe(0)
    await show(detail.id, detail)
    expect(actions.state.time).toBe(0)
  })

  const simulatePlaylist = () => {
    const on = vi.spyOn(Hls.prototype, "on")
    return (totalduration: number) => {
      const loaded = on.mock.calls
        .slice()
        .reverse()
        .find(([event]) => event === Hls.Events.LEVEL_LOADED)?.[1] as
        | HlsListeners[typeof Hls.Events.LEVEL_LOADED]
        | undefined
      if (!loaded) throw new Error("sin lista de medios")
      const list = { details: { targetduration: 10, totalduration } } as LevelLoadedData
      act(() => loaded(Hls.Events.LEVEL_LOADED, list))
    }
  }

  const link = async (at: number, video: VideoDetail | null) => {
    await act(async () => root.render(createElement(Player, { id: detail.id, video, at })))
  }

  const startVideo = (duration: number) => {
    const media = document.querySelector("video")
    if (!media) throw new Error("sin vídeo")
    Object.defineProperties(media, { duration: { value: duration }, readyState: { value: 3 } })
    act(() => {
      media.dispatchEvent(new Event("playing"))
    })
    return (at: number) =>
      act(() => {
        media.currentTime = at
        media.dispatchEvent(new Event("pause"))
      })
  }

  it.each(["antes", "después"])(
    "al reintentar un enlace más allá del final guarda lo visto si la ficha llega %s de la imagen",
    async (when) => {
      const loaded = simulatePlaylist()
      await link(3900, when === "antes" ? detail : null)
      await act(async () => actions.retry())
      loaded(1800)
      expect(Hls.prototype.loadSource).toHaveBeenCalledTimes(2)
      expect(actions.state.phase).toBe("loading")
      const pause = startVideo(1800)
      if (when === "después") await link(3900, detail)
      pause(120)
      expect(vodProgress(detail.id)?.at).toBe(120)
      await act(async () => actions.retry())
      expect(actions.state.time).toBe(120)
    },
  )

  it.each(["previo", "posterior", "pendiente", "sin historial"])(
    "una lista corta con avance %s no convierte un enlace válido en un arranque desde cero",
    async (when) => {
      if (when === "previo") saveVodProgress(detail, 605)
      if (when === "pendiente") saveVodProgress(detail.id, 605, 1800)
      await link(900, null)
      const pause = startVideo(30)
      if (when === "posterior") saveVodProgress(detail, 605)
      if (when === "pendiente") await link(900, await vodDetail(detail.id))
      pause(20)
      await act(async () => actions.retry())
      expect(actions.state.time).toBe(900)
      expect(resumeAt(detail.id)).toBe(when === "sin historial" ? 0 : 600)
    },
  )

  it.each([
    { id: "651", from: 3900, duration: 1800, at: 900, expected: 900 },
    { id: "652", from: 900, duration: 30, at: 20, expected: 605 },
    { id: "654", from: 3900, duration: 1800, at: 8, expected: 605 },
    { id: "653", from: 3900, duration: 30, at: 20, expected: 605 },
  ])(
    "al salir antes de la ficha solo confirma el enlace $from si el segundo $at y la duración $duration lo permiten",
    async ({ id, from, duration, at, expected }) => {
      const video = { ...detail, id }
      saveVodProgress(id, 605, 1800, localStorage, 1000)
      const clock = vi.spyOn(Date, "now").mockReturnValue(2000)
      await act(async () => root.render(createElement(Player, { id, video: null, at: from })))
      const pause = startVideo(duration)
      pause(at)
      // Antes de la confirmación no se reanuda en un fotograma provisional.
      expect(resumeAt(id)).toBe(600)
      let finish: (value: VideoDetail) => void = () => undefined
      const response = new Promise<VideoDetail>((resolve) => {
        finish = resolve
      })
      const get = vi
        .fn()
        .mockRejectedValueOnce(new Error("sin ficha"))
        .mockReturnValueOnce(response)
      Object.assign(window.api.vods ?? {}, { get })
      await expect(vodDetail(id)).rejects.toThrow("sin ficha")
      const retry = vodDetail(id)
      clock.mockReturnValue(3000)
      await show(null, null)
      finish(video)
      await retry
      expect(get).toHaveBeenCalledTimes(2)
      expect(vodProgress(id)).toMatchObject({
        at: expected,
        updatedAt: expected === 900 ? 2000 : 1000,
      })
      expect(resumeAt(id)).toBe(expected - 5)
    },
  )

  it("al elegir otro punto antes de la primera imagen, salir enseguida conserva ese salto", async () => {
    saveVodProgress(detail, 605)
    await link(3900, detail)
    act(() => seek(90))
    const media = document.querySelector("video")
    if (!media) throw new Error("sin vídeo")
    Object.defineProperties(media, { duration: { value: 1800 }, readyState: { value: 3 } })
    act(() => {
      media.dispatchEvent(new Event("loadedmetadata"))
      media.dispatchEvent(new Event("playing"))
    })
    expect(media.currentTime).toBe(90)
    media.currentTime = 90.42
    await show(null, null)
    expect(vodProgress(detail.id)?.at).toBe(90.42)
  })

  it.each([
    { id: "655", stored: false, before: true },
    { id: "656", stored: true, before: true },
    { id: "657", stored: true, before: false },
  ])(
    "la ficha tardía no confirma una visita breve al enlace fuera de rango (historial $stored, llega en la vista $before)",
    async ({ id, stored, before }) => {
      const video = { ...detail, id }
      Object.assign(window.api.vods ?? {}, { get: async () => video })
      saveVodProgress(stored ? video : id, 605, 1800, localStorage, 1000)
      const showLink = (video: VideoDetail | null) =>
        act(async () => root.render(createElement(Player, { id, video, at: 3900 })))
      await showLink(null)
      startVideo(1800)(8)
      if (before) await showLink(await vodDetail(id))
      await show(null, null)
      if (!before) await vodDetail(id)
      expect(vodProgress(id)).toMatchObject({ at: 605, updatedAt: 1000 })
    },
  )

  it.each([
    { id: "658", duration: 1800, at: 8, expected: 120 },
    { id: "659", duration: 1800, at: 15, expected: 15 },
    { id: "660", duration: 30, at: 20, expected: 120 },
  ])(
    "un reintento sin ficha hasta $at s con una lista de $duration s solo sustituye un avance provisional si sirve",
    async ({ id, duration, at, expected }) => {
      Object.assign(window.api.vods ?? {}, { get: async () => ({ ...detail, id }) })
      const clock = vi.spyOn(Date, "now").mockReturnValue(2000)
      await act(async () => root.render(createElement(Player, { id, video: null, at: 3900 })))
      startVideo(1800)(120)
      clock.mockReturnValue(3000)
      await act(async () => actions.retry())
      startVideo(duration)(at)
      await show(null, null)
      expect(vodProgress(id)).toBeUndefined()
      await vodDetail(id)
      expect(vodProgress(id)).toMatchObject({
        at: expected,
        updatedAt: expected === 120 ? 2000 : 3000,
      })
    },
  )

  it("al reintentar un enlace imposible, espera hasta ver 15 s salvo que la persona elija otro punto", async () => {
    saveVodProgress(detail, 605)
    await link(3900, detail)
    startVideo(1800)(8)
    await act(async () => actions.retry())
    expect(actions.state.time).toBe(8)
    const pause = startVideo(1800)
    pause(12)
    expect(vodProgress(detail.id)?.at).toBe(605)
    act(() => seek(4))
    pause(4)
    expect(vodProgress(detail.id)?.at).toBe(4)
  })

  it.each([
    { id: "661", when: "después" },
    { id: "662", when: "antes" },
  ])(
    "la ficha que llega $when de cerrar una segunda visita breve desde la lista conserva la primera",
    async ({ id, when }) => {
      Object.assign(window.api.vods ?? {}, { get: async () => ({ ...detail, id }) })
      const clock = vi.spyOn(Date, "now").mockReturnValue(2000)
      await act(async () => root.render(createElement(Player, { id, video: null, at: 3900 })))
      startVideo(1800)(120)
      await show(null, null)
      clock.mockReturnValue(3000)
      await show(id, null)
      expect(actions.state.time).toBe(0)
      const pause = startVideo(1800)
      if (when === "antes") await show(id, await vodDetail(id))
      pause(8)
      await show(null, null)
      if (when === "después") await vodDetail(id)
      expect(vodProgress(id)).toMatchObject({ at: 120, updatedAt: 2000 })
    },
  )

  it.each([
    { hasta: 14.5, pausa: 15.25 },
    { hasta: 1745.75, pausa: 1746.25 },
  ])(
    "una pausa en $pausa actualiza «Seguir viendo» aunque haya pasado menos de un segundo",
    async ({ hasta, pausa }) => {
      await show(detail.id, detail)
      const pause = startVideo(1800)
      act(() => seek(hasta))
      const media = document.querySelector("video")
      if (!media) throw new Error("sin vídeo")
      act(() => {
        media.dispatchEvent(new Event("seeked"))
      })
      expect(vodProgress(detail.id)?.at).toBe(hasta < 15 ? undefined : hasta)
      pause(pausa)
      expect(vodProgress(detail.id)?.at).toBe(pausa)
    },
  )

  it.each([0, 4])(
    "al reabrir un vídeo visto, cuenta elegir el segundo %i pero no pausarlo unos segundos después de empezar",
    async (to) => {
      saveVodProgress(detail, 1790)
      await show(detail.id, detail)
      const pause = startVideo(1800)
      pause(8)
      expect(vodProgress(detail.id)?.at).toBe(1790)
      act(() => seek(to))
      pause(to)
      expect(vodProgress(detail.id)?.at).toBe(to)
    },
  )

  it.each([
    { id: "664", saved: 605, start: 600, to: 0 },
    { id: "665", saved: 1790, start: 0, to: 8 },
  ])(
    "con $saved pendiente de ficha, al elegir $to se vuelve al principio incluso si se sale antes de recibirla",
    async ({ id, saved, start, to }) => {
      Object.assign(window.api.vods ?? {}, { get: async () => ({ ...detail, id }) })
      const clock = vi.spyOn(Date, "now").mockReturnValue(2000)
      saveVodProgress(id, saved, 1800)
      await show(id, null)
      expect(actions.state.time).toBe(start)
      const pause = startVideo(1800)
      clock.mockReturnValue(3000)
      act(() => seek(to))
      pause(to)
      await show(null, null)
      expect(resumeAt(id)).toBe(0)
      clock.mockReturnValue(4000)
      await vodDetail(id)
      expect(vodProgress(id)).toMatchObject({ at: to, updatedAt: 3000 })
    },
  )

  it("el salto manual de otro vídeo no desprotege una marca de visto", async () => {
    const seen = { ...detail, id: "663" }
    saveVodProgress(seen, 1790, 1800, localStorage, 1000)
    await show(detail.id, detail)
    const pause = startVideo(1800)
    act(() => seek(90))
    pause(90)
    await show(seen.id, seen)
    expect(actions.state.time).toBe(0)
    startVideo(1800)(8)
    await show(null, null)
    expect(vodProgress(seen.id)).toMatchObject({ at: 1790, updatedAt: 1000 })
  })

  it("reintentar el enlace tras una lista corta y cerrar sin verlo no crea un avance", async () => {
    saveVodProgress(detail, 605)
    await link(900, detail)
    startVideo(30)(2)
    await act(async () => actions.retry())
    expect(actions.state.time).toBe(900)
    startVideo(1800)(900.1)
    await show(null, null)
    expect(vodProgress(detail.id)?.at).toBe(605)
  })

  it.each([
    { other: 1000, at: 20, updatedAt: 2000 },
    { other: 2000, at: 605, updatedAt: 2000 },
    { other: 3000, at: 605, updatedAt: 3000 },
  ])(
    "con un enlace fuera de rango y ficha tardía compara la pausa con el avance de otra pestaña de fecha $other",
    async ({ other, at, updatedAt }) => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(2000)
      await link(3900, null)
      startVideo(1800)(20)
      clock.mockReturnValue(4000)
      saveVodProgress(detail, 605, null, localStorage, other)
      await link(3900, detail)
      await show(null, null)
      expect(vodProgress(detail.id)).toMatchObject({ at, updatedAt })
    },
  )

  it("una pausa antigua no se impone al volver a ocultar la pestaña, pero un salto posterior sí", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(2000)
    await link(3900, null)
    const pause = startVideo(1800)
    pause(20)
    clock.mockReturnValue(3000)
    saveVodProgress(detail, 605)
    await link(3900, detail)
    clock.mockReturnValue(4000)
    act(() => {
      window.dispatchEvent(new Event("pagehide"))
      window.dispatchEvent(new Event("pagehide"))
    })
    expect(vodProgress(detail.id)).toMatchObject({ at: 605, updatedAt: 3000 })
    act(() => seek(90))
    pause(90)
    await show(null, null)
    expect(vodProgress(detail.id)).toMatchObject({ at: 90, updatedAt: 4000 })
  })

  it.each([
    { saved: 605, target: null },
    { saved: 605, target: 900 },
    { saved: 0, target: 900 },
  ])(
    "con una lista incompleta protege el punto guardado y el salto durante la carga ($saved, $target)",
    async ({ saved, target }) => {
      if (saved) saveVodProgress(detail, saved)
      const loaded = simulatePlaylist()
      await show(detail.id, null)
      if (target !== null) act(() => seek(target))
      loaded(30)
      expect(Hls.prototype.loadSource).toHaveBeenCalledTimes(2)
      expect(actions.state.phase).toBe("loading")
      loaded(30)
      expect(Hls.prototype.loadSource).toHaveBeenCalledTimes(2)
      expect(actions.state.phase).toBe("error")
      expect(vodProgress(detail.id)?.at ?? 0).toBe(saved)
      await act(async () => actions.retry())
      expect(actions.state.time).toBe(target ?? 600)
      await show(detail.id, detail)
      const media = document.querySelector("video")
      if (!media) throw new Error("sin vídeo")
      Object.defineProperty(media, "readyState", { value: 3 })
      media.currentTime = target ?? 600
      act(() => {
        media.dispatchEvent(new Event("playing"))
      })
      await show(null, null)
      expect(vodProgress(detail.id)?.at ?? 0).toBe(target ?? saved)
    },
  )

  it("una imagen de antes del punto de reanudación no sustituye al progreso guardado", async () => {
    saveVodProgress(detail, 605)
    await show(detail.id, detail)
    const media = document.querySelector("video")
    if (media === null) throw new Error("sin vídeo")
    Object.defineProperty(media, "readyState", { value: 3 })
    media.currentTime = 30.398
    act(() => {
      media.dispatchEvent(new Event("playing"))
    })
    await show(null, null)
    expect(vodProgress(detail.id)?.at).toBe(605)
  })

  it("respeta el último salto de la barra antes de que el vídeo pueda buscar", async () => {
    saveVodProgress(detail, 605)
    await show(detail.id, detail)
    const media = document.querySelector("video")
    if (media === null) throw new Error("sin vídeo")
    act(() => {
      seek(90)
      actions.skip(10)
    })
    expect(actions.state.time).toBe(100)
    Object.defineProperties(media, { duration: { value: 1800 }, readyState: { value: 1 } })
    act(() => {
      media.dispatchEvent(new Event("loadedmetadata"))
    })
    expect(media.currentTime).toBe(100)
    expect(actions.state.resumedFrom).toBeNull()
  })

  it("un salto mientras se sincroniza solo sirve para ese vídeo", async () => {
    saveVodProgress(detail, 605)
    await show(null, detail)
    act(() => seek(90))
    await show(detail.id, detail)
    expect(actions.state.time).toBe(90)
    const media = document.querySelector("video")
    if (media === null) throw new Error("sin vídeo")
    Object.defineProperty(media, "readyState", { value: 3 })
    media.currentTime = 90.4
    act(() => {
      media.dispatchEvent(new Event("playing"))
    })
    await show(null, detail)
    expect(vodProgress(detail.id)?.at).toBe(90.4)
    act(() => seek(610))
    await show("62", { ...detail, id: "62" })
    expect(actions.state.time).toBe(0)
  })

  it("un salto manual durante el arranque manda aunque ya se haya descargado el punto guardado", async () => {
    saveVodProgress(detail, 605)
    await show(detail.id, detail)
    const media = document.querySelector("video")
    if (media === null) throw new Error("sin vídeo")
    Object.defineProperties(media, {
      readyState: { value: 3 },
      duration: { value: 1800 },
      buffered: { value: { length: 1, start: () => 600, end: () => 602 } },
    })
    act(() => {
      media.dispatchEvent(new Event("playing"))
      seek(90)
      media.dispatchEvent(new Event("seeked"))
    })
    expect(media.currentTime).toBe(90)
    await show(null, null)
    expect(vodProgress(detail.id)?.at).toBe(90)
  })
})
