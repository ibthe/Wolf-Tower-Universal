# Wolf Tower U

Приложение для снятия DPI-блокировок. Сборка поддерживает **YouTube**, **Instagram** и **WhatsApp**. Подробности и ограничения версии YouTube/Instagram: [ANALYSIS_YT_IG.md](ANALYSIS_YT_IG.md); универсальная сборка: [README_UNIVERSAL.md](README_UNIVERSAL.md).
Этап 1: Android. Далее Windows и macOS.

Подробности архитектуры: SPEC.md.

## Сборка
    gradle -p android assembleDebug

Для работающего APK нужны нативные движки: CI собирает их из `tools/native/` и кладёт в `android/app/src/main/jniLibs` (`libtpws.so`, `libsingbox.so`, `libquicprobe.so`, без них доступен только ByeDPI). См. `.github/workflows/android.yml`.

Исходники ByeDPI лежат в third_party/byedpi (MIT, коммит ba53229 репозитория hufrea/byedpi).

Компоненты: ByeDPI (MIT), zapret tpws и winws (MIT), sing-box (GPL-3.0), hev-socks5-tunnel (MIT, вендорен в third_party), WinDivert (LGPL-3 / GPL-2). Тексты лицензий zapret, sing-box, quic-go и WinDivert копирует `tools/native/collect_licenses.sh` и `tools/native/fetch_winws_bundle.sh` при сборке; в `third_party/LICENSES` лежат тексты вендорённых компонентов.
