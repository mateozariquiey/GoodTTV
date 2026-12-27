package io.github.mateozariquiey.goodttv

import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrlOrNull
import okhttp3.MediaType.Companion.toMediaTypeOrNull
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONException
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.IOException
import java.io.InputStream
import java.util.concurrent.atomic.AtomicInteger

// Solo Twitch y sus CDN: la página no puede usar esto como un proxy abierto.
private val PERMITIDOS = listOf("twitch.tv", "ttvnw.net", "live-video.net", "cloudfront.net")
// La precarga especulativa solo necesita los CDN de segmentos/mapas del directo (nunca twitch.tv ni cloudfront).
private val PERMITIDOS_PRECARGA = listOf("ttvnw.net", "live-video.net")

// Cabeceras de la petición original que no se reenvían: Origin y Referer son justo lo que Twitch no debe ver (la
// lista de variante da 403 con un Origin ajeno), y las demás las pone la conexión.
private val NO_REENVIAR = setOf("origin", "referer", "host", "content-length", "accept-encoding", "x-goodttv-peticion")

// Lo que un código HTTP no puede decirle a la página (web/red-nativa.ts): un 304 de Twitch o que no ha habido respuesta.
private const val CABECERA_ESTADO = "x-goodttv-estado"

// Se parsea una sola vez con el propio parser de OkHttp (HttpUrl) para evitar discrepancias de host, puerto o userinfo.
private fun validarUrl(urlTexto: String, dominios: List<String>): HttpUrl? {
    val url = urlTexto.toHttpUrlOrNull() ?: return null
    if (!url.isHttps || url.port != 443 || url.username.isNotEmpty() || url.password.isNotEmpty()) return null
    return url.takeIf { dominios.any { dom -> url.host == dom || url.host.endsWith(".$dom") } }
}

// Lo que la página pide a /red (web/red-nativa.ts): la petición original a Twitch, en JSON y en Base64, en la cabecera
// x-goodttv-peticion (shouldInterceptRequest no da el cuerpo de las peticiones). La app la hace con RedCompartida
// (OkHttp con HTTP/2, caché DNS y el mismo pool de conexiones que Media3), sin Origin, y devuelve la respuesta tal cual.
class RedNativa {
    private val enCurso = AtomicInteger()

    // Precarga especulativa del primer fragmento del directo (/red/precargar): dispara el GET en RedCompartida para que
    // Media3 lo lea directamente de RAM sin DNS, TLS ni TTFB.
    fun precargar(request: WebResourceRequest): WebResourceResponse {
        val urlTexto = request.requestHeaders.entries
            .firstOrNull { it.key.equals("x-goodttv-url", ignoreCase = true) }?.value
            ?: return vacia(400, "Bad Request")
        val url = validarUrl(urlTexto, PERMITIDOS_PRECARGA) ?: return vacia(403, "Forbidden")
        RedCompartida.precargarSegmento(url)
        return vacia(204, "No Content")
    }

    fun atender(request: WebResourceRequest): WebResourceResponse = try {
        enviar(request)
    } catch (_: JSONException) {
        vacia(400, "Bad Request")
    } catch (_: IllegalArgumentException) {
        // Una cabecera inválida, también al decodificar Base64, no debe tumbar la WebView.
        vacia(400, "Bad Request")
    }

    private fun enviar(request: WebResourceRequest): WebResourceResponse {
        val cabecera = request.requestHeaders.entries
            .firstOrNull { it.key.equals("x-goodttv-peticion", ignoreCase = true) }?.value
            ?: return vacia(400, "Bad Request")
        val peticion = JSONObject(String(Base64.decode(cabecera, Base64.DEFAULT), Charsets.UTF_8))
        val urlTexto = peticion.getString("url")
        val url = validarUrl(urlTexto, PERMITIDOS) ?: return vacia(403, "Forbidden")
        val inicio = SystemClock.elapsedRealtime()
        val simultaneas = enCurso.incrementAndGet()
        try {
            val builder = Request.Builder().url(url)
            val cabeceras = peticion.getJSONObject("headers")
            var contentType: String? = null
            for (nombre in cabeceras.keys()) {
                val baja = nombre.lowercase()
                if (baja == "content-type") contentType = cabeceras.getString(nombre)
                if (baja !in NO_REENVIAR) builder.header(nombre, cabeceras.getString(nombre))
            }
            val metodo = peticion.getString("method").uppercase()
            if (metodo !in setOf("GET", "HEAD", "POST", "PUT", "DELETE", "PATCH")) {
                return vacia(405, "Method Not Allowed")
            }
            val cuerpoPeticion = if (!peticion.isNull("body")) {
                peticion.getString("body").toRequestBody((contentType ?: "text/plain; charset=utf-8").toMediaTypeOrNull())
            } else if (metodo == "POST" || metodo == "PUT" || metodo == "PATCH") {
                ByteArray(0).toRequestBody(null)
            } else {
                null
            }
            builder.method(metodo, cuerpoPeticion)
            val respuesta = RedCompartida.cliente.newCall(builder.build()).execute()
            val estado = respuesta.code
            // Nunca la URL entera: la de usher y la de las listas llevan el token y la firma.
            Log.i(
                "GoodTTVRed",
                "${url.host} $metodo $estado ${respuesta.protocol} " +
                    "${SystemClock.elapsedRealtime() - inicio}ms simultaneas=$simultaneas hilo=${Thread.currentThread().name}",
            )
            if (estado == 304) {
                // WebResourceResponse no admite los 3xx. La página lo vuelve a poner en 304 (web/red-nativa.ts).
                respuesta.close()
                return vacia(204, "No Content", mapOf(CABECERA_ESTADO to "304"))
            }
            if (estado in 300..399) {
                respuesta.close()
                return vacia(502, "Bad Gateway")
            }
            val salida = respuesta.headers.toMultimap()
                .filterKeys { it.lowercase() !in setOf("content-encoding", "transfer-encoding", "connection") }
                .mapValues { it.value.joinToString(", ") }
            val tipo = respuesta.header("Content-Type") ?: "application/octet-stream"
            val sinCuerpo = metodo == "HEAD" || estado == 204
            val cuerpo: InputStream = if (sinCuerpo) {
                respuesta.close()
                ByteArrayInputStream(ByteArray(0))
            } else {
                respuesta.body?.byteStream() ?: run {
                    respuesta.close()
                    ByteArrayInputStream(ByteArray(0))
                }
            }
            return WebResourceResponse(
                tipo.substringBefore(';').trim(),
                Regex("charset=([^;]+)").find(tipo)?.groupValues?.get(1),
                estado,
                respuesta.message.ifBlank { "OK" },
                salida,
                cuerpo,
            )
        } catch (error: IOException) {
            Log.w("GoodTTVRed", "${url.host} falló: ${error.javaClass.simpleName}")
            return vacia(502, "Bad Gateway", mapOf(CABECERA_ESTADO to "sin-red"))
        } finally {
            enCurso.decrementAndGet()
        }
    }
}
