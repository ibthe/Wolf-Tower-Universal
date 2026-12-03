package com.wolftower.app

import java.io.ByteArrayOutputStream
import java.net.InetSocketAddress
import java.net.Proxy
import java.net.Socket
import java.net.SocketTimeoutException
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/** Результат пробы с этапом отказа; detail содержит только тип ошибки, без сетевого содержимого. */
data class ProbeResult(
    val ok: Boolean,
    val latencyMs: Int = 0,
    val kbps: Int = 0,
    val stage: String = "UNKNOWN",
    val detail: String = "",
    val socksConnectMs: Int = -1,
    val tlsHandshakeMs: Int = -1,
    val firstByteMs: Int = -1,
)

/** Проверка доступности сайта через локальный SOCKS5 ByeDPI. */
object Prober {
    /** Если страница больше этого размера, она должна дойти хотя бы до него (ловит обрыв после ~16 КБ). */
    const val DEFAULT_MIN_BYTES = 40_000

    /**
     * Успех = TLS-рукопожатие прошло (с проверкой сертификата), сервер вернул успешный HTTP-статус (2xx/3xx) и
     * ответ либо дочитан до конца, либо дошёл минимум до minBytes (при budgetMs > 0 ещё и вовремя).
     * Страница, которая "замерзает"
     * на первых килобайтах (типичная блокировка), считается неуспехом.
     * Имя домена передаётся прокси без локального DNS, как это делает приложение через туннель.
     */
    fun probe(
        host: String,
        socksPort: Int,
        timeoutMs: Int = 5000,
        minBytes: Int = DEFAULT_MIN_BYTES,
        budgetMs: Int = 0,
    ): Boolean = measure(host, socksPort, timeoutMs, minBytes, budgetMs).ok

    /** То же, что [probe], но ещё меряет задержку (до готового TLS) и скорость чтения: по ним сравниваются рабочие пути. */
    fun measure(
        host: String,
        socksPort: Int,
        timeoutMs: Int = 5000,
        minBytes: Int = DEFAULT_MIN_BYTES,
        budgetMs: Int = 0,
    ): ProbeResult {
        var raw: Socket? = null
        val t0 = System.nanoTime()
        var socksConnectMs = -1
        var tlsHandshakeMs = -1
        var firstByteMs = -1
        var stage = "SOCKS_CONNECT"
        return try {
            raw = Socket(Proxy(Proxy.Type.SOCKS, InetSocketAddress("127.0.0.1", socksPort)))
            val connectStarted = System.nanoTime()
            try {
                raw.connect(InetSocketAddress.createUnresolved(host, 443), timeoutMs)
            } finally {
                socksConnectMs = ((System.nanoTime() - connectStarted) / 1_000_000).toInt()
            }
            raw.soTimeout = timeoutMs
            stage = "TLS_HANDSHAKE"
            val ssl = (SSLSocketFactory.getDefault() as SSLSocketFactory)
                .createSocket(raw, host, 443, true) as SSLSocket
            val params = ssl.sslParameters
            params.endpointIdentificationAlgorithm = "HTTPS"
            ssl.sslParameters = params
            ssl.soTimeout = timeoutMs
            val tlsStarted = System.nanoTime()
            try {
                ssl.startHandshake()
            } finally {
                tlsHandshakeMs = ((System.nanoTime() - tlsStarted) / 1_000_000).toInt()
            }
            val latencyMs = ((System.nanoTime() - t0) / 1_000_000).toInt()

            stage = "HTTP_REQUEST"
            val out = ssl.outputStream
            out.write(
                ("GET / HTTP/1.1\r\nHost: $host\r\nUser-Agent: Mozilla/5.0\r\nAccept: */*\r\n" +
                    "Accept-Encoding: identity\r\nConnection: close\r\n\r\n").toByteArray()
            )
            out.flush()

            val input = ssl.inputStream
            val buf = ByteArray(8192)
            val response = ByteArrayOutputStream()
            var total = 0
            var eof = false
            var result: Boolean? = null
            val startNs = System.nanoTime()
            while (result == null) {
                if (budgetMs > 0) {
                    val left = budgetMs - (System.nanoTime() - startNs) / 1_000_000
                    if (left <= 0) break
                    ssl.soTimeout = minOf(timeoutMs.toLong(), left).toInt().coerceAtLeast(1)
                }
                val n = try {
                    input.read(buf)
                } catch (_: SocketTimeoutException) {
                    break
                }
                if (n > 0 && firstByteMs < 0) {
                    firstByteMs = ((System.nanoTime() - startNs) / 1_000_000).toInt()
                }
                if (n < 0) {
                    eof = true
                    break
                }
                response.write(buf, 0, n)
                total += n
                result = responseState(response.toByteArray(), minBytes, eof = false)
            }
            if (result == null && eof) result = responseState(response.toByteArray(), minBytes, eof = true)
            val ok = result == true
            val readMs = maxOf(1L, (System.nanoTime() - startNs) / 1_000_000)
            ProbeResult(
                ok, latencyMs,
                if (ok) (total * 1000L / readMs / 1024).toInt() else 0,
                if (ok) "OK" else "HTTP_RESPONSE",
                if (ok) "" else "HTTP status/body incomplete or below threshold",
                socksConnectMs, tlsHandshakeMs, firstByteMs,
            )
        } catch (e: Exception) {
            ProbeResult(
                false, stage = stage, detail = e.javaClass.simpleName,
                socksConnectMs = socksConnectMs, tlsHandshakeMs = tlsHandshakeMs,
                firstByteMs = firstByteMs,
            )
        } finally {
            try {
                raw?.close()
            } catch (_: Exception) {
            }
        }
    }

    /**
     * null = читать дальше; true = ответ пригоден для проверки; false = HTTP-ошибка/некорректный ответ.
     * Учитывает статус и Content-Length, чтобы 403 и обрезанные ответы не становились ложным успехом.
     */
    private fun responseState(bytes: ByteArray, minBytes: Int, eof: Boolean): Boolean? {
        val text = bytes.toString(Charsets.ISO_8859_1)
        val split = text.indexOf("\r\n\r\n")
        if (split < 0) return if (bytes.size > 32_768 || eof) false else null
        val lines = text.substring(0, split).split("\r\n")
        val status = Regex("^HTTP/\\d(?:\\.\\d)?\\s+(\\d{3})(?:\\s|$)", RegexOption.IGNORE_CASE)
            .find(lines.firstOrNull().orEmpty())?.groupValues?.getOrNull(1)?.toIntOrNull() ?: return false
        if (status !in 200..399) return false
        val headers = lines.drop(1).mapNotNull {
            val at = it.indexOf(':')
            if (at <= 0) null else it.substring(0, at).trim().lowercase() to it.substring(at + 1).trim()
        }.toMap()
        val bodyBytes = (bytes.size - (split + 4)).toLong()
        val contentLength = headers["content-length"]?.toLongOrNull()
        val chunked = headers["transfer-encoding"]?.contains("chunked", ignoreCase = true) == true
        if (chunked) return if (bodyBytes >= minBytes.toLong()) true else if (eof) false else null
        if (contentLength != null) {
            if (bodyBytes > contentLength) return false
            if (bodyBytes == contentLength) return true
            if (eof) return false
            return if (bodyBytes >= minBytes.toLong() && bodyBytes >= contentLength) true else null
        }
        if (bodyBytes >= minBytes) return true
        return if (eof) true else null
    }
}
