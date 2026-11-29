# UDP transport architecture and protocol diagnostics

Status: implementation in progress; Android split-route and protocol probes added, hardware validation pending
Date: 2026-11-30
Repository: ibthe/Wolf-Tower-Universal

## 1. Non-negotiable transport contract

TCP and UDP are separate transport planes. A running TCP proxy must never imply UDP support. Every engine and platform adapter must publish explicit capabilities and a runtime health state. Unsupported, untested and failed are different states.

Canonical states:
- `SUPPORTED_HEALTHY`: this route implements the transport and its protocol probe passed.
- `SUPPORTED_UNVERIFIED`: implementation exists, but no protocol-level probe has passed in this session.
- `UNSUPPORTED`: route cannot carry this transport; do not silently report protection.
- `BLOCKED_BY_POLICY`: deliberately disabled (for example, QUIC disabled to force TCP fallback).
- `FAILED`: supported route was attempted and failed, with stage and error category.

Capabilities must be derived from the active route graph, not from the selected engine label alone.

## 2. Shared routing model

Introduce a platform-neutral `TransportPlan` / `TransportCapabilities` model:

- `TCP`: selected TCP outbound and its strategy (ByeDPI, tpws, sing-box direct/WARP).
- `UDP`: selected UDP-capable outbound (sing-box direct/WARP initially); never send UDP to ByeDPI or tpws.
- `DNS`: resolver mode and transport (system, DoH/TCP, DoH/HTTP3 only if actually implemented).
- `QUIC`: explicit policy: tunnel, block-and-fallback, or unsupported. Do not infer it from generic UDP support.
- `STUN`: explicit UDP capability and test state; generic UDP forwarding does not guarantee STUN/NAT traversal.
- `IPv4` / `IPv6`: separately declared and tested; no blanket claim based on one family.

Routing decision order:
1. Identify packet protocol and destination.
2. Apply selected service/app/domain policy where metadata is available.
3. Select a route that declares support for that transport and address family.
4. If no valid route exists, fail closed for protected traffic or explicitly bypass only under a clearly disclosed user policy. Never pass UDP into a TCP-only SOCKS implementation.
5. Record selected route, fallback decision and reason in diagnostics.

## 3. Android adapter

Current path: Android `VpnService` TUN -> hev-socks5-tunnel -> one SOCKS5 endpoint.

Verified source facts:
- `HevTun2Socks` config sets `socks5.udp: 'udp'`, so the TUN adapter is configured to request/use SOCKS5 UDP relay.
- ByeDPI and zapret tpws are TCP-only SOCKS servers. `DohSocksShim` explicitly accepts CONNECT and rejects UDP ASSOCIATE.
- sing-box `mixed` inbound is the UDP-capable candidate already present in this app. The current fragment and WARP configs have a mixed inbound; UDP is routed by sing-box independently of TLS fragmentation.

Required target topology:

```text
Android selected apps
        |
  VpnService TUN
        |
  hev-socks5-tunnel
        | SOCKS5 CONNECT + UDP ASSOCIATE
  sing-box local mixed router (single UDP-aware gateway)
        |
        +-- TCP policy --> ByeDPI or tpws (SOCKS CONNECT only)
        |
        +-- UDP policy --> sing-box direct / WARP WireGuard
        |
        +-- DNS policy --> explicit resolver route
```

Important: this is the target design, not the current ByeDPI topology. The current app points hev directly at ByeDPI or the DoH shim in those modes, so UDP cannot traverse those paths. The sing-box fragment/WARP modes are separate and may carry UDP through their mixed inbound; this must be confirmed with UDP protocol probes on device before the UI reports it healthy.

Implementation requirements:
- Run sing-box as the local UDP-aware router whenever TCP ByeDPI/tpws and UDP support are both requested.
- Configure sing-box SOCKS outbound to the local ByeDPI/tpws TCP listener for eligible TCP destinations; direct/WARP UDP outbound is selected independently.
- Ensure no routing loop: sing-box-to-ByeDPI connections must be excluded from the sing-box inbound route and bind/resolve without being re-captured by VpnService.
- Preserve domain metadata until policy selection; document limits for non-SNI TCP and UDP protocols.
- If this router cannot be started, either explicitly disable UDP and show `UNSUPPORTED/BLOCKED_BY_POLICY`, or fail startup when user selected an all-traffic protection mode. Do not silently fall back.
- Do not claim WhatsApp calls work based only on UDP relay. STUN/ICE and media flows need dedicated tests.

