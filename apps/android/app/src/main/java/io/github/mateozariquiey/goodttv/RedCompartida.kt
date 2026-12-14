package io.github.mateozariquiey.goodttv

import android.net.Uri
import android.os.SystemClock
import android.util.Log
import androidx.annotation.OptIn
import androidx.media3.common.C
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DataSource
import androidx.media3.datasource.DataSpec
import androidx.media3.datasource.TransferListener
import androidx.media3.exoplayer.hls.playlist.HlsMediaPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsMultivariantPlaylist
import androidx.media3.exoplayer.hls.playlist.HlsPlaylistParser
import okhttp3.Call
import okhttp3.Callback
import okhttp3.ConnectionPool
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okio.Buffer
import java.io.IOException
import java.io.InputStream
import java.io.InterruptedIOException
import java.util.concurrent.TimeUnit

// El motor (RedNativa) y Media3 comparten la caché DNS y las conexiones que OkHttp puede reutilizar.
// Así el motor puede adelantar la descarga mientras Media3 abre la lista y entregarle lo que ya ha llegado.
object RedCompartida {
    private const val PREFETCH_TTL_MS = 10_000L
    // Las dos listas viven lo que la URL de usher. Si el VOD aún crece, limiteVodMs protege el borde.
    private const val PREFETCH_VOD_TTL_MS = 5 * 60_000L
    // Hasta dos fragmentos (o mapa y fragmento) y cuatro listas de VOD. La caché sin consumir suma como mucho 10 MiB.
    private const val MAX_FRAGMENTO = 4 * 1024 * 1024
    private const val MAX_LISTA = 512 * 1024
    private val DOMINIOS_VOD_MEDIA = listOf("cloudfront.net", "ttvnw.net", "live-video.net")

    private val dnsConCache = DnsTwitch(ejecutar = { cliente.dispatcher.executorService.execute(it) })

    val cliente: OkHttpClient = OkHttpClient.Builder()
        .dns(dnsConCache)
        .connectionPool(ConnectionPool(12, 2, TimeUnit.MINUTES))
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(25, TimeUnit.SECONDS)
        .followRedirects(false)
        .followSslRedirects(false)
        .retryOnConnectionFailure(true)
        .build()

    // Para Media3 (fragmentos y VOD): comparte el mismo pool HTTP/2, DNS y dispatcher, pero sigue redirecciones
    // del mismo protocolo (HTTPS -> HTTPS) como hacía DefaultHttpDataSource.
    val clienteMedia: OkHttpClient = cliente.newBuilder()
        .followRedirects(true)
        .build()

    // Al cambiar de WiFi a datos o viceversa, descartamos IPs viejas y sockets colgados de la interfaz anterior.
    fun limpiarDns() {
        dnsConCache.limpiar()
        val antiguas = synchronized(precargas) {
            red = Any()
            precargas.values.toList().also { precargas.clear() }
        }
        // El aviso llega en el hilo de la pantalla. Cerrar TLS puede escribir en el socket: Android
        // lanza NetworkOnMainThreadException incluso si solo cerramos conexiones que están ociosas.
        cliente.dispatcher.executorService.execute {
            antiguas.forEach { it.cancelar() }
            cliente.connectionPool.evictAll()
        }
    }

    // Cada entrada tiene un solo lector (tomarPrecarga la saca de la caché). Buffer suelta los bloques ya leídos
    // según avanza Media3 y no necesita duplicar lo acumulado al crecer.
    internal class EntradaPrefetch(
        val creada: Long,
        val ttlMs: Long,
        val lista: Boolean,
        val llamada: Call,
    ) {
        private val lock = Object()
        private val datos = Buffer()
        private val plazo = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(PREFETCH_TTL_MS)
        private val limite = if (lista) MAX_LISTA else MAX_FRAGMENTO
        private var recibidos = 0L
        private val carga = if (lista) null else DescargaDirecto()
        private var totalEsperado = C.LENGTH_UNSET.toLong()
        private var hastaMs = Long.MAX_VALUE
        private var terminada = false
        private var error: IOException? = null

        fun alEmpezar(contentLength: Long) {
            if (contentLength > limite || contentLength == 0L) throw IOException("tamaño de precarga no válido")
            totalEsperado = contentLength
        }

        fun escribir(buf: ByteArray, n: Int) = synchronized(lock) {
            if (recibidos + n > limite) throw IOException("precarga demasiado grande")
            carga?.agregar(n)
            datos.write(buf, 0, n)
            recibidos += n
            if (!lista) lock.notifyAll()
        }

        // Las listas se validan enteras antes de entregarlas. Así una descarga cortada nunca parece un VOD más corto.
        fun alTerminar(validar: ((InputStream) -> Long)? = null) {
            if (recibidos == 0L || (totalEsperado >= 0 && recibidos != totalEsperado)) {
                throw IOException("precarga incompleta")
            }
            val hasta = validar?.invoke(datos.peek().inputStream()) ?: Long.MAX_VALUE
            synchronized(lock) {
                terminada = true
                hastaMs = hasta
                lock.notifyAll()
            }
        }

        fun medir(medidor: MedidorDirecto) = synchronized(lock) {
            if (terminada && carga != null) medidor.recibido(carga)
        }

        fun alFallar(e: IOException) = synchronized(lock) {
            error = e
            lock.notifyAll()
        }

        // El plazo de OkHttp no incluye la cola de llamadas. Si Media3 cancela, conservar la interrupción.
        private fun esperar() {
            val quedan = plazo - System.nanoTime()
            if (quedan <= 0L) throw IOException("precarga agotada")
            try {
                TimeUnit.NANOSECONDS.timedWait(lock, quedan)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                throw InterruptedIOException("interrumpido").apply { initCause(e) }
            }
        }

        fun abrir(desdeMs: Long): Long = synchronized(lock) {
            while (error == null && !terminada && (lista || datos.size == 0L)) esperar()
            error?.let { throw it }
            if (desdeMs >= hastaMs) throw IOException("lista de la emisión desactualizada")
            totalEsperado
        }

        fun leer(destino: ByteArray, offset: Int, maxLen: Int): Int = synchronized(lock) {
            while (datos.size == 0L && !terminada && error == null) esperar()
            error?.let { throw it }
            datos.read(destino, offset, maxLen)
        }

        fun cancelar() {
            alFallar(IOException("precarga cancelada"))
            llamada.cancel()
        }
    }

