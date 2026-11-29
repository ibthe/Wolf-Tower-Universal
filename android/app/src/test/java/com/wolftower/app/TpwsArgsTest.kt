package com.wolftower.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TpwsArgsTest {
    @Test
    fun ordinaryStrategiesAreTheOnlyAutoCandidates() {
        assertEquals(TpwsArgs.names, TpwsArgs.autoCandidates)
        assertEquals(listOf("tls-split1", "tls-split1-disorder"), TpwsArgs.names)
    }

    @Test
    fun ordinaryStrategiesNeverEnableAnyProtocolSplitting() {
        TpwsArgs.names.forEach { name ->
            assertFalse(TpwsArgs.isExperimental(name))
            assertFalse(TpwsArgs.forName(name).contains("--split-any-protocol"))
        }
    }

    @Test
    fun experimentalStrategiesAreExplicitAndExcludedFromAutoPick() {
        assertEquals(
            listOf("experimental-any-split1", "experimental-any-split1-disorder"),
            TpwsArgs.experimentalNames
        )
        TpwsArgs.experimentalNames.forEach { name ->
            assertTrue(TpwsArgs.isExperimental(name))
            assertTrue(TpwsArgs.forName(name).contains("--split-any-protocol"))
            assertFalse(TpwsArgs.autoCandidates.contains(name))
        }
    }

    @Test
    fun unknownStrategyFallsBackToSafeDefault() {
        assertEquals(TpwsArgs.forName(TpwsArgs.DEFAULT), TpwsArgs.forName("not-a-strategy"))
    }
}
