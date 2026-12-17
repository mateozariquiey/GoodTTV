// @vitest-environment jsdom

import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Refrescar } from "./Refrescar"

it("solo intercepta movimientos al principio de la lista y exige un gesto nuevo al volver arriba", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.useFakeTimers()
  const pantalla = document.createElement("div")
  const root = createRoot(pantalla)
  const escuchar = vi.spyOn(pantalla, "addEventListener")
  const quitar = vi.spyOn(pantalla, "removeEventListener")
  const refrescar = vi.fn(async () => {})
  const desplazar = (y: number) => {
    pantalla.scrollTop = y
    pantalla.dispatchEvent(new Event("scroll"))
  }
  const dedo = (tipo: string, y: number) => {
    const evento = new Event(tipo, { cancelable: true })
    Object.assign(evento, { touches: [{ clientX: 16, clientY: y }] })
    act(() => {
      pantalla.dispatchEvent(evento)
    })
    return evento.defaultPrevented
  }
  try {
    act(() => root.render(<Refrescar alRefrescar={refrescar} />))
    const mover = escuchar.mock.calls.find(([nombre]) => nombre === "touchmove")?.[1]
    expect(mover).toBeDefined()
    desplazar(100)
    expect(quitar).toHaveBeenCalledWith("touchmove", mover)
    dedo("touchstart", 0)
    desplazar(0)
    expect(dedo("touchmove", 300)).toBe(false)
    dedo("touchend", 300)
    expect(refrescar).not.toHaveBeenCalled()
    dedo("touchstart", 0)
    expect(dedo("touchmove", 300)).toBe(true)
    dedo("touchend", 300)
    expect(refrescar).toHaveBeenCalledOnce()
  } finally {
    act(() => root.unmount())
    vi.useRealTimers()
    vi.unstubAllGlobals()
  }
})
