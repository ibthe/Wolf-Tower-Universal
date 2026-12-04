package com.wolftower.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.ComponentName
import android.content.Intent
import android.content.pm.ServiceInfo
import android.graphics.drawable.Icon
import android.net.ConnectivityManager
import android.net.Network
import android.net.VpnService
import android.os.Build
import android.os.ParcelFileDescriptor
import android.service.quicksettings.TileService
import kotlinx.coroutines.flow.MutableStateFlow
import java.util.concurrent.Executors
import java.util.concurrent.ScheduledExecutorService
import java.util.concurrent.TimeUnit

class DpiVpnService : VpnService() {

    companion object {
        const val ACTION_START = "com.wolftower.app.START"
        const val ACTION_STOP = "com.wolftower.app.STOP"

        private const val CHANNEL = "protection"
        private const val NOTIF_ID = 1
        private const val HEAL_COOLDOWN_MS = 30L * 60 * 1000

        val running = MutableStateFlow(false)
        @Volatile var diagnosticSocksPort: Int = 0
        val log = MutableStateFlow<List<String>>(emptyList())

        fun appendLog(s: String) {
            log.value = (log.value + s).takeLast(200)
        }

        fun clearLog() {
            log.value = emptyList()
        }
    }

    private val lock = Any()
    /** Все блокирующие операции запуска/остановки выполняются последовательно вне UI-потока. */
    private val lifecycleExecutor = Executors.newSingleThreadExecutor { task ->
        Thread(task, "wt-vpn-lifecycle").apply { isDaemon = true }
    }
    private val startLock = Any()
    @Volatile private var startupQueuedOrRunning = false
    private var tun: ParcelFileDescriptor? = null

    @Volatile
    private var byeDpi: ByeDpiProcess? = null

    /** Процесс zapret tpws или sing-box, когда выбран не ByeDPI (см. Engines). */
    @Volatile
    private var altProc: LocalProcess? = null

    /** sing-box UDP-aware gateway in front of a TCP-only ByeDPI/tpws process. */
    @Volatile
    private var transportRouter: LocalProcess? = null

    /** Способ обхода текущего сеанса: берётся один раз при запуске и не меняется, пока защита работает. */
    @Volatile
    private var activeEngine = Engines.BYEDPI
    private var shim: DohSocksShim? = null

    /** Отдельные SOCKS5 outbounds; WhatsApp использует свой worker и для UDP ASSOCIATE. */
    private val extraPorts = HashMap<String, Int>()
    private val extraProcs = HashMap<String, ByeDpiProcess>()
    private var executor: ScheduledExecutorService? = null
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    /** Порт, к которому подключается tun2socks (за ним стоит ByeDPI или DoH-прокси). Новый при каждом запуске. */
    private var socksPort = 0
    private var byePort = 0

    /** Стратегии, временно подобранные самопроверкой в этом сеансе (в настройки не записываются). */
    private val sessionOverrides = java.util.concurrent.ConcurrentHashMap<String, String>()

    @Volatile
    private var currentFp = "none"
    private val lastHeal = HashMap<String, Long>() // только из потока executor
    private lateinit var tun2socks: Tun2Socks

    override fun onCreate() {
        super.onCreate()
        tun2socks = HevTun2Socks(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            // Сериализуем STOP после уже начатого START: нельзя оставить процесс,
            // который успел открыться после того, как stopAll() уже завершился.
            runCatching {
                lifecycleExecutor.execute {
                    stopAll()
                    stopSelf(startId)
                }
            }.onFailure {
                appendLog("Не удалось поставить остановку в очередь: ${it.message}")
                stopAll()
                stopSelf(startId)
            }
            return START_NOT_STICKY
        }

        synchronized(startLock) {
            if (running.value || startupQueuedOrRunning) return START_NOT_STICKY
            startupQueuedOrRunning = true
        }
        // Foreground service должен перейти в foreground немедленно на главном потоке.
        goForeground()
        runCatching {
            lifecycleExecutor.execute {
                try {
                    startAll()
                } catch (t: Throwable) {
                    appendLog("Ошибка запуска VPN: ${t.message}")
                    fail(tr("Не удалось запустить защиту"))
                } finally {
                    synchronized(startLock) { startupQueuedOrRunning = false }
                }
            }
        }.onFailure {
            synchronized(startLock) { startupQueuedOrRunning = false }
            appendLog("Не удалось запустить фоновую задачу: ${it.message}")
            fail(tr("Не удалось запустить защиту"))
        }
        return START_NOT_STICKY
    }

