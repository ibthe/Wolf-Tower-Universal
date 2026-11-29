#!/usr/bin/env bash
# Использование: source tools/native/env.sh <abi>
# Выставляет CC, STRIP, READELF, GOARCH, GOARM для Android ABI и подгружает versions.env.
# Нужен ANDROID_NDK_HOME (NDK r26 и новее).
set -euo pipefail

NATIVE_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$NATIVE_DIR/../.." && pwd)"
# shellcheck disable=SC1091
source "$NATIVE_DIR/versions.env"

ABI="${1:?укажите ABI: arm64-v8a | armeabi-v7a | x86_64}"
API="${ANDROID_API:-26}" # = minSdk приложения
NDK="${ANDROID_NDK_HOME:?задайте ANDROID_NDK_HOME}"
TOOLBIN="$NDK/toolchains/llvm/prebuilt/${NDK_HOST_TAG:-linux-x86_64}/bin"

GOARM=""
case "$ABI" in
  arm64-v8a)   TRIPLE=aarch64-linux-android;      GOARCH=arm64; ELF_MACHINE="AArch64" ;;
  armeabi-v7a) TRIPLE=armv7a-linux-androideabi;   GOARCH=arm;   ELF_MACHINE="ARM"; GOARM=7 ;;
  x86_64)      TRIPLE=x86_64-linux-android;       GOARCH=amd64; ELF_MACHINE="X86-64" ;;
  *) echo "Неизвестный ABI: $ABI" >&2; exit 1 ;;
esac

CC="$TOOLBIN/${TRIPLE}${API}-clang"
STRIP="$TOOLBIN/llvm-strip"
READELF="$TOOLBIN/llvm-readelf"
[ -x "$CC" ] || { echo "Нет компилятора $CC (проверьте ANDROID_NDK_HOME)" >&2; exit 1; }

NATIVE_SRC="${NATIVE_SRC:-$ROOT/.native-src}"
NATIVE_OUT="${NATIVE_OUT:-$ROOT/native-out}"
export ROOT NATIVE_DIR NATIVE_SRC NATIVE_OUT ABI API TOOLBIN CC STRIP READELF GOARCH GOARM ELF_MACHINE

# Проверка, что получился исполняемый ELF нужной архитектуры (запускать его на сборочной машине нельзя).
verify_elf() {
  local f="$1"
  [ -s "$f" ] || { echo "::error::$f пуст или не создан" >&2; return 1; }
  local hdr; hdr="$("$READELF" -h "$f")"
  echo "$hdr" | grep -E 'Type:|Machine:' >&2
  echo "$hdr" | grep -q "Machine:.*$ELF_MACHINE" || { echo "::error::$f собран не под $ABI" >&2; return 1; }
  echo "$hdr" | grep -Eq 'Type:.*(DYN|EXEC)' || { echo "::error::$f не исполняемый" >&2; return 1; }
  "$READELF" -d "$f" | grep NEEDED >&2 || true
  ls -l "$f" >&2
}
