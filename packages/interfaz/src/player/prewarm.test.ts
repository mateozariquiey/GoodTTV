import { afterEach, describe, expect, it, vi } from "vitest"
import { initialAbrHint, prefetchStreamTokens, rememberBandwidth } from "./prewarm"

const connection = (values: object) => vi.stubGlobal("navigator", { connection: values })
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe("calidad del primer fragmento del directo", () => {
  it("una descarga rápida reciente permite cambiar de canal ya a 1080p", () => {
    const clock = vi.spyOn(performance, "now").mockReturnValue(0)
    connection({ downlink: 1.5, effectiveType: "4g", rtt: 100 })
    rememberBandwidth(40_000_000)
    expect(initialAbrHint().q0).toBe("1920x1080@60")
    expect(initialAbrHint(720).q0).toBe("640x360@30")
    clock.mockReturnValue(90_000)
    expect(initialAbrHint().q0).toBe("640x360@30")
  })

  it("sin datos de la conexión una descarga anterior no garantiza 1080p", () => {
    vi.stubGlobal("navigator", {})
    rememberBandwidth(45_000_000)
    expect(initialAbrHint().q0).toBe("852x480@30")
  })

  it("las celdas pequeñas abren la variante que luego permite su tamaño", () => {
    connection({ downlink: 8, effectiveType: "4g", rtt: 50 })
    expect(initialAbrHint(236).q0).toBe("284x160@30")
    expect(initialAbrHint(476).q0).toBe("640x360@30")
    expect(initialAbrHint(716).q0).toBe("852x480@30")
    expect(initialAbrHint(0).q0).toBe("852x480@30")
  })

  it("descarta la estimación al cambiar de enlace, incluso si ambos dicen ser 4G", () => {
    const network = { downlink: 1.5, effectiveType: "4g", rtt: 100 }
    connection(network)
    rememberBandwidth(45_000_000)
    Object.assign(network, { downlink: 3.55, rtt: 50 })
    expect(initialAbrHint().q0).toBe("852x480@30")
  })

  it("por debajo de 1 Mb/s deja margen para las listas y el chat desde la primera petición", () => {
    connection({ downlink: 0.85, effectiveType: "4g", rtt: 250 })
    expect(initialAbrHint()).toEqual({ bps: 552_500, q0: "284x160@30" })
    expect(initialAbrHint(720).q0).toBe("284x160@30")
    connection({ downlink: 1.15, effectiveType: "4g", rtt: 200 })
    expect(initialAbrHint()).toEqual({ bps: 850_000, q0: "640x360@30" })
  })

  it("no fuerza 160p por una estimación baja sin confirmar o sin dato de velocidad", () => {
    connection({ downlink: 0.9, effectiveType: "4g", rtt: 50 })
    expect(initialAbrHint().q0).toBe("640x360@30")
    connection({ downlink: 0, effectiveType: "3g", rtt: 300 })
    expect(initialAbrHint().q0).toBe("640x360@30")
  })

  it("respeta el ahorro de datos, el cambio de red y una nueva medición lenta", () => {
    rememberBandwidth(40_000_000)
    connection({ saveData: true })
    expect(initialAbrHint().q0).toBe("640x360@30")
    connection({ downlink: 1.8, effectiveType: "4g", rtt: 185 })
    expect(initialAbrHint().q0).toBe("640x360@30")
    connection({ effectiveType: "3g" })
    expect(initialAbrHint().q0).toBe("640x360@30")
    connection({ effectiveType: "4g", rtt: 50 })
    rememberBandwidth(1_500_000)
    expect(initialAbrHint().q0).toBe("640x360@30")
    rememberBandwidth(8_000_000)
    expect(initialAbrHint().q0).toBe("852x480@30")
  })
})

it("solo prepara listas en una red sin restricciones y cuando se piden", () => {
  const request = vi.fn(async () => new Response())
  vi.stubGlobal("fetch", request)
  connection({ effectiveType: "4g" })
  prefetchStreamTokens(["uno"])
  prefetchStreamTokens(["dos"], true)
  for (const info of [{ saveData: true }, { type: "cellular" }, { effectiveType: "3g" }]) {
    connection(info)
    prefetchStreamTokens(["tres"], true)
  }
  expect(request.mock.calls.map((args: unknown[]) => args[0])).toEqual([
    "/stream/precargar-tokens?canales=uno",
    "/stream/precargar-tokens?canales=dos&listas=1",
    ...Array(3).fill("/stream/precargar-tokens?canales=tres"),
  ])
})
