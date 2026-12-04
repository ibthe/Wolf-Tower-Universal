# Wolf Tower Universal: audit of errors and discrepancies

Date: 2026-12-04. Branch: `arena/9ebde98f-wolf-tower-universal` (base `1f35a68`).
Scope: all project documentation (`*.md`, `desktop/README.md`), profile and strategy data
(`profiles/`), translations (`i18n/`, `tools/i18n_build.py`), Android and desktop code,
CI workflows, licence and packaging files. Vendored code under `third_party/` was used only to
check factual claims. No source code was changed by this audit.

Severity: **High** = wrong behaviour or a misleading claim that users or developers will act on.
**Medium** = inconsistency that changes decisions or hides a gap. **Low** = clutter or naming.

---

## 0. How this was checked

| Check | Result |
|---|---|
| `node desktop/test/run.js` (no Python `cryptography`) | 65 pass, 2 fail. Both failures are environment-only (the license tests need Python `cryptography`). |
| Same, with `cryptography` installed in a venv | **67 pass, 0 fail, 1 skip** (real `ciadpi` not set). |
| Same, with a real `ciadpi` built from `third_party/byedpi` (built in `/tmp`, not in the repo) | 71 pass, **1 fail**: missing fixture `desktop/test/fixtures/key.pem` (see D4). |
| `python3 tools/i18n_build.py` | **Not idempotent.** It rewrites `i18n/translations.json` and drops keys that the code uses (see B1). The file was restored with `git checkout`. |
| Kotlin vs JS strategy arguments (37 names) | Identical. 0 differences. |
| Strategy names in `profiles.json` vs both libraries | All 37 present in both. |
| Backtick file references in the docs | 0 real broken references (6 hits were upstream files under `third_party/` or `desktop/src/`). |
| Factual claims about ByeDPI / hev sources | Mostly verified (see section E). |

**Not verified:** the Android build and its 4 unit-test files (no JDK, Gradle, or Android SDK in this sandbox);
the native-engine CI jobs; any real network. Treat all "works on device" statements as unproven.
`MACOS_STABILITY.md`, `AUDIT_SINGBOX_TLS_TPWS.md`, and the long part of `DIAGNOSTICS_*.md` were read for
structure and key claims, not checked line by line.

---

## A. Code defects and behaviour that contradicts intent

### A1. High: the DoH setting does nothing on Android for the default engine, and its UI text is wrong
- `DpiVpnService.kt:159`: `doh = Settings.dohEnabled(this) && !Engines.isSingBox(engine) && !tcpOnlyEngine`.
  For ByeDPI and tpws, `tcpOnlyEngine` is true, so `doh` is **always false** on Android.
- `DpiVpnService.kt:~198-206`: inside `if (tcpOnlyEngine)`, `mainShim = DohSocksShim(...)` is created for
  ByeDPI **without checking `dohEnabled`**. So the default path always runs the DoH shim, whatever the toggle says.
- `DpiVpnService.kt:228`: the whole `if (doh) { ... }` block is therefore **unreachable** (dead code).
- `MainActivity.kt:575` (translated string): "Отключает UDP: звонки не работают, видео YouTube и ленты идут по TCP".
  This is contradicted by the code: UDP goes through sing-box's direct UDP outbound, not through the shim
  (`UDP_TRANSPORT_ARCHITECTURE.md` section 10, `DpiVpnService.kt:~219-226`).
- `DpiVpnService.kt:~313-314`: `val dohRequiresUdpBlock = false` with the comment "DoH now lives inside sing-box;
  the old TCP-only SOCKS shim is not in the Android routed path". The comment is **false**: the shim is in the TCP path.

**Action:** pick one behaviour. Either make `mainShim` honour `Settings.dohEnabled`, or remove the toggle.
Then remove the dead `if (doh)` branch and `dohRequiresUdpBlock`, and correct the comment and the UI string.
Confirm UDP behaviour on a device before rewriting the copy.

### A2. High: WhatsApp's default strategy uses SNI-relative offsets, which do nothing on Noise traffic
- `profiles.json`: `default_strategy: "split+disorder"` (`-s1+s -d3+s`). It applies to **every** profile,
  including WhatsApp (`match_all: true`), when the user has not chosen one (`Settings.strategyFor`, `StrategyArgs`).
