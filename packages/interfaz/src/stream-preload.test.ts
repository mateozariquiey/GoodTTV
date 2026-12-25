// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
  loadVisibleImage,
  useChannelNeighbors,
  useFirstVod,
  useSearchPreload,
  useVisiblePlayback,
  useVisibleStreamTokens,
} from "./stream-preload"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const main = document.createElement("main")
let root: Root
const preload = vi.fn<(logins: readonly string[]) => void>()

it("solo prepara el resultado en directo que queda elegido en una página visible", () => {
  vi.useFakeTimers()
  const Search = ({ login, live }: { login: string; live: boolean }) => {
    useSearchPreload({ displayName: login, live, login }, preload)
    return null
  }
  const choose = (login: string, live = true) => {
    act(() => root.render(createElement(Search, { live, login })))
  }
  choose("primero")
  vi.advanceTimersByTime(270)
  choose("otro")
  vi.advanceTimersByTime(300)
  expect(preload).toHaveBeenCalledExactlyOnceWith(["otro"])
  choose("apagado", false)
  vi.advanceTimersByTime(500)
  choose("oculto")
  visibility("hidden")
  vi.advanceTimersByTime(500)
  visibility("visible")
  act(() => root.render(null))
  vi.advanceTimersByTime(500)
  expect(preload).toHaveBeenCalledTimes(1)
})

const visibility = (state: DocumentVisibilityState) => {
  vi.spyOn(document, "visibilityState", "get").mockReturnValue(state)
  act(() => document.dispatchEvent(new Event("visibilitychange")))
}

beforeEach(() => {
  document.body.append(main)
  root = createRoot(main)
  preload.mockClear()
  visibility("visible")
})
afterEach(() => {
  act(() => root.unmount())
  main.remove()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it("pide cada miniatura al verla y descarta avisos de la tarjeta anterior", () => {
  const observed = new Set<HTMLImageElement>()
  type Entry = { target: HTMLImageElement; isIntersecting: boolean }
  let notify: (entries: Entry[]) => void = () => {
    throw new Error("Falta el observador")
  }
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Entry[], observer: unknown) => void) {
        notify = (entries) => callback(entries, this)
      }
      observe = (image: HTMLImageElement) => observed.add(image)
      unobserve = (image: HTMLImageElement) => observed.delete(image)
    },
  )
  const tile = (src: string) =>
    createElement("img", { "data-src": src, key: src, ref: loadVisibleImage })
  const list = document.createElement("div")
  document.body.append(list)
  const cards = createRoot(list)
  try {
    act(() => cards.render([tile("primera"), tile("segunda")]))
    const [first, second] = list.querySelectorAll("img")
    if (!first || !second) throw new Error("Faltan tarjetas")
    notify([
      { target: first, isIntersecting: true },
      { target: second, isIntersecting: false },
    ])
    expect(first.getAttribute("src")).toBe("primera")
    expect(second.hasAttribute("src")).toBe(false)
    expect([...observed]).toEqual([second])
    act(() => cards.render(tile("otra")))
    expect(observed.has(second)).toBe(false)
    notify([{ target: second, isIntersecting: true }])
    expect(second.hasAttribute("src")).toBe(false)
  } finally {
    act(() => cards.unmount())
    list.remove()
  }
  expect(observed.size).toBe(0)
})

