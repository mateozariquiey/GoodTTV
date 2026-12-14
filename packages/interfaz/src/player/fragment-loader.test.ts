// @vitest-environment jsdom
import Hls, { FetchLoader, Fragment, LoaderContextType, PlaylistLevelType } from "hls.js"
import { afterEach, describe, expect, it, vi } from "vitest"
import { fragmentLoader } from "./fragment-loader"
import { liveChunkSize } from "./live-start"

afterEach(() => {
  vi.restoreAllMocks()
})

describe("tamaño de los bloques progresivos de vídeo", () => {
  it.each([
    [160, 0, 128, 8],
    [360, 0, 128, 16],
    [480, 0, 128, 16],
    [720, 0, 128, 128],
    [1080, 0, 128, 128],
    [0, 0, 128, 128],
    [0, 720, 128, 32, 0],
    [0, 720, 128, 128, 0, 1080],
    [0, 720, 128, 16, 0, 480],
    [720, 720, 128, 32, 0, 1080],
    [720, 720, 128, 32, 0],
    [720, 720, 128, 128, 1],
    [720, 0, 128, 128, 0],
    [1080, 1080, 128, 128, 0],
    [1080, 720, 128, 128, 0],
    [0, 720, Infinity, Infinity, 0],
    [0, 720, 4, 4, 0],
    [0, 360, 128, 16],
    [720, 360, 128, 128],
    [0, 360, Infinity, Infinity],
    [360, 0, Infinity, Infinity],
    [360, 0, 4, 4],
  ])(
    "con %i líneas en la lista, %i elegidas y %i KiB entrega %i KiB",
    (height, manualHeight, initial, expected, readyState = 4, playing = 0) => {
      const load = vi.spyOn(FetchLoader.prototype, "load").mockImplementation(() => undefined)
      const player = new Hls({ enableWorker: false })
      Object.defineProperty(player, "levels", { value: [{ height }] })
      const video = document.createElement("video")
      Object.defineProperty(video, "readyState", { value: readyState })
      Object.defineProperty(player, "media", { value: video })
      const heights = { manual: manualHeight, playing: 0 }
      const Loader = fragmentLoader(player, liveChunkSize, heights)
      heights.playing = playing
      const loader = new Loader(player.config)
      const url = "https://cdn.example/1.ts"
      const frag = new Fragment(PlaylistLevelType.MAIN, url)
      frag.level = 0
      const config = {
        highWaterMark: initial * 1024,
        loadPolicy: player.config.fragLoadPolicy.default,
        maxRetry: 0,
        maxRetryDelay: 0,
        retryDelay: 0,
        timeout: 5000,
      }
      loader.load(
        {
          frag,
          part: null,
          responseType: "arraybuffer",
          type: LoaderContextType.MEDIA_FRAGMENT,
          url,
        },
        config,
        { onError: vi.fn(), onSuccess: vi.fn(), onTimeout: vi.fn() },
      )
      expect(load.mock.calls[0]?.[1].highWaterMark).toBe(expected * 1024)
      expect(config.highWaterMark).toBe(initial * 1024)
      loader.destroy()
      player.destroy()
    },
  )
})