    // ---------------------------------------------------------------- запуск

    private fun fail(message: String) {
        appendLog(message)
        stopAll()
        stopSelf()
    }

    private fun startAll() {
        if (running.value) return
        val engine = Engines.current(this)
        activeEngine = engine
        // Стратегии по сервисам есть только у ByeDPI. tpws и sing-box работают одной настройкой на весь трафик,
        // им от выбранных сервисов нужен лишь список приложений для туннеля.
        val args = if (engine == Engines.BYEDPI) buildByeArgs() else if (currentSelection().isEmpty()) null else emptyList()
        if (args == null) {
            fail(tr("Не выбран ни один сервис"))
            return
        }
        appendLog("Способ обхода: ${Engines.label(engine)}")

        // Для ByeDPI/tpws sing-box становится единым UDP-aware входом: TCP уходит в локальный TCP-прокси,
        // UDP — в отдельный direct/WARP outbound. Для ByeDPI основной TCP-маршрут проходит через DoH SOCKS shim.
        val tcpOnlyEngine = engine == Engines.BYEDPI || engine == Engines.TPWS
        val doh = Settings.dohEnabled(this) && !Engines.isSingBox(engine) && !tcpOnlyEngine
        sessionOverrides.clear()
        socksPort = Ports.free()
        diagnosticSocksPort = socksPort
        byePort = if (tcpOnlyEngine || doh) Ports.free() else socksPort

        if (engine == Engines.BYEDPI) {
            val proc = ByeDpiProcess(this)
            if (!proc.start(byePort, args, ::appendLog)) {
                fail(tr("ByeDPI не запустился"))
                return
            }
            synchronized(lock) { byeDpi = proc }
        } else if (engine == Engines.TPWS) {
            if (!startAltEngine(engine, byePort)) {
                fail(tr("tpws не запустился"))
                return
            }
        } else if (!startAltEngine(engine, byePort)) {
            fail(tr("Способ обхода не запустился"))
            return
        }

        val dedicated = if (engine == Engines.BYEDPI) dedicatedSelection() else emptyList()
        if (dedicated.isNotEmpty()) {
            extraPorts.clear()
            for ((profile, strategy) in dedicated) {
                val port = Ports.free()
                val extra = ByeDpiProcess(this)
                if (!extra.start(port, StrategyArgs.BASE + noUdpArgs() + StrategyArgs.forServiceWithUdp(profile.id, strategy), ::appendLog)) {
                    fail("Не удалось запустить отдельный TCP-маршрут для ${profile.name}")
                    return
                }
                extraProcs[profile.id] = extra
                extraPorts[profile.id] = port
                appendLog("${profile.name}: отдельный SOCKS5 outbound подготовлен на порту $port")
            }
        }

        if (tcpOnlyEngine) {
            val serviceRoutes = dedicated.mapNotNull { (profile, _) ->
                extraPorts[profile.id]?.let { Triple(profile.id, profile.domains, it) }
            }
            // Только основной TCP outbound ByeDPI идёт через DoH shim. Выделенные маршруты
            // сервисов без SNI (в частности WhatsApp) остаются отдельными SOCKS outbounds.
            var tcpProxyPort = byePort
            if (engine == Engines.BYEDPI) {
                // Keep the multi-IP SOCKS bridge, but respect the user's DNS mode.
                // Previously this bridge always forced DoH with no system fallback even when DoH was disabled.
                val dohEnabled = Settings.dohEnabled(this)
                val mainShim = DohSocksShim(
                    Ports.free(), byePort, ::appendLog,
                    resolver = { host -> if (dohEnabled) Doh.resolve(host) else null },
                    allowSystemDnsFallback = !dohEnabled,
                )
                if (!mainShim.start()) {
                    fail(tr("DoH-прокси не запустился"))
                    return
                }
                shim = mainShim
                tcpProxyPort = mainShim.port
                val dnsMode = if (dohEnabled) "DoH" else "системный DNS"
                appendLog("Основной TCP-маршрут: sing-box -> SOCKS ($dnsMode) :$tcpProxyPort -> ByeDPI :$byePort")
            }
            val router = LocalProcess("sing-box-transport-router")
            val whatsappUdpEnabled = "-U" !in noUdpArgs()
            // Route every UDP packet through WhatsApp only when WhatsApp is the sole VPN-selected app.
            // In a mixed TUN, keep other apps' UDP direct and use hostname-scoped WhatsApp rules.
            val whatsappUdpAllTraffic = Settings.enabledIds(this) == setOf("whatsapp")
            if (!SingBoxRunner.startTcpUdpRouter(
                    this, socksPort, tcpProxyPort, engine, router, ::appendLog,
                    serviceRoutes, whatsappUdpEnabled, whatsappUdpAllTraffic,
                )) {
                fail(tr("Не удалось запустить маршрутизатор TCP/UDP sing-box"))
                return
            }
            transportRouter = router
            appendLog("Маршруты разделены: TCP -> ${Engines.label(engine)}, UDP -> sing-box (WhatsApp UDP -> ByeDPI при включённой поддержке)")
        }

        val routes = ArrayList<ShimRoute>()
        if (doh) {
            // Сервис match_all (чат WhatsApp идёт по Noise без SNI) среди нескольких сервисов не ловится фильтром
            // --hosts, поэтому для него поднимается свой ByeDPI без фильтра, а переходник направляет в него
            // домены сервиса по имени.
            extraPorts.clear()
            for ((p, st) in dedicatedSelection()) {
                val port = Ports.free()
                val ep = ByeDpiProcess(this)
                if (!ep.start(port, StrategyArgs.BASE + noUdpArgs() + StrategyArgs.forService(p.id, st), ::appendLog)) {
                    fail(tr("ByeDPI не запустился"))
                    return
                }
                synchronized(lock) { extraProcs[p.id] = ep }
                extraPorts[p.id] = port
                routes.add(ShimRoute(p.name, p.domains.map { it.lowercase() }, port))
            }
            val s = DohSocksShim(socksPort, byePort, ::appendLog, routes)
            if (!s.start()) {
                fail(tr("DoH-прокси не запустился"))
                return
            }
            shim = s
            appendLog("DoH включён: UDP и QUIC отключены, адреса определяются через DoH")
        }

        val config = ProfilesRepository.load(this)
        val chosen = config.profiles.filter { it.id in Settings.enabledIds(this) }
        val builder = Builder()
            .setSession(getString(R.string.app_name))
            .addAddress(HevTun2Socks.TUN_ADDRESS, 32)
            .addRoute("0.0.0.0", 0)
            .addDnsServer(HevTun2Socks.MAPDNS_ADDRESS)
            .setMtu(HevTun2Socks.MTU)

        // Только выбранные сервисы идут через туннель, остальной трафик напрямую
        for (pkg in chosen.flatMap { it.packages }.distinct()) {
            try {
                builder.addAllowedApplication(pkg)
            } catch (e: Exception) {
                appendLog("Пропущено (не установлено): $pkg")
            }
        }

        val fd = builder.establish()
        if (fd == null) {
            fail(tr("Не удалось создать VPN-интерфейс"))
            return
        }
        tun = fd
        if (!tun2socks.start(fd, "127.0.0.1", socksPort, ::appendLog)) {
            fail(tr("Туннель не запустился"))
            return
        }
        setRunning(true)
        appendLog("Запущено. Сервисы: ${chosen.joinToString { it.name }}")

        currentFp = NetId.fingerprint(this)
        val ex = Executors.newSingleThreadScheduledExecutor()
        executor = ex
        ex.scheduleWithFixedDelay(safe { healthCheck() }, 3, 10, TimeUnit.MINUTES)
        registerNetworkWatcher()
    }

