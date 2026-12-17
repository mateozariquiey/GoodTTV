// @vitest-environment jsdom

import { type HomeChannels, pinStore } from "@goodttv/interfaz"
import { act } from "react"
import { createRoot } from "react-dom/client"
import { expect, it, vi } from "vitest"
import { Inicio } from "./Inicio"

vi.mock("../api", () => ({ android: { motorConexiones: vi.fn() } }))

it("sin cuenta, Fijados distingue un fallo de cero directos y conserva el pliegue al volver a emitir", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      observe() {}
      disconnect() {}
    },
  )
  vi.stubGlobal("api", {
    catalog: { popular: async () => [{ userLogin: "canal", userName: "Canal" }] },
  })
  const page = document.createElement("div")
  const root = createRoot(page)
  const open = vi.fn()
  const channel = { login: "canal", displayName: "Canal", live: true }
  const render = (pinsStatus: HomeChannels["pinsStatus"], live = false) =>
    act(async () =>
      root.render(
        <Inicio
          account={undefined}
          following={[]}
          hidden={false}
          onOpen={open}
          onOrder={vi.fn()}
          onRefresh={vi.fn()}
          onRetry={vi.fn()}
          onRetryAccount={vi.fn()}
          order="espectadores"
          pinned={live ? [channel] : []}
          pinsStatus={pinsStatus}
          popular={[]}
          recents={[]}
          resource={{
            kind: "ready",
            updatedAt: 1,
            value: { following: [], popular: [], recentLive: new Map(), recents: [] },
          }}
          signedIn={false}
          sketch={undefined}
          synced={0}
          unreachable={undefined}
        />,
      ),
    )
  const button = () => page.querySelector<HTMLButtonElement>(".fijados button")
  try {
    await render("ready")
    expect(button()).toBeNull()
    await act(async () => {
      pinStore().write([{ login: "canal", pinned: true, updatedAt: 1 }])
    })
    await render("loading")
    expect(button()?.textContent).toContain("Cargando")
    await render("error")
    expect(button()?.textContent).toContain("No se pudo cargar")
    await render("ready")
    expect(button()?.disabled).toBe(true)
    expect(button()?.textContent).toContain("0 en directo")
    await render("ready", true)
    expect(page.querySelectorAll(".directo")).toHaveLength(1)
    act(() => page.querySelector<HTMLAnchorElement>(".fijados a")?.click())
    expect(open).toHaveBeenCalledWith(channel)
    act(() => button()?.click())
    expect(page.querySelector(".directo")).toBeNull()
    await render("ready")
    await render("ready", true)
    expect(button()?.getAttribute("aria-expanded")).toBe("false")
    expect(button()?.querySelector(".avatar")).not.toBeNull()
    act(() => button()?.click())
    expect(page.querySelector(".fijados a")).not.toBeNull()
  } finally {
    act(() => root.unmount())
    localStorage.clear()
    vi.unstubAllGlobals()
  }
})
