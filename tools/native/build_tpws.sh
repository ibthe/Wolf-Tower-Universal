#!/usr/bin/env bash
# Собирает zapret tpws под Android (NDK clang) и кладёт как lib-файл для jniLibs:
#   $NATIVE_OUT/jniLibs/<abi>/libtpws.so
# Использование: tools/native/build_tpws.sh <abi>   (ANDROID_NDK_HOME должен быть задан)
set -euo pipefail
# shellcheck disable=SC1091
source "$(dirname "${BASH_SOURCE[0]}")/env.sh" "${1:?abi}"

SRC="$NATIVE_SRC/zapret/tpws"
[ -d "$SRC" ] || { echo "Нет $SRC: сначала tools/native/fetch_sources.sh" >&2; exit 1; }
OUT="$NATIVE_OUT/jniLibs/$ABI"
mkdir -p "$OUT"

cd "$SRC"
# Исходники tpws лежат плоско в каталоге (*.c). Сборка повторяет штатный Makefile zapret: gnu99, -Os, zlib.
mapfile -t SRCS < <(ls ./*.c)
echo "tpws: ${#SRCS[@]} файлов, ABI=$ABI, API=$API"
# -llog: в Android-сборке params.c пишет в logcat через __android_log_print (без неё линкер падает).
# _GNU_SOURCE tpws определяет сам в каждом .c, поэтому флагом его не задаём.
"$CC" -std=gnu99 -Os -Wno-address-of-packed-member -fPIE -pie \
  "${SRCS[@]}" -o "$OUT/libtpws.so" -lz -llog
"$STRIP" "$OUT/libtpws.so"
verify_elf "$OUT/libtpws.so"