- SPEC.md ("Стабильность WhatsApp") says `+s` offsets are cancelled on non-TLS traffic (log: `split cancel`),
  and that only absolute offsets (`disorder0`, `split0`) work for the chat.
- So with default settings, the WhatsApp chat gets a strategy that the project's own notes say cannot work.

**Action:** add a per-profile default (for example `disorder0` for WhatsApp), or a `default_strategy` field per
profile. Add a test that asserts the WhatsApp default contains no `+s` argument.

### A3. Medium: WhatsApp chat outside the bypass when several services are enabled (mitigated by design, unverified)
- Multi-service selection: `StrategyArgs.buildGroups` (Android) and `buildGroups` (desktop `engine.js`) put
  WhatsApp into a `--hosts` group. The Noise chat has no SNI, so that filter never matches it.
- Both platforms mitigate this with a **dedicated ByeDPI** for the `match_all` profile
  (`DpiVpnService.kt:~183` `dedicatedSelection()`; `engine.js:startByedpi` `dedicated`).
  This is correct in design, but it has not been tested on a device or real network.
- `DIAGNOSTICS_*.md` (section 6) still lists the problem as open. Update the status once it is verified.

### A4. Medium: default enabled services differ between platforms
- Android: `Settings.kt:19` `DEFAULT_ENABLED = setOf("youtube", "instagram")`.
- Desktop: `profiles.js enabledIds()` returns **all** profiles when nothing is saved. The test
  "включённые сервисы: по умолчанию все" enforces this.
- No document states either default. ANALYSIS and SPEC both imply the three-service build.

**Action:** decide the product default, make both platforms match, and document it.

### A5. Medium: the licence system is switched off, but its UI, strings, and docs still describe activation
- `License.kt:143`: `fun status(ctx) = LicenseStatus.Licensed(null, "free")`. Android never checks a key.
- `main.js:84`: `license: { plan: 'free' }`. Desktop never checks a key either.
- Still present: the licence key UI strings (for example "Для запуска введите лицензионный ключ",
  "Введите лицензионный или пробный ключ", "Активация"), `assets/license_public_key.txt`,
  `tools/license/keygen.py`, the desktop licence tests, and the `*_license` CI steps.
- Docs disagree: SPEC's "Активация" section says there is no key, but SPEC's "Лицензия" paragraph says
  "после активации поля ключа скрываются" (a key is entered). README_UNIVERSAL says no key is needed,
  which matches the code and the "Активация" section, not the "Лицензия" paragraph.
- `Settings.blockQuicPref()` always returns null (a stub kept for compatibility).

**Action:** either delete the activation path from the shipped app (keep `tools/license/` as a separate
tool if it is still needed), or document it explicitly as dormant. Do not leave both.

### A6. Medium: the desktop macOS build is arm64-only, but the docs say arm64 and x86_64
- `desktop/package.json`: `"arch": ["arm64"]`. `desktop.yml` builds `ciadpi`, `tpws`, and `sing-box` only for
  `darwin arm64` and checks `lipo -verify_arch arm64`.
- SPEC says "macOS clang для arm64 и x86_64, затем lipo". That is not what the code does.

**Action:** fix SPEC, or add x86_64 to the build if Intel Macs are meant to be supported.

### A7. Low: product naming is inconsistent
- Android `strings.xml`: app name `Wolf Tower U`. Desktop `productName`: `Wolf Tower`. README: `Wolf Tower`.
- Hard-coded hero title "Разблокировка YouTube, Instagram и WhatsApp" in `MainActivity.kt:182` and
  `desktop/renderer/index.html:16`. The generator (B2) still has the old two-service title.
- `applicationId = "com.wolftower.u"` (`build.gradle.kts:11`). Its comment says it installs next to
  `com.wolftower.ytig`, a package that does not exist in this repo (see C2).

**Action:** choose one product name and one title, and make Android, desktop, and the docs use them.

### A8. Low: Instagram's domain list covers all of Facebook and Meta
- `profiles.json` Instagram domains include `facebook.com`, `facebook.net`, `fb.com`, `fbcdn.net`, `fbsbx.com`.
  With Instagram enabled, all Facebook traffic goes through the bypass.
