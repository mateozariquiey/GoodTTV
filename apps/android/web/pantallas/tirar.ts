// Tirar hacia abajo para refrescar, como en la app de Twitch (el indicador estándar de Android, SwipeRefreshLayout): las
// cuentas, sin el DOM, para probarlas (tirar.test.ts). El componente que las usa es Refrescar.tsx.

// Lo que se mueve el dedo antes de decidir qué gesto es. Un toque se queda por debajo, y Chrome no empieza a desplazar
// hasta pasar su propio umbral (~8 px).
export const ARRANQUE_PX = 8
// El indicador baja la mitad que el dedo, como en Android.
const RESISTENCIA = 0.5
// Lo que tiene que bajar el indicador para refrescar al soltar (136 px de dedo, con los 8 de arranque), y donde se queda girando mientras carga.
export const UMBRAL_PX = 64
// Hasta aquí baja, por mucho que se tire.
export const MAXIMO_PX = 112
// Girando como mínimo, para que se vea que ha refrescado aunque la carga llegue enseguida.
export const MINIMO_MS = 600

export type Gesto = "pendiente" | "tirar" | "nada"

// Qué es el gesto, con lo que se ha movido el dedo desde que se posó (dx, dy; hacia abajo, dy positivo). arriba: la
// lista estaba arriba del todo al posar el dedo y lo sigue estando, así que al llegar arriba deslizando no se tira. Solo
// tira hacia abajo y claramente en vertical (a menos de ~27° de la vertical); lo demás es del navegador: desplazar la
// lista, o deslizar de lado una fila como «Seguir viendo».
export const decidir = (dx: number, dy: number, arriba: boolean): Gesto => {
  if (!arriba || dy < 0 || Math.abs(dx) > dy) return "nada"
  if (dy < ARRANQUE_PX) return "pendiente"
  return dy >= 2 * Math.abs(dx) ? "tirar" : "nada"
}

// Lo que baja el indicador con el dedo a dy del punto donde se posó.
export const bajada = (dy: number): number =>
  Math.min(MAXIMO_PX, Math.max(0, dy - ARRANQUE_PX) * RESISTENCIA)

// Al soltar con el indicador ahí, refresca.
export const refresca = (bajado: number): boolean => bajado >= UMBRAL_PX