    private val precargas = linkedMapOf<String, EntradaPrefetch>()
    @Volatile private var red = Any()

    fun precargarSegmento(url: HttpUrl) {
        precargarEnRam(url, PREFETCH_TTL_MS)
    }

    // Solo listas, nunca los trozos de vídeo. Primero queda registrada la petición de la variante, luego se
    // desbloquea el lector de la maestra: incluso al abrir mientras se descarga no se pide dos veces la misma lista.
    @OptIn(UnstableApi::class)
    internal fun precargarVod(url: HttpUrl, listas: ListasVod, peticiones: Call.Factory = cliente) {
        val inicial = red
        precargarEnRam(url, PREFETCH_VOD_TTL_MS, inicial, peticiones) { stream ->
            val maestra = HlsPlaylistParser().parse(Uri.parse(url.toString()), stream) as? HlsMultivariantPlaylist
                ?: throw IOException("sin lista maestra")
            val indice = listas.primera(maestra) ?: throw IOException("sin variantes de vídeo")
            val uri = maestra.variants[indice].url
            val mediaUrl = uri.toString().toHttpUrlOrNull()
            if (mediaUrl != null && mediaUrl.isHttps && mediaUrl.port == 443 &&
                mediaUrl.username.isEmpty() && mediaUrl.password.isEmpty() && mediaUrl.encodedPath.endsWith(".m3u8") &&
                DOMINIOS_VOD_MEDIA.any { dom -> mediaUrl.host == dom || mediaUrl.host.endsWith(".$dom") }
            ) {
                // En el DVR, al renovar la maestra cambia su URL, pero la de medios se repite
                // aunque la grabación haya crecido desde la última consulta.
                precargarEnRam(mediaUrl, PREFETCH_VOD_TTL_MS, inicial, peticiones, renovar = true) { cuerpo ->
                    val medios = HlsPlaylistParser(maestra, null).parse(uri, cuerpo) as? HlsMediaPlaylist
                        ?: throw IOException("sin lista de medios")
                    if (medios.segments.isEmpty() || medios.targetDurationUs <= 0L) throw IOException("lista incompleta")
                    limiteVodMs(medios.hasEndTag, medios.durationUs, medios.targetDurationUs)
                }
            }
            Long.MAX_VALUE
        }
    }

    private fun precargarEnRam(
        url: HttpUrl,
        ttlMs: Long,
        inicial: Any = red,
        peticiones: Call.Factory = cliente,
        renovar: Boolean = false,
        validar: ((InputStream) -> Long)? = null,
    ) {
        val clave = url.toString()
        val ahora = SystemClock.elapsedRealtime()
        val lista = validar != null
        val call = peticiones.newCall(Request.Builder().url(url).get().build())
        call.timeout().timeout(PREFETCH_TTL_MS, TimeUnit.MILLISECONDS)
        val entrada = EntradaPrefetch(ahora, ttlMs, lista, call)
        synchronized(precargas) {
            // Una maestra que terminó justo al cambiar de red tampoco puede guardar su lista hija.
            if (red !== inicial) return
            precargas.values.removeAll {
                val caducada = ahora - it.creada >= it.ttlMs
                if (caducada) it.cancelar()
                caducada
            }
            if (renovar) precargas.remove(clave)?.cancelar()
            else if (clave in precargas) return
            val delMismoTipo = precargas.values.filter { it.lista == lista }
            if (delMismoTipo.size >= (if (lista) 4 else 2)) {
                val vieja = delMismoTipo.first()
                precargas.values.remove(vieja)
                vieja.cancelar()
            }
            precargas[clave] = entrada
        }
        call.enqueue(object : Callback {
            override fun onFailure(call: Call, e: IOException) {
                synchronized(precargas) { precargas.remove(clave, entrada) }
                entrada.alFallar(e)
            }

            override fun onResponse(call: Call, response: Response) {
                try {
                    response.use { res ->
                        if (res.code != 200) throw IOException("HTTP ${res.code}")
                        val body = res.body ?: throw IOException("precarga vacía")
                        entrada.alEmpezar(body.contentLength())
                        val stream = body.byteStream()
                        val tmp = ByteArray(32 * 1024)
                        while (true) {
                            val n = stream.read(tmp)
                            if (n < 0) break
                            entrada.escribir(tmp, n)
                        }
                        if (call.isCanceled()) throw IOException("precarga cancelada")
                        entrada.alTerminar(validar)
                    }
                } catch (e: IOException) {
                    onFailure(call, e)
                } catch (_: RuntimeException) {
                    // Datos HLS inválidos (p. ej., una resolución fuera de rango) no deben tumbar el hilo de OkHttp.
                    onFailure(call, IOException("precarga no válida"))
                }
            }
        })
    }