- `DIAGNOSTICS_*.md` (section 3.3) acknowledges that the profile includes "ряд доменов Facebook/Meta".
  No document justifies it.

**Action:** confirm whether this is intended. If it is not, remove the generic Facebook entries and keep only
the Instagram hosts plus the specific Meta API hosts that are needed.

### A9. Low: four `+udp` strategies are still in the list, and they are needed
- `profiles.json` still contains `chain+udp`, `disorder0+udp`, `split+udp`, `disorder+udp`.
- ANALYSIS section 2.8 says "UDP-варианты (`*+udp`, `-a1`) убраны из списка". That is false for these four.
- They are **needed** for WhatsApp calls (`-a1`). `StrategyArgs.forService` maps them to TCP chains for YouTube and Instagram.

**Action:** keep them. Correct ANALYSIS to say they are kept for WhatsApp only.

### A10. Low: dead and misleading code
- `DpiVpnService.kt`: `dohRequiresUdpBlock` (always false), the unreachable `if (doh)` branch (see A1).
- `Settings.kt`: `blockQuicPref()` stub, always null.
- `StrategyArgs.kt` and `profiles.js` comments refer to Telegram ("Telegram подключается по IP", "ip_ranges").
  There is no Telegram profile or `ip_ranges` in `profiles.json`. The Telegram IP-group code is kept but unused.
- `desktop/src/profiles.js`: `mac-*` strategies are inserted at index 11 on darwin only. This is intentional,
  but it is not explained in any document beyond ANALYSIS section 2.

---

## B. Translation pipeline (High: a documented workflow breaks the app)

### B1. The committed `i18n/translations.json` and `tools/i18n_build.py` disagree
- `translations.json` has **197** keys. `tools/i18n_build.py` produces **137**.
- **63** keys exist only in the JSON. They cover tpws, sing-box, WARP, winws, and the diagnostic texts.
  The code uses them.
- Running `python3 tools/i18n_build.py` (the workflow ANALYSIS section 7 documents) **deletes 63 keys**.
  Of those, about 51 are referenced by code. I ran it: the test "все строки tr()/trf() ... есть в словаре" failed.
- The generator is therefore not the source of truth. Editing it and rebuilding would break the app.

**Action:** move the 63 extra entries into `tools/i18n_build.py`, rebuild, and confirm `git diff` is empty.
Add a CI step: `python3 tools/i18n_build.py && git diff --exit-code i18n/translations.json`.

### B2. Stale key in the generator
- `tools/i18n_build.py` has "Разблокировка YouTube и Instagram" (two services). The code and the committed JSON use
  the three-service title. Two other keys in the generator are also out of date ("Через защиту идёт YouTube и Instagram ...",
  "Экспериментально ... звонки в Instagram работать не будут" (the DoH hint)).

**Action:** update these to match the shipped text, after A1 settles the DoH wording.

### B3. The Chechen translation is unreviewed
- ANALYSIS section 7 says so. It is still an open item.

---

## C. Documentation: wrong, stale, or missing

### C1. README.md
| Claim | Reality | Action |
|---|---|---|
| "Эта версия настроена на **YouTube и Instagram**" | Three services, including WhatsApp (`profiles.json`). | Update. |
| Components: ByeDPI, zapret, hev, WinDivert | Also sing-box (GPL-3), tpws, winws, WARP, quicprobe. | Add. |
| Build: `gradle -p android assembleDebug` | The app needs 9 native `.so` files from `tools/native/*` (CI checks for 9). A plain Gradle build does not produce working engines. | Document the native prerequisites. |

