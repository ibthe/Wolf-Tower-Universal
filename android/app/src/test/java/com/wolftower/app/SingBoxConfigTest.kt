package com.wolftower.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class SingBoxConfigTest {
    @Test fun directUdpDoesNotAddDnsDetour() {
        assertNull(SingBoxConfig.dnsDetourForUdp(udpViaWarp = false))
    }

    @Test fun warpUdpRoutesDnsThroughWarpEndpoint() {
        assertEquals("udp-warp", SingBoxConfig.dnsDetourForUdp(udpViaWarp = true))
    }

    @Test fun tcpUsesByeDpiAndUdpUsesIndependentDirectOutbound() {
        val rules = buildSingBoxTransportRules("udp-direct", emptyList(), emptyList())
        assertEquals("tcp-proxy", rules.first { it.network == "tcp" }.outbound)
        assertEquals("udp-direct", rules.first { it.network == "udp" }.outbound)
    }

    @Test fun youtubeVideoCdnHasDedicatedTcpRoute() {
        val rules = buildSingBoxTransportRules(
            "udp-direct",
            emptyList(),
            listOf(Triple("youtube", listOf("googlevideo.com", "c.youtube.com"), 18083)),
        )
        val video = rules.first { it.outbound == "tcp-proxy-youtube" }
        assertEquals(listOf("googlevideo.com", "c.youtube.com"), video.domainSuffix)
        assertEquals("tcp", video.network)
    }

    @Test fun youtubeCdnQuicIsRejectedSoClientCanRetryOverTcp() {
        val rules = buildSingBoxTransportRules(
            "udp-direct",
            listOf("googlevideo.com", "c.youtube.com"),
            emptyList(),
        )
        assertEquals("sniff", rules.first().action)
        val quic = rules.first { it.network == "udp" && it.port == 443 }
        assertEquals("reject", quic.action)
        assertEquals(listOf("googlevideo.com", "c.youtube.com"), quic.domainSuffix)
        assertEquals("tcp-proxy", rules.first { it.network == "tcp" }.outbound)
    }

    @Test fun whatsappKnownDomainsUseDedicatedRouteAndNoSniFallsBackToMainTcp() {
        val rules = buildSingBoxTransportRules(
            "udp-direct",
            emptyList(),
            listOf(Triple("whatsapp", listOf("whatsapp.net", "whatsapp.net"), 18082)),
        )
        val known = rules.first { it.outbound == "tcp-proxy-whatsapp" }
        assertEquals(listOf("whatsapp.net"), known.domainSuffix)
        // A connection with no recoverable hostname cannot match the domain rule.
        // It therefore reaches the unconditional TCP fallback rather than being dropped.
        val fallback = rules.first { it.network == "tcp" && it.domainSuffix.isEmpty() }
        assertEquals("tcp-proxy", fallback.outbound)
    }
}
