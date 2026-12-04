package com.wolftower.app

import java.net.InetSocketAddress
import java.net.Socket

/**
 * Проверяет не только открытый TCP-порт, но и готовность локального SOCKS5-прокси.
 * TCP accept может начаться раньше, чем прокси завершит инициализацию.
 */
internal object Socks5Readiness {
    fun isReady(host: String = "127.0.0.1", port: Int, timeoutMs: Int = 250): Boolean {
        if (port !in 1..65535 || timeoutMs <= 0) return false
        return try {
            Socket().use { socket ->
                socket.connect(InetSocketAddress(host, port), timeoutMs)
                socket.soTimeout = timeoutMs
                val output = socket.getOutputStream()
                output.write(byteArrayOf(0x05, 0x01, 0x00))
                output.flush()
                val input = socket.getInputStream()
                input.read() == 0x05 && input.read() == 0x00
            }
        } catch (_: Exception) {
            false
        }
    }
}
