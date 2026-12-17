import { type RefObject, useEffect, useLayoutEffect, useRef } from "react"

const ALWAYS: RefObject<boolean> = { current: true }

// El chat baja al final con cada mensaje nuevo y también si cambia la altura sin mensajes nuevos: la de la lista (otro
// tamaño de letra, modo teatro, pantalla completa) o la de un mensaje (un emote sin tamaño conocido crece al cargar).
// Con «stick», solo si se estaba abajo: en el escritorio, quien sube a leer se queda donde está. En la TV no se puede
// subir, así que siempre baja.
export const useChatAtBottom = (
  list: RefObject<HTMLElement | null>,
  messages: unknown,
  stick: RefObject<boolean> = ALWAYS,
): void => {
  const touching = useRef(false)
  // Solo con mensajes nuevos: leer scrollHeight obliga a recalcular la disposición.
  // biome-ignore lint/correctness/useExhaustiveDependencies: se baja al final cuando cambian los mensajes.
  useLayoutEffect(() => {
    const element = list.current
    if (element !== null && stick.current && !touching.current)
      element.scrollTop = element.scrollHeight
  }, [messages])
  // Los cambios de altura, una vez por fotograma como mucho, aunque carguen varios emotes a la vez.
  useEffect(() => {
    const element = list.current
    if (element === null) return undefined
    let frame = 0
    const held = new Set<EventTarget>()
    const toEnd = (): void => {
      if (frame !== 0) return
      frame = requestAnimationFrame(() => {
        frame = 0
        touching.current = held.size > 0
        if (stick.current && !touching.current) element.scrollTop = element.scrollHeight
      })
    }
    // Un lote puede llegar entre poner el dedo y el primer scroll. Dejar que el
    // navegador avise del desplazamiento antes de decidir si hay que seguir bajando.
    // Al deslizar, pointercancel llega mucho antes de levantar el dedo.
    // El historial puede recortarse bajo el dedo. El final llega al elemento
    // original incluso si ya no está en la lista y el evento no sube por ella.
    const release = (event: Event) => {
      if (!event.target || (event as TouchEvent).targetTouches.length > 0) return
      forget(event.target)
      toEnd()
    }
    const forget = (target: EventTarget) => {
      target.removeEventListener("touchend", release)
      target.removeEventListener("touchcancel", release)
      held.delete(target)
    }
    const hold = ({ target }: TouchEvent) => {
      if (!target) return
      touching.current = true
      held.add(target)
      target.addEventListener("touchend", release, { passive: true })
      target.addEventListener("touchcancel", release, { passive: true })
    }
    if (stick !== ALWAYS) element.addEventListener("touchstart", hold, { passive: true })
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(toEnd)
    observer?.observe(element)
    element.addEventListener("load", toEnd, true) // «load» no sube: se escucha en la captura
    return () => {
      cancelAnimationFrame(frame)
      touching.current = false
      observer?.disconnect()
      element.removeEventListener("touchstart", hold)
      for (const target of held) forget(target)
      element.removeEventListener("load", toEnd, true)
    }
  }, [list, stick])
}
