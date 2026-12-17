import { t } from "@goodttv/interfaz"
import { useEffect, useRef, useState } from "react"
import { bajada, decidir, type Gesto, MINIMO_MS, refresca, UMBRAL_PX } from "./tirar"

// Tirar hacia abajo para refrescar, como en la app de Twitch: con la pantalla arriba del todo, arrastrar el dedo hacia
// abajo saca de debajo de la barra el círculo de Android, con un arco que crece y gira con el dedo. Al soltar pasado el
// umbral, alRefrescar, y el círculo gira donde está hasta que termina (y como mínimo MINIMO_MS); antes del umbral, se
// recoge sin hacer nada. Cuándo es este gesto y cuándo es del navegador (desplazar, deslizar de lado), en tirar.ts.
// Va justo después de la barra de una pantalla (.pantalla, que se desplaza ella sola) y escucha los toques de esa
// pantalla. Los movimientos de este gesto se cancelan, así que el navegador no desplaza mientras se tira, y la WebView
// tampoco pinta su efecto de sobredesplazamiento (con overscroll-behavior: contain no lo pinta en las pantallas).
// Solo el círculo se vuelve a pintar con cada movimiento, no la pantalla.

const espera = (ms: number) => new Promise((done) => setTimeout(done, ms))

export const Refrescar = ({ alRefrescar }: { readonly alRefrescar: () => Promise<unknown> }) => {
  const marca = useRef<HTMLDivElement>(null)
  const refrescar = useRef(alRefrescar)
  refrescar.current = alRefrescar
  const [bajado, setBajado] = useState(0)
  const [tirando, setTirando] = useState(false) // lo lleva el dedo: sin transición
  const [cargando, setCargando] = useState(false)
  useEffect(() => {
    const pantalla = marca.current?.parentElement
    if (pantalla == null) return undefined
    let gesto: { x: number; y: number; arriba: boolean; fase: Gesto; bajado: number } | null = null
    let ocupado = false // refrescando: no empieza otro
    let montado = true
    const recoger = (): void => {
      gesto = null
      setTirando(false)
      setBajado(0)
    }
    const empezar = (event: TouchEvent): void => {
      const toque = event.touches[0]
      // Un segundo dedo deshace lo que se estaba tirando.
      if (gesto?.fase === "tirar") recoger()
      gesto =
        event.touches.length !== 1 || ocupado || toque === undefined
          ? null
          : {
              arriba: pantalla.scrollTop <= 0,
              bajado: 0,
              fase: "pendiente",
              x: toque.clientX,
              y: toque.clientY,
            }
    }
    const mover = (event: TouchEvent): void => {
      const toque = event.touches[0]
      if (gesto === null || gesto.fase === "nada" || toque === undefined) return
      const dy = toque.clientY - gesto.y
      if (gesto.fase === "pendiente")
        gesto.fase = decidir(toque.clientX - gesto.x, dy, gesto.arriba && pantalla.scrollTop <= 0)
      if (gesto.fase === "nada") return
      if (event.cancelable) event.preventDefault()
      if (gesto.fase === "tirar") {
        gesto.bajado = bajada(dy)
        setTirando(true)
        setBajado(gesto.bajado)
      }
    }
    const soltar = (event: TouchEvent): void => {
      if (gesto?.fase !== "tirar") {
        gesto = null
        return
      }
      if (event.type !== "touchend" || !refresca(gesto.bajado)) {
        recoger()
        return
      }
      gesto = null
      ocupado = true
      setTirando(false)
      setCargando(true)
      setBajado(UMBRAL_PX)
      void Promise.all([refrescar.current().catch(() => undefined), espera(MINIMO_MS)]).then(() => {
        ocupado = false
        if (!montado) return
        setCargando(false)
        setBajado(0)
      })
    }
    // Un touchmove que puede cancelar el gesto obliga a la WebView a esperar
    // a JavaScript para desplazar. Solo hace falta arriba del todo.
    let escucha = false
    const alDesplazar = (): void => {
      const arriba = pantalla.scrollTop <= 0
      if (arriba === escucha) return
      escucha = arriba
      if (arriba) pantalla.addEventListener("touchmove", mover, { passive: false })
      else pantalla.removeEventListener("touchmove", mover)
    }
    alDesplazar()
    pantalla.addEventListener("scroll", alDesplazar, { passive: true })
    pantalla.addEventListener("touchstart", empezar, { passive: true })
    pantalla.addEventListener("touchend", soltar, { passive: true })
    pantalla.addEventListener("touchcancel", soltar, { passive: true })
    return () => {
      montado = false
      pantalla.removeEventListener("scroll", alDesplazar)
      pantalla.removeEventListener("touchstart", empezar)
      pantalla.removeEventListener("touchmove", mover)
      pantalla.removeEventListener("touchend", soltar)
      pantalla.removeEventListener("touchcancel", soltar)
    }
  }, [])
  // Hasta el umbral, el arco crece y gira y el círculo se aclara, como en Android; pasado, ya no cambia.
  const avance = Math.min(1, bajado / UMBRAL_PX)
  return (
    <div className="refresco" ref={marca}>
      <span
        aria-hidden="true"
        className={`refresco__circulo${tirando ? "" : " refresco__circulo--suelto"}${cargando ? " refresco__circulo--cargando" : ""}`}
        style={{
          opacity: cargando ? 1 : 0.4 + 0.6 * avance,
          transform: `translateY(${bajado}px)`,
        }}
      >
        <svg
          aria-hidden="true"
          style={{ transform: `rotate(${cargando ? 0 : Math.round(avance * 270)}deg)` }}
          viewBox="0 0 24 24"
        >
          <circle
            cx="12"
            cy="12"
            pathLength="100"
            r="8.5"
            strokeDasharray={`${cargando ? 75 : 10 + 65 * avance} 100`}
          />
        </svg>
      </span>
      <span className="oculto" role="status">
        {cargando ? t("Actualizando…") : ""}
      </span>
    </div>
  )
}