### C2. ANALYSIS_YT_IG.md (the most out of date)
| Claim | Reality | Action |
|---|---|---|
| Profiles: "два профиля (`youtube`, `instagram`)" | Three. WhatsApp is in `profiles.json` and in the desktop/Android UI. | Correct. |
| `applicationId` = `com.wolftower.ytig` | `com.wolftower.u` (`build.gradle.kts:11`). | Correct the doc, or the build. |
| "Стратегии: 29, только TLS/TCP" | 37 in `profiles.json`. Four are `+udp` (A9). The desktop library has 49 (12 macOS-only). | Correct. |
| macOS: "остаётся 20 из 29" | `supported('darwin')`: **23 of 37** shared strategies remain. Desktop adds 12 macOS-only, so 35 are offered. | Correct. |
| "23 теста desktop" | 67 checks (plus 1 skipped without the real binary). | Correct. |
| Section 7: "tools/i18n_build.py … пересобирает JSON" | Rebuilding deletes 63 keys (B1). | Correct after B1. |
| Section 2.2 "IPv6 не утекает … AAAA пустой ответ" | **Verified**: `hev-mapped-dns.c` answers only type 1 (A). | None. |
| Section 2.3 "-X … в README его нет" | **Verified**: `main.c` has `no-ipv6`, the README does not mention it. | None. |
| Section 6 "-f -t -S -Y -T не собраны на macOS" | **Verified**: `params.h` defines FAKE/TIMEOUT only for Linux and Windows. | None. |

### C3. SPEC.md (contains several sections that are no longer true)
| Location | Claim | Reality | Action |
|---|---|---|---|
| Header | "WhatsApp, Telegram и сервисов Google/YouTube" | Product is YouTube, Instagram, WhatsApp. No Telegram. | Rewrite. |
| Header note | "где ниже речь о единственном сервисе WhatsApp, действует она" | Confusing and out of date. | Remove. |
| "Решения" | Telegram `ip_ranges` group, "список взят по памяти" | No `ip_ranges` in `profiles.json`. No Telegram. | Remove. |
| Architecture | ByeDPI SOCKS on `127.0.0.1:1080` | Random free ports (`Ports.kt`). | Correct. |
| Architecture | DNS via DoH, "экспериментально, выключен по умолчанию" | On by default (`Settings.kt:66`). Desktop has no toggle; DoH is always on. | Correct. |
| Architecture | `DohSocksShim` between tun2socks 1080 and ByeDPI 1082 | Fixed ports are wrong; the shim sits in the TCP path behind sing-box (A1). | Correct. |
| Architecture | "DNS: hev mapdns (198.18.0.2)" | The resolver is 198.18.0.2, but the fake-IP range is random per session (`HevTun2Socks.kt`). The later section says so. | Clarify. |
| "Версия для компьютера" | macOS arm64 **и** x86_64, `lipo` | arm64 only (A6). | Correct. |
| "Не сделано" | winws (WinDivert) not done; no health check or per-network strategies on desktop | winws is the default on Windows when bundled; desktop has `health.js` (сторож). | Correct. |
| "Не проверено" | UDP probe not done | `UdpProtocolProbes.kt` exists. | Correct. |
| "Интерфейс и продукт «только WhatsApp»" | One profile, no service selection, no Telegram card | Three profiles, service toggles on both platforms. | Delete the section. |
| "Активация" vs licence paragraph | Contradictory (A5) | | Resolve. |
| "Открытые вопросы" | Telegram and WhatsApp links | Stale. | Update. |

### C4. README_UNIVERSAL.md
| Claim | Reality | Action |
|---|---|---|
| "Сохранены исходники обеих версий" (YI and WApp) | No YI or WApp source trees are in the repo. | Remove or qualify. |
| Telegram "если он уже описан в коде/профилях" | Telegram is not in code or profiles. | Remove. |
| "Стратегии WhatsApp с UDP нужно проверить" | Still open. Keep as a status note. | Keep. |

### C5. desktop/README.md
| Claim | Reality | Action |
|---|---|---|
| Telegram Desktop: button "Добавить в Telegram" (SOCKS5 127.0.0.1:18080) | **No such button or string** in `renderer/`, `main.js`, or the translations. The 18080 value is only the default SOCKS port. | Remove the claim, or implement the button. |
| `npm test` | Needs Python 3 with `cryptography` (CI installs it). Not documented. | Add. |

### C6. Other files
- `profiles/REMOVED_STRATEGIES.txt`: refers to a `Wolf-Tower-WApp` tree that is not in the repo. Reword as a historical note.
- `DIAGNOSTICS_WHATSAPP_YOUTUBE_INSTAGRAM.md`: dated 2026-11-30, branch `main`. Add a status column,
  because section 6 is partly resolved by the sing-box UDP router (see D2).
