#!/usr/bin/env bash
# Собирает sing-box (CLI) под Android через Go + cgo + NDK clang:
#   $NATIVE_OUT/jniLibs/<abi>/libsingbox.so
# Использование: tools/native/build_singbox.sh <abi>   (нужны Go из go.mod sing-box и ANDROID_NDK_HOME)
set -euo pipefail
# shellcheck disable=SC1091
source "$(dirname "${BASH_SOURCE[0]}")/env.sh" "${1:?abi}"

SRC="$NATIVE_SRC/sing-box"
[ -d "$SRC" ] || { echo "Нет $SRC: сначала tools/native/fetch_sources.sh" >&2; exit 1; }
OUT="$NATIVE_OUT/jniLibs/$ABI"
mkdir -p "$OUT"

TAGS="${SINGBOX_TAGS}"
LDFLAGS="-X github.com/sagernet/sing-box/constant.Version=${SINGBOX_VERSION#v} -s -w -buildid="
# Go 1.23+ запрещает часть linkname-ссылок; sing-box собирают с отключённой проверкой, если линкер её знает.
LINK_HELP="$(go tool link -h 2>&1 || true)"
if grep -q checklinkname <<< "$LINK_HELP"; then LDFLAGS="$LDFLAGS -checklinkname=0"; fi

export CGO_ENABLED=1 GOOS=android GOARCH="$GOARCH" CC
[ -n "$GOARM" ] && export GOARM

cd "$SRC"
go version
echo "sing-box ${SINGBOX_VERSION}: tags=$TAGS GOARCH=$GOARCH ABI=$ABI"
go build -trimpath -buildvcs=false -tags "$TAGS" -ldflags "$LDFLAGS" -o "$OUT/libsingbox.so" ./cmd/sing-box
verify_elf "$OUT/libsingbox.so"
