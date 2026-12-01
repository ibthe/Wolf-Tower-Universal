#!/usr/bin/env bash
set -euo pipefail
TARGET_OS="${1:?darwin}"
TARGET_ARCH="${2:?arm64}"
OUT="${3:?output directory}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT/tools/native/versions.env"
SRC="$ROOT/.native-src/zapret/tpws"
[ -d "$SRC" ] || { echo "Missing zapret sources: run tools/native/fetch_sources.sh first" >&2; exit 1; }
[ "$TARGET_OS/$TARGET_ARCH" = "darwin/arm64" ] || { echo "tpws desktop target must be darwin/arm64; Windows uses zapret winws" >&2; exit 2; }
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
cd "$SRC"
SRCS=(./*.c ./epoll-shim/src/*.c)
clang -arch arm64 -std=gnu99 -Os -Wno-address-of-packed-member \
  -Iepoll-shim/include -Imacos "${SRCS[@]}" -o "$OUT/tpws" -lz -lpthread
chmod +x "$OUT/tpws"
if command -v file >/dev/null 2>&1; then file "$OUT/tpws"; fi
lipo "$OUT/tpws" -verify_arch arm64