- `UDP_TRANSPORT_ARCHITECTURE.md` section 10 is consistent with the code (`TransportPlan.kt`, sing-box router).
  Its own "validation still required" list is still open and should stay listed.

---

## D. Repository hygiene, CI, tests, licences

### D1. Stray and macOS metadata files are tracked
- Eight `.DS_Store` files are in git. `.gitignore` does not exclude them.
- `desktop/smoke-log.txt` is a log from another machine (paths under `/home/claude/w/fixed/`). Delete it.

**Action:** delete the tracked `.DS_Store` and the log, and add `.DS_Store` to `.gitignore`.

### D2. The DoH-blocks-UDP claim is an open question, not a fact
- `DIAGNOSTICS_*.md` section 6 lists "DoH SOCKS-переходники отклоняют UDP ASSOCIATE" as critical.
  The code routes UDP around the shim through sing-box (`DpiVpnService.kt`, `UDP_TRANSPORT_ARCHITECTURE.md` section 10).
  So the critical item is probably resolved, but it has not been tested on a device. Mark it "verify on device".

### D3. CI never runs the real-binary tests
- `desktop.yml` does not set `WT_TEST_CIADPI`, so the real-`ciadpi` tests are always skipped in CI.
  The only check of the real parser is the separate `test:native` and `ci-smoke` jobs.

**Action:** add a job that builds `ciadpi` (`make -C third_party/byedpi`) and runs `node desktop/test/run.js`
with `WT_TEST_CIADPI` set.

### D4. A test fixture is missing, and `.gitignore` would hide it anyway
- `desktop/test/run.js:607` reads `desktop/test/fixtures/key.pem` and `cert.pem`. The directory does not exist.
- `.gitignore` contains `*.pem`, so these fixtures would be ignored even if added.
- Result: with a real `ciadpi`, the TLS end-to-end test fails (verified).

**Action:** generate the fixtures in the test at run time (self-signed, in a temp directory), or add them with an
explicit `.gitignore` exception. Do not commit real private keys.

### D5. Licence tests depend on an undocumented Python package
- Covered in A5 and C5. CI installs `cryptography`. Local runs without it fail (verified).

### D6. Third-party licence coverage is split across two places
- `third_party/LICENSES/` has byedpi, hev, and lwip only. zapret, sing-box, quic-go, and WinDivert are fetched and
  copied at build time by `tools/native/collect_licenses.sh` and `fetch_winws_bundle.sh`. The build is correct,
  but README's component list should say so.

---

## E. Claims verified as correct (no action)

- Kotlin and JS strategy definitions are identical for all 37 names; all 37 names exist in `profiles.json`.
- `-X` (`no-ipv6`) exists in ByeDPI's option table and is not in its README.
- FAKE and TIMEOUT support is Linux and Windows only (`params.h`).
- hev mapped DNS answers only A queries.
- YouTube probe thresholds are 100 000 bytes in 4000 ms; the default is 40 000 bytes (`Prober.kt`).
- Android health check runs every 10 minutes (`DpiVpnService.kt`).
- `profiles.json` is copied into the Android assets (`build.gradle.kts`), and `i18n/` as well.
- Doc file references resolve (apart from the upstream `third_party/` names, which are correct).
- The `tr()` coverage test passes against the committed JSON (but see B1).

---

## F. What to add, remove, or change (summary)

**Remove**
1. Tracked `.DS_Store` files (8) and `desktop/smoke-log.txt` (D1).
2. Dead code: `dohRequiresUdpBlock`, the unreachable `if (doh)` branch, and `blockQuicPref()` (A1, A10).
3. The "только WhatsApp" section and the Telegram sections in SPEC.md, the Telegram claim in `desktop/README.md`,
   and Telegram comments in code (C3, C5, A10).
4. The licence activation UI and key files, unless licensing is re-enabled (A5). If kept, document as dormant.
5. The "two services" title in the generator (B2).

**Add**
1. The 63 missing keys in `tools/i18n_build.py` and a CI check that the build is idempotent (B1).
2. A per-profile default strategy, so that WhatsApp defaults to absolute offsets (A2).
3. One product statement: three services, the platform defaults, and the engines actually shipped (A4, C1, C3).
4. Test fixtures generated at run time, plus a CI job with the real `ciadpi` (D3, D4).
5. `.DS_Store` in `.gitignore` (D1).
6. Prerequisites in README (native engines, Python `cryptography` for desktop tests) (C1, C5).

