package com.wolftower.app

import android.content.Context
import kotlinx.coroutines.flow.MutableStateFlow
import java.net.InetSocketAddress
import java.net.Socket
import java.util.concurrent.Callable
import java.util.concurrent.Executors
import kotlin.concurrent.thread

data class TpwsProbeState(
    val running: Boolean = false,
    val done: Boolean = false,
    val progress: String = "",
    val report: String = "",
)

object TpwsAutoProbe {
    val state = MutableStateFlow(TpwsProbeState())

    @Volatile private var cancelled = false
    @Volatile private var process: Process? = null
    private val completionLock = Any()

    fun cancel() {
        synchronized(completionLock) {
            cancelled = true
            runCatching { process?.destroy() }
        }
    }

    fun start(ctx: Context, profiles: List<Profile>) {
        if (state.value.running) return
        cancelled = false
        state.value = TpwsProbeState(running = true, progress = tr("Подготовка проверки tpws…"))
        thread(isDaemon = true) {
            try {
                run(ctx.applicationContext, profiles)
            } catch (t: Throwable) {
                state.value = TpwsProbeState(done = true, report = trf("Ошибка подбора tpws: {0}", t.message))
            } finally {
                runCatching { process?.destroy() }
                process = null
            }
        }
    }

    private fun run(ctx: Context, profiles: List<Profile>) {
        val candidates = TpwsArgs.autoCandidates
        val results = ArrayList<Pair<String, Pair<Int, Long>>>()
        for ((index, strategy) in candidates.withIndex()) {
            if (cancelled) break
            var ok = 0
            var latency = 0L
            var checked = 0
            var proc: Process? = null
            try {
                val port = Ports.free()
                val bin = NativeBin.file(ctx, NativeBin.TPWS)
                if (!NativeBin.available(ctx, NativeBin.TPWS)) {
                    throw IllegalStateException("tpws binary unavailable")
                }
                val started = ProcessBuilder(
                    listOf(bin.path, "--socks", "--bind-addr=127.0.0.1", "--port=$port") + TpwsArgs.forName(strategy)
                ).redirectErrorStream(true).start()
                proc = started
                process = started
                thread(isDaemon = true) {
                    runCatching { started.inputStream.bufferedReader().useLines { lines -> lines.forEach { DpiVpnService.appendLog("tpws probe: $it") } } }
                }
                if (!waitPort(port, started)) throw IllegalStateException("tpws SOCKS listener did not start")
                val hosts = profiles.flatMap { p -> p.probeHosts.map { Triple(it, p.probeMinBytes, p.probeBudgetMs) } }
                val pool = Executors.newFixedThreadPool(4)
                try {
                    val futures = hosts.map { (host, minBytes, budget) ->
                        pool.submit(Callable { Prober.measure(host, port, minBytes = minBytes, budgetMs = budget) })
                    }
                    for (future in futures) {
                        if (cancelled) break
                        val result = runCatching { future.get() }.getOrNull()
                        checked++
                        if (result?.ok == true) {
                            ok++
                            latency += result.latencyMs
                        }
                    }
                } finally {
                    pool.shutdownNow()
                }
                results.add(strategy to (ok to if (ok == 0) 0L else latency / ok))
            } catch (t: Throwable) {
                DpiVpnService.appendLog("tpws probe $strategy: ${t.message}")
                results.add(strategy to (0 to 0L))
            } finally {
                runCatching { proc?.destroy() }
                process = null
            }
            state.value = state.value.copy(progress = trf("Проверено стратегий tpws: {0}/{1}", index + 1, candidates.size))
        }
        if (cancelled) {
            state.value = TpwsProbeState(done = true, report = tr("Подбор tpws отменён; настройки не изменены"))
            return
        }
        val total = profiles.sumOf { it.probeHosts.size }
        val best = results.maxWithOrNull(compareBy<Pair<String, Pair<Int, Long>>> { it.second.first }.thenBy { -it.second.second })
        if (best == null || best.second.first == 0) {
            state.value = TpwsProbeState(done = true, report = trf("tpws: ни одна безопасная TLS/HTTP-стратегия не прошла проверку (0/{0}). Проверьте сеть, DNS и доступность тестовых узлов.", total))
            return
        }
        synchronized(completionLock) {
            if (cancelled) {
                state.value = TpwsProbeState(done = true, report = tr("Подбор tpws отменён; настройки не изменены"))
                return
            }
            Settings.setTpwsStrategy(ctx, best.first)
            state.value = TpwsProbeState(
                done = true,
                report = trf("tpws: выбрана {0} ({1}/{2} проверок, средняя задержка {3} мс). Проверялись только распознанные HTTP/TLS-подключения. Не проверены Noise, UDP, QUIC и звонки WhatsApp.", best.first, best.second.first, total, best.second.second)
            )
        }
    }

    private fun waitPort(port: Int, proc: Process): Boolean {
        val until = System.currentTimeMillis() + 2500
        while (System.currentTimeMillis() < until && !cancelled && proc.isAlive) {
            try {
                Socket().use { it.connect(InetSocketAddress("127.0.0.1", port), 200) }
                return true
            } catch (_: Exception) {
                Thread.sleep(100)
            }
        }
        return false
    }
}
