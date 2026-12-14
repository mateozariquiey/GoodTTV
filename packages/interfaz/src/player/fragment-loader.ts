import type Hls from "hls.js"
import { FetchLoader, type FragmentLoaderContext, type LoaderConfiguration } from "hls.js"

export type LiveHeights = { readonly manual: number; readonly playing: number }

export const fragmentLoader = (
  player: Hls,
  blockSize: (height: number) => number,
  heights?: LiveHeights,
) =>
  class VideoLoader extends FetchLoader {
    declare context: FragmentLoaderContext | null

    override load(
      context: FragmentLoaderContext,
      config: LoaderConfiguration,
      callbacks: Parameters<FetchLoader["load"]>[2],
    ): void {
      // Una lista de medios abierta sin maestra puede tener altura cero en hls.js.
      // Si el canal no ofrece la calidad elegida, usar la que ha confirmado
      // el empalme, sin esperar a /info para descargar el primer fragmento.
      const height =
        player.levels[context.frag.level]?.height || heights?.playing || heights?.manual || 0
      // Solo al arrancar un directo a 720p manual. En cuanto hay metadatos, los siguientes
      // fragmentos vuelven al tamaño normal para limitar el trabajo del decodificador.
      const starting720 =
        heights?.manual === 720 && height === 720 && player.media?.readyState === 0
      const size = starting720 ? 32 * 1024 : height > 0 && height <= 480 ? blockSize(height) : 0
      // Los segmentos de inicialización tienen highWaterMark infinito y deben llegar enteros.
      const current = config.highWaterMark ?? 0
      const small = size > 0 && Number.isFinite(current) && size < current
      super.load(context, small ? { ...config, highWaterMark: size } : config, callbacks)
    }
  }
