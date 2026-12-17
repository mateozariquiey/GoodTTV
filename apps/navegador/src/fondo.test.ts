import { afterEach, expect, it, vi } from "vitest"

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  vi.resetModules()
  vi.useRealTimers()
})

const background = async () => {
  vi.useFakeTimers({ toFake: ["Date"] })
  const click = vi.fn()
  const create = vi.fn()
  const update = vi.fn()
  const focus = vi.fn()
  const ignored = { addListener: vi.fn() }
  vi.stubGlobal("chrome", {
    action: { onClicked: { addListener: click } },
    contextMenus: { onClicked: ignored },
    runtime: {
      getURL: (path: string) => path,
      onInstalled: ignored,
      onStartup: ignored,
      sendMessage: vi.fn().mockResolvedValue(undefined),
    },
    storage: { onChanged: ignored },
    tabs: { create, update },
    windows: { update: focus },
  })
  await import("./fondo")
  const open = click.mock.calls[0]?.[0] as () => void
  return { open, create, update, focus }
}

it("permite el siguiente intento aunque al arrancar no hubiera ventana", async () => {
  const { open, create } = await background()
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  create
    .mockRejectedValueOnce(new Error("No current window"))
    .mockResolvedValue({ id: 1, windowId: 3 })
  open()
  await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce())
  open()
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
})

it("reabre Inicio si se cerró enseguida y no lo duplica si sigue abierto", async () => {
  const { open, create, update, focus } = await background()
  create.mockResolvedValueOnce({ id: 1, windowId: 3 }).mockResolvedValueOnce({
    id: 2,
    windowId: 3,
  })
  update.mockRejectedValueOnce(new Error("No tab with id: 1")).mockResolvedValue({
    id: 2,
    windowId: 4,
  })
  open()
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1))
  open()
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(2))
  open()
  await vi.waitFor(() => expect(focus).toHaveBeenCalledWith(4, { focused: true }))
  expect(update).toHaveBeenLastCalledWith(2, { active: true })
  expect(create).toHaveBeenCalledTimes(2)
})
