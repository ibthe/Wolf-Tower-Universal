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


## Desktop (Windows x64 / macOS Apple Silicon)

Desktop uses the same pinned zapret and sing-box sources, but platform-specific runtime models:

- macOS arm64: native `tpws` SOCKS process + sing-box 1.12.0 SOCKS process.
- Windows x64: zapret `winws` + WinDivert packet interception (UAC/admin required) + sing-box 1.12.0 SOCKS process. Upstream zapret does not provide a native Windows `tpws`; its Windows documentation explicitly describes tpws under WSL and `winws` as the native packet-filter engine.
- `winws` and its WinDivert/Cygwin runtime are fetched from the pinned `ZAPRET_WIN_BUNDLE_COMMIT`; the bundle is not silently tracked from a moving branch.
- Desktop native binaries are placed in `desktop/resources/bin/{win32,darwin}`; license notices are packaged in `desktop/resources/native_licenses/`.
- Desktop build scripts: `build_tpws_desktop.sh`, `build_singbox_desktop.sh`, `fetch_winws_bundle.sh`.
- Desktop smoke tests verify sing-box SOCKS negotiation, macOS tpws SOCKS negotiation, and the Windows winws executable/filter parser. Actual WinDivert interception still requires a real Windows machine and UAC approval.
- Current Windows winws profile handles TCP/443 splitting and QUIC Initial fake packets for selected hostlists. It does not tunnel arbitrary UDP or STUN/voice traffic.
