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
}
