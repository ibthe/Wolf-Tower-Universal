#!/usr/bin/env bash
set -euo pipefail
OUT="${1:?output directory}"
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
source "$ROOT/tools/native/versions.env"
BASE="https://raw.githubusercontent.com/bol-van/zapret-win-bundle/$ZAPRET_WIN_BUNDLE_COMMIT/zapret-winws"
mkdir -p "$OUT"
for name in winws.exe WinDivert.dll WinDivert64.sys cygwin1.dll; do
  echo "Downloading pinned zapret Windows runtime: $name"
  curl --fail --location --retry 3 "$BASE/$name" -o "$OUT/$name"
  test -s "$OUT/$name"
done
curl --fail --location --retry 3 "$BASE/files/quic_initial_www_google_com.bin" -o "$OUT/quic_initial_www_google_com.bin"
test -s "$OUT/quic_initial_www_google_com.bin"
printf 'zapret winws bundle commit: %s\n' "$ZAPRET_WIN_BUNDLE_COMMIT" > "$OUT/ZAPRET-WIN-BUNDLE.txt"
mkdir -p "$ROOT/native-out/licenses"
curl --fail --location --retry 3 "https://raw.githubusercontent.com/basil00/WinDivert/v2.2.2/LICENSE" -o "$ROOT/native-out/licenses/WinDivert-LICENSE.txt"
curl --fail --location --retry 3 "https://raw.githubusercontent.com/mirror/newlib-cygwin/master/COPYING.LIB" -o "$ROOT/native-out/licenses/Cygwin-LGPLv3.txt"
curl --fail --location --retry 3 "https://raw.githubusercontent.com/mirror/newlib-cygwin/master/winsup/CYGWIN_LICENSE" -o "$ROOT/native-out/licenses/Cygwin-NOTICE.txt"
