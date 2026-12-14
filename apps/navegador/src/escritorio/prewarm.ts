import type { LatencyMode } from "@goodttv/contratos"
import { prefetchVod, prefetchVodMaster, prewarmStream } from "@goodttv/interfaz"
import { useEffect } from "react"
import { parseRoute } from "./routes"

export const PREWARM_MS = 85 // con el ratón parado este tiempo sobre un canal o una grabación

export const warmVod = (id: string): void => {
  prefetchVod(id)
  prefetchVodMaster(id)
}

// Cada movimiento vuelve a empezar la espera, para no abrir un canal o pedir tres recursos por cada vídeo
// que se cruza. Con el ratón encima tampoco se precalientan los canales que se sabe que no emiten, como en la TV.
export const usePointerPrewarm = (
  watching: string | undefined,
  offline: ReadonlySet<string>,
  mode: LatencyMode,
): void => {
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const cancel = () => clearTimeout(timer)
    const prepare = (link: HTMLElement, press: boolean): void => {
      if (!link.isConnected) return
      const id = link.dataset["vodId"]
      if (id) {
        warmVod(id)
        return
      }
      const route = parseRoute(link.getAttribute("href") ?? "")
      const login = link.dataset["liveLogin"] ?? (route.view === "channel" ? route.login : null)
      if (!login || login === watching || (!press && offline.has(login))) return
      prewarmStream(login, mode, press ? "press" : undefined)
    }
    const onPointer = (event: PointerEvent): void => {
      cancel()
      if (!(event.target instanceof Element)) return
      const link = event.target.closest<HTMLElement>(
        'button[data-live-login], a[href^="#/canal/"], a[data-vod-id]',
      )
      if (!link) return
      if (event.type === "pointerdown") {
        if (event.button === 0) prepare(link, true)
      } else if (event.pointerType !== "touch" && !event.buttons) {
        timer = setTimeout(() => prepare(link, false), PREWARM_MS)
      }
    }
    document.addEventListener("pointermove", onPointer)
    document.addEventListener("pointerdown", onPointer)
    document.addEventListener("pointerout", cancel)
    document.addEventListener("wheel", cancel, { passive: true })
    return () => {
      cancel()
      document.removeEventListener("pointermove", onPointer)
      document.removeEventListener("pointerdown", onPointer)
      document.removeEventListener("pointerout", cancel)
      document.removeEventListener("wheel", cancel)
    }
  }, [mode, offline, watching])
}