describe("precargar los directos a la vista", () => {
  const warmConnections = vi.fn()
  const List = ({ shown, sidebar }: { shown: boolean; sidebar: boolean }) => {
    const ref = useVisibleStreamTokens(shown, 1, { preload, warmConnections, sidebar })
    return createElement(
      "div",
      { ref },
      ...Array.from("xaabcdefghijklmnopqrstuvwxyz01", (login) =>
        createElement("a", { "data-live-login": login }),
      ),
    )
  }
  const show = (shown: boolean, sidebar = false) =>
    act(() => root.render(createElement(List, { shown, sidebar })))
  const batches: ((names: string) => void)[] = []
  const scroll = (element: Element = main) => element.dispatchEvent(new Event("scroll"))

  beforeEach(() => {
    vi.useFakeTimers()
    warmConnections.mockClear()
    batches.length = 0
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        links: Element[] = []
        constructor(callback: (entries: { target: Element; isIntersecting: boolean }[]) => void) {
          let previous = ""
          batches.push((names) => {
            const changes = []
            for (const target of this.links) {
              const login = target.getAttribute("data-live-login") ?? ""
              const isIntersecting = names.includes(login)
              if (isIntersecting !== previous.includes(login))
                changes.push({ target, isIntersecting })
            }
            previous = names
            callback(changes)
          })
        }
        observe(link: Element) {
          this.links.push(link)
        }
        disconnect() {}
      },
    )
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("empieza con hasta seis distintos a la vista, también al volver", () => {
    visibility("hidden")
    show(true)
    expect(batches).toHaveLength(0)
    expect(warmConnections).not.toHaveBeenCalled()
    visibility("visible")
    show(false)
    batches[0]?.("abcdefg") // aviso pendiente de la lista que ha quedado debajo de un canal
    expect(preload).not.toHaveBeenCalled()
    show(true)
    batches[1]?.("abcdefg")
    batches[1]?.("abcdefg")
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")]])
    visibility("hidden")
    visibility("visible")
    batches[2]?.("abcdefg")
    expect(preload).toHaveBeenCalledTimes(2)
    expect(warmConnections).toHaveBeenCalledTimes(3)
  })

  it("conserva las tarjetas visibles más allá de las seis primeras en lotes espaciados hasta 24", () => {
    show(true)
    // 27 canales visibles a la vez (sin repetir «x», que está al principio de la lista):
    // se envían en 4 lotes de 6 espaciados (tope 24).
    batches[0]?.("abcdefghijklmnopqrstuvwyz01")
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")]])
    vi.advanceTimersByTime(1199)
    expect(preload).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")], [Array.from("ghijkl")]])
    vi.advanceTimersByTime(1200)
    expect(preload.mock.calls).toEqual([
      [Array.from("abcdef")],
      [Array.from("ghijkl")],
      [Array.from("mnopqr")],
    ])
    vi.advanceTimersByTime(1200)
    expect(preload.mock.calls).toEqual([
      [Array.from("abcdef")],
      [Array.from("ghijkl")],
      [Array.from("mnopqr")],
      [Array.from("stuvwy")],
    ])
    vi.advanceTimersByTime(5000)
    expect(preload).toHaveBeenCalledTimes(4)
  })

  it.each(["pantalla", "contenedor"])("espera a que pare el desplazamiento de %s", (where) => {
    show(true)
    const list = main.querySelector("div")
    if (!list) throw new Error("Falta la lista")
    const scroller = where === "pantalla" ? list : main
    const see = batches[0]
    if (!see) throw new Error("Falta el observador")
    see("abcdefg")
    scroll(scroller)
    see("efghij")
    vi.advanceTimersByTime(250)
    scroll(scroller)
    see("fijk")
    vi.advanceTimersByTime(250)
    scroll(scroller) // la rueda sigue moviendo la lista sin cruzar otra fila
    vi.advanceTimersByTime(299)
    expect(preload).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    expect(preload).toHaveBeenLastCalledWith(["i", "j", "k"])
    scroll(scroller)
    see("abcdef")
    vi.advanceTimersByTime(300)
    scroll(scroller)
    see("lmnopqrs")
    vi.advanceTimersByTime(300)
    scroll(scroller)
    see("stuvwyz01")
    vi.advanceTimersByTime(300)
    expect(preload.mock.calls).toEqual([
      [Array.from("abcdef")],
      [Array.from("ijk")],
      [Array.from("lmnopq")],
      [Array.from("stuvwy")],
    ])
  })

  it("en la columna prepara todos los visibles en lotes espaciados y ninguno en red limitada", () => {
    show(true, true)
    batches[0]?.("abcdefghij")
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")]])
    vi.advanceTimersByTime(1200)
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")], [Array.from("ghij")]])
    show(false, true)
    vi.stubGlobal("navigator", { connection: { saveData: true } })
    show(true, true)
    batches[1]?.("klmn")
    expect(preload).toHaveBeenCalledTimes(2)
  })

  it("renueva los directos visibles cada 3,5 min mientras la página está a la vista", () => {
    show(true, true)
    batches[0]?.("abcdefgh")
    vi.advanceTimersByTime(1200)
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")], [Array.from("gh")]])
    preload.mockClear()

    // Antes de los 3,5 min no repite nada (ya pasaron 1200 ms del segundo lote).
    vi.advanceTimersByTime(208_799)
    expect(preload).not.toHaveBeenCalled()

    // A los 3,5 min vuelve a enviar los visibles en lotes espaciados para renovar sus sesiones.
    vi.advanceTimersByTime(1)
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")]])
    vi.advanceTimersByTime(1200)
    expect(preload.mock.calls).toEqual([[Array.from("abcdef")], [Array.from("gh")]])
  })

  it("cancela el lote pendiente al ocultar la app o la lista", () => {
    show(true)
    batches[0]?.("a")
    scroll()
    batches[0]?.("b")
    visibility("hidden")
    vi.advanceTimersByTime(300)
    visibility("visible")
    batches[1]?.("c")
    scroll()
    batches[1]?.("d")
    show(false)
    vi.advanceTimersByTime(300)
    expect(preload.mock.calls).toEqual([[["a"]], [["c"]]])
  })

  it.each([{ saveData: true }, { effectiveType: "3g" }])(
    "sin lotes extra al pasar a %o",
    (connection) => {
      show(true)
      batches[0]?.("a")
      scroll()
      batches[0]?.("b")
      vi.stubGlobal("navigator", { connection })
      vi.advanceTimersByTime(300)
      expect(preload.mock.calls).toEqual([[["a"]]])
    },
  )
})

