import { useCallback, useEffect, useRef, useState } from "react"
import { usePageVisible } from "./page-visible"

// La versión de las miniaturas de los directos (previewAt). Su dirección es siempre la misma, así que mientras su <img>
// sigue montado el navegador no la vuelve a pedir aunque llegue una lista nueva: en Android, Inicio no se desmonta, y
// sus miniaturas eran las de cuando se abrió la app. Twitch las renueva cada 5 min (max-age=300 en su CDN). La versión
// solo cambia con una carga nueva de la lista que llega con la lista a la vista (la pantalla y la página):
// - si la versión tiene 5 min o más. Las pantallas piden su lista al volver a verse, así que entonces se ponen al día;
// - o si se pidió con renew (tirar para refrescar, en Android), tenga los años que tenga.
// Sin carga nueva no cambia, tampoco al volver a verse: si la carga falla (sin red), la miniatura nueva tampoco
// llegaría, y la de antes se quedaría en blanco. Ni con la lista debajo de otra pantalla: en Android, Inicio y el
// directorio siguen montados debajo de un canal, y sus miniaturas se volverían a bajar con datos móviles mientras se ve
// el directo.
// Es una para toda la página: una pantalla que vuelve a montarse (Inicio en la extensión, al volver de un canal) sigue
// con la de antes, y un canal que sale en dos listas se baja una vez. Empieza al cargar la página: tras F5, o al abrir
// la app de nuevo, las miniaturas se piden otra vez.
const PREVIEW_RENEW_MS = 5 * 60_000

let latest = Date.now()

// shown: la lista está a la vista (en Android, su pantalla no está debajo de otra). loadedAt: cuándo llegó la lista
// cuyas miniaturas se pintan (updatedAt de su Resource; sin cuenta, el de los populares de invitado).
export const usePreviewVersion = (shown: boolean, loadedAt: number | undefined) => {
  const visible = usePageVisible()
  const [version, setVersion] = useState(latest)
  const seen = useRef(loadedAt)
  const forced = useRef(false)
  useEffect(() => {
    const loaded = loadedAt !== undefined && loadedAt !== seen.current
    seen.current = loadedAt
    if (!loaded || !shown || !visible) return
    if (forced.current || Date.now() - latest >= PREVIEW_RENEW_MS) {
      latest = Date.now()
      forced.current = false
    }
    // También la que renovó otra pantalla: se adopta con una carga propia, no al volver a verse.
    setVersion(latest)
  }, [shown, visible, loadedAt])
  const renew = useCallback(() => {
    forced.current = true
  }, [])
  return { renew, version }
}
