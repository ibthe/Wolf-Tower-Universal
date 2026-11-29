package com.wolftower.app

/** Shared, platform-neutral transport contract. A capability is not healthy until its own probe passes. */
enum class Transport { TCP, UDP, DNS, QUIC, STUN, IPV4, IPV6 }
enum class CapabilityState { SUPPORTED_HEALTHY, SUPPORTED_UNVERIFIED, UNSUPPORTED, BLOCKED_BY_POLICY, FAILED, NOT_RUN, INCONCLUSIVE }
enum class OutboundKind { BYEDPI, TPWS, SINGBOX_DIRECT, SINGBOX_WARP, SYSTEM_PROXY, NONE }

data class TransportCapability(
    val transport: Transport,
    val outbound: OutboundKind,
    val state: CapabilityState,
    val reason: String = "",
)

data class TransportPlan(
    val tcp: OutboundKind,
    val udp: OutboundKind,
    val dns: OutboundKind,
    val quic: CapabilityState,
    val stun: CapabilityState,
    val blockQuic: Boolean = false,
) {
    fun validate(): List<String> = buildList {
        if (udp == OutboundKind.NONE) add("UDP outbound is not configured")
        if (udp == OutboundKind.BYEDPI || udp == OutboundKind.TPWS || udp == OutboundKind.SYSTEM_PROXY) {
            add("UDP cannot use a TCP-only outbound: $udp")
        }
        if (tcp == OutboundKind.NONE) add("TCP outbound is not configured")
        if (dns == OutboundKind.NONE) add("DNS outbound is not configured")
        if (blockQuic && quic != CapabilityState.BLOCKED_BY_POLICY) {
            add("QUIC must be marked BLOCKED_BY_POLICY when blockQuic is enabled")
        }
    }

    fun requireValid(): TransportPlan {
        val errors = validate()
        require(errors.isEmpty()) { errors.joinToString("; ") }
        return this
    }

    companion object {
        fun androidTcpUdp(tcp: OutboundKind, udp: OutboundKind, dns: OutboundKind, blockQuic: Boolean) =
            TransportPlan(
                tcp = tcp,
                udp = udp,
                dns = dns,
                quic = if (blockQuic) CapabilityState.BLOCKED_BY_POLICY else CapabilityState.SUPPORTED_UNVERIFIED,
                stun = if (udp == OutboundKind.SINGBOX_DIRECT || udp == OutboundKind.SINGBOX_WARP)
                    CapabilityState.SUPPORTED_UNVERIFIED else CapabilityState.UNSUPPORTED,
                blockQuic = blockQuic,
            ).requireValid()
    }
}
