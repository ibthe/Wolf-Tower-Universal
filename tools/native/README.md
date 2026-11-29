# Нативные движки: zapret tpws и sing-box

CI (`.github/workflows/android.yml`, job `native`) собирает их под три ABI и кладёт в `jniLibs` как
`libtpws.so` и `libsingbox.so`. Приложение показывает способ обхода только если бинарник есть в APK (`Engines.kt`).

- Версии: `versions.env`. Исходники скачиваются строго по тегам (`fetch_sources.sh`).
- Локальная сборка (нужны NDK r26+ в `ANDROID_NDK_HOME` и Go из `go.mod` sing-box):

      tools/native/fetch_sources.sh
      tools/native/build_tpws.sh arm64-v8a
      tools/native/build_singbox.sh arm64-v8a
      cp -r native-out/jniLibs/* android/app/src/main/jniLibs/

- tpws: SOCKS5 без root (`--socks`), флаги стратегий в `TpwsArgs.kt`.
- sing-box: SOCKS5/HTTP `mixed` на localhost, конфигурация в `SingBox.kt` (формат sing-box 1.12+).
- Лицензии: zapret MIT, sing-box GPL-3.0+; их тексты и версии CI кладёт в `assets/native_licenses/`.
