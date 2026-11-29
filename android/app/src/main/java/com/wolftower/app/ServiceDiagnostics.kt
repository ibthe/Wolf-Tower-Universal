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
                    for ((host, result) in results) {
                        appendLine("  - $host: ${if (result.ok) "PASS" else "FAIL"}; stage=${result.stage}; latency=${result.latencyMs}ms; error=${result.detail}")
                    }
                    when (profile.id) {
                        "whatsapp" -> {
                            appendLine("  Noise chat handshake: NOT_RUN (requires safe service-protocol test; HTTPS is not a chat test)")
                            appendLine("  Voice/video calls: STUN result is reported separately; ICE/media negotiation is NOT_RUN")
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

    private fun doneReport(report: String) = ServiceDiagnosticsState(running = false, report = report)
}
