package com.wolftower.app

import java.net.ServerSocket
import kotlin.concurrent.thread
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class Socks5ReadinessTest {
    @Test
    fun acceptsAValidNoAuthenticationSocksGreeting() {
        ServerSocket(0).use { server ->
            val worker = thread(isDaemon = true) {
                server.accept().use { socket ->
                    val greeting = ByteArray(3)
                    var offset = 0
                    while (offset < greeting.size) {
                        val count = socket.getInputStream().read(greeting, offset, greeting.size - offset)
                        if (count < 0) return@use
                        offset += count
                    }
                    if (greeting.contentEquals(byteArrayOf(5, 1, 0))) {
                        socket.getOutputStream().write(byteArrayOf(5, 0))
                        socket.getOutputStream().flush()
                    }
                }
            }
            assertTrue(Socks5Readiness.isReady(port = server.localPort, timeoutMs = 1000))
            worker.join(1000)
        }
    }

    @Test
    fun rejectsAProxyThatDoesNotOfferNoAuthentication() {
        ServerSocket(0).use { server ->
            val worker = thread(isDaemon = true) {
                server.accept().use { socket ->
                    socket.getInputStream().read(ByteArray(3))
                    socket.getOutputStream().write(byteArrayOf(5, 2))
                    socket.getOutputStream().flush()
                }
            }
            assertFalse(Socks5Readiness.isReady(port = server.localPort, timeoutMs = 1000))
            worker.join(1000)
        }
    }

    @Test
    fun rejectsInvalidPortsWithoutOpeningASocket() {
        assertFalse(Socks5Readiness.isReady(port = 0))
        assertFalse(Socks5Readiness.isReady(port = 65536))
    }
}
