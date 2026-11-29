#!/usr/bin/env bash
# Build a QUIC v1 probe executable for Android; it is packaged as a native executable alongside sing-box.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/env.sh" "${1:?abi}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SRC="$ROOT/tools/quicprobe"
OUT="$NATIVE_OUT/jniLibs/$ABI"
mkdir -p "$OUT"
cd "$SRC"
export CGO_ENABLED=1 GOOS=android GOARCH="$GOARCH" CC
[ -n "$GOARM" ] && export GOARM
go mod tidy -compat=1.23
go build -trimpath -buildvcs=false -ldflags "-s -w -buildid=" -o "$OUT/libquicprobe.so" .
verify_elf "$OUT/libquicprobe.so"
