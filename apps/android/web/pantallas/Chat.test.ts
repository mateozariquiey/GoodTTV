// @vitest-environment jsdom

import type { ChatEmote, ChatMessage } from "@goodttv/contratos"
import { type ChatView, elegirIdioma } from "@goodttv/interfaz"
import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { afterEach, expect, it, vi } from "vitest"
import { Chat } from "./Chat"

vi.mock("../api", () => ({ android: {} }))
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

afterEach(() => {
  elegirIdioma("es")
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

it("un lote mientras se desliza el dedo no anula el gesto y se puede volver al final", () => {
  vi.useFakeTimers()
  const container = document.createElement("div")
  const root = createRoot(container)
  const draw = () => {
    const chat: ChatView = { delay: null, messages: [], status: "connected" }
    act(() => root.render(createElement(Chat, { chat, scale: "normal", writing: "no" })))
  }
  try {
    draw()
    const list = container.querySelector("ol")
    if (!list) throw new Error("sin lista")
    Object.defineProperty(list, "scrollHeight", { value: 1000 })
    Object.defineProperty(list, "clientHeight", { value: 300 })
    list.scrollTop = 700
    list.dispatchEvent(new TouchEvent("touchstart"))
    list.dispatchEvent(new Event("pointercancel"))
    draw()
    expect(list.scrollTop).toBe(700)
    list.scrollTop = 440
    act(() => {
      list.dispatchEvent(new Event("scroll"))
    })
    list.dispatchEvent(new TouchEvent("touchend"))
    vi.advanceTimersByTime(20)
    draw()
    expect(list.scrollTop).toBe(440)
    const latest = container.querySelector<HTMLButtonElement>(".chat__ultimos button")
    expect(latest).not.toBeNull()
    act(() => latest?.click())
    expect(list.scrollTop).toBe(1000)
    expect(container.querySelector(".chat__ultimos")).toBeNull()
  } finally {
    act(() => root.unmount())
  }
})

it("el chat recibe mensajes sin recorrer la lista de emotes abierta y se puede seguir escribiendo", async () => {
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  const channel = vi.fn((): ChatEmote[] => [
    {
      name: "KEKW",
      provider: "7tv",
      url: "https://cdn.7tv.app/emote/KEKW/2x.webp",
      zeroWidth: false,
    },
  ])
  const chat: ChatView = {
    delay: null,
    emotes: async () => ({
      get channel() {
        return channel()
      },
      twitch: [],
      global: [],
    }),
    messages: [],
    send: async () => null,
    status: "connected",
  }
  const container = document.createElement("div")
  const root = createRoot(container)
  const render = (messages: ChatMessage[]) =>
    act(() =>
      root.render(
        createElement(Chat, { chat: { ...chat, messages }, scale: "normal", writing: "si" }),
      ),
    )
  try {
    render([])
    await act(async () =>
      container.querySelector<HTMLButtonElement>('button[aria-label="Emotes"]')?.click(),
    )
    const button = container.querySelector<HTMLButtonElement>(".lista-emotes__emote")
    if (!button) throw new Error("sin emotes")
    expect(channel).toHaveBeenCalled()
    channel.mockClear()
    render([
      {
        action: false,
        badges: [],
        color: "#bf94ff",
        displayName: "Ana",
        id: "m1",
        tokens: [{ kind: "text", text: "hola" }],
        userId: "1",
      },
    ])
    expect(container.querySelector("ol")?.textContent).toContain("hola")
    expect(channel).not.toHaveBeenCalled()
    act(() => button.click())
    act(() => elegirIdioma("en"))
    act(() => button.click())
    const input = container.querySelector<HTMLInputElement>(".chat__caja input")
    expect(input?.value).toBe("KEKW KEKW ")
    expect(input?.placeholder).toBe("Send a message")
    expect(container.querySelector(".lista-emotes__titulo")?.textContent).toBe("From the channel")
  } finally {
    act(() => root.unmount())
  }
})