**Change**
1. DoH: make the setting real, or remove it, and fix the "Отключает UDP" copy (A1).
2. Product name and title: one name, one title (A7).
3. macOS: document arm64-only, or add x86_64 (A6).
4. Instagram domain list: confirm or trim the generic Meta/Facebook entries (A8).
5. ANALYSIS_YT_IG.md: correct the profile count, package name, strategy counts, macOS count, and test count (C2).

**Keep (do not remove)**
- The four `+udp` strategies: WhatsApp calls need them (A9).
- `mac-*` strategies in the desktop library: they are intentional (A10).

---

## G. Priority order

1. **B1** (translations: a documented command breaks the app).
2. **A1** (DoH setting is a no-op on Android, and its copy is wrong).
3. **A2** (WhatsApp's default strategy cannot work on the chat).
4. **D4 and D3** (broken test fixture, and the real-binary tests never run in CI).
5. **A4 and A5** (platform defaults, and the licence system state).
6. Everything else, in the order given above.

---

## H. Resolution status

Changes made after this audit (branch `arena/9ebde98f-wolf-tower-universal`).

| ID | Status | What changed |
|---|---|---|
| B1 | Done | `tools/i18n_build.py` now produces all 197 keys. Rebuilding is idempotent (verified). |
| B2 | Done | Three stale generator entries removed. The "Экспериментально" key was unused in code. |
| A1 | Done | DoH shim is created only when DoH is on. Dead `if (doh)` branch removed. DoH copy no longer says it disables UDP (ru/en). |
| A2 | Done | WhatsApp defaults to `disorder0` via a new per-profile `default_strategy` (Android and desktop). Desktop test added. |
| A10 | Done | Removed `dohRequiresUdpBlock`, the `blockQuicPref()` stub, and the unused `routes` list. |
| A6 (docs) | Done | SPEC states macOS is arm64-only. The code is unchanged. |
| A5 (docs) | Partly | Docs now describe the licence check as disabled. Code removal is still open (decision). |
| C1–C5 | Done | README, README_UNIVERSAL, desktop/README, SPEC, ANALYSIS (annotated), and DIAGNOSTICS (status note) corrected. |
| D1 | Done | Eight `.DS_Store` files and `desktop/smoke-log.txt` removed. `.DS_Store` added to `.gitignore`. |
| D3 | Done | CI job `byedpi-real-tests` builds ciadpi and runs the suite with `WT_TEST_CIADPI`. Not yet run in CI. |
| D4 | Done | The TLS engine test uses a runtime-generated certificate (openssl). No key files are committed. |

**Verification:** desktop suite: 73 pass with the real ciadpi, 68 pass with the binary skipped, 0 failures. `profiles.json`, `desktop.yml`, and the JS files were parsed. Kotlin was not compiled (no JDK or Gradle in the sandbox); only brace balance was checked.

**Still open, needs a decision or a reviewer:**
- A4: default enabled services differ (Android: YouTube + Instagram; desktop: all three).
- A5: remove the licence check code and strings, or keep it as dormant code.
- A7: product name (`Wolf Tower` vs `Wolf Tower U`) and the hero title.
- A8: whether Instagram should keep the generic Facebook and Meta domains.
- B3: the Chechen (`ce`) value of the DoH key is still the Russian sentence. It needs a native reviewer.
- Device checks: the DoH/UDP behaviour and the WhatsApp `disorder0` default have not been tested on a phone.

### Update (second pass, same branch)

- A4 done: all three services are enabled by default on Android and desktop.
- A5 done: licence code removed (Android `License.kt`, desktop `src/license.js`, `tools/license/`, the public key asset, licence tests, licence CI steps, and the `cryptography` installs). Component licence texts stay.
- A7 done: the product name is "Wolf Tower U" in the app, desktop UI, tray, diagnostics, and docs. The desktop `author` field is unchanged.
- A8 left as is (Instagram keeps its domains, per the owner).
- i18n: 48 dead keys removed, 4 added for the new name. Coverage test passes.
- Verification: desktop suite 68/68 with the real ciadpi (0 FAIL). Kotlin still not compiled.
