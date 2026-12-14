// @vitest-environment jsdom

import type { ReplayInput, ReplayMessage } from "@goodttv/contratos"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { ChatView } from "./useChat"
import { useReplayChat } from "./useReplayChat"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const at = (offset: number): ReplayMessage => ({
  action: false,
  badges: [],
  color: "#bf94ff",
  displayName: "Viewer",
  id: `m${offset}`,
  offset,
  tokens: [{ kind: "text", text: String(offset) }],
  userId: "1",
})

// Twitch da unos 50 mensajes desde un segundo: aquí, uno cada 2 s durante 100 s, empezando algo antes.
const everyTwoSeconds = async ({ offset }: ReplayInput) =>
  Array.from({ length: 50 }, (_, index) => at(Math.max(0, offset - 4) + index * 2))
const comments = vi.fn(everyTwoSeconds)

let root: Root | undefined
let view: ChatView | undefined
type Options = {
  readonly videoId?: string
  readonly enabled?: boolean
  readonly startup?: Parameters<typeof useReplayChat>[4]
}
const Chat = ({
  time,
  enabled = true,
  startup,
  videoId = "2904365699",
}: Options & { readonly time: number }) => {
  view = useReplayChat(videoId, "83232866", time, enabled, startup)
  return null
}
const render = async (time: number, options: Options = {}): Promise<void> => {
  await act(async () => root?.render(createElement(Chat, { time, ...options })))
  await act(async () => {
    await Promise.resolve()
  })
}

beforeEach(() => {
  comments.mockImplementation(everyTwoSeconds)
  vi.stubGlobal("api", { vods: { comments } })
  root = createRoot(document.body.appendChild(document.createElement("div")))
})
afterEach(() => {
  act(() => root?.unmount())
  vi.useRealTimers()
  comments.mockClear()
  vi.unstubAllGlobals()
})

describe("prioridad del vídeo con poco ancho de banda", () => {
  const starting = { startup: { loading: true } }
  const little = { startup: { ahead: 1.5, loading: false } }
  const advance = async (ms: number) => {
    await act(async () => vi.advanceTimersByTimeAsync(ms))
  }

  it("muestra que está conectando y consulta el punto actual en cuanto hay margen", async () => {
    vi.useFakeTimers()
    await render(600, starting)
    expect(view?.status).toBe("connecting")
    await advance(2000)
    await render(600, little)
    await advance(1500)
    expect(comments).not.toHaveBeenCalled()
    await render(602, { startup: { ahead: 5, loading: false } })
    expect(comments.mock.calls[0]?.[0].offset).toBe(582)
    expect(view?.status).toBe("connected")
    await render(3600, little)
    expect(comments.mock.calls.at(-1)?.[0].offset).toBe(3580)
  })

  it("el búfer no reinicia el plazo en cada actualización, aunque el vídeo se pause", async () => {
    vi.useFakeTimers()
    await render(600, little)
    await advance(2500)
    await render(601, { startup: { ahead: 4, loading: false } })
    await advance(500)
    expect(comments.mock.calls[0]?.[0].offset).toBe(581)
  })

  it("al cambiar de vídeo no reutiliza la espera ni los mensajes anteriores", async () => {
    vi.useFakeTimers()
    await render(600, starting)
    await advance(11_500)
    await render(90, { ...starting, videoId: "123" })
    await advance(1000)
    expect(comments).not.toHaveBeenCalled()
    await render(90, { videoId: "123" })
    expect(comments.mock.calls[0]?.[0]).toMatchObject({ videoId: "123", offset: 70 })
  })

  it("con el arranque bloqueado deja leer el chat, salvo que esté oculto", async () => {
    vi.useFakeTimers()
    await render(600, { ...starting, enabled: false })
    await advance(12_000)
    expect(comments).not.toHaveBeenCalled()
    await render(600, starting)
    await advance(12_000)
    expect(comments).toHaveBeenCalledOnce()
  })
})