    /** Аргументы ByeDPI по текущим выбранным сервисам и стратегиям (учитывают текущую сеть). */
    private fun buildByeArgs(): List<String>? {
        val config = ProfilesRepository.load(this)
        val chosen = config.profiles.filter { it.id in Settings.enabledIds(this) }
        if (chosen.isEmpty()) return null
        val selection = chosen.map {
            it to (sessionOverrides[it.id] ?: Settings.strategyFor(this, it.id, config.defaultStrategy))
        }
        appendLog("Стратегии: " + selection.joinToString { "${it.first.name}=${it.second}" })

        val plan = ServiceRoutePolicy.plan(selection)
        if (plan.whatsappNoSniFallback) {
            appendLog("WhatsApp: включён no-SNI fallback через основной ByeDPI; известные домены сервисов идут отдельными маршрутами")
        }
        return StrategyArgs.BASE + noUdpArgs() + StrategyArgs.buildGroups(plan.mainSelection)
    }

    /**
     * ByeDPI -U блокирует UDP/QUIC. DoH SOCKS-переходник не реализует UDP ASSOCIATE,
     * поэтому при DoH UDP обязан блокироваться независимо от смешанного набора профилей
     * и пользовательского auto-режима: иначе UI обещал бы транспорт, который цепочка не умеет.
     */
    private fun noUdpArgs(): List<String> {
        val config = ProfilesRepository.load(this)
        val chosen = config.profiles.filter { it.id in Settings.enabledIds(this) }
        // DoH now lives inside sing-box; the old TCP-only SOCKS shim is not in the Android routed path.
        val dohRequiresUdpBlock = false
        val blockQuic = dohRequiresUdpBlock || (Settings.blockQuicPref(this) ?: chosen.all { it.blockQuic })
        return if (blockQuic) listOf("-U") else emptyList()
    }

