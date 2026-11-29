package com.wolftower.app

/**
 * tpws стратегии. Обычные варианты работают только с распознанными HTTP/TLS запросами:
 * tpws не включает split-any-protocol по умолчанию. Экспериментальные варианты вынесены отдельно.
 */
object TpwsArgs {
    const val DEFAULT = "tls-split1"

    private val safe = linkedMapOf(
        "tls-split1" to listOf("--split-pos=1"),
        "tls-split1-disorder" to listOf("--split-pos=1", "--disorder"),
    )

    private val experimental = linkedMapOf(
        "experimental-any-split1" to listOf("--split-any-protocol", "--split-pos=1"),
        "experimental-any-split1-disorder" to listOf("--split-any-protocol", "--split-pos=1", "--disorder"),
    )

    val names: List<String> get() = safe.keys.toList()
    val experimentalNames: List<String> get() = experimental.keys.toList()
    val autoCandidates: List<String> get() = safe.keys.toList()

    fun forName(name: String): List<String> =
        safe[name] ?: experimental[name] ?: safe.getValue(DEFAULT)

    fun isExperimental(name: String): Boolean = name in experimental
}
