import { useEffect, useRef, useState } from "react"

const NOTICE_MS = 4000

// El aviso de que un VOD sigue donde se dejó: unos segundos desde que empieza a sonar, una vez por reanudación. Sobre
// la pantalla de carga, con el vídeo aún parado y un solo botón, se leía como una pregunta que había que contestar
// (29 nov). Dura poco y se puede cerrar, porque tapa parte del vídeo. Devuelve si se ve y cómo quitarlo.
export const useResumedNotice = (
  resumedFrom: number | null,
  playing: boolean,
): readonly [boolean, () => void] => {
  const [shown, setShown] = useState(false)
  const announced = useRef<number | null>(null)
  useEffect(() => {
    if (resumedFrom === null) {
      announced.current = null
      setShown(false)
    } else if (playing && announced.current !== resumedFrom) {
      announced.current = resumedFrom
      setShown(true)
    }
  }, [resumedFrom, playing])
  useEffect(() => {
    if (!shown) return undefined
    const timer = setTimeout(() => setShown(false), NOTICE_MS)
    return () => clearTimeout(timer)
  }, [shown])
  return [shown, () => setShown(false)]
}
