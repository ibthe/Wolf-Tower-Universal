package com.wolftower.app

import android.content.Context
import android.os.Build
import android.os.PowerManager

/** Текст диагностики для поддержки. Не содержит IP-адресов, трафика и самого лицензионного ключа. */
object DiagReport {
    fun build(ctx: Context, config: ProfilesConfig): String {
        val sb = StringBuilder()
        val version = try {
            ctx.packageManager.getPackageInfo(ctx.packageName, 0).versionName
        } catch (_: Exception) {
            "?"
        }
        sb.appendLine("${ctx.getString(R.string.app_name)} $version (${ctx.packageName})")
        sb.appendLine("Android ${Build.VERSION.RELEASE} (API ${Build.VERSION.SDK_INT}), ${Build.MANUFACTURER} ${Build.MODEL}")
        sb.appendLine("Сеть: ${NetId.describe(ctx)}")
        val pm = ctx.getSystemService(PowerManager::class.java)
        sb.appendLine("Без ограничений батареи: ${pm?.isIgnoringBatteryOptimizations(ctx.packageName)}")
        sb.appendLine("Лицензия: ${LicenseManager.describe(LicenseManager.status(ctx))}")
        sb.appendLine("ID устройства: ${LicenseManager.deviceId(ctx)}")
        sb.appendLine("DoH: ${Settings.dohEnabled(ctx)}, блокировка QUIC: ${Settings.blockQuicPref(ctx) ?: "авто"}")
        sb.appendLine(
            "Способ обхода: ${Engines.label(Engines.current(ctx))} (в сборке: " +
                Engines.ALL.filter { Engines.available(ctx, it) }.joinToString { Engines.label(it) } + ")"
        )
        sb.appendLine("Защита запущена: ${DpiVpnService.running.value}")
        sb.appendLine("Маршрутизация: Android VpnService/TUN; охват зависит от выбранных приложений")
        sb.appendLine("Транспорт: DoH SOCKS-переходник не поддерживает UDP ASSOCIATE; при DoH UDP/QUIC через этот путь недоступны")
        sb.appendLine("Границы диагностики: автоподбор проверяет SOCKS/TCP/TLS/HTTP GET, но не подтверждает чат/звонки WhatsApp, видеосегменты YouTube или API/медиа Instagram")
        sb.appendLine()
        sb.appendLine("Сервисы:")
        val enabled = Settings.enabledIds(ctx)
        for (p in config.profiles) {
            val state = if (p.id in enabled) "вкл" else "выкл"
            sb.appendLine("- ${p.name}: $state, стратегия ${Settings.strategyFor(ctx, p.id, config.defaultStrategy)}")
        }
        val report = AutoProbe.state.value.report
        if (report.isNotBlank()) {
            sb.appendLine()
            sb.appendLine("Последний подбор:")
            sb.appendLine(report)
        }
        sb.appendLine()
        sb.appendLine("Лог (последние строки):")
        DpiVpnService.log.value.takeLast(40).forEach { sb.appendLine(it) }
        CrashInfo.read(ctx)?.let {
            sb.appendLine()
            sb.appendLine("Последний сбой:")
            sb.appendLine(it)
        }
        return sb.toString()
    }
}
