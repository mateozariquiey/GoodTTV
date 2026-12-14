package io.github.mateozariquiey.goodttv

import android.os.SystemClock
import okhttp3.Dns
import java.net.Inet4Address
import java.net.InetAddress
import java.net.UnknownHostException
import java.util.concurrent.Executor

// Algunos servidores de Twitch usan TTL 0. Conservamos las IP un minuto, con un refresco en
// segundo plano pasado medio minuto. Una entrada por host, incluso al pasar por muchos canales.
internal class DnsTwitch(
    private val ejecutar: Executor,
    private val resolver: (String) -> List<InetAddress> = Dns.SYSTEM::lookup,
    private val reloj: () -> Long = SystemClock::elapsedRealtime,
) : Dns {
    private class Entrada(val ips: List<InetAddress>, val cuando: Long) {
        var refrescando = false
    }

    // Cada consulta trabaja con el mapa de la red en la que se inició. Si cambia la red, una
    // respuesta que llega tarde nunca puede repoblar la caché nueva. El DNS no bloquea el mapa.
    @Volatile private var red = linkedMapOf<String, Entrada>()

    fun limpiar() {
        red = linkedMapOf()
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val cache = red
        val entrada = synchronized(cache) { cache[hostname] }
        fun consultar(): List<InetAddress> {
            val ips = resolver(hostname).sortedBy { if (it is Inet4Address) 0 else 1 }
            if (ips.isNotEmpty()) synchronized(cache) {
                if (cache[hostname] === entrada) {
                    cache[hostname] = Entrada(ips, reloj())
                    if (cache.size > 64) cache.remove(cache.keys.first())
                }
            }
            return ips
        }

        if (entrada == null) return consultar()
        val edad = reloj() - entrada.cuando
        if (edad >= 60_000) return consultar()
        if (edad >= 30_000) {
            synchronized(cache) {
                if (entrada.refrescando) return entrada.ips
                entrada.refrescando = true
            }
            ejecutar.execute {
                try {
                    consultar()
                } catch (_: UnknownHostException) {
                    // Conservar la última respuesta válida solo hasta que caduque.
                } finally {
                    synchronized(cache) { entrada.refrescando = false }
                }
            }
        }
        return entrada.ips
    }
}
