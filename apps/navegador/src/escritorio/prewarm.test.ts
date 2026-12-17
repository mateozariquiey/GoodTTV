// @vitest-environment jsdom

import { PlatformContext, useHlsPlayer, useLiveReturn, useOpeningPrewarm } from "@goodttv/interfaz"
import { act, createElement, useRef } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { PREWARM_MS, usePointerPrewarm } from "./prewarm"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

let root: Root | undefined
const render = (element: React.ReactElement): void => {
  const container = document.body.appendChild(document.createElement("div"))
  root = createRoot(container)
  act(() => root?.render(element))
}

const fetched = vi.fn((_url: string) => new Promise<Response>(() => undefined)) // nunca contesta
const prewarmed = (): string[] =>
  fetched.mock.calls.map(([url]) => url).filter((url) => url.includes("/precalentar"))

const link = (login: string): HTMLAnchorElement => {
  const element = document.body.appendChild(document.createElement("a"))
  element.href = `#/canal/${login}`
  return element
}
const pointer = (type: string, target: Element): void => {
  act(() => {
    target.dispatchEvent(new PointerEvent(type, { bubbles: true }))
  })
}
const wait = (ms: number): void => {
  act(() => {
    vi.advanceTimersByTime(ms)
  })
}
// Como el navegador: al entrar en un elemento, pointerover y luego pointermove.
const enter = (target: Element): void => {
  pointer("pointerover", target)
  pointer("pointermove", target)
}

const Prewarm = ({ offline = [] }: { readonly offline?: readonly string[] }) => {
  usePointerPrewarm("viendo", new Set(offline), "adaptativo")
  return null
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.stubGlobal("fetch", fetched)
})
afterEach(() => {
  act(() => root?.unmount())
  root = undefined
  document.body.replaceChildren()
  fetched.mockClear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

it("mantiene la vuelta al directo solo mientras se ve el DVR y reanuda al volver a la pestaña", () => {
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
  const show = (state: DocumentVisibilityState) => {
    visibility.mockReturnValue(state)
    act(() => {
      document.dispatchEvent(new Event("visibilitychange"))
    })
  }
  const Rewind = () => {
    useLiveReturn("canal", "adaptativo")
    return null
  }
  render(createElement(Rewind))
  const request = "/stream/canal/precalentar?modo=adaptativo&q0=852x480%4030&volver=1"
  expect(prewarmed()).toEqual([request])
  wait(20_000)
  show("hidden")
  wait(60_000)
  expect(prewarmed()).toEqual([request, request])
  show("visible")
  expect(prewarmed()).toEqual([request, request, request])
})

it("al retroceder un canal de la cuadrícula, prepara y suelta la vuelta en su mismo hueco", () => {
  const closeStream = vi.fn()
  const Rewind = () => {
    useLiveReturn("canal", "adaptativo", { hueco: 2 })
    return null
  }
  render(
    createElement(
      PlatformContext.Provider,
      { value: { closeStream, hls: {} } },
      createElement(Rewind),
    ),
  )
  const query = new URL(prewarmed()[0] ?? "", "https://prueba.test").searchParams
  expect(query.get("hueco")).toBe("2")
  expect(query.get("visita")).toBeTruthy()
  wait(20_000)
  expect(prewarmed()[1]).toBe(prewarmed()[0])
  act(() => root?.render(null))
  expect(closeStream).toHaveBeenCalledWith(query.get("visita"), 2)
})

describe("precalentar con el ratón", () => {
  it("cruza las grabaciones sin pedirlas y prepara la que se pulsa o donde se para el ratón", async () => {
    const playback = vi.fn(async () => "https://ejemplo.test/lista")
    const get = vi.fn(async () => null)
    vi.stubGlobal("api", { vods: { get, playback } })
    render(createElement(Prewarm))
    const card = (id: string) => {
      const tile = document.body.appendChild(document.createElement("a"))
      tile.dataset["vodId"] = id
      return tile.appendChild(document.createElement("span"))
    }
    const cards = [card("901"), card("902"), card("903"), card("904")] as const
    for (const tile of cards) {
      enter(tile)
      wait(25)
    }
    document.dispatchEvent(new WheelEvent("wheel"))
    wait(PREWARM_MS)
    expect(playback).not.toHaveBeenCalled()
    expect(get).not.toHaveBeenCalled()
    const [first, second, third, fourth] = cards
    enter(first)
    pointer("pointerout", first)
    wait(PREWARM_MS)
    enter(second)
    second.parentElement?.remove()
    wait(PREWARM_MS)
    enter(third)
    wait(PREWARM_MS)
    expect(playback.mock.calls).toEqual([["903"]])
    enter(fourth)
    pointer("pointerdown", fourth)
    expect(playback.mock.calls).toEqual([["903"], ["904"]])
    expect(get.mock.calls).toEqual(playback.mock.calls)
    await vi.advanceTimersByTimeAsync(0)
    expect(fetched).toHaveBeenCalledTimes(2)
  })

  it("precalienta el canal sobre el que el ratón se queda parado", () => {
    render(createElement(Prewarm))
    enter(link("b"))
    wait(PREWARM_MS)
    expect(prewarmed()).toEqual(["/stream/b/precalentar?modo=adaptativo&q0=852x480%4030"])
  })

  it("no precalienta mientras el ratón sigue moviéndose por encima", () => {
    render(createElement(Prewarm))
    const b = link("b")
    enter(b)
    for (let step = 0; step < 5; step++) {
      wait(PREWARM_MS - 50)
      pointer("pointermove", b)
    }
    enter(link("c")) // sigue hacia otro canal y se para
    wait(PREWARM_MS)
    expect(prewarmed()).toEqual(["/stream/c/precalentar?modo=adaptativo&q0=852x480%4030"])
  })

  it("con el ratón encima no precalienta un canal desconectado, pero sí al pulsarlo", () => {
    render(createElement(Prewarm, { offline: ["b"] }))
    const b = link("b")
    enter(b)
    wait(PREWARM_MS * 2)
    expect(prewarmed()).toEqual([])
    pointer("pointerdown", b)
    expect(prewarmed()).toEqual(["/stream/b/precalentar?modo=adaptativo&q0=852x480%4030&pulsado=1"])
  })

  it("prepara la flecha bajo el ratón y solo adelanta el vídeo con el botón principal", () => {
    render(createElement(Prewarm))
    const button = document.body.appendChild(document.createElement("button"))
    button.dataset["liveLogin"] = "b"
    const icon = button.appendChild(document.createElement("span"))
    enter(icon)
    wait(PREWARM_MS)
    button.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 2 }))
    pointer("pointerdown", icon)
    expect(prewarmed()).toEqual([
      "/stream/b/precalentar?modo=adaptativo&q0=852x480%4030",
      "/stream/b/precalentar?modo=adaptativo&q0=852x480%4030&pulsado=1",
    ])
  })

  it("ni el que ya se ve", () => {
    render(createElement(Prewarm))
    const watching = link("viendo")
    enter(watching)
    wait(PREWARM_MS)
    pointer("pointerdown", watching)
    expect(prewarmed()).toEqual([])
  })
})

