// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest"
import { PIN_SAVE_FAILED, pinStore, readPins, setPinned, subscribePins } from "./pins"

afterEach(() => {
  localStorage.clear()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

it("el último fijado va primero y desfijar queda guardado aunque el reloj vaya por detrás", () => {
  const changed = vi.fn()
  vi.stubGlobal("api", { sync: { changed } })
  vi.spyOn(Date, "now").mockReturnValue(100)
  pinStore().write([{ login: "uno", pinned: true, updatedAt: 200 }])
  const notify = vi.fn()
  const stop = subscribePins(notify)
  setPinned("Dos", true)
  expect(readPins()).toEqual(["dos", "uno"])
  setPinned("dos", true)
  setPinned("no vale", true)
  setPinned("uno", false)
  expect(readPins()).toEqual(["dos"])
  expect(pinStore().read()).toEqual([
    { login: "uno", pinned: false, updatedAt: 202 },
    { login: "dos", pinned: true, updatedAt: 201 },
  ])
  expect(changed).toHaveBeenCalledTimes(2)
  expect(changed).toHaveBeenCalledWith(true)
  expect(notify).toHaveBeenCalledTimes(2)
  stop()
})

it("avisa de cambios en esta pestaña y en otras, con una lista estable mientras no cambien los fijados", () => {
  const notify = vi.fn()
  const stop = subscribePins(notify)
  const pin = { login: "uno", pinned: true, updatedAt: 100 }
  pinStore().write([pin])
  const first = readPins()
  expect(readPins()).toBe(first)
  pinStore().write([pin, { login: "otro", pinned: false, updatedAt: 50 }])
  expect(readPins()).toBe(first)
  const event = new StorageEvent("storage", { key: "canales-fijados" })
  localStorage.setItem("canales-fijados", "[]")
  window.dispatchEvent(event)
  expect(readPins()).toEqual([])
  stop()
  window.dispatchEvent(event)
  expect(notify).toHaveBeenCalledTimes(3)
})

it("una entrada dañada no inutiliza las demás ni sale en la sincronización", () => {
  const pin = { login: "uno", pinned: true, updatedAt: 100 }
  localStorage.setItem("canales-fijados", JSON.stringify([null, { login: "dos" }, pin]))
  expect(pinStore().read()).toEqual([pin])
  localStorage.setItem("canales-fijados", "{")
  expect(readPins()).toEqual([])
})

it("avisa si no puede guardar y no anuncia a los demás una baja que no se aplicó", () => {
  const changed = vi.fn()
  vi.stubGlobal("api", { sync: { changed } })
  pinStore().write([{ login: "uno", pinned: true, updatedAt: 1 }])
  const warn = vi.fn()
  window.addEventListener(PIN_SAVE_FAILED, warn, { once: true })
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new DOMException("Sin espacio", "QuotaExceededError")
  })
  setPinned("uno", false)
  expect(warn).toHaveBeenCalledOnce()
  expect(readPins()).toEqual(["uno"])
  expect(changed).not.toHaveBeenCalled()
})
