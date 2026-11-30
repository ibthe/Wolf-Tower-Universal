package com.wolftower.app

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class SingBoxConfigTest {
    @Test fun directUdpRouterDoesNotDetourDohThroughEmptyDirectOutbound() {
        val config = SingBoxConfig.tcpUdpRouter(
            inboundPort = 1080,
            tcpProxyPort = 1081,
            dnsChoice = "cloudflare",
            udpViaWarp = false,
            warpAccount = null,
            quicBlockedDomains = emptyList(),
        )

        val dnsServer = config.getJSONObject("dns")
            .getJSONArray("servers")
            .getJSONObject(0)

        assertEquals("https", dnsServer.getString("type"))
        assertFalse("DoH server must not detour through an empty direct outbound", dnsServer.has("detour"))
        assertTrue(config.getJSONArray("outbounds").toString().contains("\"tag\":\"udp-direct\""))
    }

    @Test fun warpUdpRouterKeepsDnsDetourThroughWarpEndpoint() {
        val account = WarpAccount(
            privateKey = "private",
            peerPublicKey = "public",
            peerHost = "162.159.192.1",
            peerPort = 2408,
            addressV4 = "172.16.0.2",
            addressV6 = "",
            reserved = listOf(0, 0, 0),
        )
        val config = SingBoxConfig.tcpUdpRouter(
            inboundPort = 1080,
            tcpProxyPort = 1081,
            dnsChoice = "cloudflare",
            udpViaWarp = true,
            warpAccount = account,
            quicBlockedDomains = emptyList(),
        )

        val dnsServer = config.getJSONObject("dns")
            .getJSONArray("servers")
            .getJSONObject(0)

        assertEquals("udp-warp", dnsServer.getString("detour"))
        assertTrue(config.getJSONArray("endpoints").toString().contains("\"tag\":\"udp-warp\""))
    }
}
