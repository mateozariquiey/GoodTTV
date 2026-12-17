import type { LatencyMode } from "@goodttv/contratos"
import { useEffect } from "react"
import { usePageVisible } from "../page-visible"
import { usePlatform } from "../platform"
import { chosenLiveQuality } from "./live-quality"

type NetworkInformationLike = {
  readonly downlink?: number
  readonly effectiveType?: string
  readonly rtt?: number
  readonly saveData?: boolean
  readonly type?: string
}

export const networkInfo = () =>
  (navigator as Navigator & { readonly connection?: NetworkInformationLike }).connection

// Con un perfil nuevo Chrome puede indicar 1,5 Mb/s y 100 ms incluso por Ethernet.
// En 4G solo confiar en una cifra baja si también hay mucha latencia.
export const constrainedConnection = (): boolean => {
  const info = networkInfo()
  return (
    info?.saveData === true ||
    ["slow-2g", "2g", "3g"].includes(info?.effectiveType ?? "") ||
    ((info?.downlink ?? Infinity) <= 2.5 && (info?.rtt ?? 0) >= 150)
  )
}

// Solo sirve la última medición reciente en esta página y con la misma red. Guardar los valores,
// porque el navegador actualiza el propio objeto navigator.connection cuando se cambia de enlace.
let last: {
  bps: number
  at: number
  downlink: number | undefined
  rtt: number | undefined
} | null = null

export const rememberBandwidth = (bps: number): void => {
  if (!Number.isFinite(bps) || bps < 100_000) return
  const conn = networkInfo()
  last = { at: performance.now(), bps, downlink: conn?.downlink, rtt: conn?.rtt }
}

export const initialAbrHint = (
  cellPixels?: number,
): { readonly bps: number; readonly q0: string } => {
  const conn = networkInfo()
  const downlink = typeof conn?.downlink === "number" && conn.downlink > 0 ? conn.downlink : null
  const eff = conn?.effectiveType
  const saved =
    last !== null &&
    performance.now() - last.at < 90_000 &&
    last.downlink === conn?.downlink &&
    last.rtt === conn?.rtt
      ? last.bps
      : null
  // Chrome puede indicar 1,5 Mb/s incluso por Ethernet. Solo fiarse más de la medición del
  // reproductor si es reciente, sin ahorro de datos, latencia alta ni varias celdas que compitan.
  if (
    cellPixels === undefined &&
    downlink !== null &&
    saved !== null &&
    saved >= 20_000_000 &&
    !conn?.saveData &&
    (eff === undefined || eff === "4g") &&
    (conn?.rtt ?? 0) < 150
  )
    return { bps: 16_000_000, q0: "1920x1080@60" }
  // El mismo lado mayor que usa hls.js para limitar cada celda. Pedir de entrada
  // una variante mayor hace que la descarte antes de ver el primer fotograma.
  const small = cellPixels !== undefined && cellPixels > 0
  const tiny = small && cellPixels <= 284
  if (
    conn?.saveData === true ||
    eff === "slow-2g" ||
    eff === "2g" ||
    eff === "3g" ||
    (downlink !== null && downlink <= 2.5) ||
    (saved !== null && saved < 2_200_000)
  ) {
    // A 0,85 Mb/s el primer fragmento de 360p compite con las listas y el chat. La bajada
    // automática suele llegar tras una parada. A 1,15 Mb/s ya se puede mantener 360p.
    const low = downlink !== null && downlink < 1 && constrainedConnection()
    const budget = downlink === null ? 950_000 : Math.round(downlink * 650_000)
    const bps = Math.min(saved ?? Infinity, low ? budget : Math.max(850_000, budget))
    return { bps, q0: low || tiny ? "284x160@30" : "640x360@30" }
  }
  // En 4G o WiFi arrancamos en 480p30 (~350 KB) con estimación suficiente para que hls.js elija exactamente esa misma
  // variante sin cambiar de calidad antes del primer fragmento; tras él mide el enlace real y sube a 720p60/1080p60.
  const q0 = tiny ? "284x160@30" : small && cellPixels <= 640 ? "640x360@30" : "852x480@30"
  return { bps: 2_400_000, q0 }
}

// Precarga en un solo POST por lotes a GQL los tokens de reproducción de los primeros canales visibles en Inicio.
export const prefetchStreamTokens = (logins: readonly string[], lists = false): void => {
  if (logins.length === 0) return
  const unique = [...new Set(logins)].slice(0, 6)
  const extra =
    lists && !constrainedConnection() && networkInfo()?.type !== "cellular" ? "&listas=1" : ""
  void fetch(
    `/stream/precargar-tokens?canales=${encodeURIComponent(unique.join(","))}${extra}`,
  ).catch(() => undefined)
}

// Reabre conexiones ociosas (gql, usher, listas) al volver a Inicio para ahorrar el DNS+TLS del siguiente clic.
export const warmStreamConnections = (): void => {
  void fetch("/stream/conexiones").catch(() => undefined)
}

// Precalentar: pide al directo que abra ya el empalme de un canal que probablemente se va a abrir, sin parar el que
// suena. Al abrirlo, el arranque lleva ya ese adelanto (abrir las sesiones de Twitch, a veces el directo publicado).
// Con la calidad que se va a pedir: con otra, el directo abriría el canal otra vez.
export const prewarmStream = (
  login: string,
  mode: LatencyMode,
  hint?: "press" | "dvr",
  visit?: { readonly id: string; readonly hueco: number },
): void => {
  const query = new URLSearchParams({ modo: mode })
  const quality = chosenLiveQuality()
  if (quality !== null) query.set("q", quality)
  else query.set("q0", initialAbrHint().q0)
  if (hint === "press") query.set("pulsado", "1")
  if (hint === "dvr") query.set("volver", "1")
  if (visit) {
    query.set("visita", visit.id)
    if (visit.hueco > 0) query.set("hueco", String(visit.hueco))
  }
  void fetch(`/stream/${login}/precalentar?${query}`).catch(() => undefined)
}

// Al retroceder un directo, conservar su lista para «Ir al directo» mientras se vea el vídeo.
// Cada 20 s, antes de que el motor la suelte por inactividad (30 s).
export const useLiveReturn = (
  login: string | undefined,
  mode: LatencyMode,
  { hueco = 0, prepare = prewarmStream }: { hueco?: number; prepare?: typeof prewarmStream } = {},
): void => {
  const visible = usePageVisible()
  const { closeStream } = usePlatform()
  useEffect(() => {
    if (!login || !visible) return undefined
    const visit = closeStream && { hueco, id: crypto.randomUUID().replaceAll("-", "") }
    const ping = () => prepare(login, mode, "dvr", visit)
    ping()
    const timer = setInterval(ping, 20_000)
    return () => {
      clearInterval(timer)
      if (visit) closeStream?.(visit.id, hueco)
    }
  }, [closeStream, hueco, login, mode, prepare, visible])
}

// Precalienta un canal cuando lleva «dwellMs» señalado (el ratón encima, el foco en él); null: ninguno.
export const usePrewarm = (login: string | null, mode: LatencyMode, dwellMs: number): void => {
  useEffect(() => {
    if (login === null) return undefined
    const timer = setTimeout(() => prewarmStream(login, mode), dwellMs)
    return () => clearTimeout(timer)
  }, [dwellMs, login, mode])
}