## 4. Desktop adapter

Current path: system PAC -> local SOCKS5 -> DoH shim -> ByeDPI.

PAC is an HTTP proxy auto-configuration mechanism. It selects proxy for URL requests; it is not a system-wide IP tunnel and cannot route arbitrary UDP packets. Some applications also ignore system proxy settings.

Therefore:
- Current Desktop adapter declares UDP `UNSUPPORTED` for PAC/SOCKS path.
- Do not add a UDP checkbox or claim QUIC/STUN support in the current PAC architecture.
- A future true UDP implementation requires a packet-level adapter: Windows Wintun/TUN or an equivalent supported driver; macOS Network Extension packet tunnel with the required signing/entitlements. WinDivert is not a cross-platform solution and must be evaluated separately.
- The future packet adapter must feed the same platform-neutral `TransportPlan`, but the Desktop capability state remains unsupported until the driver is installed, authorized, running and protocol-tested.
- Keep a truthful UI statement: `Desktop PAC mode: TCP proxy only; UDP/QUIC are not tunneled`.

## 5. Engine capability matrix

| Engine / adapter | TCP | UDP | QUIC | DNS |
|---|---|---|---|---|
| ByeDPI SOCKS | Yes | No | No (unless blocked/fallback) | Via separate resolver path |
| zapret tpws SOCKS | Yes | No | No (unless blocked/fallback) | Via separate resolver path |
| sing-box mixed inbound + direct | Yes | Yes, to verify on device | Possible, probe required | sing-box resolver |
| sing-box mixed inbound + WARP | Yes | Yes, to verify on device | Possible, probe required | sing-box resolver |
| Desktop PAC + SOCKS | TCP-capable apps only | No | No | Application/system dependent |
| Android TUN + hev -> sing-box router | Yes | Intended; probe required | Intended; probe required | Explicit sing-box route |

Do not treat `UDP supported` as equivalent to `QUIC supported`, `STUN supported`, or `WhatsApp calling supported`.

## 6. Protocol-level diagnostics

Every probe records: timestamp, platform, network fingerprint (privacy-preserving), app/route, protocol, destination category, stage, duration, result, error class and selected fallback. Never record payloads, credentials, full DNS query history or private keys.

Required probes:

1. **SOCKS5 UDP ASSOCIATE:** negotiate method, request command 0x03, validate reply, verify relay address and port, send/receive a bounded datagram. This tests the local SOCKS UDP relay only.
2. **DNS UDP:** send a randomized nonce/query ID to a controlled resolver over UDP, validate matching response ID and question. Run separately for IPv4 and IPv6.
3. **DNS DoH:** separately test HTTPS resolver reachability and valid DNS answer. Do not call this UDP DNS.
4. **QUIC:** perform a real QUIC v1 handshake to a controlled endpoint and validate the server response. A UDP socket send or port-443 reachability is not a QUIC test.
5. **STUN:** send Binding Request with transaction ID and validate Binding Success Response / XOR-MAPPED-ADDRESS. This checks STUN reachability, not full ICE or voice quality.
6. **TCP/TLS/HTTP:** retain current stages but report them independently from UDP.
7. **Service-specific checks:** YouTube must fetch a real manifest and bounded media segment; Instagram must call a non-sensitive API/feed endpoint and fetch a media object; WhatsApp must distinguish HTTPS/web, Noise/TCP chat connectivity and separately STUN/ICE/media call path. Do not automate authenticated user actions or claim end-to-end app success from generic probes.

Probe outcome vocabulary: `PASS`, `FAIL`, `UNSUPPORTED`, `NOT_RUN`, `INCONCLUSIVE`. A probe must never convert timeout/blocked socket into unsupported without identifying which layer failed.

## 7. UI and report rules

- Show separate TCP and UDP rows with route name and health state.
- Show QUIC, STUN and DNS as their own capabilities.
- If UDP is unsupported, say so explicitly and explain whether QUIC is blocked for TCP fallback.
- `Protection enabled` means the adapter is active, not that every protocol is protected.
- Distinguish `Tunnel active`, `TCP route healthy`, `UDP relay healthy`, and `service protocol verified`.
- Add the exact reason when a flow is not routed: no UDP-capable outbound, PAC cannot capture datagrams, UDP ASSOCIATE rejected, DNS resolution failed, IPv6 route missing, etc.

