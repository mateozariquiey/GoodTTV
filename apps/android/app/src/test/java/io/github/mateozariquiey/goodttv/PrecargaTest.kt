package io.github.mateozariquiey.goodttv

import okhttp3.OkHttpClient
import okhttp3.Request
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.FutureTask
import java.util.concurrent.TimeUnit

class PrecargaTest {
    private val cliente = OkHttpClient()

    // Una llamada real sin ejecutar: cancelar debe alcanzar también a OkHttp.
    private fun entrada(lista: Boolean = false) = RedCompartida.EntradaPrefetch(
        0L, 10_000L, lista, cliente.newCall(Request.Builder().url("https://example.org/").build()),
    )

    @Test fun eligeConElMismoMargenQueMedia3() {
        val tasas = listOf(6_500_000, 2_500_000, 1_500_000, 1_100_000, 700_000, null)
        assertEquals(0, indiceVideo(tasas, 10_000_000))
        assertEquals(2, indiceVideo(tasas, 2_800_000))
        assertEquals(4, indiceVideo(tasas, 1_200_000))
    }

    @Test fun enUnaRedLentaNoCaeASoloAudio() {
        assertEquals(1, indiceVideo(listOf(null, 700_000, 1_500_000), 200_000))
        assertNull(indiceVideo(listOf(null, 0), 2_000_000))
    }

    @Test fun adelantaLaPistaDelDecodificadorPrincipalCuandoLaHay() {
        val tasas = listOf(8_000_000, null, 3_100_000, 1_200_000, 630_000)
        assertEquals(3, indiceVideo(tasas, 12_000_000) { it >= 3 })
        assertEquals(4, indiceVideo(tasas, 1_000_000) { it >= 3 })
        assertEquals(3, indiceVideo(tasas, 1_000_000) { it == 3 })
        assertEquals(2, indiceVideo(tasas, 5_000_000) { false })
        assertNull(indiceVideo(listOf(null, 0), 5_000_000) { error("No hay vídeo que consultar") })
    }

    @Test fun alRetrocederCercaDelFinalNecesitaLaListaReciente() {
        val lista = entrada(lista = true)
        lista.alEmpezar(-1)
        lista.escribir(byteArrayOf(1, 2, 3), 3)
        lista.alTerminar {
            assertArrayEquals(byteArrayOf(1, 2, 3), it.readBytes())
            limiteVodMs(false, 600_000_000, 10_000_000)
        }
        assertEquals(-1L, lista.abrir(569_999))
        assertThrows(IOException::class.java) { lista.abrir(570_000) }
        assertThrows(IOException::class.java) { lista.abrir(605_000) }
        assertEquals(0L, limiteVodMs(false, 20_000_000, 10_000_000))
        assertEquals(Long.MAX_VALUE, limiteVodMs(true, 600_000_000, 10_000_000))
        // Validarla no se ha comido los bytes destinados a Media3.
        val bytes = ByteArray(3)
        assertEquals(3, lista.leer(bytes, 0, 3))
        assertArrayEquals(byteArrayOf(1, 2, 3), bytes)
    }

    @Test fun noEntregaListasTruncadas() {
        val lista = entrada(lista = true)
        lista.alEmpezar(8)
        lista.escribir(byteArrayOf(1, 2), 2)
        assertThrows(IOException::class.java) { lista.alTerminar() }
    }

    @Test fun elFragmentoEmpiezaAntesDeTerminarYElFalloNoSeConfundeConElFinal() {
        val fragmento = entrada()
        fragmento.alEmpezar(6)
        fragmento.escribir(byteArrayOf(1, 2, 3), 3)
        assertEquals(6L, fragmento.abrir(0))
        val bytes = ByteArray(5)
        assertEquals(3, fragmento.leer(bytes, 1, 4))
        assertArrayEquals(byteArrayOf(0, 1, 2, 3, 0), bytes)
        fragmento.alFallar(InterruptedIOException())
        assertThrows(IOException::class.java) { fragmento.leer(bytes, 0, 5) }
    }

    @Test fun limitaTambienCuandoFaltaContentLength() {
        assertThrows(IOException::class.java) { entrada().alEmpezar(4L * 1024 * 1024 + 1) }
        val lista = entrada(lista = true)
        lista.alEmpezar(-1)
        val bloque = ByteArray(512 * 1024)
        lista.escribir(bloque, bloque.size)
        assertThrows(IOException::class.java) { lista.escribir(bloque, 1) }
    }

    @Test fun cancelarDesbloqueaTambienUnaListaAMedias() {
        val lista = entrada(lista = true)
        lista.alEmpezar(-1)
        lista.escribir(byteArrayOf(1), 1)
        val lector = FutureTask { assertThrows(IOException::class.java) { lista.abrir(0) } }
        Thread(lector).start()
        lista.cancelar()
        lector.get(2, TimeUnit.SECONDS)
        assertTrue(lista.llamada.isCanceled())
    }

    @Test fun laInterrupcionDeMedia3SeConserva() {
        val lista = entrada(lista = true)
        try {
            Thread.currentThread().interrupt()
            assertThrows(InterruptedIOException::class.java) { lista.abrir(0) }
            assertTrue(Thread.currentThread().isInterrupted)
        } finally {
            Thread.interrupted()
        }
    }
}
