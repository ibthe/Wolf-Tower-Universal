#!/usr/bin/env bash
set -euo pipefail
TARGET_OS="${1:?windows or darwin}"
TARGET_ARCH="${2:?amd64 or arm64}"
OUT="${3:?output directory}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT/tools/native/versions.env"
SRC="$ROOT/.native-src/zapret/tpws"
[ -d "$SRC" ] || { echo "Missing zapret sources: run tools/native/fetch_sources.sh first" >&2; exit 1; }
mkdir -p "$OUT"
cd "$SRC"
mapfile -t SRCS < <(printf '%s\n' ./*.c)
case "$TARGET_OS/$TARGET_ARCH" in
  windows/amd64)
    CC="${CC:-gcc}"
    EXT=".exe"
    LIBS=(-lz -lws2_32 -lmswsock)
    ;;
  darwin/arm64)
    CC="${CC:-clang}"
    EXT=""
    LIBS=(-lz)
    ;;
  *)
    echo "Unsupported desktop target: $TARGET_OS/$TARGET_ARCH" >&2
    exit 2
    ;;
esac
"$CC" -std=gnu99 -Os -Wno-address-of-packed-member "${SRCS[@]}" -o "$OUT/tpws$EXT" "${LIBS[@]}"
"$OUT/tpws$EXT" --help >/dev/null 2>&1 || true
file "$OUT/tpws$EXT"
