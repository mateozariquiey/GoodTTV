package io.github.mateozariquiey.goodttv

import androidx.media3.common.C
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class DirectoTest {
    @Test fun elRelevoSoloImponeAudioMientrasNoSeVeLaApp() {
        val ruta = "$ORIGEN/stream/canal"
        fun lista(calidad: String?, audio: Boolean) =
            listaDirecto("canal", "sin-paradas", "abc", calidad, audio, "640x360@30")
        for (calidad in listOf(null, "1280x720@60")) {
            assertEquals(
                "$ruta/live.m3u8?modo=sin-paradas&visita=abc&q=audio_only@0&esperar=1",
                lista(calidad, true),
            )
        }
        assertEquals(
            "$ruta/master.m3u8?modo=sin-paradas&visita=abc&q0=640x360@30",
            lista(null, false),
        )
        assertEquals(
            "$ruta/live.m3u8?modo=sin-paradas&visita=abc&q=1280x720@60&esperar=1",
            lista("1280x720@60", false),
        )
    }

    @Test fun dejaTiempoAlUltimoSaltoSiQuedanDatosYPlazo() {
        fun ultimo(fin: Long, plazo: Long = 8000) = posicionRelevo(
            28_455, 32_000, 2000, plazo, cargadoHastaMs = fin, ultimoIntento = true,
        )
        // Quedan más de tres segundos descargados, pero el salto corto anterior llegó tarde.
        assertEquals(29_655L, ultimo(32_000))
        assertEquals(28_705L, ultimo(28_955))
        assertEquals(28_655L, ultimo(32_000, 300))
        assertNull(ultimo(32_000, 100))
    }

    @Test fun soloPermiteUnSaltoExtraDeVideoDentroDeLoYaDescargado() {
        assertEquals(200L, adelantoMinimoRelevo(2, true, 0))
        assertNull(adelantoMinimoRelevo(3, true, 2500))
        assertNull(adelantoMinimoRelevo(3, false, 449))
        assertEquals(200L, adelantoMinimoRelevo(3, false, 450))
        assertNull(adelantoMinimoRelevo(4, false, 2500))
        // Quedan más de dos segundos de vídeo, pero la lista solo deja saltar 296 ms.
        val salto = requireNotNull(adelantoMinimoRelevo(3, false, 2233))
        assertEquals(1200L, salto)
        assertEquals(true, esperarListaRelevo(10_704, 12_000, salto))
        assertEquals(false, esperarListaRelevo(10_704, 14_000, salto))
    }

    @Test fun aprovechaElAudioIniciadoSoloSiEstaCercaYQuedaMargen() {
        fun situar(inicio: Long, plazo: Long = 10_000L, ventana: Long = 8000L) =
            posicionRelevo(3000, ventana, 2000, plazo, inicioAudioMs = inicio)
        assertEquals(5250L, situar(5250))
        assertEquals(4800L, situar(4700)) // insuficiente para amortiguar la espera
        assertEquals(4800L, situar(5801)) // más de medio fragmento de espera extra
        assertEquals(4800L, situar(5250, plazo = 2100))
        assertEquals(4800L, situar(5250, ventana = 6200))
        assertEquals(3450L, situar(5250, plazo = 11_900)) // lista rápida
        assertNull(situar(5250, plazo = 1700))
    }

    @Test fun ajustaSoloElPrimerIntentoAlTiempoDeLaListaYAlCaudalDelVideo() {
        fun situar(lista: Long, mbps: Long, cargado: Long? = null, audio: Boolean = false, esperaUs: Long = 100_000) =
            posicionRelevo(
                3000, 8000, 2000, 12_000 - lista,
                cargadoHastaMs = cargado, inicioAudioMs = if (audio) 0 else null, anchoVideoBps = mbps * 1_000_000,
                primerByteUs = esperaUs,
            )
        assertEquals(3450L, situar(100, 40, audio = true))
        assertEquals(4000L, situar(300, 4, audio = true))
        assertEquals(4000L, situar(251, 10, audio = true))
        assertEquals(4800L, situar(300, 2, audio = true))
        assertEquals(4450L, situar(300, 4, audio = true, esperaUs = 285_000))
        assertEquals(4450L, situar(300, 4, audio = true, esperaUs = -1))
        assertEquals(4750L, situar(500, 4, audio = true))
        assertEquals(3450L, situar(100, 40))
        assertEquals(3600L, situar(100, 20))
        assertEquals(4200L, situar(249, 10))
        assertEquals(4200L, situar(251, 10))
        assertEquals(4300L, situar(600, 10))
        assertEquals(4450L, situar(300, 4))
        assertEquals(4800L, situar(1000, 4))
        assertEquals(4800L, situar(300, 2))
        assertEquals(3200L, situar(300, 10, 3900))
        assertEquals(4800L, situar(300, 10, 3200))
    }

    @Test fun conservaLaHoraAunqueElMargenSeaMayorQueLaVentanaNueva() {
        assertEquals(3450L, posicionRelevo(3000, 8000, 2000, 11_900))
        assertEquals(4800L, posicionRelevo(3000, 8000, 2000, 11_700))
        assertEquals(3200L, posicionRelevo(3000, 8000, 2000, 10_000, cargadoHastaMs = 3900))
        assertEquals(4800L, posicionRelevo(3000, 8000, 2000, 10_000, cargadoHastaMs = 3200))
        assertEquals(7000L, posicionRelevo(6000, 8000, 2000, 10_000))
        // La otra lista aún no alcanza a la primera. No buscar hacia atrás tres veces seguidas.
        assertEquals(true, esperarListaRelevo(11_628, 12_000))
        assertEquals(false, esperarListaRelevo(11_628, 14_000))
        assertEquals(13_000L, posicionRelevo(11_628, 14_000, 2000, 11_500))
        // El anterior aún tiene que avanzar cinco segundos para llegar al segundo fragmento.
        assertEquals(2000L, posicionRelevo(-3000, 8000, 2000, 10_000))
        assertNull(posicionRelevo(-3000, 8000, 2000, 4000))
        assertNull(posicionRelevo(0, 2000, 2000, 10_000))
    }

    @Test fun laListaDelDirectoRespetaElMargenDelModoYElDelRelleno() {
        assertNull(margenDirecto("adaptativo", false, 2000))
        assertNull(margenDirecto("directo", false, 2000))
        assertEquals(16_000L, margenDirecto("adaptativo", true, 2000))
        assertEquals(24_000L, margenDirecto("sin-paradas", false, 2000))
        assertEquals(24_000L, margenDirecto("sin-paradas", true, 2000))
        assertEquals(25_000L, margenDirecto("sin-paradas", false, 10_000))
    }

    @Test fun laPoliticaDeCargaReintentaEl503LocalYConservaElLimiteEnLoDemas() {
        assertEquals(ESPERA_503_LOCAL_MS, reintentoCargaDirecto(HOST, 503, 1, 1000L, 3))
        assertEquals(
            ESPERA_503_LOCAL_MS,
            reintentoCargaDirecto(HOST, 503, MAX_REINTENTOS_503_LOCAL, 5000L, 3),
        )
        assertEquals(
            C.TIME_UNSET,
            reintentoCargaDirecto(HOST, 503, MAX_REINTENTOS_503_LOCAL + 1, 5000L, 3),
        )
        assertEquals(C.TIME_UNSET, reintentoCargaDirecto(HOST, 404, 1, C.TIME_UNSET, 3))
        assertEquals(1000L, reintentoCargaDirecto("video-weaver.jtvnw.net", 503, 1, 1000L, 3))
        assertEquals(C.TIME_UNSET, reintentoCargaDirecto("video-weaver.jtvnw.net", 503, 4, 3000L, 3))
    }
}
