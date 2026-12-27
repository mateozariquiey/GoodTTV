package io.github.mateozariquiey.goodttv

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.Format
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.Timeline
import androidx.media3.common.TrackSelectionOverride
import androidx.media3.common.Tracks
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSourceUtil
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException
import androidx.media3.datasource.ResolvingDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.DecoderReuseEvaluation
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.SeekParameters
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.hls.HlsManifest
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.media3.exoplayer.source.LoadEventInfo
import androidx.media3.exoplayer.source.MediaLoadData
import androidx.media3.exoplayer.trackselection.AdaptiveTrackSelection
import androidx.media3.exoplayer.trackselection.DefaultTrackSelector
import androidx.media3.exoplayer.upstream.BandwidthMeter
import androidx.media3.exoplayer.upstream.DefaultBandwidthMeter
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.session.MediaSession
import androidx.media3.ui.PlayerView
import org.json.JSONArray
import org.json.JSONObject
import java.io.IOException
import java.lang.ref.WeakReference
import java.util.UUID
import kotlin.concurrent.thread
import kotlin.math.abs
import kotlin.math.roundToInt

// Desfase de respaldo cuando el reproductor aún no da una hora del directo.
private const val DESFASE_SIN_HORA_MS = 4000L
// Búfer mínimo para empezar a reproducir y para reanudar tras una parada: con 250 ms el vídeo empieza al momento
// tras el primer fotograma (antes 1000 ms obligaba a bajar dos fragmentos enteros en 4G/3G), y tras una microparada
// reanuda en 1 s en vez de 5 s.
private const val BUFER_MS = 250
private const val BUFER_TRAS_PARADA_MS = 1000
private const val MIN_BUFER_DIRECTO_MS = 6_000
private const val MAX_BUFER_DIRECTO_MS = 15_000
// Claves del último ancho de banda medido según tipo de red, para el arranque rápido adaptable.
private const val ANCHO_WIFI = "directo-ancho-wifi"
private const val ANCHO_MOVIL = "directo-ancho-movil"
// Al retroceder el directo, fragmentos que se dejan hasta el principio de la ventana: mientras se ve, la lista avanza a
// la par, y lo que sale de ella ya no se puede pedir (como SEEK_FLOOR_SEGMENTS en useHlsPlayer).
private const val SUELO_FRAGMENTOS = 3
// Lo que se queda detrás de la imagen, para que retroceder 10 s no tenga que volver a pedirlo (como backBufferLength en
// hls.js, que en la extensión mide 0,14-0,32 s).
private const val ATRAS_MS = 30_000
// Por debajo de esto, lo que se ha quedado por detrás del directo tras retroceder o pausar no cuenta como retrocedido.
private const val RETROCEDIDO_MS = 1500L
// Con la app sin verse (la pantalla apagada, o en segundo plano sin PiP), el directo va en solo audio: Twitch lo da a
// ~160 kbit/s, frente a los varios Mbit/s del vídeo (unos 70 MB por hora en vez de ~4 GB de datos). Para el motor es una
// calidad más (q=audio_only@0, en @goodttv/sin-anuncios).
private const val SOLO_AUDIO = "audio_only@0"
// El reproductor nuevo espera callado a que el anterior alcance su posición. Con la maestra
// compartida la primera lista suele tardar 100-200 ms en wifi. Si tarda más, dejar margen para
// descargar el fragmento mientras los dos reproductores compiten por la misma red.
private const val ADELANTO_MS = 450L
private const val ADELANTO_LENTO_MS = 1800L
private const val LISTA_LENTA_MS = 250L
private const val UMBRAL_RELEVO_BPS = 3_000_000L
private const val CARGA_RELEVO_BITS = 4_000_000L
private const val ADELANTO_AUDIO_MS = 1000L
private const val ADELANTO_EN_BUFER_MS = 200L
private const val ADELANTO_CON_MARGEN_MS = 1200L
private const val MARGEN_RELEVO_MS = 1000L
private const val RELEVO_INTENTOS = 3
private const val RELEVO_MAX_MS = 12_000L
private const val REINTENTAR_AUDIO_MS = 15_000L
private const val TIC_RELEVO_MS = 40L
// Un VOD dice por dónde va cuatro veces por segundo (el chat del vídeo y la barra); el directo, una.
private const val TIC_VOD_MS = 250L
private const val ANCHO_DE_BANDA = "vod-ancho-de-banda"

// Tras un fallo (AND-6), lo que se espera antes de cada intento: unos 2 min en total, y luego se avisa y se deja, para
// no gastar batería sin fin. Sin red no se cuenta ni se intenta nada: se espera a que Android avise (AvisoDeRed), como
// mucho SIN_RED_MAX_MS. Lo que lleva sonando ESTABLE_MS ya no cuenta como el mismo fallo.
private val ESPERAS_MS = longArrayOf(2_000, 4_000, 8_000, 15_000, 30_000, 60_000)
private const val ESTABLE_MS = 30_000L
private const val SIN_RED_MAX_MS = 30 * 60_000L
// La pantalla apagada y sin sonar, el teléfono se puede dormir y parar las esperas: se mantiene despierto solo mientras
// se reconecta. Cubre todas las esperas y lo que tarda cada intento.
private const val DESPIERTO_MAX_MS = 5 * 60_000L
// Una parada mientras la red acaba de cambiar es de las conexiones de antes, que pueden tardar en fallar (con una VPN, Android
// no las cierra): se vuelve a abrir sin esperar a que se agoten sus plazos. Este plazo cubre el búfer de cualquier modo.
private const val TRAS_CAMBIO_DE_RED_MS = 30_000L
// Si las paradas han añadido más retraso que esto en directo, se vuelve a abrir, porque Media3 no lo recorta: se quedaría así
// para siempre. Hasta aquí, se conserva como margen, como en la extensión (D36). Se cuenta el retraso y no lo que dura cada
// parada, porque una sola puede partirse en dos cortas si llega un fragmento suelto.
private const val RETRASO_MAX_MS = 12_000L

val MODOS = setOf("sin-paradas", "adaptativo", "directo")

// Una misma ruta al abrir y al volver del audio. La calidad automática sigue recibiendo todas las variantes.
internal fun listaDirecto(
    canal: String,
    modo: String,
    visita: String,
    calidad: String?,
    soloAudio: Boolean,
    q0: String,
): String {
    val fija = if (soloAudio) SOLO_AUDIO else calidad
    val base = "$ORIGEN/stream/$canal"
    val parametros = "modo=$modo&visita=$visita"
    return if (fija == null) "$base/master.m3u8?$parametros&q0=$q0"
    else "$base/live.m3u8?$parametros&q=$fija&esperar=1"
}

internal fun margenDirecto(modo: String, relleno: Boolean, fragmentoMs: Long): Long? {
    val minimo = when {
        modo == "sin-paradas" -> 24_000L
        relleno -> 16_000L
        else -> return null
    }
    return maxOf(minimo, fragmentoMs * 5 / 2)
}

// La lista de audio y la de vídeo no se actualizan a la vez. Si el punto buscado aún
// queda por delante, esperar la siguiente sin consumir los intentos en el mismo sitio.
internal fun esperarListaRelevo(actualMs: Long, duracionMs: Long, adelantoMs: Long = ADELANTO_EN_BUFER_MS) =
    duracionMs - actualMs < MARGEN_RELEVO_MS + adelantoMs

// Si el vídeo vuelve a llegar tarde, merece la pena un salto más dentro de lo ya descargado
// antes de reabrir el canal. Esperar a que la lista permita ese salto sin recortarlo al borde.
internal fun adelantoMinimoRelevo(intentos: Int, soloAudio: Boolean, porDelanteMs: Long): Long? {
    if (intentos < RELEVO_INTENTOS) return ADELANTO_EN_BUFER_MS
    val disponible = porDelanteMs - BUFER_MS
    if (soloAudio || intentos > RELEVO_INTENTOS || disponible < ADELANTO_EN_BUFER_MS) return null
    return minOf(disponible, ADELANTO_CON_MARGEN_MS)
}

// En una ventana recién abierta puede faltar la hora buscada por detrás (tras una parada en Adaptativo).
// Si da tiempo a alcanzarla, el nuevo espera callado en el primer punto seguro y conserva así el margen.
internal fun posicionRelevo(
    actualMs: Long,
    duracionMs: Long,
    fragmentoMs: Long,
    plazoMs: Long,
    cargadoHastaMs: Long? = null,
    inicioAudioMs: Long? = null,
    ultimoIntento: Boolean = false,
    anchoVideoBps: Long = 0L,
    primerByteUs: Long = C.TIME_UNSET,
): Long? {
    val tope = duracionMs - MARGEN_RELEVO_MS
    if (tope < fragmentoMs) return null
    // Al reintentar se puede avanzar dentro de lo ya descargado. Si el primer salto corto
    // también llegó tarde, dejar más tiempo al decodificador sin gastar el búfer inicial.
    val disponible = if (cargadoHastaMs == null) 0L else cargadoHastaMs - actualMs - BUFER_MS
    val listaMs = RELEVO_MAX_MS - plazoMs
    val adelanto = when {
        ultimoIntento && disponible >= ADELANTO_EN_BUFER_MS && plazoMs > ADELANTO_CON_MARGEN_MS ->
            minOf(ADELANTO_CON_MARGEN_MS, disponible)
        disponible >= ADELANTO_EN_BUFER_MS -> ADELANTO_EN_BUFER_MS
        cargadoHastaMs != null -> ADELANTO_LENTO_MS
        // Primer intento. Estimar la preparación por la espera de la lista y lo que costaría
        // transferir 4 Mbit. A 10 Mb/s la lista puede llegar enseguida y aun así el vídeo
        // necesita cerca de un segundo. Reservar hasta 1,2 s, menos cuanto más rápida sea la red.
        anchoVideoBps >= UMBRAL_RELEVO_BPS -> {
            val cargaMs = CARGA_RELEVO_BITS * 1000 / anchoVideoBps
            val minimo = minOf(ADELANTO_CON_MARGEN_MS, cargaMs * 3)
            // El audio pesa mucho menos. Si la lista o el primer byte del vídeo tardan,
            // manda la latencia y acortar el adelanto suele costar un segundo intento.
            val audioRapido = inicioAudioMs != null && primerByteUs in 0..150_000L && listaMs <= ADELANTO_MS
            val maximo = if (audioRapido) ADELANTO_AUDIO_MS else ADELANTO_LENTO_MS
            maxOf(minimo, listaMs * 3 / 2 + cargaMs).coerceIn(ADELANTO_MS, maximo)
        }
        listaMs >= LISTA_LENTA_MS -> ADELANTO_LENTO_MS
        else -> ADELANTO_MS
    }
    val posicion = (actualMs + adelanto).coerceIn(fragmentoMs, tope)
    if (posicion - actualMs !in ADELANTO_EN_BUFER_MS..plazoMs) return null
    // Al abrir la lista de audio Media3 ya empieza a bajar un fragmento. Retroceder unos
    // milisegundos puede descartarlo, pedir el anterior y volver a descargar el primero.
    // En red lenta podemos esperar aquí hasta medio fragmento más, sin cambiar de hora al entregar.
    if (inicioAudioMs != null && adelanto == ADELANTO_LENTO_MS && posicion - actualMs == adelanto) {
        val limite = minOf(tope, actualMs + plazoMs, posicion + fragmentoMs / 2)
        if (inicioAudioMs in posicion..limite) return inicioAudioMs
    }
    return posicion
}

