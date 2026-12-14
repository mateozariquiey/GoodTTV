package io.github.mateozariquiey.goodttv

import android.os.SystemClock
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.exoplayer.upstream.BandwidthMeter

// El medidor descuenta la espera hasta el primer byte y puede dar más de 1 Mb/s en un
// enlace de 0,85 Mb/s. Dejar margen hasta tener una descarga del nuevo reproductor.
private const val UMBRAL_RED_LENTA = 1_100_000L
private const val INICIO_RED_LENTA = 550_000L

// La precarga y la primera lista de Media3 deben elegir la misma variante.
internal fun inicioDirecto(guardado: Long?, movil: Boolean, wifiRapida: Boolean = false): Pair<Long, String> = when {
    wifiRapida && !movil -> 14_000_000L to "1920x1080@60"
    guardado != null && guardado < UMBRAL_RED_LENTA -> INICIO_RED_LENTA to "284x160@30"
    movil || guardado == null || guardado < 3_000_000L -> 1_100_000L to "640x360@30"
    else -> 2_400_000L to "852x480@30"
}

// En una grabación la primera elección cuenta para un trozo entero de unos diez segundos.
// Solo se aprovecha la última medición de otro VOD en WiFi sin indicios de red lenta.
internal fun inicioVod(guardado: Long?, movil: Boolean, ultimoVod: Long): Long = when {
    guardado != null && guardado < UMBRAL_RED_LENTA -> INICIO_RED_LENTA
    movil || (guardado != null && guardado < 2_000_000L) -> minOf(guardado ?: 1_200_000L, 1_500_000L)
    else -> ultimoVod.coerceAtLeast(1_200_000L)
}

// La primera parte de un fragmento en curso puede llegar de golpe y la última, al ritmo de la emisión.
// Cronometrar en el hilo que recibe los bytes, también cuando se guardan para leerlos luego de RAM.
internal class DescargaDirecto(private val salidaMs: Long = System.nanoTime() / 1_000_000) {
    private var inicioMs = 0L
    var bytes = 0L
        private set
    var ms = 0L
        private set
    var inicioBps = 0L
        private set
    val bps: Long get() = (bytes * 8000 / maxOf(25, ms)).coerceAtMost(60_000_000L)
    // Al abrir se puede pagar también DNS y TLS. Acotar su peso al 20 % de un fragmento típico de 2 s.
    val esperaUs: Long get() = (inicioMs - salidaMs).coerceIn(0, 400) * 1000

    fun agregar(n: Int, ahoraMs: Long = System.nanoTime() / 1_000_000) {
        if (bytes == 0L) inicioMs = ahoraMs
        bytes += n
        ms = ahoraMs - inicioMs
        if (inicioBps == 0L && bytes >= 96 * 1024) inicioBps = bps
    }
}

// Las listas locales esperan a que haya novedades. Y Twitch manda los últimos fragmentos mientras los graba.
// Contar cualquiera de esas esperas como descarga hace caer la calidad hasta 160p incluso por wifi.
@OptIn(UnstableApi::class)
internal class MedidorDirecto(
    inicial: Long,
    private val relojMs: () -> Long = SystemClock::elapsedRealtime,
) : BandwidthMeter by BandwidthMeter.NO_OP {
    @Volatile private var ancho = inicial
    @Volatile private var esperaUs = C.TIME_UNSET
    @Volatile var fragmentoMs = 2000L
    private var medido = false
    private var ultimaMedidaMs = 0L

    // El caudal inicial es una suposición. Solo una descarga real justifica empezar a 1080p.
    @Synchronized fun rapida(): Boolean =
        medido && ancho >= 20_000_000L && relojMs() - ultimaMedidaMs in 0..90_000L

    override fun getBitrateEstimate() = ancho

    // Media3 descuenta esta espera del tiempo disponible para descargar el siguiente fragmento.
    // Solo se actualiza junto con el caudal, sin contar la espera a que se publique más vídeo.
    override fun getTimeToFirstByteEstimateUs() = esperaUs

    @Synchronized fun recibido(carga: DescargaDirecto) {
        if (carga.bytes < 32 * 1024) return
        val duracion = fragmentoMs
        ancho = when {
            carga.ms > duracion * 115 / 100 -> carga.bps
            !medido -> maxOf(carga.bps, carga.inicioBps)
            carga.ms >= duracion * 45 / 100 -> return
            else -> carga.bps
        }
        esperaUs = carga.esperaUs
        ultimaMedidaMs = relojMs()
        medido = true
    }
}
