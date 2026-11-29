# Аудит sing-box TLS-фрагментации и zapret tpws в Wolf Tower

Дата: 2026-11-30
Репозиторий: ibthe/Wolf-Tower-Universal, ветка main

> Это аудит исходного кода и upstream-документации. Он не доказывает обход блокировок у конкретного оператора: нужны испытания на реальных Android-устройствах и сетях.

## Краткий вывод

- **sing-box TLS-фрагменты** — перспективный дополнительный режим для TCP/TLS, когда проблема связана с анализом ClientHello/SNI. Сейчас он применяется глобально ко всем TLS-соединениям выбранных приложений. Upstream рекомендует сначала пробовать TLS record fragmentation, а обычную TCP-фрагментацию — только для известных заблокированных имён из-за худшей производительности.
- **zapret tpws** — SOCKS TCP-прокси, не UDP-прокси. Сейчас все стратегии по умолчанию используют split-any-protocol. Это чрезмерно широкий режим: он может затрагивать нераспознанные протоколы и большие потоки.
- Оба альтернативных движка используют одну общую стратегию для всех выбранных приложений. В отличие от ByeDPI, нет per-service стратегий, независимого автоподбора и health-check.
- Нельзя считать открытый локальный SOCKS-порт доказательством, что YouTube, Instagram или WhatsApp работают через этот движок.

## 1. sing-box TLS-фрагменты

Файлы: android/app/src/main/java/com/wolftower/app/SingBox.kt, DpiVpnService.kt; tools/native/versions.env.

Закреплена версия sing-box v1.12.0. SingBoxConfig.fragment() создаёт mixed SOCKS inbound, DNS (Cloudflare DoH по умолчанию, Google или system), direct outbound и глобальное route-options правило с tls_fragment=true и fallback delay 500ms.

### Найденные ограничения

1. **Нет доменного ограничения.** Любое TLS-соединение из выбранных приложений попадает под фрагментацию, даже если домен не блокируется. Это добавляет задержки и риск несовместимости.
2. **Не используется более щадящий режим record_fragment.** Документация sing-box 1.12+ рекомендует сначала пробовать record_fragment, а fragment применять только к известным заблокированным именам.
3. **Нет независимой пробы по сервисам.** Успех запуска процесса и SOCKS-порта не подтверждает TLS handshake, HTTP/API или загрузку медиа.
4. **Нет автоматической переоценки.** DpiVpnService.healthCheck() выходит, если активный движок не ByeDPI.
5. **Это не решение IP-блокировки и не UDP/QUIC-обход.** TLS-фрагментация работает с TLS handshake поверх TCP и не исправляет недоступность IP, UDP/QUIC или последующие прикладные ошибки.

### Что менять

- Добавить отдельный кандидат record_fragment как первый, более щадящий вариант.
- Перевести route-options с глобального правила на доменные правила для выбранных профилей.
- Оставить обычный fragment как fallback для доменов, где record_fragment и обычное TLS-соединение не помогают.
- Добавить диагностику DNS, TCP connect, TLS handshake, HTTP status/body и скорости чтения.
- Не обещать поддержку QUIC или WhatsApp-звонков этим режимом.

## 2. zapret tpws

Файлы: android/app/src/main/java/com/wolftower/app/TpwsArgs.kt, DpiVpnService.kt; tools/native/versions.env и build_tpws.sh.

Закреплена версия zapret v71.4. tpws запускается в SOCKS-режиме на localhost. Текущий default: --split-any-protocol --split-pos=1 --disorder.

### Найденные ограничения

1. **split-any-protocol включён во всех текущих стратегиях.** Это не безопасный универсальный default. tpws умеет распознавать HTTP/TLS; принудительное воздействие на неизвестные протоколы повышает риск повреждения трафика.
2. **Одна стратегия на все выбранные приложения.** Нельзя независимо настроить YouTube, Instagram и WhatsApp.
3. **UDP не поддерживается.** Upstream README прямо указывает, что tpws не поддерживает UDP. Нельзя считать через него работающими QUIC, STUN или звонки WhatsApp.
4. **disorder может добавлять задержку.** В документации описано переупорядочивание сегментов с последующей retransmission; это не бесплатная модификация.
5. **Длинные цепочки разрезов не являются улучшением сами по себе.** Upstream предупреждает о segmentation failures при слишком большом числе разрезов и особенно при массовых передачах с split-any-protocol.
6. **Нет tpws-specific автоподбора.** Текущий AutoProbe поднимает ByeDPI, поэтому его рейтинг нельзя переносить на tpws.
7. **При включённом DoH добавляется ограничение SOCKS shim.** DohSocksShim принимает только SOCKS5 CONNECT и отклоняет UDP ASSOCIATE. Сам tpws также TCP-only.

### Что менять

- Убрать --split-any-protocol из обычных стратегий.
- Сделать безопасный default узким: распознанный TLS/HTTP, один split marker, без disorder на первом этапе.
- Оставить any-protocol только как явно экспериментальный режим для отдельного тестирования TCP-протоколов без TLS; не включать автоматически.
- Добавить ограничения по доменам/портам и раздельные профили.
- Добавить --dry-run и --version при проверке сборки/старте; включать версию tpws в диагностический отчёт.
- Реализовать независимые tpws probes через его собственный SOCKS-порт.
- Явно показывать в интерфейсе: tpws не поддерживает UDP/QUIC.

## 3. Что оставить, добавить и убрать

| Действие | Решение |
|---|---|
| Оставить | ByeDPI основным движком с per-service подбором |
| Оставить | sing-box TLS и tpws как дополнительные экспериментальные TCP-движки |
| Добавить | sing-box record_fragment как первый кандидат |
| Добавить | Доменные route-options и fallback на fragment только для подтверждённых доменов |
| Добавить | Независимые пробы и health-check для каждого движка |
| Добавить | Измерения DNS/TCP/TLS/HTTP/API/медиа и раздельные причины отказа |
| Добавить | Явное предупреждение о TCP-only/UDP limitations tpws |
| Убрать | split-any-protocol из tpws default и обычных стратегий |
| Убрать | Представление запуска процесса/SOCKS-порта как подтверждения обхода |
| Не добавлять | Длинные split/disorder/oob цепочки без сравнительных измерений |

## 4. Порядок реализации

1. Ввести матрицу возможностей движков: TCP, UDP, DNS, IPv4/IPv6, доменные фильтры, per-app/per-domain маршрутизация.
2. Исправить tpws default и отделить обычный режим от экспериментального any-protocol.
3. Добавить sing-box record_fragment и доменные route-options; fragment оставить fallback-кандидатом.
4. Сделать единый интерфейс диагностики с отдельными адаптерами и измерениями для ByeDPI, tpws и sing-box.
5. Добавить CI проверки: sing-box check для конфигурации; tpws --dry-run; запуск каждого движка и локальный SOCKS handshake.
6. Провести реальные сетевые испытания: YouTube playback, Instagram feed/Reels/Stories/Direct, WhatsApp chat/calls.

## Источники

- sing-box TLS: https://sing-box.sagernet.org/configuration/shared/tls/
- sing-box route action: https://sing-box.sagernet.org/configuration/route/rule_action/
- zapret tpws source: https://github.com/bol-van/zapret/blob/master/tpws/tpws.c
- zapret README (TCP segmentation, SOCKS mode, UDP limitations): https://github.com/bol-van/zapret/blob/master/docs/readme.en.md