// Permitir que Media3 cambie de calidad en cuanto haya margen, sin que descarte vídeo ya descargado
// para volver a pedirlo. En HLS sin EXT-X-INDEPENDENT-SEGMENTS, al decidir si puede subir resta el
// último fragmento del búfer. Con tramos de 10 s y el umbral de descarte en 4 s, descartaba el
// segundo una y otra vez y volvía a descargarlo en la misma calidad.
@OptIn(UnstableApi::class)
internal fun seleccionAdaptable() = AdaptiveTrackSelection.Factory(
    /* minDurationForQualityIncreaseMs= */ 1500,
    /* maxDurationForQualityDecreaseMs= */ 4000,
    /* minDurationToRetainAfterDiscardMs= */ AdaptiveTrackSelection.DEFAULT_MIN_DURATION_TO_RETAIN_AFTER_DISCARD_MS,
    /* maxWidthToDiscard= */ 0,
    /* maxHeightToDiscard= */ 0,
    /* bandwidthFraction= */ FRACCION_ANCHO,
)

// En un anuncio largo sin VOD (hasta 180 s), el motor devuelve 503 tras 20 s de espera en live.m3u8.
// Reintentar esas 503 locales cada 500 ms (hasta 10 intentos, ~200 s) evita que Media3 aborte la visita y reinicie el
// empalme desde cero. Los demás errores (CDN de Twitch, 404 de canal apagado, otros códigos) conservan la política normal.
internal const val MAX_REINTENTOS_503_LOCAL = 10
internal const val ESPERA_503_LOCAL_MS = 500L

internal fun reintentoCargaDirecto(
    host: String?,
    codigoHttp: Int?,
    intentos: Int,
    predeterminadoMs: Long,
    minPredeterminado: Int,
): Long {
    if (codigoHttp == 503 && host == HOST) {
        return if (intentos <= MAX_REINTENTOS_503_LOCAL) ESPERA_503_LOCAL_MS else C.TIME_UNSET
    }
    if (intentos > minPredeterminado) return C.TIME_UNSET
    return predeterminadoMs
}

@OptIn(UnstableApi::class)
internal class PoliticaCargaDirecto : DefaultLoadErrorHandlingPolicy() {
    override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
        val http = loadErrorInfo.exception as? InvalidResponseCodeException
        return reintentoCargaDirecto(
            host = http?.dataSpec?.uri?.host,
            codigoHttp = http?.responseCode,
            intentos = loadErrorInfo.errorCount,
            predeterminadoMs = super.getRetryDelayMsFor(loadErrorInfo),
            minPredeterminado = super.getMinimumLoadableRetryCount(loadErrorInfo.mediaLoadData.dataType),
        )
    }

    override fun getMinimumLoadableRetryCount(dataType: Int): Int =
        if (dataType == C.DATA_TYPE_MANIFEST) MAX_REINTENTOS_503_LOCAL
        else super.getMinimumLoadableRetryCount(dataType)
}