## 8. Implementation sequence

1. Add shared transport capability/state types and route-plan validation; add unit tests for invalid TCP-to-UDP and UDP-to-TCP route assignment.
2. Fix Android route graph: sing-box mixed inbound as UDP-aware local gateway, TCP detour to ByeDPI/tpws when those are selected, UDP direct/WARP independently. Validate sing-box config with the pinned binary and test startup/stop/network changes.
3. Keep current Android direct ByeDPI/tpws mode explicitly TCP-only until the router topology is active. No false UDP status.
4. Keep Desktop PAC explicitly TCP-only; design and separately implement a real packet tunnel per OS before advertising UDP.
5. Implement SOCKS UDP ASSOCIATE, UDP DNS, STUN and QUIC protocol probes with controlled endpoints and deterministic local test fixtures.
6. Add service-specific diagnostics, export results in support report, and show per-stage failure categories.
7. CI: unit tests, sing-box config checks, local SOCKS UDP relay integration tests, Android build, Desktop tests. Real device/carrier validation remains a separate release gate.

## 9. Acceptance criteria

- No active route can report UDP healthy unless a UDP datagram round-trip probe succeeds through the selected path.
- No TCP-only engine receives UDP ASSOCIATE.
- Desktop PAC never reports UDP/QUIC as tunneled.
- Android ByeDPI/tpws mode reports UDP unsupported unless the sing-box UDP router is actually running and verified.
- QUIC and STUN are only reported healthy after their protocol handshakes succeed.
- Reports explain exactly which layer failed and which fallback was selected.
- Unit and CI success is not represented as real-device/carrier validation.

## References

- Android VpnService: https://developer.android.com/reference/android/net/VpnService
- hev-socks5-tunnel: https://github.com/heiher/hev-socks5-tunnel
- sing-box mixed inbound: https://sing-box.sagernet.org/configuration/inbound/mixed/
- sing-box SOCKS outbound: https://sing-box.sagernet.org/configuration/outbound/socks/
- SOCKS5 protocol (RFC 1928): https://www.rfc-editor.org/rfc/rfc1928
- STUN (RFC 8489): https://www.rfc-editor.org/rfc/rfc8489
- QUIC transport (RFC 9000): https://www.rfc-editor.org/rfc/rfc9000
- PAC format overview: https://developer.mozilla.org/en-US/docs/Web/HTTP/Proxy_servers_and_tunneling/Proxy_Auto-Configuration_PAC_file
- Apple Network Extension: https://developer.apple.com/documentation/networkextension
- Windows Wintun: https://www.wintun.net/


## 10. Implemented in repository (2026-11-30)

- Added `TransportPlan.kt`: shared transport/outbound/state model and validation that rejects assigning UDP to ByeDPI, tpws or system PAC.
- Added unit tests for TCP/UDP route compatibility.
- Android ByeDPI and tpws now start behind a local sing-box mixed inbound. sing-box routes TCP to the selected local TCP-only SOCKS process and UDP to a separate direct UDP outbound. WARP routing is available in the config builder where an account is supplied.
- The Android router validates its generated configuration with the packaged sing-box binary before starting. If validation/startup fails, VPN startup fails rather than silently reporting a split route.
- Added RFC 1928 SOCKS5 UDP ASSOCIATE + actual datagram round-trip probe, DNS UDP transaction/question validation, and STUN Binding Success / XOR-MAPPED-ADDRESS validation.
- Added a small Go/quic-go probe executable built for each Android ABI. It implements a SOCKS5 UDP relay PacketConn and attempts a real QUIC v1 TLS handshake through that relay. A PASS is only emitted after handshake completion.
- Added per-service HTTPS/TLS reachability checks with explicit limits: WhatsApp Noise and call media, YouTube manifest/media playback, and authenticated Instagram API/media are not claimed as tested by generic host GET probes.
- Desktop PAC remains UDP unsupported.

### Validation still required

CI must compile the Kotlin sources, build the quic-go probe for all three ABIs, validate the sing-box 1.12.0 router JSON with the actual pinned binary, and package all native binaries. After CI, test on physical Android devices and at least two networks. In particular, validate UDP ASSOCIATE against sing-box mixed inbound, DNS UDP, STUN, QUIC v1, WARP mode, VPN stop/restart, and network handover. Until device tests pass, code/config support is not evidence of carrier-level reachability.
