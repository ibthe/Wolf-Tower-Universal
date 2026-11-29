package com.wolftower.app

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import kotlin.concurrent.thread

data class ServiceDiagnosticsState(
    val running: Boolean = false,
    val report: String = "",
)

object ServiceDiagnostics {
    val state = MutableStateFlow(ServiceDiagnosticsState())

    fun start(ctx: Context, config: ProfilesConfig) {
        if (state.value.running) return
        val port = DpiVpnService.diagnosticSocksPort
        if (!DpiVpnService.running.value || port <= 0) {
            state.value = ServiceDiagnosticsState(report = "Диагностика требует запущенного VPN-маршрута.")
            return
        }
        state.value = ServiceDiagnosticsState(running = true, report = "Проверка транспортов и сервисов…")
        thread(isDaemon = true, name = "transport-diagnostics") {
            val report = try { buildString {
                appendLine("TRANSPORT PROBES")
                appendLine("SOCKS endpoint: 127.0.0.1:$port")
                for (result in UdpProtocolProbes.runAll(ctx, "127.0.0.1", port)) {
                    appendLine("- ${result.name}: ${result.state} (${result.durationMs} ms) — ${result.detail}")
                }
                appendLine()
                appendLine("SERVICE PROBES (HTTPS reachability only)")
                val enabled = Settings.enabledIds(ctx)
                for (profile in config.profiles.filter { it.id in enabled }) {
                    appendLine("${profile.name}:")
                    val results = profile.probeHosts.map { host ->
                        host to Prober.measure(
                            host = host,
                            socksPort = port,
                            timeoutMs = 6000,
                            minBytes = profile.probeMinBytes,
                            budgetMs = profile.probeBudgetMs,
                        )
                    }
                    val ok = results.count { it.second.ok }
                    appendLine("  HTTPS/TLS/HTTP hosts: $ok/${results.size}")
                    appendLine(if (profile.blockQuic) "  QUIC policy: BLOCKED_BY_POLICY for this service's configured domains (TCP fallback intended)" else "  QUIC policy: not blocked by profile; generic QUIC handshake does not prove this service's playback")
                    for ((host, result) in results) {
                        appendLine("  - $host: ${if (result.ok) "PASS" else "FAIL"}; stage=${result.stage}; latency=${result.latencyMs}ms; error=${result.detail}")
                    }
                    when (profile.id) {
                        "whatsapp" -> {
                            for (host in listOf("g.whatsapp.net", "mmg.whatsapp.net")) {
                                val tcp = socksTcpConnect(port, host, 443)
                                appendLine("  $host:443 TCP CONNECT: ${if (tcp) "PASS" else "FAIL"} (Noise handshake itself is not performed)")
                            }
                            appendLine("  Noise chat handshake: NOT_RUN (TCP reachability is not a Noise handshake)")
                            appendLine("  Voice/video calls: generic STUN Binding result is reported above; WhatsApp ICE/TURN/media negotiation is NOT_RUN")
                        }
                        "youtube" -> {
                            appendLine("  YouTube player manifest and media segment: NOT_RUN (host GET probes do not prove playback)")
                        }
                        "instagram" -> {
                            appendLine("  Authenticated feed/API and media object: NOT_RUN (host GET probes do not prove account functionality)")
                        }
                    }
                }
                appendLine()
                appendLine("QUIC")
                appendLine("QUIC is tested with a QUIC v1 client over the same SOCKS5 UDP ASSOCIATE relay; PASS requires a completed QUIC v1/TLS handshake.")
                appendLine("No credentials, message contents, account identifiers or full URLs are recorded.")
            } } catch (t: Throwable) {
                "Диагностика завершилась ошибкой: ${t.javaClass.simpleName}: ${t.message}"
            }
            state.value = doneReport(report)
        }
    }

    /** Opens only a SOCKS5 TCP CONNECT to a WhatsApp host; it does not send chat or account data. */
    private fun socksTcpConnect(proxyPort: Int, host: String, targetPort: Int): Boolean {
        return try {
        java.net.Socket().use { socket ->
            socket.connect(java.net.InetSocketAddress("127.0.0.1", proxyPort), 4000)
            socket.soTimeout = 4000
            val input = java.io.DataInputStream(socket.getInputStream())
            val output = java.io.DataOutputStream(socket.getOutputStream())
            output.write(byteArrayOf(5, 1, 0))
            output.flush()
            val greeting = ByteArray(2)
            input.readFully(greeting)
            if (greeting[0].toInt() != 5 || greeting[1].toInt() != 0) return@use false
            val name = host.toByteArray(Charsets.US_ASCII)
            output.write(byteArrayOf(5, 1, 0, 3, name.size.toByte()) + name +
                byteArrayOf((targetPort ushr 8).toByte(), targetPort.toByte()))
            output.flush()
            val reply = ByteArray(4)
            input.readFully(reply)
            when (reply[3].toInt() and 255) {
                1 -> input.readFully(ByteArray(4))
                4 -> input.readFully(ByteArray(16))
                3 -> input.readFully(ByteArray(input.readUnsignedByte()))
                else -> return@use false
            }
            input.readUnsignedShort()
            reply[1].toInt() == 0
        }
        } catch (_: Exception) {
            false
        }
    }

    private fun doneReport(report: String) = ServiceDiagnosticsState(running = false, report = report)
}
