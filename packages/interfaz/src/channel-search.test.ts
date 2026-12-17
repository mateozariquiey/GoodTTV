// @vitest-environment jsdom

import type { ChannelCard } from "@goodttv/contratos"
import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Channel } from "./channel"
import {
  type ChannelSearch,
  channelSearchDetail,
  typedChannel,
  useChannelSearch,
} from "./channel-search"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const card = (login: string): ChannelCard => ({
  category: "",
  displayName: login.toUpperCase(),
  id: `u-${login}`,
  isLive: false,
  login,
  thumbnailUrl: `https://f/${login}.png`,
  title: "",
})

let root: Root | undefined
let search: ReturnType<typeof vi.fn>
beforeEach(() => {
  vi.useFakeTimers()
  search = vi.fn(async ({ query }: { query: string }) => [card(query)])
  vi.stubGlobal("api", { catalog: { search } })
})
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

type Props = { readonly minLength?: number; readonly text: string; readonly remember?: boolean }
let last: ReturnType<typeof useChannelSearch> | undefined
const Probe = ({ minLength = 1, text, remember = false }: Props) => {
  last = useChannelSearch(text, { delayMs: 150, minLength, remember })
  return null
}
const draw = (props: Props): void => {
  root ??= createRoot(document.body.appendChild(document.createElement("div")))
  act(() => root?.render(createElement(Probe, props)))
}
const results = (): ChannelSearch => {
  if (last === undefined) throw new Error("sin resultado")
  return last.results
}
// Pasa el tiempo y deja que lleguen las respuestas.
const wait = async (ms: number): Promise<void> => {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms)
  })
}

describe("useChannelSearch", () => {
  it("al volver enseguida muestra la última búsqueda, hasta reintentar o pasar 15 s", async () => {
    const consulta = { remember: true, text: "ibai" }
    draw(consulta)
    await wait(150)
    act(() => root?.unmount())
    root = undefined
    await wait(4000)
    draw(consulta)
    expect(results()).toMatchObject({ kind: "ready", text: "ibai" })
    await wait(150)
    expect(search).toHaveBeenCalledTimes(1)
    act(() => last?.retry())
    await wait(150)
    expect(search).toHaveBeenCalledTimes(2)
    draw({ ...consulta, text: "" })
    await wait(15_000)
    draw(consulta)
    expect(results().kind).toBe("loading")
    await wait(150)
    expect(search).toHaveBeenCalledTimes(3)
  })

  it("otra consulta sustituye el resultado y las listas vacías no se reutilizan", async () => {
    for (const text of ["uno", "dos", "uno"]) {
      draw({ remember: true, text })
      expect(results()).toMatchObject({ kind: "loading", text })
      await wait(150)
    }
    search.mockResolvedValueOnce([])
    draw({ remember: true, text: "nada" })
    await wait(150)
    draw({ remember: true, text: "" })
    draw({ remember: true, text: "nada" })
    expect(results().kind).toBe("loading")
    await wait(150)
    expect(search).toHaveBeenCalledTimes(5)
  })

  it("al confirmar, pide ya la última búsqueda y una sola vez aunque se repita Enter", async () => {
    draw({ text: "iba" })
    await wait(50)
    draw({ text: "ibai" })
    last?.flush()
    last?.flush()
    expect(search).toHaveBeenCalledExactlyOnceWith({ first: 20, query: "ibai" })
    await wait(300)
    last?.flush()
    expect(search).toHaveBeenCalledTimes(1)
    expect(results()).toMatchObject({ kind: "ready", text: "ibai" })
  })

  it("al vaciar la caja no hay nada que adelantar", async () => {
    draw({ text: "iba" })
    draw({ text: "" })
    last?.flush()
    await wait(300)
    expect(search).not.toHaveBeenCalled()
  })

  it("sin nada escrito, nada; al escribir, busca tras un momento sin escribir", async () => {
    draw({ text: "" })
    expect(results()).toEqual({ kind: "idle" })
    draw({ text: "ibai" })
    expect(results()).toEqual({ kind: "loading", text: "ibai" })
    await wait(149)
    expect(search).not.toHaveBeenCalled()
    await wait(1)
    expect(search).toHaveBeenCalledWith({ first: 20, query: "ibai" })
    expect(results()).toEqual({
      channels: [expect.objectContaining({ login: "ibai" })],
      kind: "ready",
      text: "ibai",
    })
  })

  it("al seguir escribiendo, solo busca lo último, y una respuesta que llega tarde se descarta", async () => {
    let answer: ((value: ChannelCard[]) => void) | undefined
    search.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          answer = resolve
        }),
    )
    draw({ text: "ib" })
    await wait(100)
    draw({ text: "iba" })
    await wait(150)
    expect(search).toHaveBeenCalledTimes(1)
    expect(search).toHaveBeenLastCalledWith({ first: 20, query: "iba" })
    draw({ text: "ibai" })
    await act(async () => answer?.([card("iba")]))
    expect(results()).toEqual({ kind: "loading", text: "ibai" })
    await wait(150)
    expect(results()).toMatchObject({ kind: "ready", text: "ibai" })
  })

  it("si falla, lo dice; retry vuelve a buscar lo mismo", async () => {
    search.mockRejectedValueOnce(new Error("sin red"))
    draw({ text: "ibai" })
    await wait(150)
    expect(results()).toEqual({ kind: "error", text: "ibai" })
    act(() => last?.retry())
    expect(results()).toEqual({ kind: "loading", text: "ibai" })
    await wait(150)
    expect(search).toHaveBeenCalledTimes(2)
    expect(results()).toMatchObject({ kind: "ready", text: "ibai" })
  })

  it("con menos letras de las pedidas (la TV pide dos), no busca", async () => {
    draw({ minLength: 2, text: "i" })
    await wait(500)
    expect(results()).toEqual({ kind: "idle" })
    expect(search).not.toHaveBeenCalled()
  })
})

describe("typedChannel", () => {
  it("lo escrito, si puede ser un nombre de usuario de Twitch, en minúsculas", () => {
    expect(typedChannel("Ibai_2")).toEqual({ displayName: "Ibai_2", login: "ibai_2" })
    expect(typedChannel("con espacio")).toBeUndefined()
    expect(typedChannel("")).toBeUndefined()
    expect(typedChannel("a".repeat(26))).toBeUndefined()
  })
})

describe("channelSearchDetail", () => {
  const channel = (extra: Partial<Channel>): Channel => ({ displayName: "X", login: "x", ...extra })

  it("los seguidores, abreviados con un decimal, y la categoría", () => {
    // Intl separa la cifra de «mil» con un espacio duro.
    expect(channelSearchDetail(channel({ category: "Just Chatting", followers: 12_345 }))).toBe(
      "12,3\u00a0mil seguidores, Just Chatting",
    )
    expect(channelSearchDetail(channel({ followers: 950 }))).toBe("950 seguidores")
  })

  it("lo que no se sabe no sale", () => {
    expect(channelSearchDetail(channel({ category: "" }))).toBe("")
    expect(channelSearchDetail(channel({ category: "Fortnite" }))).toBe("Fortnite")
  })
})
