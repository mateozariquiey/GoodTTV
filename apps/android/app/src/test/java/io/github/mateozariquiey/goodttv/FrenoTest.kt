package io.github.mateozariquiey.goodttv

import java.io.IOException
import java.io.InterruptedIOException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class FrenoTest {
    @Test
    fun echadoRetieneLaRecargaHastaQueMedia3InterrumpeSuHilo() {
        val freno = Freno().apply { echado = true }
        val empezo = CountDownLatch(1)
        var error: IOException? = null
        val hilo = Thread {
            empezo.countDown()
            try {
                freno.esperar()
            } catch (e: IOException) {
                error = e
            }
        }
        hilo.start()
        assertTrue(empezo.await(1, TimeUnit.SECONDS))
        hilo.join(100)
        assertTrue(hilo.isAlive)
        hilo.interrupt()
        hilo.join(1000)
        assertFalse(hilo.isAlive)
        assertTrue(error is InterruptedIOException)
    }
}
