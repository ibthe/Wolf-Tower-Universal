package com.wolftower.app

import java.io.DataInputStream
import java.io.DataOutputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.Socket
import java.security.SecureRandom
import java.util.concurrent.TimeUnit
import android.content.Context

data class ProtocolProbeResult(
    val name: String,
    val state: CapabilityState,
    val durationMs: Long,
    val detail: String,
)

private data class SocksUdpRelay(val socket: DatagramSocket, val address: InetAddress, val port: Int) : AutoCloseable {
    override fun close() = socket.close()
}

/**
 * Real SOCKS5 UDP ASSOCIATE + datagram probes.
 * Every datagram is encapsulated per RFC 1928 and sent through the SOCKS relay, not through a raw local UDP socket.
 */
object UdpProtocolProbes {
    private const val SOCKS_VERSION = 5
    private val random = SecureRandom()

    fun runAll(ctx: Context, socksHost: String, socksPort: Int): List<ProtocolProbeResult> = listOf(
        run("SOCKS5 UDP ASSOCIATE") { socksUdpRoundTrip(socksHost, socksPort) },
        run("DNS over UDP") { dnsUdp(socksHost, socksPort) },
        run("STUN Binding") { stun(socksHost, socksPort) },
        quicHandshake(ctx, socksHost, socksPort),
    )