describe("los vecinos de un canal", () => {
  const Player = ({ login, ready, names }: { login: string; ready: boolean; names: string }) => {
    const lineup = Array.from(names, (login) => ({ displayName: login, login }))
    const prepare = useVisiblePlayback(login, ready)
    const { previous, next } = useChannelNeighbors(lineup, login, prepare, preload)
    return [previous?.login, next?.login].join(",")
  }
  const play = (login: string, names: string, ready = true) =>
    act(() => root.render(createElement(Player, { login, names, ready })))

  it("da la vuelta y espera a que reproduzca el canal nuevo, aunque aún llegue como listo el anterior", () => {
    play("a", "abc")
    play("a", "abc")
    play("c", "abc")
    play("c", "abc", false)
    expect(preload.mock.calls).toEqual([[["c", "b"]]])
    play("c", "abc")
    expect(preload).toHaveBeenLastCalledWith(["b", "a"])
  })

  it("sin vecinos no pide nada y con dos canales pide uno, solo al volver a la app", () => {
    play("a", "a")
    play("a", "bc")
    visibility("hidden")
    play("a", "ab")
    expect(preload).not.toHaveBeenCalled()
    visibility("visible")
    expect(preload.mock.calls).toEqual([[["b"]]])
  })
})

describe("las tarjetas de vídeo a la vista", () => {
  const prepare = vi.fn()
  const playbacks = vi.fn(async (id: string) => new Map([[id, "lista"]]))
  const Tile = ({ id, android }: { id: string | null; android: boolean }) => {
    const ref = useFirstVod(id, prepare)
    const link = { "data-vod-id": id }
    return android
      ? createElement("li", { ref }, createElement("a", link, id))
      : createElement("a", { ...link, ref }, id)
  }
  const list = (first: string | null, android = false, inert = false) =>
    createElement(
      android ? "ul" : "div",
      { inert },
      ...[first, android ? "12" : "2", "3", "3", "4", "5", "6", "7", "8"].map((id) =>
        createElement(Tile, { id, android }),
      ),
    )
  type Entry = { target: Element; intersectionRatio: number }
  const observers: { links: Element[]; fire: (ratios: number[]) => void }[] = []
  beforeEach(() => {
    prepare.mockClear()
    playbacks.mockClear()
    observers.length = 0
    vi.stubGlobal("api", { vods: { playbacks } })
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        links: Element[] = []
        constructor(callback: (entries: Entry[]) => void) {
          observers.push({
            links: this.links,
            fire: (ratios) =>
              callback(
                this.links.map((target, i) => ({
                  target,
                  intersectionRatio: ratios[i] ?? 0,
                })),
              ),
          })
        }
        observe(tile: Element) {
          this.links.push(tile)
        }
        disconnect() {}
      },
    )
  })

  it.each([false, true])(
    "solo un lote de seis visibles distintas y las listas de una (Android %s)",
    async (android) => {
      const id = android ? "12" : "2"
      visibility("hidden")
      act(() => root.render(list("1", android)))
      expect(observers[0]?.links).toHaveLength(0)
      visibility("visible")
      expect(observers[0]?.links).toHaveLength(9)
      observers[0]?.fire([])
      act(() => root.render(list("9", android)))
      observers[0]?.fire([1, 1])
      expect(prepare).not.toHaveBeenCalled()
      observers[1]?.fire([0, 0.3, 1, 1, 1, 1, 1, 1, 1])
      observers[1]?.fire([1, 1])
      await act(async () => {})
      expect(prepare.mock.calls).toEqual([[id]])
      expect(playbacks.mock.calls).toEqual([[id, ["3", "4", "5", "6", "7"]]])
      act(() => root.render(list(null, android)))
      expect(observers).toHaveLength(3)
      expect(observers[2]?.links).toHaveLength(8)
      observers[2]?.fire([1])
      await act(async () => {})
      expect(prepare.mock.calls).toEqual([[id], [id]])
    },
  )

  it("si la fila cambia antes de que llegue el lote no adelanta las listas de la anterior", async () => {
    let resolve: (value: Map<string, string>) => void = () => undefined
    playbacks.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done
      }),
    )
    act(() => root.render(list("81")))
    observers[0]?.fire([1, 1, 1])
    act(() => root.render(list("82")))
    await act(async () => resolve(new Map([["81", "lista"]])))
    expect(prepare).not.toHaveBeenCalled()
  })

  it("una pantalla debajo de otra o la pestaña oculta no preparan nada", () => {
    act(() => root.render(list("10", true, true)))
    observers[0]?.fire([1, 1])
    visibility("hidden")
    act(() => root.render(list("10", true)))
    observers[0]?.fire([1, 1])
    expect(playbacks).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
  })

  it("en una red lenta solo prepara la primera", () => {
    vi.stubGlobal("navigator", { connection: { effectiveType: "3g" } })
    act(() => root.render(list("11")))
    observers[0]?.fire([1, 1])
    expect(playbacks).not.toHaveBeenCalled()
    expect(prepare.mock.calls).toEqual([["11"]])
  })
})
