// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot, type Root } from "react-dom/client"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const MIN = 60_000
let visibility: DocumentVisibilityState = "visible"
const ver = (valor: DocumentVisibilityState): void => {
  visibility = valor
  act(() => document.dispatchEvent(new Event("visibilitychange")))
}

type Props = { readonly loadedAt: number | undefined; readonly shown: boolean }
type Lista = {
  readonly pintar: (props: Props) => void
  readonly renew: () => void
  readonly root: Root
  readonly version: () => number
}

describe("usePreviewVersion", () => {
  // La versión es de la página (del módulo): cada prueba carga el módulo de nuevo, con el reloj en 0.
  let montar: (props: Props) => Promise<Lista>
  beforeEach(async () => {
    vi.useFakeTimers({ now: 0 })
    visibility = "visible"
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility)
    vi.resetModules()
    const { usePreviewVersion } = await import("./preview-version")
    montar = async (inicial) => {
      let visto: { renew: () => void; version: number } = {
        renew: () => undefined,
        version: Number.NaN,
      }
      const Prueba = (props: Props) => {
        visto = usePreviewVersion(props.shown, props.loadedAt)
        return null
      }
      const root = createRoot(document.createElement("div"))
      const pintar = (props: Props) => act(() => root.render(createElement(Prueba, props)))
      pintar(inicial)
      return { pintar, renew: () => visto.renew(), root, version: () => visto.version }
    }
  })
  afterEach(() => {
    vi.useRealTimers()
    vi.restoreAllMocks()
  })

  it("al cargar la página, una versión nueva, que no cambia con las cargas de menos de 5 min", async () => {
    const lista = await montar({ loadedAt: 0, shown: true })
    expect(lista.version()).toBe(0)
    vi.setSystemTime(2 * MIN)
    lista.pintar({ loadedAt: 2 * MIN, shown: true })
    vi.setSystemTime(4 * MIN)
    lista.pintar({ loadedAt: 4 * MIN, shown: true })
    expect(lista.version()).toBe(0)
    act(() => lista.root.unmount())
  })

  it("a la vista, la primera carga a partir de los 5 min la renueva", async () => {
    const lista = await montar({ loadedAt: 0, shown: true })
    vi.setSystemTime(6 * MIN)
    expect(lista.version()).toBe(0) // sin carga nueva, nada
    lista.pintar({ loadedAt: 6 * MIN, shown: true })
    expect(lista.version()).toBe(6 * MIN)
    vi.setSystemTime(8 * MIN)
    lista.pintar({ loadedAt: 8 * MIN, shown: true })
    expect(lista.version()).toBe(6 * MIN)
    act(() => lista.root.unmount())
  })

  it("debajo de otra pantalla no cambia, y al volver a la vista se renueva con la carga que llega, si ya tocaba", async () => {
    const lista = await montar({ loadedAt: 0, shown: true })
    vi.setSystemTime(3 * MIN)
    lista.pintar({ loadedAt: 3 * MIN, shown: false })
    vi.setSystemTime(10 * MIN)
    lista.pintar({ loadedAt: 10 * MIN, shown: false })
    expect(lista.version()).toBe(0)
    vi.setSystemTime(11 * MIN)
    lista.pintar({ loadedAt: 10 * MIN, shown: true })
    expect(lista.version()).toBe(0) // sin carga nueva (sin red), siguen las de antes
    vi.setSystemTime(11.1 * MIN)
    lista.pintar({ loadedAt: 11.1 * MIN, shown: true })
    expect(lista.version()).toBe(11.1 * MIN)
    act(() => lista.root.unmount())
  })

  it("con la página oculta no cambia, y al volver a verse se renueva con la carga que llega", async () => {
    const lista = await montar({ loadedAt: 0, shown: true })
    ver("hidden")
    vi.setSystemTime(7 * MIN)
    lista.pintar({ loadedAt: 7 * MIN, shown: true })
    expect(lista.version()).toBe(0)
    ver("visible")
    expect(lista.version()).toBe(0)
    vi.setSystemTime(7.1 * MIN)
    lista.pintar({ loadedAt: 7.1 * MIN, shown: true })
    expect(lista.version()).toBe(7.1 * MIN)
    act(() => lista.root.unmount())
  })

  it("renew la renueva con la siguiente carga, aunque no hayan pasado 5 min; si la carga no llega, no", async () => {
    const lista = await montar({ loadedAt: 0, shown: true })
    vi.setSystemTime(1 * MIN)
    lista.renew()
    lista.pintar({ loadedAt: 0, shown: true }) // la carga falló: sigue la lista de antes
    expect(lista.version()).toBe(0)
    // Ni al irse y volver a la lista, ni al ocultarse y verse la página, sin carga nueva.
    lista.pintar({ loadedAt: 0, shown: false })
    lista.pintar({ loadedAt: 0, shown: true })
    ver("hidden")
    ver("visible")
    expect(lista.version()).toBe(0)
    vi.setSystemTime(1.5 * MIN)
    lista.pintar({ loadedAt: 1.5 * MIN, shown: true })
    expect(lista.version()).toBe(1.5 * MIN)
    vi.setSystemTime(2 * MIN)
    lista.pintar({ loadedAt: 2 * MIN, shown: true }) // la siguiente automática ya no
    expect(lista.version()).toBe(1.5 * MIN)
    act(() => lista.root.unmount())
  })

  it("una lista que se monta con su carga ya hecha espera a la siguiente", async () => {
    vi.setSystemTime(6 * MIN)
    const lista = await montar({ loadedAt: 5.5 * MIN, shown: true })
    expect(lista.version()).toBe(0)
    vi.setSystemTime(6.1 * MIN)
    lista.pintar({ loadedAt: 6.1 * MIN, shown: true })
    expect(lista.version()).toBe(6.1 * MIN)
    act(() => lista.root.unmount())
  })

  it("la que renovó otra lista no se adopta al volver a verse, sino con una carga propia", async () => {
    const inicio = await montar({ loadedAt: 0, shown: true })
    inicio.pintar({ loadedAt: 0, shown: false }) // debajo de la otra
    const otra = await montar({ loadedAt: 0, shown: true })
    vi.setSystemTime(6 * MIN)
    otra.pintar({ loadedAt: 6 * MIN, shown: true })
    expect(otra.version()).toBe(6 * MIN)
    vi.setSystemTime(7 * MIN)
    inicio.pintar({ loadedAt: 0, shown: true }) // vuelve a verse, sin carga nueva (sin red)
    expect(inicio.version()).toBe(0)
    inicio.pintar({ loadedAt: 7 * MIN, shown: true })
    expect(inicio.version()).toBe(6 * MIN)
    act(() => otra.root.unmount())
    act(() => inicio.root.unmount())
  })

  it("es una para la página: una lista que se monta después sigue con ella", async () => {
    const primera = await montar({ loadedAt: 0, shown: true })
    vi.setSystemTime(6 * MIN)
    primera.pintar({ loadedAt: 6 * MIN, shown: true })
    act(() => primera.root.unmount())
    vi.setSystemTime(8 * MIN)
    const otra = await montar({ loadedAt: 8 * MIN, shown: true })
    expect(otra.version()).toBe(6 * MIN)
    act(() => otra.root.unmount())
  })
})
