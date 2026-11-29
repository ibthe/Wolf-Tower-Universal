package main

import (
	"context"
	"crypto/tls"
	"encoding/binary"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"net"
	"os"
	"time"

	quic "github.com/quic-go/quic-go"
)

type socksPacketConn struct {
	control net.Conn
	udp     *net.UDPConn
	relay   *net.UDPAddr
	target  *net.UDPAddr
}

func openSocksUDP(proxy string) (*socksPacketConn, error) {
	c, err := net.DialTimeout("tcp", proxy, 4*time.Second)
	if err != nil { return nil, err }
	fail := func(e error) (*socksPacketConn, error) { c.Close(); return nil, e }
	if _, err = c.Write([]byte{5, 1, 0}); err != nil { return fail(err) }
	g := make([]byte, 2)
	if _, err = readFull(c, g); err != nil { return fail(err) }
	if g[0] != 5 || g[1] != 0 { return fail(errors.New("SOCKS no-auth negotiation rejected")) }
	if _, err = c.Write([]byte{5, 3, 0, 1, 0, 0, 0, 0, 0, 0}); err != nil { return fail(err) }
	h := make([]byte, 4)
	if _, err = readFull(c, h); err != nil { return fail(err) }
	if h[0] != 5 || h[1] != 0 { return fail(fmt.Errorf("UDP ASSOCIATE reply=%d", h[1])) }
	var ip net.IP
	switch h[3] {
	case 1:
		b := make([]byte, 4); if _, err = readFull(c, b); err != nil { return fail(err) }; ip = net.IP(b)
	case 4:
		b := make([]byte, 16); if _, err = readFull(c, b); err != nil { return fail(err) }; ip = net.IP(b)
	case 3:
		l := make([]byte, 1); if _, err = readFull(c, l); err != nil { return fail(err) }
		b := make([]byte, int(l[0])); if _, err = readFull(c, b); err != nil { return fail(err) }
		ips, lookupErr := net.LookupIP(string(b)); if lookupErr == nil && len(ips) > 0 { ip = ips[0] }
	default:
		return fail(errors.New("invalid relay address type"))
	}
	p := make([]byte, 2); if _, err = readFull(c, p); err != nil { return fail(err) }
	port := int(binary.BigEndian.Uint16(p))
	if ip == nil || ip.IsUnspecified() { ip = net.ParseIP("127.0.0.1") }
	udp, err := net.ListenUDP("udp", &net.UDPAddr{IP: net.IPv4zero})
	if err != nil { return fail(err) }
	return &socksPacketConn{control: c, udp: udp, relay: &net.UDPAddr{IP: ip, Port: port}}, nil
}

func resolveViaSocks(pc *socksPacketConn, host string) (net.IP, error) {
	id := uint16(time.Now().UnixNano())
	qname := []byte{}
	for _, label := range splitLabels(host) {
		if len(label) == 0 || len(label) > 63 { return nil, errors.New("invalid DNS label") }
		qname = append(qname, byte(len(label)))
		qname = append(qname, []byte(label)...)
	}
	qname = append(qname, 0)
	query := make([]byte, 12)
	binary.BigEndian.PutUint16(query[0:2], id)
	query[2] = 1
	binary.BigEndian.PutUint16(query[4:6], 1)
	query = append(query, qname...)
	query = append(query, 0, 1, 0, 1)
	server := &net.UDPAddr{IP: net.ParseIP("1.1.1.1"), Port: 53}
	pc.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, err := pc.WriteTo(query, server); err != nil { return nil, err }
	buf := make([]byte, 4096)
	n, _, err := pc.ReadFrom(buf)
	if err != nil { return nil, fmt.Errorf("DNS via SOCKS UDP: %w", err) }
	msg := buf[:n]
	if len(msg) < 12 || binary.BigEndian.Uint16(msg[:2]) != id || msg[2]&0x80 == 0 {
		return nil, errors.New("DNS response ID or QR mismatch")
	}
	questions := int(binary.BigEndian.Uint16(msg[4:6]))
	answers := int(binary.BigEndian.Uint16(msg[6:8]))
	off := 12
	for i := 0; i < questions; i++ {
		off = skipDNSName(msg, off)
		if off < 0 || off+4 > len(msg) { return nil, errors.New("malformed DNS question") }
		off += 4
	}
	for i := 0; i < answers; i++ {
		off = skipDNSName(msg, off)
		if off < 0 || off+10 > len(msg) { return nil, errors.New("malformed DNS answer") }
		typ := binary.BigEndian.Uint16(msg[off:off+2])
		class := binary.BigEndian.Uint16(msg[off+2:off+4])
		rdlen := int(binary.BigEndian.Uint16(msg[off+8:off+10]))
		off += 10
		if off+rdlen > len(msg) { return nil, errors.New("truncated DNS RDATA") }
		if typ == 1 && class == 1 && rdlen == 4 { return net.IPv4(msg[off], msg[off+1], msg[off+2], msg[off+3]), nil }
		off += rdlen
	}
	return nil, fmt.Errorf("no A record for %s (DNS response %s)", host, hex.EncodeToString(msg[:min(len(msg), 12)]))
}

func splitLabels(host string) []string {
	labels := []string{}
	start := 0
	for i := 0; i <= len(host); i++ {
		if i == len(host) || host[i] == '.' { labels = append(labels, host[start:i]); start = i+1 }
	}
	return labels
}

