package com.wolftower.app

import android.content.Context

/**
 * Способы обхода. ByeDPI встроен всегда (собирается через CMake). zapret tpws и sing-box появляются в
 * интерфейсе только если CI положил libtpws.so / libsingbox.so в jniLibs (см. NativeBin).
 */
object Engines {
    const val BYEDPI = "byedpi"
    const val TPWS = "tpws"
    const val SB_FRAGMENT = Settings.ENGINE_SB_FRAGMENT
    const val SB_WARP = Settings.ENGINE_SB_WARP

    val ALL = listOf(BYEDPI, TPWS, SB_FRAGMENT, SB_WARP)

    fun isSingBox(id: String) = id == SB_FRAGMENT || id == SB_WARP

    fun available(ctx: Context, id: String): Boolean = when (id) {
        BYEDPI -> true
        TPWS -> NativeBin.available(ctx, NativeBin.TPWS)
        SB_FRAGMENT, SB_WARP -> NativeBin.available(ctx, NativeBin.SINGBOX)
        else -> false
    }

    /** Сколько способов реально доступно в этой сборке (если один ByeDPI, выбор в интерфейсе не показывается). */
    fun availableCount(ctx: Context): Int = ALL.count { available(ctx, it) }

    /** Выбранный способ; если его бинарника в сборке нет, то ByeDPI. */
    fun current(ctx: Context): String = Settings.engine(ctx).takeIf { available(ctx, it) } ?: BYEDPI

    fun label(id: String): String = when (id) {
        BYEDPI -> "ByeDPI"
        TPWS -> "zapret tpws"
        SB_FRAGMENT -> "sing-box: TLS-фрагменты"
        SB_WARP -> "sing-box: WARP"
        else -> id
    }

    /**
     * Лицензии zapret и sing-box: CI кладёт их в assets/native_licenses (вместе с NATIVE_VERSIONS.txt: теги и коммиты,
     * нужные для исходного кода sing-box, распространяемого по GPL-3.0). Пусто, если движки в сборку не входили.
     */
    fun nativeLicenses(ctx: Context): String {
        val dir = "native_licenses"
        val names = try {
            ctx.assets.list(dir)?.sorted().orEmpty()
        } catch (_: Exception) {
            emptyList()
        }
        val sb = StringBuilder()
        for (n in names) {
            val text = try {
                ctx.assets.open("$dir/$n").bufferedReader().use { it.readText() }
            } catch (_: Exception) {
                continue
            }
            sb.append("\n\n=================== ").append(n).append(" ===================\n").append(text)
        }
        return sb.toString()
    }
}