    /**
     * Выделенные процессы для доменных маршрутов. При нескольких сервисах с WhatsApp
     * основной процесс остаётся без SNI-фильтра и использует стратегию WhatsApp как fallback;
     * известные домены каждого активного сервиса направляются в отдельный процесс.
     */
    private fun dedicatedSelection(selection: List<Pair<Profile, String>> = currentSelection()): List<Pair<Profile, String>> {
        if (activeEngine != Engines.BYEDPI) return emptyList()
        return ServiceRoutePolicy.plan(selection).dedicatedSelection
    }

    private fun currentSelection(): List<Pair<Profile, String>> {
        val config = ProfilesRepository.load(this)
        return config.profiles.filter { it.id in Settings.enabledIds(this) }.map {
            it to (sessionOverrides[it.id] ?: Settings.strategyFor(this, it.id, config.defaultStrategy))
        }
    }

    private fun setRunning(value: Boolean) {
        running.value = value
        runCatching {
            TileService.requestListeningState(this, ComponentName(this, VpnTileService::class.java))
        }
    }

    // ---------------------------------------------------------------- уведомление

    private fun goForeground() {
        try {
            val nm = getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL, tr("Защита"), NotificationManager.IMPORTANCE_LOW)
                )
            }
            val stop = PendingIntent.getService(
                this, 1,
                Intent(this, DpiVpnService::class.java).setAction(ACTION_STOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
            )
            val open = PendingIntent.getActivity(
                this, 0, Intent(this, MainActivity::class.java), PendingIntent.FLAG_IMMUTABLE
            )
            val action = Notification.Action.Builder(
                Icon.createWithResource(this, R.drawable.ic_tile), tr("Остановить"), stop
            ).build()
            val n = Notification.Builder(this, CHANNEL)
                .setContentTitle(getString(R.string.app_name))
                .setContentText(tr("Защита включена"))
                .setSmallIcon(R.drawable.ic_tile)
                .setOngoing(true)
                .setContentIntent(open)
                .addAction(action)
                .build()
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIF_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE)
            } else {
                startForeground(NOTIF_ID, n)
            }
        } catch (e: Exception) {
            appendLog("Уведомление: ${e.message}")
        }
    }

    // ---------------------------------------------------------------- фоновые проверки

    private fun safe(block: () -> Unit) = Runnable {
        try {
            block()
        } catch (_: InterruptedException) {
        } catch (t: Throwable) {
            appendLog("Ошибка фоновой задачи: ${t.message}")
        }
    }

    /** Probe all profile endpoints with the same thresholds used by AutoProbe; a homepage alone is not health. */
    private fun probeProfile(p: Profile): List<Pair<String, ProbeResult>> {
        if (p.probeHosts.isEmpty()) return emptyList()
        val pool = Executors.newFixedThreadPool(minOf(4, p.probeHosts.size))
        return try {
            val jobs = p.probeHosts.map { host ->
                host to pool.submit<ProbeResult> {
                    Prober.measure(
                        host = host,
                        socksPort = socksPort,
                        timeoutMs = 6000,
                        minBytes = p.probeMinBytes,
                        budgetMs = p.probeBudgetMs,
                    ).also { result ->
                        if (p.id == "youtube") {
                            appendLog(
                                "YouTube probe $host: SOCKS/DNS+TCP=${result.socksConnectMs}ms, " +
                                    "TLS=${result.tlsHandshakeMs}ms, HTTP first byte=${result.firstByteMs}ms, " +
                                    "stage=${result.stage}",
                            )
                        }
                    }
                }
            }
            jobs.map { (host, future) ->
                host to try { future.get() } catch (e: Exception) {
                    ProbeResult(false, stage = "PROBE_WORKER", detail = e.javaClass.simpleName)
                }
            }
        } finally {
            pool.shutdownNow()
        }
    }

    private fun profileHealthy(p: Profile, results: List<Pair<String, ProbeResult>>): Boolean {
        // Keep WhatsApp's existing availability rule unchanged; its Noise/UDP behavior is outside HTTPS probes.
        if (p.id == "whatsapp") return results.any { it.second.ok }
        return HealthProbePolicy.isHealthy(results.count { it.second.ok }, results.size)
    }

    /**
     * Самопроверка раз в 10 минут: открываются ли тестовые адреса через работающий туннель. Если сервис не
     * открывается (дважды с паузой), подбирается другая стратегия только для него и ByeDPI перезапускается.
     */
    private fun healthCheck() {
        if (!running.value || activeEngine != Engines.BYEDPI) return
        val config = ProfilesRepository.load(this)
        val chosen = config.profiles.filter { it.id in Settings.enabledIds(this) && it.probeHosts.isNotEmpty() }
        for (p in chosen) {
            val first = probeProfile(p)
            if (profileHealthy(p, first)) continue
            Thread.sleep(15_000)
            val second = probeProfile(p)
            if (profileHealthy(p, second)) continue
            val last = lastHeal[p.id] ?: 0L
            if (System.currentTimeMillis() - last < HEAL_COOLDOWN_MS) {
                appendLog("${p.name}: частичная доступность ${second.count { it.second.ok }}/${second.size}; автопереключение на паузе (cooldown)")
                continue
            }
            appendLog("${p.name}: деградация HTTPS-путей ${second.count { it.second.ok }}/${second.size}; " +
                second.filterNot { it.second.ok }.joinToString { (host, result) -> "$host=${result.stage}/${result.detail}" })
            lastHeal[p.id] = System.currentTimeMillis()
            healProfile(config, p)
        }
    }

    private fun healProfile(config: ProfilesConfig, p: Profile) {
        val current = sessionOverrides[p.id] ?: Settings.strategyFor(this, p.id, config.defaultStrategy)
        val candidates = ((if (p.matchAll) emptyList() else listOf("none")) + config.strategies).filter { it != current }
        appendLog("Проблема с ${p.name}, подбираю другую стратегию…")
        val stats = AutoProbe.scoreDetailed(this, listOf(p), candidates, { Thread.currentThread().isInterrupted }) { }
            .getValue(p.id)
        val top = AutoProbe.rank(p, stats, candidates).firstOrNull()
        if (top == null) {
            appendLog("${p.name}: ничего не помогло (возможна блокировка по IP)")
            return
        }
        // Только на время этого сеанса: кратковременный сбой сети не должен навсегда испортить настройки
        sessionOverrides[p.id] = top.strategy
        appendLog("${p.name}: временно переключено на ${top.strategy} (${top.ok}/${p.probeHosts.size}, ${top.latencyMs} мс), в настройках без изменений")
        restartByeDpi(p.id)
    }

    /** Запускает zapret tpws (SOCKS5 без root) или sing-box на локальном порту. Блокирует поток до открытия порта. */
    private fun startAltEngine(engine: String, port: Int): Boolean {
        val p = LocalProcess(if (engine == Engines.TPWS) "tpws" else "sing-box")
        val ok = if (engine == Engines.TPWS) {
            val bin = NativeBin.file(this, NativeBin.TPWS)
            if (!NativeBin.available(this, NativeBin.TPWS)) {
                appendLog("tpws не вошёл в эту сборку")
                return false
            }
            val name = Settings.tpwsStrategy(this)
            val cmd = listOf(bin.path, "--socks", "--bind-addr=127.0.0.1", "--port=$port") + TpwsArgs.forName(name)
            appendLog("Запуск tpws на порту $port: ${cmd.drop(1).joinToString(" ")}")
            p.start(cmd, port, ::appendLog)
        } else {
            SingBoxRunner.start(this, engine, port, p, ::appendLog)
        }
        if (ok) synchronized(lock) { altProc = p }
        return ok
    }

    private fun restartAltEngine(): Boolean {
        synchronized(lock) {
            altProc?.stop()
            altProc = null
        }
        return startAltEngine(activeEngine, byePort)
    }

    /** Перезапускает только ByeDPI (туннель остаётся), с актуальными стратегиями. */
    private fun restartByeDpi(changedProfileId: String? = null): Boolean {
        val args = buildByeArgs() ?: return false
        synchronized(lock) {
            byeDpi?.stop()
            val proc = ByeDpiProcess(this)
            if (!proc.start(byePort, args, ::appendLog)) {
                byeDpi = null
                return false
            }
            byeDpi = proc
            // Отдельные ByeDPI на тех же портах (переходник ходит в них по тем же адресам), с актуальными стратегиями
            for ((p, st) in dedicatedSelection().filter { changedProfileId == null || it.first.id == changedProfileId }) {
                val port = extraPorts[p.id] ?: continue
                extraProcs[p.id]?.stop()
                val ep = ByeDpiProcess(this)
                if (!ep.start(port, StrategyArgs.BASE + noUdpArgs() + StrategyArgs.forServiceWithUdp(p.id, st), ::appendLog)) {
                    extraProcs.remove(p.id)
                    return false
                }
                extraProcs[p.id] = ep
            }
        }
        return true
    }

    // ---------------------------------------------------------------- смена сети

    private fun registerNetworkWatcher() {
        try {
            val cm = getSystemService(ConnectivityManager::class.java)
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = scheduleNetworkChange()
                override fun onLost(network: Network) = scheduleNetworkChange()
            }
            netCallback = cb
            cm.registerDefaultNetworkCallback(cb)
        } catch (e: Exception) {
            appendLog("Слежение за сетью: ${e.message}")
        }
    }

    private fun unregisterNetworkWatcher() {
        val cb = netCallback ?: return
        runCatching { getSystemService(ConnectivityManager::class.java).unregisterNetworkCallback(cb) }
        netCallback = null
    }

    private fun scheduleNetworkChange() {
        try {
            executor?.schedule(safe { onNetworkChanged() }, 2, TimeUnit.SECONDS)
        } catch (_: Exception) {
        }
    }

    private fun onNetworkChanged() {
        if (!running.value) return
        val fp = NetId.fingerprint(this)
        if (fp == "none" || fp == currentFp) return
        currentFp = fp
        appendLog("Сеть сменилась: ${NetId.describe(this)}")
        // DoH-адреса и список временно недоступных IP привязаны к предыдущей сети.
        shim?.clearNetworkCache()
        when (activeEngine) {
            // стратегии для новой сети берутся из памяти, если для неё уже подбирали
            Engines.BYEDPI -> restartByeDpi()
            // WireGuard держит UDP-сокет к Cloudflare: после смены сети его проще пересоздать
            Engines.SB_WARP -> restartAltEngine()
            // tpws и sing-box (фрагменты) не привязаны к сети: новые соединения сами идут по новой
            else -> {}
        }
        executor?.schedule(safe { healthCheck() }, 20, TimeUnit.SECONDS)
    }

    // ---------------------------------------------------------------- остановка

    /** Безопасно вызывать несколько раз: каждый шаг защищён, чтобы остановка не роняла приложение. */
    private fun stopAll() {
        runCatching { executor?.shutdownNow() }
        executor = null
        unregisterNetworkWatcher()
        runCatching { tun2socks.stop() }
        runCatching { shim?.stop() }
        shim = null
        synchronized(lock) {
            runCatching { byeDpi?.stop() }
            byeDpi = null
            runCatching { transportRouter?.stop() }
            transportRouter = null
            runCatching { altProc?.stop() }
            altProc = null
            for (ep in extraProcs.values) runCatching { ep.stop() }
            extraProcs.clear()
            extraPorts.clear()
        }
        runCatching { tun?.close() }
        tun = null
        diagnosticSocksPort = 0
        runCatching { stopForeground(STOP_FOREGROUND_REMOVE) }
        if (running.value) appendLog("Остановлено")
        setRunning(false)
    }

    override fun onDestroy() {
        runCatching { lifecycleExecutor.shutdownNow() }
        stopAll()
        super.onDestroy()
    }

    override fun onRevoke() {
        stopAll()
        super.onRevoke()
    }
}
