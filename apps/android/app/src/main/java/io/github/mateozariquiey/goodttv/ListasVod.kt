package io.github.mateozariquiey.goodttv

import android.content.Context
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MimeTypes
import androidx.media3.common.util.UnstableApi
import androidx.media3.common.util.Util
import androidx.media3.exoplayer.RendererCapabilities
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParser
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParserFactory
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.mediacodec.MediaCodecUtil
import androidx.media3.exoplayer.upstream.ParsingLoadable
import androidx.media3.exoplayer.video.MediaCodecVideoRenderer
import java.io.IOException

internal const val FRACCION_ANCHO = 0.78f

// Como AdaptiveTrackSelection a velocidad normal, antes de medir. Sin vídeo utilizable (null), no adelantamos nada.
internal fun indiceVideo(tasas: List<Int?>, anchoBps: Long, principal: (Int) -> Boolean = { true }): Int? {
    val presupuesto = (anchoBps * FRACCION_ANCHO).toLong()
    val videos = tasas.mapIndexedNotNull { indice, tasa -> tasa?.takeIf { it > 0 }?.let { indice to it } }
    // Primero las que caben, de mayor a menor, después las demás desde la más ligera.
    val (caben, resto) = videos.partition { it.second <= presupuesto }
    val prioridad = caben.sortedByDescending { it.second } + resto.sortedBy { it.second }
    return (prioridad.firstOrNull { principal(it.first) } ?: prioridad.firstOrNull())?.first
}

internal class ListaVodIncompleta : IOException("La lista no llega al punto guardado")

// DefaultHlsPlaylistTracker de Media3 1.11 abre la primera variante ANTES de seleccionar las pistas. Ponemos
// delante la misma que precargamos, también en frío. El selector sigue pudiendo cambiar con la red y el dispositivo.
@OptIn(UnstableApi::class)
internal class ListasVod(
    private val contexto: Context,
    private val anchoBps: Long,
    private val calidad: String? = null,
    private val reanudarMs: Long = 0L,
) : HlsPlaylistParserFactory {
    override fun createPlaylistParser(
        multivariantPlaylist: HlsMultivariantPlaylist,
        previousMediaPlaylist: HlsMediaPlaylist?,
    ): ParsingLoadable.Parser<HlsPlaylist> {
        val parser = HlsPlaylistParser(multivariantPlaylist, previousMediaPlaylist)
        if (reanudarMs <= 0 || previousMediaPlaylist != null) return parser
        // Media3 recortaría el salto al final de una lista incompleta y ese segundo
        // acabaría en el historial. Admitir un fragmento de diferencia entre variantes.
        return ParsingLoadable.Parser { uri, stream ->
            val lista = parser.parse(uri, stream)
            if (lista is HlsMediaPlaylist &&
                reanudarMs > (lista.durationUs + lista.targetDurationUs.coerceAtLeast(0)) / 1000
            ) throw ListaVodIncompleta()
            lista
        }
    }

    override fun createPlaylistParser() = ParsingLoadable.Parser<HlsPlaylist> { uri, stream ->
        val lista = HlsPlaylistParser().parse(uri, stream)
        if (lista !is HlsMultivariantPlaylist) return@Parser lista
        val indice = primera(lista) ?: return@Parser lista
        if (indice == 0) return@Parser lista
        val ordenadas = lista.variants.toMutableList()
        ordenadas.add(0, ordenadas.removeAt(indice))
        with(lista) {
            HlsMultivariantPlaylist(
                baseUri, tags, ordenadas, videos, audios, subtitles, closedCaptions, muxedAudioFormat,
                muxedCaptionFormats, hasIndependentSegments, variableDefinitions, sessionKeyDrmInitData, contentSteeringInfo,
            )
        }
    }

    // Media3 resuelve las URL relativas. Format.bitrate en 1.11.1 usa BANDWIDTH y, si falta, AVERAGE-BANDWIDTH.
    fun primera(lista: HlsMultivariantPlaylist): Int? {
        val videos = lista.variants.map { variante ->
            variante.format.takeIf {
                it.height > 0 && variante.videoGroupId != "audio_only" &&
                    it.roleFlags and C.ROLE_FLAG_TRICK_PLAY == 0
            }
        }
        // Al reintentar, la maestra puede tener las mismas calidades en otro orden.
        if (calidad != null) {
            val elegida = videos.indexOfFirst { it != null && Reproductor.etiqueta(it) == calidad }
            if (elegida >= 0) return elegida
        }
        return indiceVideo(videos.map { it?.bitrate }, anchoBps) { principal(lista.variants[it].format) }
    }

    // El selector del VOD prefiere las pistas que maneja el decodificador principal. Por ejemplo,
    // un aparato puede admitir 720p60 solo por software y arrancar en 480p30 aun con red de sobra.
    // Se consulta al leer la maestra, fuera del hilo de interfaz. No se quita ninguna calidad.
    private fun principal(formato: Format): Boolean {
        val codecs = Util.getCodecsOfType(formato.codecs, C.TRACK_TYPE_VIDEO) ?: return true
        val tipo = MimeTypes.getMediaMimeType(codecs) ?: return true
        val video = formato.buildUpon().setCodecs(codecs).setSampleMimeType(tipo).build()
        return try {
            val soporte = MediaCodecVideoRenderer.supportsFormat(contexto, MediaCodecSelector.DEFAULT, video)
            RendererCapabilities.getFormatSupport(soporte) == C.FORMAT_HANDLED &&
                RendererCapabilities.getDecoderSupport(soporte) != RendererCapabilities.DECODER_SUPPORT_FALLBACK
        } catch (_: MediaCodecUtil.DecoderQueryException) {
            true // Si no se puede predecir, usar el ancho de banda.
        }
    }
}

// La lista EVENT aún crece. Como en la extensión, cerca del borde pedimos una nueva para que Media3
// no recorte el salto a la duración que tenía al precalentar y tenga tres fragmentos para actualizarla.
internal fun limiteVodMs(terminado: Boolean, duracionUs: Long, objetivoUs: Long): Long =
    if (terminado) Long.MAX_VALUE else (duracionUs - 3 * objetivoUs).coerceAtLeast(0) / 1000
