package com.wolftower.app

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class TransportPlanTest {
    @Test fun rejectsTcpOnlyOutboundForUdp() {
        val plan = TransportPlan(OutboundKind.BYEDPI, OutboundKind.BYEDPI, OutboundKind.SINGBOX_DIRECT,
            CapabilityState.UNSUPPORTED, CapabilityState.UNSUPPORTED)
        assertTrue(plan.validate().any { it.contains("UDP cannot use a TCP-only outbound") })
    }

    @Test fun acceptsSeparateTcpAndUdpOutbounds() {
        val plan = TransportPlan.androidTcpUdp(OutboundKind.TPWS, OutboundKind.SINGBOX_DIRECT, OutboundKind.SINGBOX_DIRECT, false)
        assertTrue(plan.validate().isEmpty())
    }

    @Test fun marksQuicBlockedWhenPolicyRequiresIt() {
        val plan = TransportPlan.androidTcpUdp(OutboundKind.BYEDPI, OutboundKind.SINGBOX_DIRECT, OutboundKind.SINGBOX_DIRECT, true)
        assertTrue(plan.quic == CapabilityState.BLOCKED_BY_POLICY)
    }

    @Test fun reportsUnsupportedUdpWhenNoUdpOutboundExists() {
        val errors = TransportPlan(OutboundKind.BYEDPI, OutboundKind.NONE, OutboundKind.SINGBOX_DIRECT,
            CapabilityState.UNSUPPORTED, CapabilityState.UNSUPPORTED).validate()
        assertFalse(errors.isEmpty())
    }
}