describe("precalentar con una calidad elegida a mano", () => {
  let player: ReturnType<typeof useHlsPlayer> | undefined
  const Player = () => {
    const surface = useRef<HTMLDivElement>(null)
    player = useHlsPlayer(surface, "a", true, "adaptativo")
    return createElement("div", { ref: surface })
  }

  beforeEach(() => {
    vi.stubGlobal("api", { player: { setWatching: async () => undefined } })
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
  })

  it("pide la del reproductor abierto, que es con la que se abrirá el canal siguiente", () => {
    render(createElement("div", null, createElement(Player), createElement(Prewarm)))
    const b = link("b")
    enter(b)
    wait(PREWARM_MS)
    act(() => player?.setQuality("1280x720@60"))
    pointer("pointerdown", b)
    expect(prewarmed()).toEqual([
      "/stream/b/precalentar?modo=adaptativo&q0=852x480%4030",
      "/stream/b/precalentar?modo=adaptativo&q=1280x720%4060&pulsado=1",
    ])
  })

  it("sin reproductor abierto, la última elegida, con la que se abrirá el canal", () => {
    render(createElement(Player))
    act(() => player?.setQuality("1280x720@60"))
    act(() => root?.render(createElement(Prewarm)))
    pointer("pointerdown", link("b"))
    expect(prewarmed()).toEqual(["/stream/b/precalentar?modo=adaptativo&q=1280x720%4060&pulsado=1"])
    // Otro reproductor (al volver de un VOD, o abierto desde Inicio) la pide.
    fetched.mockClear()
    act(() => root?.render(createElement(Player)))
    expect(fetched.mock.calls.map(([url]) => url).find((url) => url.includes("/info"))).toContain(
      "q=1280x720%4060",
    )
  })
})

describe("la calidad elegida, guardada", () => {
  let player: ReturnType<typeof useHlsPlayer> | undefined
  const Player = () => {
    const surface = useRef<HTMLDivElement>(null)
    player = useHlsPlayer(surface, "a", true, "adaptativo")
    return createElement("div", { ref: surface })
  }

  beforeEach(() => {
    vi.stubGlobal("api", { player: { setWatching: async () => undefined } })
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => undefined)
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => undefined)
  })

  it("se guarda en localStorage, como el volumen, y «Auto» la quita", () => {
    render(createElement("div", null, createElement(Player), createElement(Prewarm)))
    act(() => player?.setQuality("852x480@30"))
    expect(localStorage.getItem("calidad-directo")).toBe("852x480@30")
    expect(player?.chosenQuality).toBe("852x480@30")
    act(() => player?.setQuality(null))
    expect(localStorage.getItem("calidad-directo")).toBeNull()
    expect(player?.chosenQuality).toBeNull()
    pointer("pointerdown", link("b"))
    expect(prewarmed()).toEqual(["/stream/b/precalentar?modo=adaptativo&q0=852x480%4030&pulsado=1"])
  })
})

describe("precalentar al abrir (REN-1)", () => {
  // La lógica se prueba en @goodttv/interfaz (opening-prewarm.test.ts); aquí, que en la extensión va al directo de la
  // página, con el modo guardado.
  const Opening = () => {
    useOpeningPrewarm(
      true,
      { displayName: "ultimo", live: true, login: "ultimo" },
      "sin-paradas",
      true,
    )
    return null
  }

  it("precalienta el último canal visto en el directo de la página", () => {
    render(createElement(Opening))
    // Con la calidad elegida en esta página, si la hay (aquí, la de una prueba anterior).
    expect(prewarmed()).toHaveLength(1)
    expect(prewarmed()[0]).toMatch(/^\/stream\/ultimo\/precalentar\?modo=sin-paradas(&q0?=|$)/)
  })
})
