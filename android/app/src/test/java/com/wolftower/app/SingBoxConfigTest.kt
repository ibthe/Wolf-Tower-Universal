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
    @Test fun tcpUsesByeDpiWhileUdpUsesIndependentDirectOutbound() {
        val cfg = SingBoxConfig.tcpUdpRouter(
            inboundPort = 18080,
            tcpProxyPort = 18081,
            dnsChoice = "system",
            udpViaWarp = false,
            warpAccount = null,
            quicBlockedDomains = emptyList(),
        )
        val rules = cfg.getJSONObject("route").getJSONArray("rules")
        val tcp = (0 until rules.length()).map { rules.getJSONObject(it) }
            .first { it.optString("network") == "tcp" }
        val udp = (0 until rules.length()).map { rules.getJSONObject(it) }
            .first { it.optString("network") == "udp" }
        assertEquals("tcp-proxy", tcp.getString("outbound"))
        assertEquals("udp-direct", udp.getString("outbound"))
    }

    @Test fun youtubeCdnQuicIsRejectedSoClientCanRetryOverTcp() {
        val cfg = SingBoxConfig.tcpUdpRouter(
            inboundPort = 18080,
            tcpProxyPort = 18081,
            dnsChoice = "system",
            udpViaWarp = false,
            warpAccount = null,
            quicBlockedDomains = listOf("googlevideo.com", "c.youtube.com"),
        )
        val rules = cfg.getJSONObject("route").getJSONArray("rules")
        val quic = (0 until rules.length()).map { rules.getJSONObject(it) }
            .first { it.optString("network") == "udp" && it.optInt("port") == 443 }
        assertEquals("reject", quic.getString("action"))
        assertEquals("googlevideo.com", quic.getJSONArray("domain_suffix").getString(0))
    }

    @Test fun knownWhatsappDomainHasDedicatedTcpRouteAndUnknownNoSniUsesFallback() {
        val cfg = SingBoxConfig.tcpUdpRouter(
            inboundPort = 18080,
            tcpProxyPort = 18081,
            dnsChoice = "system",
            udpViaWarp = false,
            warpAccount = null,
            quicBlockedDomains = emptyList(),
            serviceRoutes = listOf(Triple("whatsapp", listOf("whatsapp.net"), 18082)),
        )
        val rules = cfg.getJSONObject("route").getJSONArray("rules")
        val known = (0 until rules.length()).map { rules.getJSONObject(it) }
            .first { it.optString("outbound") == "tcp-proxy-whatsapp" }
        assertEquals("whatsapp.net", known.getJSONArray("domain_suffix").getString(0))
        val fallback = (0 until rules.length()).map { rules.getJSONObject(it) }
            .first { it.optString("network") == "tcp" && it.optString("outbound") == "tcp-proxy" }
        assertEquals("tcp-proxy", fallback.getString("outbound"))
    }

}
