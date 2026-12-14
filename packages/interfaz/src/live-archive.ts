import type { LiveArchive } from "@goodttv/contratos"
import { useEffect, useState } from "react"
import type { PlayerPhase } from "./player/useHlsPlayer"
import { prefetchVod, renewVod, VOD_WARM_MS } from "./vod-cache"

// Retroceder el directo (DVR-1; la extensión y Android): la emisión en curso y el VOD que la graba. Con él, la barra del
// canal va desde que empezó la emisión, y retroceder más de lo que cabe en la lista del empalme lleva a ese VOD en el
// momento elegido. Sin VOD público, no se ofrece.

export type LiveRewind = {
  readonly archive: LiveArchive | null
  readonly now: number // la hora (ms), al segundo mientras hay VOD: la barra avanza con ella
}

// Ocultar la página detiene las precargas. Conservamos la grabación del canal para
// reanudar una pausa larga al volver, incluso mientras se comprueba de nuevo la emisión.
export const useLiveArchive = (
  login: string,
  phase: PlayerPhase,
  visible: boolean,
  prepare?: (url: string) => void,
): LiveRewind => {
  const [known, setKnown] = useState<{ login: string; value: LiveArchive | null }>()
  const onAir = phase === "ready"
  const offline = phase === "offline"
  const archive = onAir && known?.login === login ? known.value : null
  useEffect(() => {
    // Al volver del audio en pausa, Media3 vuelve a cargar el vídeo. Conservar la grabación
    // mientras se comprueba si seguimos en el mismo directo.
    setKnown((before) => (!offline && before?.login === login ? before : undefined))
    const vods = window.api.vods
    if (!onAir || !visible || vods === undefined) return undefined
    let active = true
    let retry: ReturnType<typeof setTimeout> | undefined
    const check = async (): Promise<void> => {
      try {
        const value = await vods.archive(login)
        if (active) setKnown({ login, value })
      } catch {
        if (!active) return
        // Al reconectar puede haber empezado otra emisión. Dar tiempo a que vuelva la red,
        // pero si tampoco se puede confirmar a la segunda, retirar la barra anterior.
        if (retry === undefined) retry = setTimeout(check, 3000)
        else setKnown(undefined)
      }
    }
    void check()
    return () => {
      active = false
      clearTimeout(retry)
    }
  }, [login, offline, onAir, visible])
  const [now, setNow] = useState(Date.now())
  const id = archive?.archiveId
  useEffect(() => {
    if (id == null || !visible) return undefined
    setNow(Date.now())
    let active = true
    const ready = (url: string) => {
      if (active && !document.hidden) prepare?.(url)
    }
    prefetchVod(id, ready)
    const warm = setInterval(() => renewVod(id, ready), VOD_WARM_MS)
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => {
      active = false
      clearInterval(warm)
      clearInterval(timer)
    }
  }, [id, prepare, visible])
  return { archive, now }
}

// Un momento de la emisión (ms, en hora real) en el VOD que la graba: su id y el segundo, contando desde que empezó a
// grabarse (o, si no se sabe, desde que empezó la emisión). null sin VOD.
export const archiveMoment = (
  archive: LiveArchive | null,
  wallMs: number,
): { readonly at: number; readonly id: string } | null => {
  const id = archive?.archiveId
  if (id == null) return null
  const origin = Date.parse(archive?.recordedAt ?? archive?.startedAt ?? "")
  if (!Number.isFinite(origin)) return null
  return { at: Math.max(0, (wallMs - origin) / 1000), id }
}

// La barra del directo: desde que empezó la emisión hasta ahora (s), y lo que se ve, la latencia antes de ahora. start:
// cuándo empezó (ms). null sin VOD, o si no se está viendo el directo.
export type LiveBar = {
  readonly duration: number
  readonly position: number
  readonly start: number
}

export const liveBar = (
  { archive, now }: LiveRewind,
  latency: number | null,
  onAir: boolean,
): LiveBar | null => {
  const start = Date.parse(archive?.startedAt ?? "")
  if (archive?.archiveId == null || !Number.isFinite(start) || !onAir) return null
  const duration = Math.max(0, (now - start) / 1000)
  return { duration, position: Math.max(0, duration - (latency ?? 0)), start }
}