// Media3 (ExoPlayer) con el directo sin anuncios calculado en el propio teléfono: el empalme corre en una WebView sin
// mostrar (Motor.kt, web/motor.ts) y Media3 le pide la lista y los trozos del VOD por mensajes (MotorDataSource.kt); los
// fragmentos en directo los pide él mismo a Twitch. Lo usan la pantalla del canal de la app (MainActivity, con el vídeo
// debajo de la página) y ReproductorActivity, para medir. Un canal cada vez: abrir otro suelta antes el anterior, porque
// una petición tardía del anterior pararía el empalme del nuevo (informe §6.4).
// También los VOD (VOD-1, y DVR-1 al retroceder más atrás de la lista del empalme), sin el motor: la lista maestra de
// usher, que no lleva anuncios, por la red del teléfono. Uno cada vez, como los canales: abrir un VOD suelta el canal.
// La lista indica el fotograma clave donde empezar. En un relleno del VOD o en «Sin paradas»,
// colocar() elige el margen desde el final de la lista. Sin ajuste de velocidad al retroceder.
// Ojo: colocarse y medir por el PDT depende del reloj del teléfono (un reloj 1 s atrasado ve el directo 1 s más atrás).
// Todo en el hilo principal, salvo las peticiones al motor.
//   - registrar: los eventos y una muestra por segundo, para medir (ReproductorActivity los escribe en logcat).
//   - alCambiar: el estado para la pantalla del canal o del VOD (estado()), al cambiar y a cada tic.
//   - recuperar: si una pausa larga deja atrás la ventana del directo, volver a abrirlo. Al medir, no: la medida
//     mezclaría dos reproductores con el mismo identificador.
@OptIn(UnstableApi::class)
class Reproductor(
    private val contexto: Context,
    private val vista: PlayerView,
    private val registrar: (JSONObject) -> Unit = {},
    private val alCambiar: (JSONObject) -> Unit = {},
    private val recuperar: Boolean = true,
) {
    private val handler = Handler(Looper.getMainLooper())
    private val preferencias = contexto.getSharedPreferences("reproductor", Context.MODE_PRIVATE)
    private var ultimaMedicionWifi: Medicion? = null
    private var player: ExoPlayer? = null
    private var arranque: Thread? = null // reinicia el motor al reconectar, se interrumpe al soltar
    private var abierto: Abierto? = null
    // Los mandos del sistema (AND-5), con «fondo»: una sesión de medios desde que se abre algo hasta soltar(), con el
    // reproductor de cada visita (Mando.kt). Su notificación es la de FondoService.
    private var sesion: MediaSession? = null
    private var mando: Mando? = null
    private var datos: Pair<String, MediaMetadata>? = null // lo que mandó la página para los mandos, y de qué (clave())
    // Reconectar tras un fallo (fallo()): los intentos seguidos, si se está en ello y lo que hay que hacer al intentarlo.
    private var intentos = 0
    private var reconectando = false
    private var alReintentar: (() -> Unit)? = null
    private val red = AvisoDeRed(contexto, handler) { alReintentar?.invoke() }
    // Ya hay precargas en Inicio, incluso antes de la primera reproducción. Esta escucha
    // dura lo que la actividad. Cambiar de vídeo vacía los avisos del handler del reproductor.
    private val cambiosDeRed = AvisoDeRed(contexto, Handler(Looper.getMainLooper())) { redCambiada() }
        .apply { if (recuperar) escuchar() }
    private val despierto = contexto.getSystemService(PowerManager::class.java)
        .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "goodttv:reconectar").apply { setReferenceCounted(false) }

    // El VOD abierto (su id), para la página, que lo pregunta desde el hilo de la WebView (MainActivity.vodPreparar).
    @Volatile var vodAbierto: String? = null
        private set

    // Lo que se ve: un canal en directo o un VOD.
    private sealed interface Que

    // Al apagar la pantalla se conserva la elección de vídeo (null en automático), incluso si se reconecta.
    private data class Directo(
        val canal: String,
        val modo: String,
        val motor: Motor,
        val calidad: String?,
        val soloAudio: Boolean = false,
    ) : Que

    // lista: la maestra de usher, con el token y la firma: nunca al registro.
    private class Vod(val id: String, val lista: String, val desdeMs: Long, val reanudar: Boolean) : Que

    // Una pausa del directo (DVR-1): desde cuándo y qué momento se veía (ms, en hora real), para que la página, al
    // reanudar tras más de un minuto, siga donde se pausó en el VOD de la emisión. Aquí y no en la página: también se
    // pausa desde la esquina o el PiP, y la pantalla del canal se desmonta al dejarlo.
    // «fuera»: lo que se veía al pausar ya no está en la ventana de este reproductor (se volvió a abrir en pausa): al
    // reanudar, la página lo abre en el VOD de la emisión, como tras una pausa larga.
    private class Pausa(val desde: Long, val imagen: Long, val fuera: Boolean = false)

    // Lo que se pidió, para volver a abrirlo (reintentar, o si una pausa larga deja atrás la ventana del directo). Con
    // «pausa», se abre en pausa (la que había).
    private class Abierto(val que: Que, val fondo: Boolean, val inicio: Long, var pausa: Pausa?) {
        val pausado = pausa != null // al abrir
        val visita: String = UUID.randomUUID().toString().replace("-", "")
        val marcas = JSONObject()
        // cargando, reproduciendo, sin-directo, solo-suscriptores, error; tras un fallo, reconectando o sin-red.
        var fase = "cargando"
        var sonandoDesde: Long? = null // desde cuándo avanza sin parar; null si no avanza
        var parado = false // ha esperado datos, ya empezado, desde la última vez que avanzaba
        var desfaseAlEmpezar: Long? = null // el desfase con el directo la primera vez que avanzó (ms)
        var redCambio: Long? = null // cuándo cambió la red por última vez, sonando
        var etiqueta: String? = null // la calidad que suena, como la nombra Twitch (1080p60)
        var colocado = false
        var esperas = 0
        var perdidos = 0
        var decodificador: String? = null
        var trozosVod = 0
        var proximoAudioMs = 0L
        var fragmentoMs = 2000L
        var medicion: Medicion? = null
        val freno = Freno() // echado tras una pausa larga: este reproductor ya no recarga la lista (frenarPausaLarga)
        var ajusteDePausa = false // saltar() movió en pausa lo que se veía: falta el ajuste al fotograma clave
        // Tras retroceder o pausar el directo: el desfase (ms) al que vuelve «Ir al directo», el de antes. null si no.
        var directoMs: Long? = null
        // Un VOD: sus calidades (las mejores primero) y la elegida (null: automática).
        var calidades: List<String> = emptyList()
        var calidad: String? = null
        // Arranque retenido por un anuncio en todas las sesiones: segundos restantes, 0 si no se sabe, o null.
        @Volatile var esperaAnuncio: Int? = null
        var consultandoAnuncio = false
        var ultimaConsultaAnuncioMs = 0L
    }

    // Abre el canal (con «calidad», la que se pida; si no, la del empalme). Con «fondo», mientras está abierto hay un
    // servicio en primer plano (FondoService.kt), para seguir en segundo plano o con la pantalla apagada, con los mandos
    // del sistema en su notificación (conectarMandos). «inicio» es desde cuándo se cuentan las marcas del arranque. Con
    // «pausado», listo pero sin reproducir.
    fun abrir(
        canal: String,
        modo: String,
        motor: Motor,
        calidad: String? = null,
        fondo: Boolean = false,
        inicio: Long = SystemClock.elapsedRealtime(),
    ): Unit {
        dejarDeReconectar()
        intentos = 0
        abrirDirecto(Directo(canal, modo, motor, calidad), fondo, inicio, null)
    }

    // «deCero»: tras un fallo, con un empalme nuevo (web/motor.ts).
    // Sin /info bloqueante: creamos y preparamos ExoPlayer al instante sobre master.m3u8 (ABR multi-calidad) o
    // live.m3u8?esperar=1 (calidad fija), así ExoPlayer y el decodificador arrancan en paralelo a GQL y usher.
    private fun abrirDirecto(que: Directo, fondo: Boolean, inicio: Long, pausa: Pausa?, deCero: Boolean = false) {
        val visita = empezarVisita(que, fondo, inicio, pausa)
        // Sin red no hay nada que preguntar: se dice ya, sin esperar el plazo de la petición.
        if (recuperar && !red.hayRed()) return fallo(visita)
        if (!deCero) {
            reproducirDirecto(visita, que)
            return
        }
        arranque = thread {
            try {
                leer(que.motor, "/motor/reiniciar")
            } catch (error: IOException) {
                handler.post {
                    if (abierto !== visita) return@post
                    registrar(JSONObject().put("error", "reiniciar").put("causa", error.javaClass.simpleName))
                    fallo(visita)
                }
                return@thread
            }
            handler.post { if (abierto === visita) reproducirDirecto(visita, que) }
        }
    }

    private fun reproducirDirecto(visita: Abierto, que: Directo) {
        val (nuevo, lista) = crearDirecto(visita, que)
        nuevo.addListener(object : Player.Listener {
            override fun onTimelineChanged(timeline: Timeline, reason: Int) =
                colocar(visita, nuevo, timeline, que.modo)
        })
        montar(visita, nuevo, sinAcelerar(lista), C.TIME_UNSET)
    }

    // Un VOD desde «desdeMs», con su lista maestra de usher (window.api.vods.playback, en la página).
    fun abrirVod(id: String, lista: String, desdeMs: Long, reanudar: Boolean, fondo: Boolean = false) {
        dejarDeReconectar()
        intentos = 0
        val anterior = abierto?.takeIf { (it.que as? Vod)?.id == id }?.calidad
        val vod = Vod(id, lista, desdeMs, reanudar)
        val visita = empezarVisita(vod, fondo, SystemClock.elapsedRealtime(), null)
        visita.calidad = anterior
        reproducirVod(visita, vod)
    }

    private fun empezarVisita(que: Que, fondo: Boolean, inicio: Long, pausa: Pausa?): Abierto {
        soltarReproductor()
        // Al volver al directo, el motor entrega el empalme a la nueva visita. Un vídeo
        // del historial, en cambio, no necesita conservar el directo anterior.
        if (que is Directo) vuelta = null
        if (que is Vod && que.reanudar) cerrarVuelta()
        val visita = Abierto(que, fondo, inicio, pausa)
        if (reconectando) visita.fase = "reconectando"
        abierto = visita
        vodAbierto = (que as? Vod)?.id
        // Entre un canal y otro con «fondo», el servicio sigue, y los mandos también, ya con lo que se abre.
        if (!fondo) {
            soltarMandos()
            pararServicio()
        } else {
            asegurarServicio()
            mando?.datos = datosDe(que)
        }
        cambio()
        return visita
    }

    // El servicio en primer plano, si lo abierto va con «fondo» y no lo tiene ya este reproductor, con la sesión de sus
    // mandos. Si Android no lo deja arrancar (la app ya no está a la vista), se vuelve a intentar al volver a ella
    // (MainActivity.onStart).
    fun asegurarServicio() {
        val visita = abierto ?: return
        if (!visita.fondo || visita.fase in FINALES || conServicio?.get() === this) return
        if (!FondoService.empezar(contexto)) return
        conServicio = WeakReference(this)
        sesion?.let { FondoService.mandos(it.platformToken) }
    }

    // El botón «Reintentar»: otra vez desde el principio, con todos los intentos (un canal; un VOD lo vuelve a pedir la
    // página, con su lista al día).
    fun reintentar() {
        dejarDeReconectar()
        intentos = 0
        reabrir(deCero = true)
    }

    // Lo mismo que había abierto, desde el principio. Con «pausado», en pausa y con la pausa de antes.
    private fun reabrir(pausado: Boolean = false, deCero: Boolean = false) {
        val antes = abierto ?: return
        val que = antes.que as? Directo ?: return
        val pausa = if (pausado) enOtroReproductor(antes.pausa) else null
        abrirDirecto(que, antes.fondo, SystemClock.elapsedRealtime(), pausa, deCero)
    }

    // Algo ha fallado (la red, Twitch, el motor): se vuelve a abrir solo, con esperas crecientes y un límite, y antes si
    // cambia la red. Sin red, se espera a que vuelva. Sirve tanto con la app a la vista como con la pantalla apagada: el
    // servicio en primer plano sigue mientras tanto.
    private fun fallo(visita: Abierto) {
        if (abierto !== visita) return
        if (!recuperar) return fase(visita, "error")
        contarSonado(visita)
        // Tras el fallo, el reproductor aún dice si estaba en pausa o sonando; sin reproductor, como se abrió.
        val pausado = player?.playWhenReady?.not() ?: visita.pausado
        val intento = { if (abierto === visita) reintentarAhora(visita, pausado) }
        reconectando = true
        alReintentar = intento
        red.escuchar()
        if (!red.hayRed()) {
            intentos = 0 // con la red de vuelta, es otro intento desde el principio
            if (despierto.isHeld) despierto.release() // lo despierta el aviso de la red
            handler.postDelayed({ if (abierto === visita) rendirse(visita, "error") }, SIN_RED_MAX_MS)
            return fase(visita, "sin-red")
        }
        if (intentos >= ESPERAS_MS.size) return rendirse(visita, "error")
        despierto.acquire(DESPIERTO_MAX_MS)
        handler.postDelayed(intento, ESPERAS_MS[intentos++])
        fase(visita, "reconectando")
    }

    // La red ha cambiado mientras sonaba. Si ya está parado, no va a arreglarse solo pronto; si no, queda apuntado por si
    // se para (se gasta el búfer con las conexiones de antes colgadas). Si no se para, nada: no hay corte que evitar.
    private fun redCambiada() {
        ultimaMedicionWifi = null
        RedCompartida.limpiarDns()
        val visita = abierto ?: return
        // Aún volviendo a abrir: lo que espera sigue en la red de antes, y si esa era lenta, empezaría ~25 s por detrás y se
        // quedaría así (en el S25, de datos otra vez a wifi). Tras un fallo, ya lo hace el aviso de «red».
        if (reconectando) {
            if (visita.fase == "reconectando" && !red.escuchando) {
                reintentarAhora(visita, pausado = player?.playWhenReady?.not() ?: visita.pausado)
            }
            return
        }
        if (player?.playbackState == Player.STATE_BUFFERING) reconectarYa(visita)
        else visita.redCambio = SystemClock.elapsedRealtime()
    }

    // Una parada que Media3 no da por fallo, pero de la que ya se sabe que no compensa esperar a que vuelva sola: otra vez
    // desde el principio, con un empalme nuevo. No cuenta como intento, y si falla, sigue como cualquier fallo. Lo retrocedido
    // se queda donde está, porque volver a abrir lo perdería.
    private fun reconectarYa(visita: Abierto) {
        val p = player ?: return
        if (abierto !== visita || reconectando || visita.fase != "reproduciendo" || !p.playWhenReady) return
        if (visita.que is Directo && visita.directoMs != null) return
        reconectando = true
        reintentarAhora(visita, pausado = false)
    }

    // Solo un tramo seguido sonando demuestra que ha vuelto: si no, una lista que se atasca tras sonar 2 s reintentaría sin
    // fin. Media3 avisa del error antes de dejar de sonar, así que se mira en los dos sitios.
    private fun contarSonado(visita: Abierto) {
        val desde = visita.sonandoDesde ?: return
        if (SystemClock.elapsedRealtime() - desde >= ESTABLE_MS) intentos = 0
        visita.sonandoDesde = null
    }

    private fun reintentarAhora(visita: Abierto, pausado: Boolean) {
        despierto.acquire(DESPIERTO_MAX_MS)
        red.dejar() // lo soltaría al abrir; y si este intento falla, fallo() vuelve a escuchar
        when (val que = visita.que) {
            is Directo -> reabrir(pausado, deCero = true)
            is Vod -> {
                val p = player
                val velocidad = p?.playbackParameters?.speed ?: 1f
                val desdeMs = p?.currentPosition ?: que.desdeMs
                val vod = Vod(que.id, que.lista, desdeMs, que.reanudar)
                val nueva = empezarVisita(vod, visita.fondo, SystemClock.elapsedRealtime(), null)
                nueva.calidad = visita.calidad
                reproducirVod(nueva, vod)
                player?.playWhenReady = !pausado
                player?.setPlaybackSpeed(velocidad)
            }
        }
    }

    // Se deja de intentar: se avisa en la página y, si no se ve, nada sigue en marcha ni en la notificación.
    private fun rendirse(visita: Abierto, final: String) {
        dejarDeReconectar()
        visita.fase = final
        soltarMandos()
        pararServicio()
        cambio()
    }

    private fun dejarDeReconectar() {
        reconectando = false
        alReintentar = null
        red.dejar()
        if (despierto.isHeld) despierto.release()
    }

    // La pausa de un reproductor que se vuelve a abrir: lo que se veía queda fuera de la ventana del nuevo.
    private fun enOtroReproductor(pausa: Pausa?): Pausa {
        val ahora = System.currentTimeMillis()
        return Pausa(pausa?.desde ?: ahora, pausa?.imagen ?: ahora, fuera = true)
    }

    // La app no se ve (MainActivity.onStop, sin el PiP a la vista): el directo, en solo audio.
    private var sinVerse = false

    // Un relevo en marcha (relevar): la visita y el reproductor nuevos, callados hasta que el de antes llega a donde están.
    private class Relevo(val visita: Abierto) {
        var player: ExoPlayer? = null
        var vigilando = false
        var intentos = 0
    }
    private var relevo: Relevo? = null

    // Con la app sin verse, el directo en solo audio; al volver a verse, con vídeo otra vez, sin corte (relevar). Se
    // vuelve a mirar al empezar a sonar y al reanudar (ajustarAudio): si se dejó de ver mientras se abría o en pausa,
    // también.
    fun soloAudio(activo: Boolean) {
        sinVerse = activo
        ajustarAudio()
    }

    private fun ajustarAudio() {
        val visita = abierto ?: return
        val que = visita.que as? Directo ?: return
        // Ya está como toca: si iba hacia lo otro (se volvió a ver, o dejó de verse, mientras), ya no.
        if (sinVerse == que.soloAudio) return cancelarRelevo()
        if (relevo != null) return
        val p = player
        if (sinVerse) {
            // Solo si suena en el directo, sin pausa ni retroceder: en pausa no gasta, y lo retrocedido puede no estar en
            // la lista del nuevo.
            if (p == null || !p.isPlaying || visita.directoMs != null || visita.fase != "reproduciendo") return
            // El relleno del VOD necesita la pista de vídeo. Volvemos a mirar al cambiar la lista.
            val ultimo = (p.currentManifest as? HlsManifest)?.mediaPlaylist?.segments?.lastOrNull()
            if (ultimo?.url?.startsWith("/stream/vod?") == true || SystemClock.elapsedRealtime() < visita.proximoAudioMs) return
            relevar(visita, que.copy(soloAudio = true))
            return
        }
        // Con vídeo otra vez. Si suena, con relevo. Si aún se estaba abriendo, volviendo a abrir. En pausa (los mandos
        // del sistema pueden pausarlo mientras), en pausa: lo que se veía no está en la lista del nuevo, y al reanudar la
        // página lo abre en el VOD de la emisión, como tras una pausa larga.
        val nuevo = que.copy(soloAudio = false)
        val pausado = p != null && !p.playWhenReady && visita.fase == "reproduciendo"
        if (p != null && !pausado && visita.fase == "reproduciendo") return relevar(visita, nuevo)
        val pausa = if (pausado) enOtroReproductor(visita.pausa) else null
        registrar(JSONObject().put("relevo", "reabrir").put("pausado", pausado).put("fuera", pausa?.fuera == true))
        abrirDirecto(nuevo, visita.fondo, SystemClock.elapsedRealtime(), pausa)
    }

    // El relevo: pasar a solo audio o volver al vídeo sin corte. El nuevo se abre al lado, callado, mientras el de antes
    // sigue sonando (el motor le sigue sirviendo su lista: directo.ts), y se coloca en la misma hora de los fragmentos,
    // un poco por delante. Cuando el de antes llega ahí, suena el nuevo y se suelta el de antes. Sin /info
    // bloqueante: vuelve a master.m3u8 con ABR (o live.m3u8?esperar=1 en solo audio / calidad fija).
    private fun relevar(antes: Abierto, que: Directo) {
        val r = Relevo(Abierto(que, antes.fondo, SystemClock.elapsedRealtime(), null))
        relevo = r
        registrar(JSONObject().put("relevo", "empieza").put("audio", que.soloAudio))
        val (nuevo, lista) = crearDirecto(r.visita, que)
        r.player = nuevo
        nuevo.addListener(object : Player.Listener {
            // Colocarlo al recibir la lista, antes de que siga cargando por el principio de la ventana.
            override fun onTimelineChanged(timeline: Timeline, reason: Int) {
                if (relevo === r && !r.vigilando && ventana(nuevo) != null) {
                    r.vigilando = true
                    vigilarRelevo(r)
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (relevo === r) sinRelevo(r, error.errorCodeName)
            }
        })
        nuevo.setMediaItem(sinAcelerar(lista))
        nuevo.playWhenReady = false
        nuevo.prepare()
        handler.postDelayed({ if (relevo === r) sinRelevo(r, "plazo") }, RELEVO_MAX_MS)
    }

    // Al llegar la lista se coloca y después, cada TIC_RELEVO_MS, comprueba cuándo alcanza al de antes.
    private fun vigilarRelevo(r: Relevo) {
        if (relevo !== r) return
        val nuevo = r.player ?: return
        val antes = player ?: return sinRelevo(r, "sin reproductor")
        if (r.intentos == 0) {
            if (!colocarRelevo(r, nuevo, antes)) return
        } else if (nuevo.playbackState == Player.STATE_READY) {
            val hora = horaDe(nuevo)
            val ahora = horaDe(antes)
            if (hora == null || ahora == null) return sinRelevo(r, "sin hora")
            val falta = hora - ahora
            when {
                falta < -TIC_RELEVO_MS * 2 -> {
                    if (!colocarRelevo(r, nuevo, antes)) return
                }
                falta <= 0 -> return entregar(r, falta)
                falta < TIC_RELEVO_MS -> {
                    // Android puede atender el aviso tarde. Volver a medir antes de soltar el que suena.
                    handler.postDelayed({ vigilarRelevo(r) }, falta)
                    return
                }
            }
        }
        handler.postDelayed({ vigilarRelevo(r) }, TIC_RELEVO_MS)
    }

    // Coloca al nuevo por delante o espera a que se alargue la lista. Devuelve false si se canceló el relevo.
    private fun colocarRelevo(r: Relevo, nuevo: ExoPlayer, antes: ExoPlayer): Boolean {
        val ventana = ventana(nuevo)
        val ahora = horaDe(antes)
        if (ventana == null || ventana.windowStartTimeMs == C.TIME_UNSET || ahora == null) {
            sinRelevo(r, "sin hora")
            return false
        }
        val actual = ahora - ventana.windowStartTimeMs
        val soloAudio = (r.visita.que as Directo).soloAudio
        val cargado = nuevo.bufferedPosition
        val minimo = adelantoMinimoRelevo(r.intentos, soloAudio, cargado - actual)
        if (minimo == null) {
            sinRelevo(r, "tarde")
            return false
        }
        if (esperarListaRelevo(actual, ventana.durationMs, minimo)) return true
        val inicioAudio = if (r.intentos == 0 && soloAudio) nuevo.currentPosition else null
        val posicion = posicionRelevo(
            actual,
            ventana.durationMs,
            r.visita.fragmentoMs,
            RELEVO_MAX_MS - (SystemClock.elapsedRealtime() - r.visita.inicio),
            cargadoHastaMs = cargado.takeIf { r.intentos > 0 },
            inicioAudioMs = inicioAudio,
            ultimoIntento = r.intentos >= RELEVO_INTENTOS - 1,
            // Al volver del audio se usa la última medida de vídeo de este tipo de red.
            anchoVideoBps = abierto?.medicion?.medidor?.bitrateEstimate
                ?: r.visita.medicion?.let { preferencias.getLong(it.clave, 0L) } ?: 0L,
            primerByteUs = abierto?.medicion?.medidor?.timeToFirstByteEstimateUs ?: C.TIME_UNSET,
        )
        if (posicion == null) {
            sinRelevo(r, "fuera de la lista")
            return false
        }
        r.intentos++
        if (posicion != inicioAudio) nuevo.seekTo(posicion)
        return true
    }

    // La hora (ms, la de los fragmentos) de lo que se ve.
    private fun horaDe(p: ExoPlayer): Long? {
        val ventana = ventana(p) ?: return null
        if (ventana.windowStartTimeMs == C.TIME_UNSET) return null
        return ventana.windowStartTimeMs + p.currentPosition
    }

    // El nuevo suena y el de antes se suelta. «desfase»: lo que el de antes aún no había llegado (+) o se había pasado (-).
    private fun entregar(r: Relevo, desfase: Long) {
        val nuevo = r.player ?: return
        val antes = abierto ?: return
        relevo = null
        val viejo = player
        guardarAncho(antes)
        r.visita.directoMs = antes.directoMs
        r.visita.desfaseAlEmpezar = antes.desfaseAlEmpezar
        // Al preparar en silencio ya pudo llegar onVideoInputFormatChanged, antes de conectar los avisos.
        r.visita.etiqueta = nuevo.videoFormat?.let { etiqueta(it) }
        r.visita.fase = "reproduciendo"
        abierto = r.visita
        // Conectado antes de sonar: Media3 avisa de que suena al darle, y lo que avisa (la pantalla encendida, la página)
        // es del nuevo.
        conectar(r.visita, nuevo)
        nuevo.playWhenReady = true
        viejo?.release()
        (antes.que as Directo).motor.cerrarVisita(antes.visita)
        registrar(
            JSONObject().put("relevo", "entregado").put("desfaseMs", desfase).put("intentos", r.intentos)
                .put("ms", SystemClock.elapsedRealtime() - r.visita.inicio),
        )
        cambio()
    }

    // Si aún se oye el vídeo, que siga hasta que haya pista de audio. Al encender la pantalla
    // sí hace falta imagen, así que si el relevo falló volvemos a abrir el vídeo.
    private fun sinRelevo(r: Relevo, causa: String) {
        if (relevo !== r) return
        cancelarRelevo()
        val antes = abierto ?: return
        registrar(JSONObject().put("relevo", "sin").put("causa", causa))
        val destino = r.visita.que as Directo
        if (destino.soloAudio && antes.fase == "reproduciendo" && player?.playWhenReady == true) {
            antes.proximoAudioMs = SystemClock.elapsedRealtime() + REINTENTAR_AUDIO_MS
            return
        }
        abrirDirecto(destino, antes.fondo, SystemClock.elapsedRealtime(), null)
    }

    private fun cancelarRelevo() {
        val r = relevo ?: return
        relevo = null
        r.player?.release()
        (r.visita.que as Directo).motor.cerrarVisita(r.visita.visita)
    }

    // Si ese canal ya está abierto con ese modo y sin fallos: al volver a él desde el minirreproductor no se reabre.
    fun tiene(canal: String, modo: String): Boolean {
        val visita = abierto ?: return false
        val que = visita.que as? Directo ?: return false
        return que.canal == canal && que.modo == modo && visita.fase !in FINALES
    }

    // El canal abierto, o null si no hay o es un VOD.
    val canal: String? get() = (abierto?.que as? Directo)?.canal

    // Si hay algo que ver (o que está por llegar): lo que vale la pena dejar en la esquina o en el PiP.
    val enMarcha: Boolean get() = abierto?.let { it.fase !in FINALES } == true

    // El estado otra vez, ahora (para la página que vuelve al canal).
    fun avisar() = cambio()

    // Pausar el directo es retroceder (DVR-1): al reanudar sigue donde se pausó, y «Ir al directo» vuelve a donde iba.
    // Un VOD terminado vuelve a empezar.
    fun pausar(pausa: Boolean) {
        val p = player ?: return
        val visita = abierto ?: return
        cancelarRelevo() // al reanudar, se vuelve a mirar (ajustarAudio)
        if (!pausa && visita.freno.echado) return reabrir()
        if (pausa && visita.que is Directo) {
            if (visita.directoMs == null) visita.directoMs = desfase(p)
            if (visita.pausa == null) {
                val ahora = System.currentTimeMillis()
                visita.pausa = Pausa(ahora, ahora - desfase(p))
            }
        }
        if (!pausa) visita.pausa = null
        if (!pausa && p.playbackState == Player.STATE_ENDED) p.seekTo(0)
        p.playWhenReady = !pausa
        cambio()
        if (!pausa) handler.post { if (abierto === visita) ajustarAudio() }
    }

    // Mueve la imagen «segundos». En directo (DVR-1), dentro de la ventana (la lista del empalme), en el mismo
    // reproductor: hacia atrás, hasta SUELO_FRAGMENTOS del principio; hacia delante, como mucho hasta donde iba antes de
    // retroceder. La página solo pide lo que cabe (atras, en estado()); lo de más atrás lo abre en el VOD de la emisión.
    // En un VOD, desde donde va.
    fun saltar(segundos: Double) {
        val p = player ?: return
        val visita = abierto ?: return
        if (visita.que is Vod) return irA(p.currentPosition / 1000.0 + segundos)
        if (visita.freno.echado) return reabrir(pausado = true)
        val ventana = ventana(p) ?: return
        if (relevo != null) {
            // El relevo se coloca por donde iba: se vuelve a empezar desde donde se queda.
            cancelarRelevo()
            handler.post { if (abierto === visita) ajustarAudio() }
        }
        val desde = p.currentPosition
        if (segundos < 0 && visita.directoMs == null) visita.directoMs = desfase(p)
        val directo = posicionDelDirecto(visita, ventana) ?: desde
        val destino = minOf(desde + (segundos * 1000).toLong(), directo)
            .coerceAtLeast(minOf(desde, suelo(visita)))
        if (destino >= directo - RETROCEDIDO_MS) visita.directoMs = null
        // En pausa, lo que se veía se mueve con la imagen: al reanudar tras más de un minuto, el VOD abre donde se dejó, no
        // donde se pausó. Media3 cae en el fotograma clave anterior (PREVIOUS_SYNC): ese ajuste llega después
        // (onPositionDiscontinuity). Si lo pausado estaba «fuera» (reabierto en pausa), lo que se ve es de este
        // reproductor: su hora.
        visita.pausa?.let {
            val movido = destino - desde
            val imagen = if (it.fuera) System.currentTimeMillis() - (desfase(p) - movido) else it.imagen + movido
            visita.pausa = Pausa(it.desde, imagen)
            visita.ajusteDePausa = true
        }
        irHacia(p, destino)
        cambio()
    }

    // «Ir al directo»: a donde iba antes de retroceder o pausar.
    fun alDirecto() {
        val p = player ?: return
        val visita = abierto ?: return
        if (visita.freno.echado) return reabrir()
        val ventana = ventana(p) ?: return
        val directo = posicionDelDirecto(visita, ventana) ?: return
        cancelarRelevo() // ídem: se vuelve a mirar abajo
        visita.directoMs = null
        // Sigue en el directo: sin la pausa de antes, que si no seguía contando y, al pausar otra vez y reanudar, abría el
        // VOD donde se pausó la primera vez.
        visita.pausa = null
        irHacia(p, directo)
        p.playWhenReady = true
        cambio()
        handler.post { if (abierto === visita) ajustarAudio() }
    }

    // Un VOD: a ese segundo (sin pasar del final).
    fun irA(segundos: Double) {
        val p = player ?: return
        if (abierto?.que !is Vod) return
        val fin = p.duration.takeIf { it != C.TIME_UNSET } ?: Long.MAX_VALUE
        // En un VOD, CLOSEST_SYNC puede saltar al comienzo de un fragmento
        // de 10 s. VideoVod omite lo anterior al fotograma clave dentro de él.
        p.seekTo((segundos * 1000).toLong().coerceIn(0, maxOf(0, fin - 500)))
        // seekTo ya ha fijado la posición, aunque aún falten datos. Identificar
        // este aviso para que la página no confunda el salto con un tic anterior.
        alCambiar(estado().put("saltoManual", true))
    }

    // En el directo se busca el fragmento anterior al punto pedido para no
    // acercarse al final de la ventana. Los relevos mantienen su búsqueda exacta.
    private fun irHacia(p: ExoPlayer, ms: Long) {
        p.setSeekParameters(SeekParameters.PREVIOUS_SYNC)
        p.seekTo(ms)
    }

    fun velocidad(valor: Float) {
        val p = player ?: return
        if (abierto?.que !is Vod) return
        p.setPlaybackSpeed(valor.coerceIn(0.25f, 2f))
        cambio()
    }

    // La calidad de un VOD, como la dice estado() (1080p60); null, la automática.
    fun calidad(nombre: String?) {
        val p = player ?: return
        val visita = abierto ?: return
        if (visita.que !is Vod) return
        val pista = nombre?.let { pistaVod(p.currentTracks, it) }
        val parametros = p.trackSelectionParameters.buildUpon()
        if (pista == null) {
            parametros.clearOverridesOfType(C.TRACK_TYPE_VIDEO)
            visita.calidad = null
        } else {
            parametros.setOverrideForType(pista)
            visita.calidad = nombre
        }
        p.trackSelectionParameters = parametros.build()
        cambio()
    }

    // Para los mandos del sistema: el título, el texto de debajo y la foto de «clave» (canal/<canal> o vod/<id>, como su
    // ruta en la página). Si llega antes de abrirlo, se usa al abrirlo.
    fun datos(clave: String, titulo: String, texto: String, foto: Uri?) {
        datos = clave to MediaMetadata.Builder()
            .setTitle(titulo)
            .setArtist(texto.ifEmpty { null })
            .setArtworkUri(foto)
            .build()
        val visita = abierto ?: return
        mando?.datos = datosDe(visita.que)
    }

    private fun clave(que: Que) = when (que) {
        is Directo -> "canal/${que.canal}"
        is Vod -> "vod/${que.id}"
    }

    // Lo que mandó la página para eso o, si no, el nombre del canal.
    private fun datosDe(que: Que): MediaMetadata = datos?.takeIf { it.first == clave(que) }?.second
        ?: MediaMetadata.Builder().setTitle(if (que is Directo) que.canal else Idioma.texto("Vídeo", "Video")).setArtist("GoodTTV").build()

    // La sesión es la misma para todo lo que se abra hasta soltar(): así la notificación no cambia de sesión al pasar de un
    // canal a otro. Su id, el de la visita: dos sesiones con el mismo id no pueden convivir (ReproductorActivity, al medir).
    private fun conectarMandos(visita: Abierto, nuevo: ExoPlayer) {
        val envoltorio = Mando(nuevo) { pausar(it) }
        envoltorio.datos = datosDe(visita.que)
        mando = envoltorio
        sesion?.let { return it.setPlayer(envoltorio) }
        val nueva = MediaSession.Builder(contexto, envoltorio).setId(visita.visita)
        FondoService.abrirApp(contexto)?.let { nueva.setSessionActivity(it) }
        sesion = nueva.build().also { FondoService.mandos(it.platformToken) }
    }

    fun destruir() {
        cambiosDeRed.dejar()
        soltar()
    }

    // Al retroceder se suelta Media3 antes de saber si el VOD podrá abrirse. Conservar
    // solo el identificador de la visita para poder cerrarla también desde la esquina.
    private var vuelta: Pair<Motor, String>? = null

    private fun cerrarVuelta() {
        vuelta?.let { (motor, id) -> motor.cerrarVisita(id) }
        vuelta = null
    }

    // Al cerrar de verdad, el motor ya no necesita seguir pidiendo las listas de Twitch.
    fun soltar() {
        parar()
        cerrarVuelta()
        soltarMandos()
        pararServicio()
    }

    // Deja de verse lo abierto, sin soltar el servicio ni los mandos: lo que se abre después (el VOD al retroceder) los
    // sigue usando, como entre un canal y otro.
    fun parar() {
        dejarDeReconectar()
        abierto?.let { if (it.que is Directo) vuelta = it.que.motor to it.visita }
        soltarReproductor()
    }

    private fun soltarMandos() {
        sesion?.release()
        sesion = null
        mando = null
    }

    private fun soltarReproductor() {
        cancelarRelevo()
        arranque?.interrupt()
        arranque = null
        handler.removeCallbacksAndMessages(null)
        mando?.suelto = true // el ExoPlayer liberado ya no avisa: que los mandos no lo enseñen sonando
        abierto?.let { guardarAncho(it) }
        player?.release()
        player = null
        vista.player = null
        vista.keepScreenOn = false
        abierto = null
        vodAbierto = null
    }

    // Si otro reproductor ha arrancado el servicio después (otro canal en otra actividad), el servicio es suyo.
    private fun pararServicio() {
        if (conServicio?.get() !== this) return
        FondoService.parar(contexto)
        conServicio = null
    }

    // Para la pantalla del canal: el canal, la fase, si espera datos o está en pausa, la latencia (s), la calidad y, para
    // retroceder (DVR-1), cuánto cabe en la ventana (atras, s) y si va por detrás de donde iba (retrocedido). Para la de
    // un VOD: el vídeo, la posición, la duración y hasta dónde hay datos (s), la velocidad y las calidades.
    fun estado(): JSONObject {
        val visita = abierto ?: return JSONObject().put("fase", "cerrado")
        val p = player
        val estado = JSONObject()
            .put("fase", visita.fase)
            .put("esperando", p?.playbackState == Player.STATE_BUFFERING)
            // Sin reproductor (al abrir), como se abre: reabierto en pausa, en pausa.
            .put(
                "pausado",
                if (p == null) visita.pausado else !p.playWhenReady || p.playbackState == Player.STATE_ENDED,
            )
        when (val que = visita.que) {
            is Directo -> {
                val desfase = p?.currentLiveOffset ?: C.TIME_UNSET
                val ventana = p?.let { ventana(it) }
                val directo = ventana?.let { posicionDelDirecto(visita, it) }
                estado
                    .put("canal", que.canal)
                    .put("latencia", if (desfase == C.TIME_UNSET) JSONObject.NULL else desfase / 1000.0)
                    .put("calidad", visita.etiqueta ?: JSONObject.NULL)
                    .put(
                        "atras",
                        if (p == null || ventana == null) 0.0 else maxOf(0L, p.currentPosition - suelo(visita)) / 1000.0,
                    )
                    .put("retrocedido", p != null && directo != null && p.currentPosition < directo - RETROCEDIDO_MS)
                    .put("pausadoDesde", visita.pausa?.desde ?: JSONObject.NULL)
                    .put("imagenPausada", visita.pausa?.imagen ?: JSONObject.NULL)
                    .put("pausaFuera", visita.pausa?.fuera == true)
                    .put("frenado", visita.freno.echado)
                    .put(
                        "esperaAnuncio",
                        if (visita.fase == "cargando") visita.esperaAnuncio ?: JSONObject.NULL else JSONObject.NULL,
                    )
            }
            is Vod -> estado
                .put("vod", que.id)
                .put("posicion", (p?.currentPosition ?: que.desdeMs) / 1000.0)
                .put("duracion", p?.duration?.takeIf { it != C.TIME_UNSET }?.let { it / 1000.0 } ?: JSONObject.NULL)
                .put("bufer", (p?.bufferedPosition ?: 0) / 1000.0)
                .put("velocidad", p?.playbackParameters?.speed ?: 1f)
                .put("calidades", JSONArray(visita.calidades))
                .put("calidad", visita.calidad ?: JSONObject.NULL)
                .put("sonando", p?.videoFormat?.let { etiqueta(it) } ?: JSONObject.NULL)
        }
        return estado
    }

    private fun cambio() = alCambiar(estado())

    private fun fase(visita: Abierto, fase: String) {
        visita.fase = fase
        cambio()
    }

    // La ventana del directo, si ya hay lista.
    private fun ventana(p: ExoPlayer): Timeline.Window? {
        if (p.currentTimeline.isEmpty) return null
        val ventana = p.currentTimeline.getWindow(p.currentMediaItemIndex, Timeline.Window())
        return ventana.takeIf { it.isLive && it.durationMs != C.TIME_UNSET }
    }

    private fun desfase(p: ExoPlayer): Long = p.currentLiveOffset.takeIf { it != C.TIME_UNSET } ?: DESFASE_SIN_HORA_MS

    private fun suelo(visita: Abierto) = SUELO_FRAGMENTOS * visita.fragmentoMs

    // Dónde queda, en la ventana, lo que se veía antes de retroceder: la hora de ahora menos aquel desfase. null si no se
    // ha retrocedido o la lista no trae hora.
    private fun posicionDelDirecto(visita: Abierto, ventana: Timeline.Window): Long? {
        val desfase = visita.directoMs ?: return null
        if (ventana.windowStartTimeMs == C.TIME_UNSET) return null
        return (ventana.currentUnixTimeMs - ventana.windowStartTimeMs - desfase).coerceIn(0, ventana.durationMs)
    }

    // Cada visita tiene su propio medidor. El relevo que aún no suena no sustituye al anterior y las descargas
    // pequeñas de solo audio no deciden en qué calidad abrir el vídeo.
    private class Medicion(
        val medidor: BandwidthMeter,
        val inicial: Long,
        val clave: String,
        val wifi: Network? = null,
    )

    private fun guardarAncho(visita: Abierto) {
        val medida = visita.medicion ?: return
        if (visita.fase != "reproduciendo" || visita.redCambio != null) return
        val minimo = if (medida.clave == ANCHO_DE_BANDA) 1_000_000L else 300_000L
        val actual = medida.medidor.bitrateEstimate
        if (actual > minimo && actual != medida.inicial) preferencias.edit().putLong(medida.clave, actual).apply()
    }

    // Para cambiar de canal en la misma wifi sin límite de datos, usar solo una medida
    // de vídeo reciente de esta sesión. El valor de disco puede ser de otra red.
    private fun inicioCanal(clave: String, wifi: Network?): Pair<Long, String> {
        val ultima = ultimaMedicionWifi
        val rapida = wifi != null && ultima?.wifi == wifi && (ultima.medidor as? MedidorDirecto)?.rapida() == true
        val guardado = preferencias.getLong(clave, -1L).takeIf { it >= 200_000L }
        return inicioDirecto(guardado, clave == ANCHO_MOVIL, rapida)
    }

    fun precalentar(motor: Motor, canal: String, modo: String, volver: Boolean) {
        val (clave, wifi) = conexion(contexto)
        val (_, q0) = inicioCanal(clave, wifi)
        // Oculta más de 30 s, la app deja caducar el directo. Al mostrar de
        // nuevo el DVR hay que poder cerrar también la preparación recreada.
        val retorno = if (volver) {
            val id = vuelta?.takeIf { it.first === motor }?.second ?: UUID.randomUUID().toString().replace("-", "")
            vuelta = motor to id
            "&volver=1&visita=$id"
        } else ""
        pedirAlMotor(motor, "/stream/$canal/precalentar?modo=$modo&q0=$q0$retorno")
    }

    private fun crearDirecto(visita: Abierto, que: Directo): Pair<ExoPlayer, String> {
        val (clave, wifi) = conexion(contexto)
        val (anchoInicial, q0) = inicioCanal(clave, wifi.takeIf { abierto === visita })
        val lista = listaDirecto(que.canal, que.modo, visita.visita, que.calidad, que.soloAudio, q0)
        val http = OkHttpDataSource.Factory(RedCompartida.clienteMedia)
        val nuevoMedidor = MedidorDirecto(anchoInicial)
        val fuentes = DataSource.Factory {
            EnrutadoDataSource(
                que.motor,
                PrefetchDataSource(http.createDataSource(), medidor = nuevoMedidor),
                visita.freno,
            )
        }
        if (!que.soloAudio) visita.medicion = Medicion(nuevoMedidor, anchoInicial, clave, wifi)
        val selector = DefaultTrackSelector(contexto, seleccionAdaptable())
        // Algunos dispositivos usan decodificadores distintos para 30 y 60 fps. Dejar que Media3 elija
        // entre todas las pistas compatibles, sin quedarse en 480p al arrancar con una de 30 fps.
        selector.setParameters(selector.buildUponParameters().setAllowVideoMixedDecoderSupportAdaptiveness(true))
        val nuevo = ExoPlayer.Builder(contexto)
            .setBandwidthMeter(nuevoMedidor)
            .setTrackSelector(selector)
            .setMediaSourceFactory(
                HlsMediaSource.Factory(fuentes).setLoadErrorHandlingPolicy(PoliticaCargaDirecto()),
            )
            .setLoadControl(
                DefaultLoadControl.Builder()
                    .setBufferDurationsMs(
                        MIN_BUFER_DIRECTO_MS,
                        MAX_BUFER_DIRECTO_MS,
                        BUFER_MS,
                        BUFER_TRAS_PARADA_MS,
                    )
                    .setBackBuffer(ATRAS_MS, true)
                    .build(),
            )
            .build()
        nuevo.addListener(object : Player.Listener {
            override fun onTimelineChanged(timeline: Timeline, reason: Int) {
                val medios = (nuevo.currentManifest as? HlsManifest)?.mediaPlaylist ?: return
                if (abierto === visita && sinVerse && !que.soloAudio && relevo == null) {
                    handler.post { if (abierto === visita) ajustarAudio() }
                }
                // Como Empalme.liveSegmentDuration, sin otra petición a /info ni contar los trozos de relleno.
                val duraciones = medios.segments.filterNot { it.url.startsWith("/stream/vod?") }
                    .map { it.durationUs / 1000 }.sorted()
                if (duraciones.isNotEmpty()) {
                    visita.fragmentoMs = duraciones[duraciones.size / 2]
                    nuevoMedidor.fragmentoMs = visita.fragmentoMs
                }
            }
        })
        return nuevo to lista
    }

    private fun reproducirVod(visita: Abierto, vod: Vod) {
        val desdeMs = vod.desdeMs
        val estimado = perfilRedVod(contexto, preferencias)
        val nuevoMedidor = DefaultBandwidthMeter.Builder(contexto).setInitialBitrateEstimate(estimado).build()
        visita.medicion = Medicion(nuevoMedidor, estimado, ANCHO_DE_BANDA)
        // PrefetchDataSource delante de OkHttp: si la lista maestra y la de medios ya estaban precargadas en RAM
        // (REN-5, al ver un canal o tocar un vídeo), Media3 se salta esas dos idas y vueltas HTTPS y empieza directo en
        // el primer trozo. Twitch no sirve los trozos «-unmuted» del VOD: se reescriben a «-muted.ts».
        val http = OkHttpDataSource.Factory(RedCompartida.clienteMedia)
        val conPrefetch = DataSource.Factory { PrefetchDataSource(http.createDataSource(), desdeMs) }
        val fuentes = ResolvingDataSource.Factory(conPrefetch) { spec ->
            val ruta = spec.uri.encodedPath
            if (ruta == null || !ruta.endsWith("-unmuted.ts")) spec
            else spec.withUri(spec.uri.buildUpon().encodedPath(ruta.removeSuffix("-unmuted.ts") + "-muted.ts").build())
        }
        val selector = DefaultTrackSelector(contexto, seleccionAdaptable())
        val listas = ListasVod(contexto, estimado, visita.calidad, if (vod.reanudar) desdeMs else 0L)
        val nuevo = ExoPlayer.Builder(contexto, VideoVod(contexto))
            .setBandwidthMeter(nuevoMedidor)
            .setTrackSelector(selector)
            .setMediaSourceFactory(HlsMediaSource.Factory(fuentes).setPlaylistParserFactory(listas))
            .setLoadControl(
                DefaultLoadControl.Builder()
                    .setBufferDurationsMs(15_000, 45_000, 350, 1200)
                    .setBackBuffer(ATRAS_MS, true)
                    .build(),
            )
            .build()
        nuevo.addListener(object : Player.Listener {
            // Al reintentar, aplicar la selección una sola vez cuando Media3 ya conoce sus pistas.
            private var restaurar = visita.calidad != null

            override fun onTracksChanged(tracks: Tracks) {
                if (abierto !== visita) return
                visita.calidades = tracks.groups
                    .filter { it.type == C.TRACK_TYPE_VIDEO }
                    .flatMap { g -> (0 until g.length).filter { g.isTrackSupported(it) }.map { g.getTrackFormat(it) } }
                    .sortedWith(compareByDescending<Format> { it.height }.thenByDescending { it.frameRate })
                    .mapNotNull { etiqueta(it) }
                    .distinct()
                if (restaurar && visita.calidades.isNotEmpty()) {
                    restaurar = false
                    calidad(visita.calidad)
                } else cambio()
            }
        })
        // Desde 1 ms y no desde 0: en el VOD de una emisión en curso (lista EVENT, una ventana en directo), Media3 toma el 0
        // por «sin posición» y empieza por el final (MaskingMediaSource, en Media3 1.11).
        montar(visita, nuevo, sinAcelerar(vod.lista), maxOf(1, desdeMs))
    }

    // La lista señala el primer fragmento con EXT-X-START. Sin acelerar ni frenar para acercarse al
    // directo, ni al empezar ni tras saltar (DVR-1), tampoco en el VOD que sigue grabándose (EVENT).
    private fun sinAcelerar(lista: String) = MediaItem.Builder()
        .setUri(lista)
        .setLiveConfiguration(
            MediaItem.LiveConfiguration.Builder()
                .setMinPlaybackSpeed(1f)
                .setMaxPlaybackSpeed(1f)
                .build(),
        )
        .build()

    // Lo común del directo y del VOD: el estado para la página, las marcas y lo que se registra al medir.
    private fun montar(visita: Abierto, nuevo: ExoPlayer, item: MediaItem, desdeMs: Long) {
        conectar(visita, nuevo)
        if (desdeMs == C.TIME_UNSET) nuevo.setMediaItem(item) else nuevo.setMediaItem(item, desdeMs)
        nuevo.playWhenReady = !visita.pausado
        nuevo.prepare()
        marca(visita, "reproductor")
    }

    // El reproductor de lo que se ve (al montarlo, o al entregar un relevo): en la vista, en los mandos, y con lo que
    // avisa a la página y lo que se registra.
    private fun conectar(visita: Abierto, nuevo: ExoPlayer) {
        // Un relevo cancelado no nos deja la estimación del reproductor que se descartó.
        ultimaMedicionWifi = visita.medicion?.takeIf { it.wifi != null }
        player = nuevo
        vista.player = nuevo
        if (visita.fondo) conectarMandos(visita, nuevo)
        nuevo.addAnalyticsListener(object : AnalyticsListener {
            override fun onRenderedFirstFrame(eventTime: AnalyticsListener.EventTime, output: Any, renderTimeMs: Long) =
                marca(visita, "fotograma")

            override fun onVideoDecoderInitialized(
                eventTime: AnalyticsListener.EventTime,
                decoderName: String,
                initializedTimestampMs: Long,
                initializationDurationMs: Long,
            ) {
                visita.decodificador = decoderName
            }

            override fun onVideoInputFormatChanged(
                eventTime: AnalyticsListener.EventTime,
                format: Format,
                decoderReuseEvaluation: DecoderReuseEvaluation?,
            ) {
                val nueva = etiqueta(format)
                if (nueva != null && nueva != visita.etiqueta) {
                    visita.etiqueta = nueva
                    cambio()
                }
            }

            override fun onDroppedVideoFrames(eventTime: AnalyticsListener.EventTime, droppedFrames: Int, elapsedMs: Long) {
                visita.perdidos += droppedFrames
            }

            // El primer fotograma se pinta aunque aún no reproduzca (espera a tener búfer): «reproduciendo» es cuando
            // empieza a avanzar. Mientras avanza, la pantalla no se apaga.
            override fun onIsPlayingChanged(eventTime: AnalyticsListener.EventTime, isPlaying: Boolean) {
                if (abierto !== visita) return
                vista.keepScreenOn = isPlaying
                if (isPlaying) {
                    marca(visita, "reproduciendo")
                    visita.fase = "reproduciendo"
                    visita.sonandoDesde = SystemClock.elapsedRealtime()
                    if (reconectando) dejarDeReconectar()
                    val desfaseAlEmpezar = visita.desfaseAlEmpezar ?: desfase(nuevo).also { visita.desfaseAlEmpezar = it }
                    if (recuperar && visita.que is Directo && visita.parado && desfase(nuevo) - desfaseAlEmpezar > RETRASO_MAX_MS) {
                        handler.post { reconectarYa(visita) }
                    }
                    visita.parado = false
                    // Si mientras se abría se dejó de ver la app (o volvió a verse), ahora toca.
                    handler.post { if (abierto === visita) ajustarAudio() }
                } else {
                    contarSonado(visita)
                }
                cambio()
            }

            // En pausa (reabierto tras una pausa larga, o pausado antes de empezar): reproduciendo en cuanto está listo,
            // aunque no avance.
            override fun onPlaybackStateChanged(eventTime: AnalyticsListener.EventTime, state: Int) {
                if (state == Player.STATE_BUFFERING && visita.marcas.has("fotograma")) visita.esperas++
                // Ya sonando: en solo audio no se pinta ningún fotograma, y con la pantalla apagada también puede pararse.
                if (state == Player.STATE_BUFFERING && visita.marcas.has("reproduciendo")) {
                    visita.parado = true
                    val cambio = visita.redCambio
                    if (cambio != null && SystemClock.elapsedRealtime() - cambio < TRAS_CAMBIO_DE_RED_MS) {
                        handler.post { reconectarYa(visita) }
                    }
                }
                if (state == Player.STATE_READY && !nuevo.playWhenReady) {
                    visita.fase = "reproduciendo"
                    if (reconectando) dejarDeReconectar()
                }
                cambio()
            }

            // Tras una pausa larga, lo que se estaba viendo ya no está en la lista: con «recuperar», se vuelve a abrir, en el
            // directo (y en pausa, si lo estaba: al reanudar, la página sigue donde se pausó, en el VOD de la emisión). Un VOD
            // solo para suscriptores: usher contesta 403.
            override fun onPlayerError(eventTime: AnalyticsListener.EventTime, error: PlaybackException) {
                if (abierto !== visita) return
                registrar(
                    JSONObject().put("error", error.errorCodeName).put("causa", error.cause?.javaClass?.simpleName),
                )
                val httpError = error.cause as? InvalidResponseCodeException
                val codigo = httpError?.responseCode
                val rutaError = httpError?.dataSpec?.uri?.path
                val esListaLocal =
                    httpError?.dataSpec?.uri?.host == HOST &&
                        (rutaError?.endsWith("/master.m3u8") == true || rutaError?.endsWith("/live.m3u8") == true)
                when {
                    // El motor devuelve 404 en master.m3u8 o live.m3u8 cuando Twitch confirma que el canal no emite.
                    visita.que is Directo && codigo == 404 && esListaLocal -> {
                        registrar(JSONObject().put("fin", "sin directo"))
                        rendirse(visita, "sin-directo")
                    }
                    // Sin esperar, porque no es un fallo: lo que se veía ya no está. Cuenta, por si no dejara de pasar.
                    recuperar && visita.que is Directo && intentos < ESPERAS_MS.size &&
                        error.errorCode == PlaybackException.ERROR_CODE_BEHIND_LIVE_WINDOW -> {
                        intentos++
                        val pausado = !nuevo.playWhenReady
                        handler.post { if (abierto === visita) reabrir(pausado) }
                    }
                    visita.que is Vod && codigo == 403 && visita.fase == "cargando" ->
                        rendirse(visita, "solo-suscriptores")
                    // La lista de un VOD caduca o el vídeo ya no está: otro intento con la misma daría lo mismo. La pide de
                    // nuevo la página, con «Reintentar».
                    // Si la lista sigue sin cubrir el punto guardado, Media3 ya agotó sus reintentos.
                    visita.que is Vod && (codigo in 400..499 || error.cause is ListaVodIncompleta) ->
                        rendirse(visita, "error")
                    else -> fallo(visita)
                }
            }

            // Para comprobar el relleno: los trozos del VOD que Media3 ha cargado del motor (con lo que ocupan y lo que
            // tardaron, para ver cuánto da el puente), y los fallos de carga (sin la URL, que en los fragmentos en
            // directo es de Twitch).
            override fun onLoadCompleted(
                eventTime: AnalyticsListener.EventTime,
                loadEventInfo: LoadEventInfo,
                mediaLoadData: MediaLoadData,
            ) {
                if (loadEventInfo.uri.host == HOST && loadEventInfo.uri.path == "/stream/vod" &&
                    mediaLoadData.dataType == C.DATA_TYPE_MEDIA
                ) {
                    visita.trozosVod++
                    registrar(
                        JSONObject().put("cargaVod", loadEventInfo.bytesLoaded).put("ms", loadEventInfo.loadDurationMs),
                    )
                }
            }

            override fun onLoadError(
                eventTime: AnalyticsListener.EventTime,
                loadEventInfo: LoadEventInfo,
                mediaLoadData: MediaLoadData,
                error: IOException,
                wasCanceled: Boolean,
            ) = registrar(
                JSONObject()
                    .put("errorCarga", error.javaClass.simpleName)
                    .put("tipo", mediaLoadData.dataType)
                    .put("motor", loadEventInfo.uri.host == HOST),
            )

            // El ajuste al fotograma clave de un salto en pausa (saltar): lo que se veía, adonde de verdad cae. Solo ese:
            // colocarse al abrir también salta, y no es moverse.
            override fun onPositionDiscontinuity(
                eventTime: AnalyticsListener.EventTime,
                oldPosition: Player.PositionInfo,
                newPosition: Player.PositionInfo,
                reason: Int,
            ) {
                if (abierto === visita && reason == Player.DISCONTINUITY_REASON_SEEK_ADJUSTMENT && visita.ajusteDePausa) {
                    visita.ajusteDePausa = false
                    visita.pausa?.let {
                        visita.pausa = Pausa(it.desde, it.imagen + (newPosition.positionMs - oldPosition.positionMs))
                    }
                }
                registrar(
                    JSONObject().put("salto", reason).put("deMs", oldPosition.positionMs).put("aMs", newPosition.positionMs),
                )
            }
        })
        val vod = visita.que is Vod
        handler.post(object : Runnable {
            override fun run() {
                if (abierto !== visita) return // tras un relevo, el del nuevo
                // Nada que contar: sin esto seguiría despertando a la página cada segundo sin que pase nada.
                if (visita.fase in FINALES || visita.fase == "sin-red") return
                if (!vod) {
                    muestra(visita)
                    consultarEsperaAnuncio(visita)
                    frenarPausaLarga(visita, nuevo)
                }
                cambio()
                handler.postDelayed(this, if (vod) TIC_VOD_MS else 1000)
            }
        })
    }

    // Una pausa que dura más que la lista (~100 s): lo que se veía ya no está en ella, así que seguir recargándola no sirve
    // para reanudar. La imagen y los mandos se quedan como estaban. Al reanudar en la app se vuelve a abrir el canal, y si
    // hay grabación, la página la abre donde se pausó (Canal.tsx).
    private fun frenarPausaLarga(visita: Abierto, p: ExoPlayer) {
        if (!recuperar || visita.freno.echado || visita.pausa == null || p.playWhenReady) return
        // La posición cuenta desde el principio de la lista, que avanza con el directo: en pausa baja hasta ser negativa.
        if (ventana(p) == null || p.currentPosition >= 0) return
        visita.freno.echado = true
    }

    // Al abrir dejamos que Media3 vaya al fotograma clave indicado por la lista. Solo corregimos un
    // margen anómalo, respetando los 24 s de «Sin paradas» y el arranque en el VOD de la emisión.
    private fun colocar(visita: Abierto, p: ExoPlayer, timeline: Timeline, modo: String) {
        if (visita.colocado || timeline.isEmpty) return
        val ventana = timeline.getWindow(p.currentMediaItemIndex, Timeline.Window())
        if (!ventana.isLive || ventana.durationMs == C.TIME_UNSET) return
        visita.colocado = true
        marca(visita, "lista")
        val listaMedia = (p.currentManifest as? HlsManifest)?.mediaPlaylist
        val arranqueVod = listaMedia?.segments?.lastOrNull()?.url?.startsWith("/stream/vod?") == true
        val margen = margenDirecto(modo, arranqueVod, visita.fragmentoMs)
        if (margen != null) {
            val destino = (ventana.durationMs - margen).coerceAtLeast(0L)
            if (abs(destino - p.currentPosition) > 1500) irHacia(p, destino)
        } else if (ventana.durationMs - p.currentPosition > 10_000L) {
            val destino = (ventana.durationMs - 6_000L).coerceAtLeast(0L)
            irHacia(p, destino)
        }
    }

    private fun muestra(visita: Abierto) {
        val p = player ?: return
        val contadores = p.videoDecoderCounters
        contadores?.ensureUpdated()
        val desfase = p.currentLiveOffset
        // currentPosition cuenta desde el principio de la ventana del directo, que avanza con la lista (en cuanto el
        // empalme publica sus 20 fragmentos, deja de crecer aunque el vídeo avance): «tiempo» es la posición en el
        // periodo, que solo se para si se para el vídeo.
        val ventana = p.currentTimeline.takeUnless { it.isEmpty }?.getWindow(p.currentMediaItemIndex, Timeline.Window())
        registrar(
            JSONObject()
                .put("s", segundos(visita))
                .put("estado", p.playbackState)
                .put("reproduce", p.isPlaying)
                .put("latencia", if (desfase == C.TIME_UNSET) JSONObject.NULL else desfase / 1000.0)
                .put("bufer", (p.bufferedPosition - p.currentPosition) / 1000.0)
                .put("tiempo", (p.currentPosition + (ventana?.positionInFirstPeriodMs ?: 0)) / 1000.0)
                .put("velocidad", p.playbackParameters.speed)
                .put("alto", p.videoFormat?.height ?: 0)
                .put("fps", p.videoFormat?.frameRate ?: 0)
                .put("decodificador", visita.decodificador ?: JSONObject.NULL)
                .put("pintados", contadores?.renderedOutputBufferCount ?: 0)
                .put("perdidos", visita.perdidos)
                .put("saltados", contadores?.skippedOutputBufferCount ?: 0)
                .put("esperas", visita.esperas)
                .put("trozosVod", visita.trozosVod)
                .put("marcas", visita.marcas),
        )
    }

    private fun segundos(visita: Abierto) = (SystemClock.elapsedRealtime() - visita.inicio) / 1000.0

    private fun marca(visita: Abierto, nombre: String, cuando: Long = SystemClock.elapsedRealtime()) {
        if (!visita.marcas.has(nombre)) visita.marcas.put(nombre, cuando - visita.inicio)
    }

    // Mientras el directo sigue en «cargando» más de 2 s, consulta /info?ahora=1 cada 2 s para saber si el retraso se
    // debe a un anuncio de Twitch sin VOD y mostrar los segundos restantes en la pantalla del canal.
    private fun consultarEsperaAnuncio(visita: Abierto) {
        val que = visita.que as? Directo ?: return
        if (visita.fase != "cargando") {
            visita.esperaAnuncio = null
            return
        }
        val ahora = SystemClock.elapsedRealtime()
        if (ahora - visita.inicio < 2000L || visita.consultandoAnuncio || ahora - visita.ultimaConsultaAnuncioMs < 2000L) {
            return
        }
        visita.consultandoAnuncio = true
        visita.ultimaConsultaAnuncioMs = ahora
        val ruta = "/stream/${que.canal}/info?modo=${que.modo}&visita=${visita.visita}&ahora=1"
        thread {
            val restante = try {
                val json = JSONObject(leer(que.motor, ruta))
                if (json.has("adWait") && !json.isNull("adWait")) json.getInt("adWait") else null
            } catch (_: Exception) {
                null
            }
            handler.post {
                visita.consultandoAnuncio = false
                if (abierto !== visita) return@post
                val valor = if (visita.fase == "cargando") restante else null
                if (visita.esperaAnuncio != valor) {
                    visita.esperaAnuncio = valor
                    cambio()
                }
            }
        }
    }

    // Una petición al motor fuera del hilo principal.
    private fun leer(motor: Motor, ruta: String): String {
        val fuente = MotorDataSource(motor)
        try {
            fuente.open(DataSpec(Uri.parse(ORIGEN + ruta)))
            return String(DataSourceUtil.readToEnd(fuente), Charsets.UTF_8)
        } finally {
            fuente.close()
        }
    }

    companion object {
        // Las fases sin nada en marcha ni que esperar.
        private val FINALES = setOf("sin-directo", "solo-suscriptores", "error")

        // El último que arrancó FondoService (hilo principal). Débil: lo suelta al cerrarse, pero así no lo retiene.
        private var conServicio: WeakReference<Reproductor>? = null

        internal fun pistaVod(tracks: Tracks, nombre: String): TrackSelectionOverride? {
            for (grupo in tracks.groups) {
                if (grupo.type != C.TRACK_TYPE_VIDEO) continue
                for (i in 0 until grupo.length) {
                    if (grupo.isTrackSupported(i) && etiqueta(grupo.getTrackFormat(i)) == nombre)
                        return TrackSelectionOverride(grupo.mediaTrackGroup, i)
                }
            }
            return null
        }

        // Una calidad como la nombra Twitch: el alto y los fotogramas por segundo (1080p60, 480p30).
        fun etiqueta(formato: Format): String? {
            if (formato.height <= 0) return null
            val fps = formato.frameRate
            return if (fps > 0) "${formato.height}p${fps.roundToInt()}" else "${formato.height}p"
        }

        private fun conexion(contexto: Context): Pair<String, Network?> {
            val cm = contexto.getSystemService(ConnectivityManager::class.java)
            val actual = cm?.activeNetwork
            val caps = cm?.getNetworkCapabilities(actual)
            val wifi = caps?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true
            val movil = !wifi && caps?.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) == true
            val sinLimite = wifi && caps?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) == true
            return (if (movil) ANCHO_MOVIL else ANCHO_WIFI) to actual.takeIf { sinLimite }
        }

        fun perfilRedVod(
            contexto: Context,
            preferencias: android.content.SharedPreferences =
                contexto.getSharedPreferences("reproductor", Context.MODE_PRIVATE),
        ): Long {
            val (clave, _) = conexion(contexto)
            val guardadoRed = preferencias.getLong(clave, -1L).takeIf { it >= 200_000L }
            return inicioVod(guardadoRed, clave == ANCHO_MOVIL, preferencias.getLong(ANCHO_DE_BANDA, 2_800_000L))
        }

        // Precargar en un solo POST por lotes los tokens GQL de los primeros canales visibles en Inicio.
        fun precargarTokens(motor: Motor, canales: String) {
            if (canales.isEmpty()) return
            // Las dos listas por canal solo en wifi sin límite de datos.
            val listas = if (conexion(motor.web.context).second != null) "&listas=1" else ""
            pedirAlMotor(motor, "/stream/precargar-tokens?canales=${Uri.encode(canales)}$listas")
        }

        // Reabrir conexiones ociosas a gql, usher y listas al volver a Inicio.
        fun abrirConexiones(motor: Motor) {
            pedirAlMotor(motor, "/stream/conexiones")
        }

        private fun pedirAlMotor(motor: Motor, ruta: String) {
            thread {
                val fuente = MotorDataSource(motor)
                try {
                    fuente.open(DataSpec(Uri.parse(ORIGEN + ruta)))
                    DataSourceUtil.readToEnd(fuente)
                } catch (_: IOException) {
                    // Sin adelanto.
                } finally {
                    fuente.close()
                }
            }
        }
    }
}
