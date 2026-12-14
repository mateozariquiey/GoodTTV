package io.github.mateozariquiey.goodttv

import androidx.media3.common.C
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MedidorDirectoTest {
    @Test fun elPrimerFragmentoUsaLaUltimaMedicionDeEsaRed() {
        assertEquals(550_000L to "284x160@30", inicioDirecto(850_000L, movil = true))
        assertEquals(550_000L to "284x160@30", inicioDirecto(1_070_000L, movil = false))
        assertEquals(1_100_000L to "640x360@30", inicioDirecto(null, movil = true))
        assertEquals(1_100_000L to "640x360@30", inicioDirecto(1_150_000L, movil = false))
        assertEquals(1_100_000L to "640x360@30", inicioDirecto(8_000_000L, movil = true))
        assertEquals(2_400_000L to "852x480@30", inicioDirecto(8_000_000L, movil = false))
        assertEquals(2_400_000L to "852x480@30", inicioDirecto(45_000_000L, movil = false))
        assertEquals(14_000_000L to "1920x1080@60", inicioDirecto(null, movil = false, wifiRapida = true))
        assertEquals(1_100_000L to "640x360@30", inicioDirecto(45_000_000L, movil = true, wifiRapida = true))
    }

    @Test fun enUnaRedLentaNoSeArrancaElVodConLaMedicionDeOtraRed() {
        assertEquals(550_000L, inicioVod(850_000L, true, 12_000_000L))
        assertEquals(550_000L, inicioVod(1_070_000L, false, 12_000_000L))
        assertEquals(1_100_000L, inicioVod(1_100_000L, false, 12_000_000L))
        assertEquals(1_200_000L, inicioVod(null, true, 12_000_000L))
        assertEquals(1_500_000L, inicioVod(6_000_000L, true, 12_000_000L))
        assertEquals(12_000_000L, inicioVod(6_000_000L, false, 12_000_000L))
    }

    private fun descarga(kib: Int, mitadMs: Long, finMs: Long, esperaMs: Long = 0) =
        DescargaDirecto(0).apply {
            agregar(8 * 1024, esperaMs)
            agregar((kib / 2 - 8) * 1024, esperaMs + mitadMs)
            agregar(kib * 512, esperaMs + finMs)
        }

    @Test fun elCambioEnAltaCalidadExigeUnaDescargaRapidaReciente() {
        var ahora = 1000L
        val medidor = MedidorDirecto(40_000_000L) { ahora }
        assertFalse(medidor.rapida())
        medidor.recibido(descarga(320, 40, 90))
        ahora += 90_000
        assertTrue(medidor.rapida())
        medidor.recibido(descarga(16, 1, 3))
        ahora++
        assertFalse(medidor.rapida())
        medidor.recibido(descarga(320, 40, 90))
        assertTrue(medidor.rapida())
        medidor.recibido(descarga(320, 210, 403))
        assertFalse(medidor.rapida())
    }

    @Test fun descuentaLaEsperaDeRedSinConfundirlaConLaPublicacionDelVideo() {
        val medidor = MedidorDirecto(1_100_000) { 0L }
        assertEquals(C.TIME_UNSET, medidor.timeToFirstByteEstimateUs)
        medidor.recibido(descarga(174, 360, 720, 295))
        assertEquals(295_000L, medidor.timeToFirstByteEstimateUs)
        medidor.recibido(descarga(174, 875, 1700, 10))
        assertEquals(295_000L, medidor.timeToFirstByteEstimateUs)
        medidor.recibido(descarga(320, 45, 98, 750))
        assertEquals(400_000L, medidor.timeToFirstByteEstimateUs)
        medidor.recibido(descarga(320, 32, 71, 20))
        assertEquals(20_000L, medidor.timeToFirstByteEstimateUs)
    }

    @Test fun noConfundeElRitmoDeLaEmisionConUnaRedLenta() {
        val medidor = MedidorDirecto(1_100_000) { 0L }
        // Al abrir hay media pieza ya grabada, la segunda mitad se sigue emitiendo.
        medidor.recibido(descarga(320, 65, 1400))
        val inicial = medidor.bitrateEstimate
        assertTrue(inicial > 12_000_000L)
        medidor.recibido(descarga(840, 935, 1910))
        assertEquals(inicial, medidor.bitrateEstimate)
        // Una descarga que tarda más de la cuenta sí baja la estimación y una rápida la recupera.
        medidor.recibido(descarga(840, 1900, 4300))
        assertTrue(medidor.bitrateEstimate in 1_500_000L..1_700_000L)
        medidor.recibido(descarga(320, 60, 110))
        assertTrue(medidor.bitrateEstimate > 12_000_000L)
    }

    @Test fun unaPrecargaLentaSeMideAlDescargarlaNoAlLeerlaEnMemoria() {
        val medidor = MedidorDirecto(2_400_000) { 0L }
        medidor.recibido(descarga(16, 1, 3)) // mapa
        assertEquals(2_400_000L, medidor.bitrateEstimate)
        medidor.recibido(descarga(350, 820, 1650))
        assertTrue(medidor.bitrateEstimate in 1_700_000L..1_800_000L)
    }
}