    private fun quicHandshake(ctx: Context, socksHost: String, socksPort: Int): ProtocolProbeResult {
        val start = System.nanoTime()
        val bin = NativeBin.file(ctx, NativeBin.QUIC_PROBE)
        if (!bin.isFile || bin.length() == 0L) {
            return ProtocolProbeResult("QUIC v1 handshake", CapabilityState.UNSUPPORTED, 0,
                "QUIC probe executable is not packaged for this ABI.")
        }
        val targets = listOf("cloudflare-quic.com:443", "www.google.com:443")
        val errors = ArrayList<String>()
        for (target in targets) {
            var proc: Process? = null
            try {
                proc = ProcessBuilder(
                    bin.absolutePath,
                    "--socks", "$socksHost:$socksPort",
                    "--target", target,
                    "--timeout", "9s",
                ).redirectErrorStream(true).start()
                if (!proc.waitFor(11, TimeUnit.SECONDS)) {
                    proc.destroyForcibly()
                    errors.add("$target: timeout")
                    continue
                }
                val output = proc.inputStream.bufferedReader().use { it.readText() }.trim().take(240)
                if (proc.exitValue() == 0 && output.startsWith("PASS QUIC v1 handshake")) {
                    return ProtocolProbeResult(
                        "QUIC v1 handshake",
                        CapabilityState.SUPPORTED_HEALTHY,
                        TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start),
                        output,
                    )
                }
                errors.add("$target: ${output.ifBlank { "exit ${proc.exitValue()}" }}")
            } catch (e: Exception) {
                errors.add("$target: ${e.javaClass.simpleName}")
            } finally {
                runCatching { proc?.destroy() }
            }
        }
        return ProtocolProbeResult(
            "QUIC v1 handshake",
            CapabilityState.FAILED,
            TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start),
            errors.joinToString("; ").take(400),
        )
    }

    private inline fun run(name: String, action: () -> String): ProtocolProbeResult {
        val start = System.nanoTime()
        return try {
            val detail = action()
            ProtocolProbeResult(name, CapabilityState.SUPPORTED_HEALTHY, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start), detail)
        } catch (e: Exception) {
            ProtocolProbeResult(name, CapabilityState.FAILED, TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - start),
                "${e.javaClass.simpleName}: ${e.message ?: "probe failed"}")
        }
    }

    private fun withRelay(host: String, port: Int, action: (SocksUdpRelay) -> String): String {
        Socket().use { control ->
            control.connect(InetSocketAddress(host, port), 4000)
            control.soTimeout = 4000
            val input = DataInputStream(control.getInputStream())
            val output = DataOutputStream(control.getOutputStream())
            output.write(byteArrayOf(5, 1, 0))
            output.flush()
            val greeting = ByteArray(2)
            input.readFully(greeting)
            require(greeting[0].toInt() == 5 && greeting[1].toInt() == 0) { "SOCKS5 no-auth negotiation rejected" }

            output.write(byteArrayOf(5, 3, 0, 1, 0, 0, 0, 0, 0, 0))
            output.flush()
            val head = ByteArray(4)
            input.readFully(head)
            require(head[0].toInt() == 5 && head[1].toInt() == 0) {
                "UDP ASSOCIATE rejected with SOCKS reply ${head[1].toInt() and 0xff}"
            }
            val address = when (head[3].toInt() and 0xff) {
                1 -> ByteArray(4).also { input.readFully(it) }.let { InetAddress.getByAddress(it) }
                4 -> ByteArray(16).also { input.readFully(it) }.let { InetAddress.getByAddress(it) }
                3 -> {
                    val n = input.readUnsignedByte()
                    ByteArray(n).also { input.readFully(it) }.toString(Charsets.US_ASCII).let(InetAddress::getByName)
                }
                else -> error("Unsupported SOCKS UDP relay address type")
            }
            val relayPort = input.readUnsignedShort()
            val relayAddress = if (address.isAnyLocalAddress) InetAddress.getByName("127.0.0.1") else address
            DatagramSocket().use { udp ->
                udp.soTimeout = 5000
                return action(SocksUdpRelay(udp, relayAddress, relayPort))
            }
        }
    }

    private fun socksUdpRoundTrip(host: String, port: Int): String = withRelay(host, port) { relay ->
        val id = random.nextInt(65536)
        val payload = dnsQuery(id, "example.com")
        val packet = encodeUdp(InetAddress.getByName("1.1.1.1"), 53, payload)
        relay.socket.send(DatagramPacket(packet, packet.size, relay.address, relay.port))
        val decoded = decodeUdp(receive(relay))
        require(decoded.first.port == 53 && decoded.second.size >= 12) { "Invalid SOCKS UDP response frame" }
        val responseId = ((decoded.second[0].toInt() and 255) shl 8) or (decoded.second[1].toInt() and 255)
        require(responseId == id) { "SOCKS UDP relay returned a mismatched datagram" }
        "SOCKS UDP relay returned matching DNS transaction ID $id"
    }

    private fun dnsUdp(host: String, port: Int): String = withRelay(host, port) { relay ->
        val id = random.nextInt(65536)
        val query = dnsQuery(id, "example.com")
        val packet = encodeUdp(InetAddress.getByName("1.1.1.1"), 53, query)
        relay.socket.send(DatagramPacket(packet, packet.size, relay.address, relay.port))
        val response = decodeUdp(receive(relay)).second
        require(response.size >= 29) { "DNS response too short" }
        val responseId = ((response[0].toInt() and 255) shl 8) or (response[1].toInt() and 255)
        require(responseId == id) { "DNS transaction ID mismatch" }
        require((response[2].toInt() and 0x80) != 0) { "DNS QR response bit is not set" }
        require((response[3].toInt() and 0x0f) == 0) { "DNS resolver returned a non-zero response code" }
        require(response.copyOfRange(12, 29).contentEquals(query.copyOfRange(12, 29))) { "DNS question does not match" }
        "Matched DNS response ID and question for example.com via UDP"
    }

    private fun stun(host: String, port: Int): String = withRelay(host, port) { relay ->
        val tx = ByteArray(12).also(random::nextBytes)
        val request = ByteArray(20)
        request[0] = 0x00
        request[1] = 0x01
        request[4] = 0x21
        request[5] = 0x12
        request[6] = 0xA4.toByte()
        request[7] = 0x42
        tx.copyInto(request, 8)
        val stunHost = InetAddress.getByName("74.125.250.129") // stun.l.google.com
        val packet = encodeUdp(stunHost, 19302, request)
        relay.socket.send(DatagramPacket(packet, packet.size, relay.address, relay.port))
        val response = decodeUdp(receive(relay)).second
        require(response.size >= 20) { "STUN response too short" }
        require((response[0].toInt() and 255) == 0x01 && (response[1].toInt() and 255) == 0x01) {
            "STUN Binding Success not received"
        }
        require(response[4] == 0x21.toByte() && response[5] == 0x12.toByte() &&
            response[6] == 0xA4.toByte() && response[7] == 0x42.toByte()) { "STUN magic cookie mismatch" }
        require(response.copyOfRange(8, 20).contentEquals(tx)) { "STUN transaction ID mismatch" }
        val messageLength = ((response[2].toInt() and 255) shl 8) or (response[3].toInt() and 255)
        require(messageLength % 4 == 0 && response.size >= 20 + messageLength) { "Invalid STUN message length" }
        var offset = 20
        var xorMapped = false
        while (offset + 4 <= response.size) {
            val type = ((response[offset].toInt() and 255) shl 8) or (response[offset + 1].toInt() and 255)
            val len = ((response[offset + 2].toInt() and 255) shl 8) or (response[offset + 3].toInt() and 255)
            if (offset + 4 + len > response.size) break
            if (type == 0x0020 && len >= 8) {
                val family = response[offset + 5].toInt() and 255
                xorMapped = (family == 0x01 && len == 8) || (family == 0x02 && len == 20)
            }
            offset += 4 + len + (4 - len % 4) % 4
        }
        require(xorMapped) { "STUN XOR-MAPPED-ADDRESS missing" }
        "STUN Binding Success with XOR-MAPPED-ADDRESS received"
    }

    private fun receive(relay: SocksUdpRelay): ByteArray {
        val buf = ByteArray(4096)
        val packet = DatagramPacket(buf, buf.size)
        relay.socket.receive(packet)
        return packet.data.copyOf(packet.length)
    }

    private fun encodeUdp(target: InetAddress, port: Int, payload: ByteArray): ByteArray {
        val address = target.address
        val header = byteArrayOf(0, 0, 0, if (address.size == 4) 1 else 4) +
            address + byteArrayOf((port ushr 8).toByte(), port.toByte())
        return header + payload
    }

    private fun decodeUdp(frame: ByteArray): Pair<InetSocketAddress, ByteArray> {
        require(frame.size >= 10 && frame[0] == 0.toByte() && frame[1] == 0.toByte() && frame[2] == 0.toByte()) {
            "Malformed SOCKS UDP frame"
        }
        var offset = 4
        val address = when (frame[3].toInt() and 255) {
            1 -> InetAddress.getByAddress(frame.copyOfRange(offset, offset + 4)).also { offset += 4 }
            4 -> InetAddress.getByAddress(frame.copyOfRange(offset, offset + 16)).also { offset += 16 }
            3 -> {
                val n = frame[offset++].toInt() and 255
                InetAddress.getByName(frame.copyOfRange(offset, offset + n).toString(Charsets.US_ASCII)).also { offset += n }
            }
            else -> error("Unsupported SOCKS UDP frame address type")
        }
        require(offset + 2 <= frame.size) { "Truncated SOCKS UDP frame" }
        val port = ((frame[offset].toInt() and 255) shl 8) or (frame[offset + 1].toInt() and 255)
        return InetSocketAddress(address, port) to frame.copyOfRange(offset + 2, frame.size)
    }

    private fun dnsQuery(id: Int, domain: String): ByteArray {
        val labels = domain.split('.')
        val qname = labels.flatMap { label -> listOf(label.length.toByte()) + label.toByteArray(Charsets.US_ASCII).toList() } + listOf(0.toByte())
        val header = byteArrayOf((id ushr 8).toByte(), id.toByte(), 1, 0, 0, 1, 0, 0, 0, 0, 0, 0)
        return header + qname.toByteArray() + byteArrayOf(0, 1, 0, 1)
    }
}
