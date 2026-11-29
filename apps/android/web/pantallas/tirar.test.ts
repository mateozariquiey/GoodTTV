import { describe, expect, it } from "vitest"
import { ARRANQUE_PX, bajada, decidir, MAXIMO_PX, refresca, UMBRAL_PX } from "./tirar"

describe("decidir", () => {
  it("con la lista arriba, tirar hacia abajo en vertical es tirar", () => {
    expect(decidir(0, 20, true)).toBe("tirar")
    expect(decidir(9, 20, true)).toBe("tirar")
    expect(decidir(-9, 20, true)).toBe("tirar")
  })

  it("un movimiento corto aún no decide: un toque se queda en «pendiente»", () => {
    expect(decidir(0, 0, true)).toBe("pendiente")
    expect(decidir(1, ARRANQUE_PX - 1, true)).toBe("pendiente")
  })

  it("con la lista desplazada al posar el dedo, nunca tira", () => {
    expect(decidir(0, 40, false)).toBe("nada")
    expect(decidir(0, 2, false)).toBe("nada")
  })

  it("hacia arriba, de lado o en diagonal es del navegador", () => {
    expect(decidir(0, -20, true)).toBe("nada") // desplazar la lista
    expect(decidir(30, 4, true)).toBe("nada") // la fila de «Seguir viendo»
    expect(decidir(-30, 10, true)).toBe("nada")
    expect(decidir(15, 20, true)).toBe("nada") // diagonal: no es claramente vertical
    expect(decidir(3, 2, true)).toBe("nada") // empieza más de lado que hacia abajo
  })
})

describe("bajada y refresca", () => {
  it("el indicador baja la mitad que el dedo, desde que se decide, y con un tope", () => {
    expect(bajada(ARRANQUE_PX)).toBe(0)
    expect(bajada(ARRANQUE_PX + 40)).toBe(20)
    expect(bajada(2000)).toBe(MAXIMO_PX)
    expect(bajada(-50)).toBe(0)
  })

  it("refresca al soltar con el indicador en el umbral o más abajo", () => {
    expect(refresca(UMBRAL_PX - 1)).toBe(false)
    expect(refresca(UMBRAL_PX)).toBe(true)
    expect(refresca(bajada(ARRANQUE_PX + 2 * UMBRAL_PX))).toBe(true)
    expect(refresca(bajada(ARRANQUE_PX + 2 * UMBRAL_PX - 2))).toBe(false)
  })
})