    internal fun tomarPrecarga(url: String): EntradaPrefetch? {
        val entrada = synchronized(precargas) {
            if (precargas.isEmpty()) return null
            precargas.remove(url) ?: precargas.remove(url.toHttpUrlOrNull()?.toString() ?: return null)
        } ?: return null
        if (SystemClock.elapsedRealtime() - entrada.creada >= entrada.ttlMs) {
            entrada.cancelar()
            return null
        }
        return entrada
    }
}

// DataSource que envuelve OkHttpDataSource y sirve directamente desde la precarga en RAM cuando coincide el fragmento.
// Solo reenvía los TransferListener a http (no a los bytes ya leídos en RAM) para que DefaultBandwidthMeter mida la
// velocidad real de la red en el siguiente fragmento sin confundir una lectura en memoria en 3G con fibra óptica.
@OptIn(UnstableApi::class)
internal class PrefetchDataSource(
    private val http: DataSource,
    private val desdeMs: Long = 0L,
    private val medidor: MedidorDirecto? = null,
) : DataSource {
    private var entrada: RedCompartida.EntradaPrefetch? = null
    private var spec: DataSpec? = null
    private var pos = 0
    private var usandoHttp = false
    private var carga: DescargaDirecto? = null

    override fun addTransferListener(transferListener: TransferListener) {
        http.addTransferListener(transferListener)
    }

    override fun open(dataSpec: DataSpec): Long {
        spec = dataSpec
        pos = 0
        carga = null
        if (dataSpec.position == 0L && dataSpec.length == C.LENGTH_UNSET.toLong()) {
            val hit = RedCompartida.tomarPrecarga(dataSpec.uri.toString())
            if (hit != null) {
                try {
                    val len = hit.abrir(desdeMs)
                    entrada = hit
                    usandoHttp = false
                    Log.i("GoodTTVRed", "prefetch-hit ${dataSpec.uri.host}")
                    return len
                } catch (e: IOException) {
                    hit.cancelar()
                    // También el timeout de OkHttp es InterruptedIOException, pero solo Media3 interrumpe este hilo.
                    if (Thread.currentThread().isInterrupted) throw e
                }
            }
            if (medidor != null) carga = DescargaDirecto()
        }
        usandoHttp = true
        return http.open(dataSpec)
    }

    override fun read(buffer: ByteArray, offset: Int, length: Int): Int {
        if (length == 0) return 0
        if (usandoHttp) {
            val n = http.read(buffer, offset, length)
            val actual = carga
            if (actual != null && medidor != null) {
                if (n > 0) actual.agregar(n)
                if (n == C.RESULT_END_OF_INPUT) {
                    medidor.recibido(actual)
                    carga = null
                }
            }
            return n
        }
        val e = entrada ?: return C.RESULT_END_OF_INPUT
        try {
            val n = e.leer(buffer, offset, length)
            if (n > 0) pos += n
            if (n == C.RESULT_END_OF_INPUT && medidor != null) e.medir(medidor)
            return n
        } catch (error: IOException) {
            if (Thread.currentThread().isInterrupted) throw error
            // Solo el mapa o fragmento inmutable del directo se entrega en streaming. Retomarlo por HTTP desde
            // el primer byte que falta, incluso si se agotó el límite de RAM sin Content-Length.
            e.cancelar()
            entrada = null
            usandoHttp = true
            http.open(checkNotNull(spec).subrange(pos.toLong()))
            return http.read(buffer, offset, length)
        }
    }

    override fun getUri(): Uri? = if (usandoHttp) http.uri else spec?.uri

    override fun getResponseHeaders(): Map<String, List<String>> =
        if (usandoHttp) http.responseHeaders else emptyMap()

    override fun close() {
        if (usandoHttp) {
            http.close()
            usandoHttp = false
        } else {
            entrada?.cancelar()
            entrada = null
        }
        spec = null
    }
}
