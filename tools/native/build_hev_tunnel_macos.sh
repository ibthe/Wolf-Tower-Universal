#!/usr/bin/env bash
set -euo pipefail

OUT="${1:?output directory required}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$ROOT/third_party/hev-socks5-tunnel"

[ -f "$SRC/Makefile" ] || { echo "Missing vendored HevSocks5Tunnel sources" >&2; exit 1; }
[ -f "$SRC/src/hev-tunnel-macos.c" ] || { echo "Missing macOS utun backend" >&2; exit 1; }

echo "Building HevSocks5Tunnel for macOS arm64"
make -C "$SRC" clean
make -C "$SRC" exec CC=clang CFLAGS="-arch arm64" LFLAGS="-arch arm64" REV_ID=wolf-tower

BIN="$SRC/bin/hev-socks5-tunnel"
[ -f "$BIN" ] || { echo "HevSocks5Tunnel binary was not produced" >&2; exit 1; }
file "$BIN"
lipo "$BIN" -verify_arch arm64

mkdir -p "$OUT"
cp "$BIN" "$OUT/hev-socks5-tunnel"
chmod 755 "$OUT/hev-socks5-tunnel"
file "$OUT/hev-socks5-tunnel"
