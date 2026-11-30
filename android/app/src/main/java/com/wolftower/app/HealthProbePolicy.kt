package com.wolftower.app

/** Runtime health policy: partial endpoint failure must not be hidden by one reachable homepage. */
object HealthProbePolicy {
    fun requiredSuccesses(total: Int): Int {
        if (total <= 0) return 0
        val sixtyPercent = (total * 3 + 4) / 5
        return if (total >= 3) maxOf(2, sixtyPercent) else total
    }

    fun isHealthy(successes: Int, total: Int): Boolean =
        total > 0 && successes.coerceIn(0, total) >= requiredSuccesses(total)
}