func skipDNSName(msg []byte, off int) int {
	for {
		if off < 0 || off >= len(msg) { return -1 }
		n := int(msg[off])
		if n&0xc0 == 0xc0 { if off+1 >= len(msg) { return -1 }; return off+2 }
		off++
		if n == 0 { return off }
		if n&0xc0 != 0 || off+n > len(msg) { return -1 }
		off += n
	}
}

func readFull(c net.Conn, b []byte) (int, error) {
	n := 0
	for n < len(b) { k, err := c.Read(b[n:]); n += k; if err != nil { return n, err } }
	return n, nil
}

func (p *socksPacketConn) WriteTo(b []byte, addr net.Addr) (int, error) {
	u, ok := addr.(*net.UDPAddr); if !ok { return 0, errors.New("target is not UDP address") }
	ip := u.IP
	var frame []byte
	if v4 := ip.To4(); v4 != nil { frame = append(frame, 0, 0, 0, 1); frame = append(frame, v4...) } else if v6 := ip.To16(); v6 != nil { frame = append(frame, 0, 0, 0, 4); frame = append(frame, v6...) } else { return 0, errors.New("invalid target IP") }
	frame = append(frame, byte(u.Port>>8), byte(u.Port))
	frame = append(frame, b...)
	_, err := p.udp.WriteToUDP(frame, p.relay)
	if err != nil { return 0, err }
	return len(b), nil
}

func (p *socksPacketConn) ReadFrom(b []byte) (int, net.Addr, error) {
	buf := make([]byte, 65535)
	n, _, err := p.udp.ReadFromUDP(buf)
	if err != nil { return 0, nil, err }
	if n < 10 || buf[0] != 0 || buf[1] != 0 || buf[2] != 0 { return 0, nil, errors.New("invalid SOCKS UDP frame") }
	i := 4
	var ip net.IP
	switch buf[3] {
	case 1: if n < i+4+2 { return 0, nil, errors.New("short IPv4 frame") }; ip = net.IP(buf[i:i+4]); i += 4
	case 4: if n < i+16+2 { return 0, nil, errors.New("short IPv6 frame") }; ip = net.IP(buf[i:i+16]); i += 16
	case 3: if n < i+1 { return 0, nil, errors.New("short domain frame") }; l := int(buf[i]); i++; if n < i+l+2 { return 0, nil, errors.New("short domain address") }; ip = net.ParseIP(string(buf[i:i+l])); i += l
	default: return 0, nil, errors.New("unknown SOCKS UDP address type")
	}
	port := int(binary.BigEndian.Uint16(buf[i:i+2])); i += 2
	if ip == nil { return 0, nil, errors.New("invalid source address") }
	return copy(b, buf[i:n]), &net.UDPAddr{IP: ip, Port: port}, nil
}
func (p *socksPacketConn) Close() error { p.control.Close(); return p.udp.Close() }
func (p *socksPacketConn) LocalAddr() net.Addr { return p.udp.LocalAddr() }
func (p *socksPacketConn) SetDeadline(t time.Time) error { return p.udp.SetDeadline(t) }
func (p *socksPacketConn) SetReadDeadline(t time.Time) error { return p.udp.SetReadDeadline(t) }
func (p *socksPacketConn) SetWriteDeadline(t time.Time) error { return p.udp.SetWriteDeadline(t) }

func mustPort(s string) int { p, _ := net.LookupPort("udp", s); return p }

func main() {
	proxy := flag.String("socks", "127.0.0.1:1080", "local SOCKS5 endpoint")
	target := flag.String("target", "cloudflare-quic.com:443", "QUIC endpoint")
	timeout := flag.Duration("timeout", 12*time.Second, "handshake timeout")
	flag.Parse()
	host, port, err := net.SplitHostPort(*target)
	if err != nil { fmt.Fprintln(os.Stderr, err); os.Exit(2) }
	pc, err := openSocksUDP(*proxy)
	if err != nil { fmt.Fprintln(os.Stderr, "SOCKS UDP:", err); os.Exit(3) }
	defer pc.Close()
	ip, err := resolveViaSocks(pc, host)
	if err != nil { fmt.Fprintln(os.Stderr, "resolve via SOCKS UDP:", err); os.Exit(3) }
	pc.SetReadDeadline(time.Time{})
	remote := &net.UDPAddr{IP: ip, Port: mustPort(port)}
	ctx, cancel := context.WithTimeout(context.Background(), *timeout); defer cancel()
	conn, err := quic.Dial(ctx, pc, remote, &tls.Config{ServerName: host, NextProtos: []string{"h3"}}, &quic.Config{Versions: []quic.Version{quic.Version1}})
	if err != nil { fmt.Fprintln(os.Stderr, "QUIC v1 handshake:", err); os.Exit(4) }
	defer conn.CloseWithError(0, "probe complete")
	state := conn.ConnectionState()
	if state.TLS.NegotiatedProtocol != "h3" { fmt.Fprintf(os.Stderr, "unexpected ALPN %q\n", state.TLS.NegotiatedProtocol); os.Exit(5) }
	fmt.Printf("PASS QUIC v1 handshake; ALPN=%s; remote=%s\n", state.TLS.NegotiatedProtocol, remote.String())
}