describe("el chat de un VOD", () => {
  it("enseña los mensajes que ya han pasado, a la par de la imagen", async () => {
    await render(600)
    expect(comments).toHaveBeenCalledWith({
      channelId: "83232866",
      offset: 580,
      videoId: "2904365699",
    })
    await render(601)
    expect(view?.status).toBe("connected")
    const shown = (view?.messages ?? []) as readonly ReplayMessage[]
    expect(shown.at(-1)?.offset).toBe(600)
    expect(shown.every((message) => message.offset <= 601)).toBe(true)
  })

  it("pide más por delante cuando quedan menos de 60 s pedidos", async () => {
    await render(600)
    await render(601)
    const calls = comments.mock.calls.length
    await render(620)
    expect(comments.mock.calls.length).toBe(calls + 1)
    expect(comments.mock.calls.at(-1)?.[0].offset).toBe(675)
  })

  it("con un chat muy activo, sigue desde lo recibido y no repite la misma petición", async () => {
    // 50 mensajes en 5 s: desde 580 solo llegan hasta 584,9, y se está viendo el 600.
    comments.mockImplementation(async ({ offset }: ReplayInput) =>
      Array.from({ length: 50 }, (_, index) => at(offset + index / 10)),
    )
    await render(600)
    for (let step = 0; step < 4; step++) await render(600)
    const offsets = comments.mock.calls.map(([input]) => input.offset)
    expect(new Set(offsets).size).toBe(offsets.length)
    expect(offsets.slice(0, 3)).toEqual([580, 585, 590])
  })

  it("al saltar lejos, empieza desde el sitio nuevo", async () => {
    await render(600)
    await render(601)
    await render(3600)
    expect(comments.mock.calls.at(-1)?.[0].offset).toBe(3580)
    await render(3601)
    expect(((view?.messages ?? []) as readonly ReplayMessage[])[0]?.offset).toBeGreaterThanOrEqual(
      3576,
    )
  })

  it("recorta en tandas, conserva dos minutos de retroceso y vuelve a pedir lo descartado", async () => {
    // Páginas desordenadas con dos mensajes repetidos entre ellas.
    comments.mockImplementation(async ({ offset }) =>
      Array.from({ length: 50 }, (_, index) => at(Math.max(0, offset - 2) + index)).reverse(),
    )
    const expectRange = (first: number, last: number) => {
      expect(view?.messages.map((message) => message.id)).toEqual(
        Array.from({ length: last - first + 1 }, (_, index) => `m${first + index}`),
      )
    }
    for (let second = 0; second <= 590; second += 10) await render(second)
    await render(599)
    expectRange(400, 599)
    await render(600)
    expectRange(450, 600)
    const calls = comments.mock.calls.length
    await render(480)
    expectRange(300, 480)
    await render(600)
    expectRange(450, 600)
    expect(comments).toHaveBeenCalledTimes(calls)

    await render(60)
    expect(comments.mock.calls[calls]?.[0].offset).toBe(40)
    expectRange(38, 60)
  })

  it("en pausa no avanza y con el chat oculto espera a que se vuelva a ver", async () => {
    await render(600)
    const messages = view?.messages
    await render(600)
    expect(view?.messages).toBe(messages)
    await render(620, { enabled: false })
    expect(view?.status).toBe("off")
    expect(comments).toHaveBeenCalledTimes(1)
    await render(620)
    expect(comments.mock.calls.at(-1)?.[0].offset).toBe(675)
    expect(view?.messages.at(-1)?.id).toBe("m620")
  })

  it("muestra juntos los mensajes del mismo instante, también si se solapan dos páginas", async () => {
    const another = { ...at(600.5), id: "otro" }
    comments.mockResolvedValueOnce([at(600), at(600.5)])
    comments.mockResolvedValueOnce([at(700), at(600.5), another])
    await render(600)
    expect(view?.messages.map((message) => message.id)).toEqual(["m600"])
    await render(600.5)
    expect(view?.messages.map((message) => message.id)).toEqual(["m600", "m600.5", "otro"])
    await render(600.49)
    expect(view?.messages.map((message) => message.id)).toEqual(["m600"])
    expect(comments).toHaveBeenCalledTimes(2)
  })

  it("al cambiar de vídeo empieza en su posición e ignora la página tardía del anterior", async () => {
    await render(600)
    let finish: (messages: ReplayMessage[]) => void = () => undefined
    comments.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve
        }),
    )
    await render(620)
    await render(620, { videoId: "2" })
    expect(comments.mock.calls[2]?.[0]).toMatchObject({ offset: 600, videoId: "2" })
    const messages = view?.messages
    expect(messages?.at(-1)?.id).toBe("m620")
    await act(async () => finish([at(619)]))
    expect(view?.messages).toBe(messages)
  })

  it("el fallo del vídeo anterior no retrasa la petición del nuevo", async () => {
    comments.mockRejectedValueOnce(new Error("sin red"))
    await render(600)
    expect(view?.status).toBe("error")
    await render(600, { videoId: "2" })
    expect(view?.status).toBe("connected")
    expect(view?.messages.at(-1)?.id).toBe("m600")
  })
})
