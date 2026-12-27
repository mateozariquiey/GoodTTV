// @vitest-environment jsdom

import { saveVodProgress, vodProgressStore } from "@goodttv/interfaz"
import Hls from "hls.js"
import { act, createElement, StrictMode } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Desktop } from "./Desktop"

it("al volver de B a A durante una ronda, A espera el avance nuevo antes de cargar", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const settled = vi.fn<() => Promise<void>>(async () => undefined)
  vi.stubGlobal("api", {
    app: { status: async () => undefined },
    auth: { snapshot: async () => ({ kind: "guest" }) },
    preferences: {
      get: async () => ({ chatScale: "normal", chatVisible: false, latencyMode: "adaptativo" }),
    },
    home: { saved: async () => null, forget: async () => undefined },
    recents: { list: async () => [] },
    sync: { settled, onChange: () => () => undefined },
    vods: {
      playback: async (id: string) => `https://local.invalid/${id}`,
      get: () => new Promise(() => undefined),
    },
  })
  // Se puede preparar la lista mientras se espera. Lo que debe esperar es el inicio del vídeo.
  vi.stubGlobal("fetch", async () => new Response("", { status: 503 }))
  vi.spyOn(Hls.prototype, "attachMedia").mockImplementation(() => undefined)
  const starts: number[] = []
  vi.spyOn(Hls.prototype, "loadSource").mockImplementation(function (this: Hls) {
    starts.push(this.config.startPosition)
  })
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
  const container = document.body.appendChild(document.createElement("div"))
  const root = createRoot(container)
  const previous = location.href
  const open = async (id: string) => {
    await act(async () => {
      history.replaceState(null, "", `#/vod/${id}`)
      dispatchEvent(new HashChangeEvent("hashchange"))
    })
  }
  try {
    const store = vodProgressStore()
    saveVodProgress(
      {
        id: "61",
        title: "A",
        seconds: 1800,
        createdAt: "2026-01-01",
        thumbnail: null,
        category: null,
        storyboard: null,
        views: 1,
        owner: { id: "1", login: "uno", displayName: "Uno", avatar: null },
      },
      612,
    )
    await open("61")
    await act(async () => root.render(createElement(StrictMode, {}, createElement(Desktop))))
    expect(starts).toEqual([607])

    let finish = (): void => undefined
    const round = new Promise<void>((resolve) => {
      finish = resolve
    })
    settled.mockReturnValue(round)
    await open("62")
    await open("61")
    expect(starts).toEqual([607])
    const [local] = store.read()
    if (!local) throw new Error("Falta el avance de A")
    store.write([{ ...local, at: 900, updatedAt: local.updatedAt + 1 }])
    await act(async () => finish())
    expect(starts).toEqual([607, 895])
  } finally {
    act(() => root.unmount())
    container.remove()
    history.replaceState(null, "", previous)
    localStorage.clear()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  }
})
