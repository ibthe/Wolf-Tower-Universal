package com.wolftower.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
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

    @Test fun whatsappKnownDomainsUseDedicatedTcpAndUdpRouteAndNoSniFallsBackToMainTcp() {
        val routes = listOf(Triple("whatsapp", listOf("whatsapp.net", "whatsapp.net"), 18082))
        val rules = buildSingBoxTransportRules(
            "udp-direct", emptyList(), routes, whatsappUdpAllTraffic = true,
        )
        val known = rules.first { it.outbound == "tcp-proxy-whatsapp" && it.network == "tcp" }
        assertEquals(listOf("whatsapp.net"), known.domainSuffix)
        val udp = rules.first { it.outbound == "tcp-proxy-whatsapp" && it.network == "udp" }
        assertTrue(udp.domainSuffix.isEmpty()) // only the WhatsApp app is selected into this TUN
        val fallback = rules.first { it.network == "tcp" && it.domainSuffix.isEmpty() }
        assertEquals("tcp-proxy", fallback.outbound)
    }

    @Test fun selectedAppsWithNoneStrategyDoNotAccidentallySendAllUdpToWhatsApp() {
        val routes = listOf(Triple("whatsapp", listOf("whatsapp.net"), 18082))
        val rules = buildSingBoxTransportRules("udp-direct", emptyList(), routes, whatsappUdpAllTraffic = false)
        val udp = rules.first { it.outbound == "tcp-proxy-whatsapp" && it.network == "udp" }
        assertEquals(listOf("whatsapp.net"), udp.domainSuffix)
    }

    @Test fun mixedAppsRouteOnlyWhatsAppUdpDomainsToByeDpi() {
        val routes = listOf(
            Triple("youtube", listOf("googlevideo.com"), 18083),
            Triple("whatsapp", listOf("whatsapp.net"), 18082),
        )
        val rules = buildSingBoxTransportRules("udp-direct", emptyList(), routes)
        val udp = rules.first { it.outbound == "tcp-proxy-whatsapp" && it.network == "udp" }
        assertEquals(listOf("whatsapp.net"), udp.domainSuffix)
    }

    @Test fun whatsappUdpRouteCanBeDisabledWhenUdpIsExplicitlyBlocked() {
        val routes = listOf(Triple("whatsapp", listOf("whatsapp.net"), 18082))
        val rules = buildSingBoxTransportRules("udp-direct", emptyList(), routes, whatsappUdpEnabled = false)
        assertFalse(rules.any { it.network == "udp" && it.outbound == "tcp-proxy-whatsapp" })
    }
}
