#!/usr/bin/env bash
set -euo pipefail
TARGET_OS="${1:?windows or darwin}"
TARGET_ARCH="${2:?amd64 or arm64}"
OUT="${3:?output directory}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT/tools/native/versions.env"
SRC="$ROOT/.native-src/sing-box"
[ -d "$SRC" ] || { echo "Missing sing-box sources: run tools/native/fetch_sources.sh first" >&2; exit 1; }
mkdir -p "$OUT"
OUT="$(cd "$OUT" && pwd)"
case "$TARGET_OS/$TARGET_ARCH" in
  windows/amd64) EXT=".exe" ;;
  darwin/arm64) EXT="" ;;
  *) echo "Unsupported desktop target: $TARGET_OS/$TARGET_ARCH" >&2; exit 2 ;;
esac
export CGO_ENABLED=0 GOOS="$TARGET_OS" GOARCH="$TARGET_ARCH"
cd "$SRC"
go version
go build -trimpath -buildvcs=false -tags "$SINGBOX_TAGS" \
  -ldflags "-X github.com/sagernet/sing-box/constant.Version=${SINGBOX_VERSION#v} -s -w -buildid=" \
  -o "$OUT/sing-box$EXT" ./cmd/sing-box
if command -v file >/dev/null 2>&1; then file "$OUT/sing-box$EXT"; fi
"$OUT/sing-box$EXT" version
