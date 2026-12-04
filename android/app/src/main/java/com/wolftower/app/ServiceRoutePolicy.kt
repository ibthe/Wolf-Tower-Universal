package com.wolftower.app

/**
 * Выбирает безопасную схему TCP-маршрутизации для набора приложений в одном Android TUN.
 *
 * Когда WhatsApp выбран вместе с другими сервисами, часть его Noise-соединений не несёт SNI.
 * Их невозможно надёжно отнести к WhatsApp по domain_suffix. Поэтому основной ByeDPI-процесс
 * должен оставаться без host-фильтра и использовать стратегию WhatsApp как fallback для всего
 * трафика выбранных приложений; известные домены остальных сервисов получают отдельные outbounds.
 */
internal object ServiceRoutePolicy {
    data class Plan(
        val mainSelection: List<Pair<Profile, String>>,
        val dedicatedSelection: List<Pair<Profile, String>>,
        val whatsappNoSniFallback: Boolean,
    )

    fun plan(selection: List<Pair<Profile, String>>): Plan {
        val active = selection.filter { it.second != "none" }
        val whatsapp = active.firstOrNull { it.first.id == "whatsapp" }
        if (whatsapp != null) {
            // Keep the unfiltered main process as the no-SNI/Noise fallback even when WhatsApp
            // is the only selected service. A second, dedicated worker preserves its UDP (-a1)
            // behavior and receives WhatsApp's known-domain TCP/UDP routes from sing-box.
            return Plan(
                mainSelection = listOf(whatsapp),
                dedicatedSelection = if (active.size > 1) active else listOf(whatsapp),
                whatsappNoSniFallback = active.size > 1,
            )
        }

        val dedicated = if (active.size > 1) active.filter { it.first.matchAll } else emptyList()
        return Plan(
            mainSelection = selection.filterNot { it in dedicated },
            dedicatedSelection = dedicated,
            whatsappNoSniFallback = false,
        )
    }
}
