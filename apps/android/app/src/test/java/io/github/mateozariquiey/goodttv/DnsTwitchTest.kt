package io.github.mateozariquiey.goodttv

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.net.InetAddress
import java.net.UnknownHostException

class DnsTwitchTest {
    private val cola = mutableListOf<Runnable>()
    private var ahora = 0L
    private var llamadas = 0
    private var falla = false
    private val dns = DnsTwitch(
        ejecutar = { cola.add(it) },
        reloj = { ahora },
        resolver = {
            llamadas++
            if (falla) throw UnknownHostException()
            listOf(InetAddress.getByAddress(byteArrayOf(127, 0, 0, llamadas.toByte())))
        },
    )

    @Test fun soloUnRefrescoYLaRespuestaTardiaNoCambiaLaRedNueva() {
        val antes = dns.lookup("lista")
        ahora = 31_000
        repeat(3) { assertEquals(antes, dns.lookup("lista")) }
        assertEquals(1, cola.size)
        dns.limpiar()
        val despues = dns.lookup("lista")
        cola.single().run()
        assertEquals(despues, dns.lookup("lista"))
        assertEquals(3, llamadas)
    }

    @Test fun anteUnErrorNoProlongaLaCaducidad() {
        val antes = dns.lookup("lista")
        ahora = 30_000
        falla = true
        assertEquals(antes, dns.lookup("lista"))
        cola.single().run()
        ahora = 60_000
        assertThrows(UnknownHostException::class.java) { dns.lookup("lista") }
    }

    @Test fun elNumeroDeServidoresQuedaAcotado() {
        repeat(65) { dns.lookup("lista$it") }
        dns.lookup("lista64")
        assertEquals(65, llamadas)
        dns.lookup("lista0")
        assertEquals(66, llamadas)
    }
}
