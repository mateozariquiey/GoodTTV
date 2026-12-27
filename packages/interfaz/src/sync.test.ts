// @vitest-environment jsdom

import { act, createElement } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { useSyncSettled } from "./sync"

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true })

const mount = () => {
  const pending: (() => void)[] = []
  const settled = vi.fn(() => new Promise<void>((done) => pending.push(done)))
  vi.stubGlobal("api", { sync: { settled } })
  const container = document.createElement("div")
  const root = createRoot(container)
  const Probe = ({ id }: { id: string | null }) => (useSyncSettled(id) ? "listo" : "esperando")
  const show = (id: string | null) => {
    act(() => root.render(createElement(Probe, { id })))
    return container.textContent
  }
  return { container, pending, root, settled, show }
}

it("un destino explícito empieza ya y una respuesta anterior no desbloquea otro vídeo a medias", async () => {
  const { container, pending, root, settled, show } = mount()
  try {
    expect(show("1")).toBe("esperando")
    expect(show(null)).toBe("listo")
    expect(settled).toHaveBeenCalledOnce()
    expect(show("2")).toBe("esperando")
    await act(async () => pending[0]?.())
    expect(container.textContent).toBe("esperando")
    await act(async () => pending[1]?.())
    expect(container.textContent).toBe("listo")
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it("cada apertura espera su ronda aunque se vuelva al último vídeo listo", async () => {
  const { container, pending, root, settled, show } = mount()
  try {
    expect(show("1")).toBe("esperando")
    await act(async () => pending[0]?.())
    expect(container.textContent).toBe("listo")
    expect(show("2")).toBe("esperando")
    expect(show("1")).toBe("esperando")
    await act(async () => pending[1]?.())
    expect(container.textContent).toBe("esperando")
    await act(async () => pending[2]?.())
    expect(container.textContent).toBe("listo")
    expect(show("1")).toBe("listo")
    expect(settled).toHaveBeenCalledTimes(3)
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})

it("sin sincronización se puede abrir cualquier vídeo enseguida", () => {
  const { root, show } = mount()
  vi.stubGlobal("api", {})
  try {
    expect(show("1")).toBe("listo")
    expect(show("2")).toBe("listo")
    expect(show("1")).toBe("listo")
  } finally {
    act(() => root.unmount())
    vi.unstubAllGlobals()
  }
})
