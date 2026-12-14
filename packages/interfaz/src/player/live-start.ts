import type Hls from "hls.js"
import { Events } from "hls.js"
import { fragmentLoader, type LiveHeights } from "./fragment-loader"

// hls.js espera 128 KiB para entregar vídeo al decodificador. A 360p es casi todo un fragmento
// de dos segundos. Un primer bloque pequeño también permite medir la red antes de alcanzar al
// codificador. En 720p manual el cargador solo reduce los bloques al arrancar.
export const liveChunkSize = (height: number): number => (height <= 180 ? 8 : 16) * 1024

export const startLive = (
  player: Hls,
  video: HTMLVideoElement,
  heights: LiveHeights,
  keepMargin: boolean,
): void => {
  player.config.fLoader = fragmentLoader(player, liveChunkSize, heights)
  // En «Sin paradas» y durante el relleno también convienen los bloques pequeños,
  // pero hay que respetar el punto que eligió el empalme para conservar el margen.
  if (keepMargin) return
  // LEVEL_UPDATED llega antes de que hls.js pida el primer fragmento. Al recibir LEVEL_LOADED
  // aquí, su propio controlador ya ha iniciado la descarga.
  player.once(Events.LEVEL_UPDATED, (_, { details }) => {
    if (details.live && !details.fragments.some((f) => f.url?.includes("/stream/vod"))) {
      playFromFirstBuffer(player, video)
    }
  })
}

// El MediaSource puede empezar varios segundos después de cero. En cuanto haya audio y vídeo
// juntos, reproducir desde ahí sin esperar a que hls.js detecte un hueco y luego salte otra vez
// al terminar el fragmento. Solo al abrir sin una posición anterior que respetar.
const playFromFirstBuffer = (player: Hls, video: HTMLVideoElement): void => {
  const previous = player.config.startOnSegmentBoundary
  player.config.startOnSegmentBoundary = true
  const done = () => player.off(Events.BUFFER_APPENDED, start)
  const start = () => {
    if (video.seeking || video.currentTime !== 0) return done()
    const buffer = video.buffered
    if (!buffer.length || buffer.end(0) - buffer.start(0) < 0.07) return
    done()
    if (buffer.start(0) > 0) video.currentTime = buffer.start(0) + 0.03
  }
  player.on(Events.BUFFER_APPENDED, start)
  player.once(Events.FRAG_BUFFERED, () => {
    done()
    player.config.startOnSegmentBoundary = previous
  })
}
