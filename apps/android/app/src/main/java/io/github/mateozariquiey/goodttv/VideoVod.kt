package io.github.mateozariquiey.goodttv

import android.content.Context
import android.os.Handler
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.video.MediaCodecVideoRenderer
import androidx.media3.exoplayer.video.VideoRendererEventListener

// Solo en grabaciones. Se conserva el decodificador de Media3 y su configuración.
@OptIn(UnstableApi::class)
internal class VideoVod(contexto: Context) : DefaultRenderersFactory(contexto) {
    override fun buildVideoRenderers(
        context: Context,
        extensionRendererMode: Int,
        mediaCodecSelector: MediaCodecSelector,
        enableDecoderFallback: Boolean,
        eventHandler: Handler,
        eventListener: VideoRendererEventListener,
        allowedVideoJoiningTimeMs: Long,
        out: ArrayList<Renderer>,
    ) {
        val ajustes = MediaCodecVideoRenderer.Builder(context)
            .setCodecAdapterFactory(codecAdapterFactory)
            .setMediaCodecSelector(mediaCodecSelector)
            .setAllowedJoiningTimeMs(allowedVideoJoiningTimeMs)
            .setEnableDecoderFallback(enableDecoderFallback)
            .setEventHandler(eventHandler)
            .setEventListener(eventListener)
            .setMaxDroppedFramesToNotify(MAX_DROPPED_VIDEO_FRAME_COUNT_TO_NOTIFY)
        out.add(object : MediaCodecVideoRenderer(ajustes) {
            override fun render(positionUs: Long, elapsedRealtimeUs: Long) {
                // Fuera del búfer, al recolocar todavía no hay muestras. A medida que
                // llegan puede aparecer una clave más cercana al destino. Dejar que
                // Media3 descarte también lo que ya había entregado al decodificador.
                val destino = lastResetPositionUs
                if (readingPositionUs == destino && destino > streamOffsetUs && isSourceReady) {
                    // En los últimos dos segundos la pista de vídeo puede haberse
                    // acabado antes que el audio. Saltar consumiría su última imagen.
                    val fin = streamEndPositionUs
                    if (fin == C.TIME_UNSET || destino - streamOffsetUs < fin - 2_000_000L) {
                        maybeDropBuffersToKeyframe(destino, true)
                    }
                }
                super.render(positionUs, elapsedRealtimeUs)
            }
        })
    }
}
