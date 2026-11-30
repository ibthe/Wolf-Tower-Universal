#!/usr/bin/env bash
# Копирует тексты лицензий zapret и sing-box и список версий в $NATIVE_OUT/licenses (попадает в assets приложения).
set -euo pipefail
NATIVE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$NATIVE_DIR/../.." && pwd)"
NATIVE_SRC="${NATIVE_SRC:-$ROOT/.native-src}"
OUT="${NATIVE_OUT:-$ROOT/native-out}/licenses"
mkdir -p "$OUT"

pick() { # каталог-исходников файл-назначения
  local f
  f="$(find "$1" -maxdepth 2 -type f \( -iname 'LICENSE' -o -iname 'LICENSE.txt' -o -iname 'LICENSE.md' -o -iname 'COPYING' \) | head -n1)"
  [ -n "$f" ] || { echo "::error::Не найден файл лицензии в $1" >&2; exit 1; }
  cp "$f" "$OUT/$2"
}
pick "$NATIVE_SRC/zapret"   zapret-LICENSE.txt
pick "$NATIVE_SRC/sing-box" sing-box-LICENSE.txt
(cd "$NATIVE_SRC/sing-box" && go mod download github.com/sagernet/quic-go)
QUIC_MOD="$(cd "$NATIVE_SRC/sing-box" && go list -m -f '{{.Dir}}' github.com/sagernet/quic-go)"
[ -f "$QUIC_MOD/LICENSE" ] || { echo "::error::sagernet/quic-go license not found at $QUIC_MOD" >&2; exit 1; }
cp "$QUIC_MOD/LICENSE" "$OUT/sagernet-quic-go-LICENSE.txt"
cp "$NATIVE_SRC/NATIVE_VERSIONS.txt" "$OUT/NATIVE_VERSIONS.txt"
ls -l "$OUT"
