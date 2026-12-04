package com.wolftower.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ServiceRoutePolicyTest {
    private fun profile(id: String, matchAll: Boolean = false) = Profile(
        id = id, name = id, packages = emptyList(), domains = listOf("$id.example"),
        ipRanges = emptyList(), probeHosts = emptyList(), blockQuic = false, matchAll = matchAll,
    )

    @Test fun whatsappWithoutSniFallsBackToUnfilteredMainByeDpiWhenServicesAreCombined() {
        val youtube = profile("youtube") to "chain-tlsrec"
        val instagram = profile("instagram") to "chain-mix2"
        val whatsapp = profile("whatsapp", matchAll = true) to "split+disorder"
        val plan = ServiceRoutePolicy.plan(listOf(youtube, instagram, whatsapp))

        assertTrue(plan.whatsappNoSniFallback)
        assertEquals(listOf(whatsapp), plan.mainSelection)
        assertEquals(listOf(youtube, instagram, whatsapp), plan.dedicatedSelection)
        // StrategyArgs.buildGroups sees a single matchAll profile and emits strategy flags without --hosts.
        val args = StrategyArgs.buildGroups(plan.mainSelection)
        assertFalse(args.contains("--hosts"))
        assertEquals(StrategyArgs.forName("chain"), args)
    }

    @Test fun singleWhatsappKeepsNoSniMainFallbackAndAddsDedicatedUdpWorker() {
        val whatsapp = profile("whatsapp", matchAll = true) to "chain"
        val plan = ServiceRoutePolicy.plan(listOf(whatsapp))

        assertFalse(plan.whatsappNoSniFallback)
        assertEquals(listOf(whatsapp), plan.mainSelection)
        assertEquals(listOf(whatsapp), plan.dedicatedSelection)
        assertFalse(StrategyArgs.buildGroups(plan.mainSelection).contains("--hosts"))
        assertEquals(StrategyArgs.forName("chain") + "-a1", StrategyArgs.forServiceWithUdp("whatsapp", "chain"))
    }

    @Test fun dedicatedWorkerArgsAreIdenticalForStartupAndRecoveryAndRespectUdpPolicy() {
        assertEquals(
            StrategyArgs.BASE + StrategyArgs.forName("chain") + "-a1",
            StrategyArgs.dedicatedProcessArgs("whatsapp", "split+disorder"),
        )
        assertEquals(
            StrategyArgs.BASE + listOf("-U") + StrategyArgs.forName("chain"),
            StrategyArgs.dedicatedProcessArgs("whatsapp", "split+disorder", listOf("-U")),
        )
        assertEquals(
            StrategyArgs.BASE + StrategyArgs.forService("youtube", "chain-tlsrec"),
            StrategyArgs.dedicatedProcessArgs("youtube", "chain-tlsrec"),
        )
    }

    @Test fun whatsappTlsOnlySelectionsUseAbsoluteOffsetsForNoiseWithoutSni() {
        assertEquals(listOf("-d1"), StrategyArgs.forService("whatsapp", "disorder+udp"))
        assertEquals(listOf("-s1"), StrategyArgs.forService("whatsapp", "split+udp"))
        assertEquals(StrategyArgs.forName("chain"), StrategyArgs.forService("whatsapp", "split+disorder"))
        assertEquals(StrategyArgs.forName("chain"), StrategyArgs.forService("whatsapp", "chain+udp"))
        assertEquals(StrategyArgs.forName("chain") + "-a1", StrategyArgs.forServiceWithUdp("whatsapp", "split+disorder"))
        assertEquals(listOf("-d1", "-a1"), StrategyArgs.forServiceWithUdp("whatsapp", "disorder+udp"))
        assertEquals(StrategyArgs.forName("chain-tlsrec"), StrategyArgs.forService("youtube", "chain-tlsrec"))
        assertEquals(StrategyArgs.forName("chain-mix2"), StrategyArgs.forService("instagram", "chain-mix2"))
    }

    @Test fun otherMultiServiceSelectionsKeepExistingDomainSplit() {
        val youtube = profile("youtube") to "chain-tlsrec"
        val instagram = profile("instagram") to "chain-mix2"
        val plan = ServiceRoutePolicy.plan(listOf(youtube, instagram))

        assertFalse(plan.whatsappNoSniFallback)
        assertEquals(listOf(youtube, instagram), plan.mainSelection)
        assertTrue(plan.dedicatedSelection.isEmpty())
    }
}
