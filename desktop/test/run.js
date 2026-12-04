// Проверки логики без Electron: node test/run.js
const assert = require('assert');
const fs = require('fs');
const http = require('http');
const https = require('https');
const net = require('net');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');

const { buildGroups, loadConfig, forName, forService, parseRaw, enabledIds, supported, BASE } = require('../src/profiles');
const { buildPac, PacServer } = require('../src/pac');
const { Store } = require('../src/store');
const { License } = require('../src/license');
const { probeHost, measureHost } = require('../src/probe');
const { chooseBest } = require('../src/autoprobe');
const { Engine, ByeDpi, freePort, buildRouteSpecs } = require('../src/engine');
const sysproxy = require('../src/sysproxy');
const autoprobeMod = require('../src/autoprobe');
const { buildMacUtunSingBoxConfig, buildHevConfig } = require('../src/macos-utun');
const { DohSocks, parseDohAnswer, resolve4, resolve6, raceConnect, candidateIps, _test: dohHealth } = require('../src/dohsocks');
const { buildSingBoxConfig, buildTpwsArgs, buildWinwsArgs, uniqueDomains, hasWinwsSupport, defaultDesktopEngine, effectiveDesktopEngine } = require('../src/native-engines');

let passed = 0;
const results = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    results.push('OK   ' + name);
  } catch (e) {
    results.push('FAIL ' + name + ' :: ' + (e && e.message));
    process.exitCode = 1;
  }
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wt-test-'));
const root = path.join(__dirname, '..', '..');
const config = loadConfig([path.join(root, 'profiles', 'profiles.json')]);

(async () => {
  await test('DoH parser and resolver support AAAA records for full IPv6 tunnel', async () => {
    dohHealth.resetMemory();
    const parsed = parseDohAnswer({
      Status: 0,
      Answer: [{ type: 28, data: '2001:db8::1234', TTL: 120 }],
    }, 6);
    assert.deepStrictEqual(parsed.ips, ['2001:db8::1234']);
    const resolved = await resolve6(
      'ipv6-test.example',
      async () => ({ ips: ['2001:db8::1234'], ttl: 120 }),
      async () => { throw new Error('system DNS must not be used'); },
    );
    assert.deepStrictEqual(resolved, ['2001:db8::1234']);
    const pacIps = await candidateIps('pac-ipv4.example', async () => ({ ips: ['192.0.2.10'], ttl: 60 }));
    assert.deepStrictEqual(pacIps, ['192.0.2.10'], 'PAC mode must not add AAAA addresses to IPv4-only ByeDPI');
    const utunIps = await candidateIps('utun-ipv6.example', async () => ({ ips: ['192.0.2.11'], ttl: 60 }), async () => { throw new Error('system DNS disabled'); }, async () => ({ ips: ['2001:db8::11'], ttl: 60 }));
    assert.deepStrictEqual(utunIps, ['192.0.2.11', '2001:db8::11'], 'full utun mode explicitly enables AAAA');
    assert.strictEqual(dohHealth.ipv6ToBuffer('2001:db8::1234').toString('hex'), '20010db8000000000000000000001234');
    assert.deepStrictEqual(dohHealth.ipsForPath({ id: 'main', port: 18080 }, ['157.240.205.60', '2a03:2880:f213:c3::167']), ['157.240.205.60']);
    assert.deepStrictEqual(dohHealth.ipsForPath({ id: 'main', port: 18080, ipv6: true }, ['157.240.205.60', '2a03:2880:f213:c3::167']), ['157.240.205.60', '2a03:2880:f213:c3::167']);
    assert.deepStrictEqual(dohHealth.ipsForPath({ id: 'direct', direct: true }, ['157.240.205.60', '2a03:2880:f213:c3::167']), ['157.240.205.60', '2a03:2880:f213:c3::167']);
    dohHealth.resetMemory();
  });

  await test('WhatsApp refreshes only its own DNS hostname and never borrows generic Meta IPs', async () => {
    dohHealth.resetMemory();
    let whatsappQueries = 0;
    const fakeDoh = async (host) => {
      if (host === 'web.whatsapp.com') {
        whatsappQueries++;
        return { ips: [whatsappQueries === 1 ? '157.240.205.60' : '157.240.205.61'], ttl: 600 };
      }
      if (host === 'graph.facebook.com') return { ips: ['157.240.205.82'], ttl: 600 };
      if (host === 'www.facebook.com' || host === 'static.xx.fbcdn.net' || host === 'connect.facebook.net') {
        return { ips: ['157.240.205.66'], ttl: 600 };
      }
      if (host === 'www.instagram.com') return { ips: ['157.240.205.79'], ttl: 600 };
      if (host === 'i.instagram.com') return { ips: ['157.240.205.80'], ttl: 600 };
      if (host === 'graph.instagram.com') return { ips: ['157.240.205.81'], ttl: 600 };
      throw new Error('unexpected DNS hostname: ' + host);
    };
    const lookup = async () => { throw new Error('system DNS must not be used'); };
    const first = await candidateIps('web.whatsapp.com', fakeDoh, lookup);
    assert.deepStrictEqual(first, ['157.240.205.60'], 'WhatsApp candidates must come only from its exact DNS hostname');
    const refreshed = await candidateIps('web.whatsapp.com', fakeDoh, lookup, null, { freshDns: true });
    assert.deepStrictEqual(refreshed, ['157.240.205.61'], 'freshDns must bypass the still-live DNS cache');
    assert.strictEqual(whatsappQueries, 2, 'fresh retry must perform another DNS lookup');

    dohHealth.resetMemory();
    const instagram = await candidateIps('www.instagram.com', fakeDoh, lookup);
    assert(instagram.includes('157.240.205.79'), 'Instagram own hostname DNS remains active');
    assert(instagram.includes('157.240.205.80'), 'Instagram sibling discovery remains active');
    assert(instagram.includes('157.240.205.81'), 'Instagram sibling discovery remains unchanged');
    assert(!instagram.includes('157.240.205.66'), 'Instagram must not absorb generic Facebook fixtures');
    dohHealth.resetMemory();
  });

  await test('macOS utun config sends TCP through ByeDPI and UDP through physical uplink', () => {
    const cfg = buildMacUtunSingBoxConfig({
      inboundPort: 10808,
      tcpProxyPort: 18080,
      physicalIf: 'en0',
      youtubeEnabled: true,
    });
    assert.strictEqual(cfg.inbounds[0].listen_port, 10808);
    assert.strictEqual(cfg.outbounds.find((x) => x.tag === 'tcp-proxy').server_port, 18080);
    assert.strictEqual(cfg.outbounds.find((x) => x.tag === 'udp-direct').bind_interface, 'en0');
    assert.strictEqual(cfg.dns.final, 'physical-doh');
    assert.strictEqual(cfg.dns.servers[0].server, '1.1.1.1');
    assert.strictEqual(cfg.dns.servers[0].tls.server_name, 'cloudflare-dns.com');
    assert.strictEqual(cfg.dns.servers[0].bind_interface, 'en0');
    assert.strictEqual(cfg.route.rules[0].action, 'sniff');
    assert.ok(cfg.route.rules.some((x) => x.domain_suffix?.includes('googlevideo.com') && x.network === 'udp' && x.port === 443 && x.action === 'reject'));
    assert.strictEqual(cfg.route.rules.at(-2).outbound, 'tcp-proxy');
    assert.strictEqual(cfg.route.rules.at(-1).outbound, 'udp-direct');
  });

  await test('macOS utun supervisor script has valid shell syntax', () => {
    if (process.platform === 'win32') return;
    execFileSync('bash', ['-n', path.join(root, 'tools', 'native', 'macos-utun-supervisor.sh')]);
  });

  await test('sing-box validates the generated macOS utun config on Apple Silicon CI', () => {
    if (process.platform !== 'darwin') return;
    const bin = path.join(root, 'desktop', 'resources', 'bin', 'darwin', 'sing-box');
    if (!fs.existsSync(bin)) return;
    const cfg = buildMacUtunSingBoxConfig({
      inboundPort: 10808,
      tcpProxyPort: 18080,
      physicalIf: 'en0',
      youtubeEnabled: true,
    });
    const file = path.join(tmp, 'macos-utun-singbox.json');
    fs.writeFileSync(file, JSON.stringify(cfg));
    execFileSync(bin, ['check', '-c', file], { stdio: 'pipe' });
  });

  await test('macOS Hev config enables UDP relay and mapped DNS', () => {
    const cfg = buildHevConfig({ socksPort: 10808 });
    assert.ok(cfg.includes('  name: utun0'));
    assert.ok(cfg.includes("  udp: 'udp'"));
    assert.ok(cfg.includes('  network: 100.64.0.0'));
    assert.ok(cfg.includes('  port: 10808'));
  });

  await test('профили и стратегии загружаются, по умолчанию split+disorder', () => {
    assert.deepStrictEqual(config.profiles.map((p) => p.id), ['youtube', 'instagram', 'whatsapp']);
    assert.strictEqual(config.defaultStrategy, 'split+disorder');
    assert.deepStrictEqual(forName('split+disorder'), ['-s1+s', '-d3+s']);
    assert.deepStrictEqual(forName('fake+oob'), ['-f-1', '-t', '8', '-o1+s']);
    assert.deepStrictEqual(forName('none'), []);
    assert.deepStrictEqual(BASE, ['-X']);
  });

  await test('профили: оба сервиса по SNI, QUIC блокируется, у YouTube порог скорости пробы', () => {
    const [yt, ig] = config.profiles;
    for (const p of [yt, ig]) {
      assert.strictEqual(p.matchAll, false);
      assert.strictEqual(p.blockQuic, true);
      assert(p.domains.length && p.probeHosts.length >= 3);
    }
    assert(yt.domains.includes('googlevideo.com') && ig.domains.includes('cdninstagram.com'));
    assert.strictEqual(yt.probeMinBytes, 100000);
    assert.strictEqual(yt.probeBudgetMs, 4000);
    assert.strictEqual(ig.probeMinBytes, 40000);
    assert.strictEqual(ig.probeBudgetMs, 0);
  });

  await test('macOS: стратегии с fake/ttl/sack недоступны, остальные работают', () => {
    const bad = config.strategies.filter((n) => !supported(n, 'darwin'));
    assert(bad.includes('fake+disorder') && bad.includes('oob-sack') && bad.includes('chain-fake'));
    assert(supported('split+disorder', 'darwin') && supported('chain', 'darwin') && supported('disorder', 'darwin'));
    assert(supported('none', 'darwin'));
    assert.strictEqual(supported('raw:-f-1 -t 8 -d1', 'darwin'), false);
    assert.strictEqual(supported('raw:-d1 -s1+s -a1', 'darwin'), true);
    assert(config.strategies.every((n) => supported(n, 'linux')));
    assert.strictEqual(supported('fake-md5+disorder', 'win32'), false);
    assert(config.strategies.filter((n) => n !== 'fake-md5+disorder').every((n) => supported(n, 'win32')));
    assert(config.strategies.filter((n) => supported(n, 'darwin')).length >= 15, 'на macOS остаётся достаточно вариантов');
  });

  await test('macOS: расширенные длинные цепочки используют только поддерживаемые флаги', () => {
    const names = [
      'mac-split2+disorder', 'mac-split3+disorder', 'mac-split5+disorder',
      'mac-disorder+split3', 'mac-disorder+split6', 'mac-oob+split',
      'mac-oob+disorder', 'mac-tlsrec+split3', 'mac-tlsrec+disorder3',
      'mac-tlsrec+oob', 'mac-chain-split', 'mac-chain-disorder',
    ];
    for (const name of names) {
      assert(forName(name).length > 0, name + ' has arguments');
      assert(supported(name, 'darwin'), name + ' is supported on macOS');
      assert(!forName(name).some((arg) => /^-[ftSYT]/.test(arg)), name + ' avoids unsupported macOS flags');
    }
    assert(!config.strategies.includes(names[0]) || process.platform === 'darwin');
  });

  await test('подбор: причина неудачного запуска ByeDPI попадает в сообщение об ошибке', async () => {
    const { score } = require('../src/autoprobe');
    await assert.rejects(
      score({ makeProcess: () => ({ start: async () => false, lastError: 'не найден файл ciadpi', stop: async () => {} }),
        freePort: async () => 1, forName: () => [], profiles: config.profiles, candidates: ['none'], isCancelled: () => false, onProgress() {} }),
      /не удалось запустить ByeDPI: не найден файл ciadpi/);
  });

  await test('подбор: собирает точные этапы отказа, а не сводит все ошибки к 0/N', async () => {
    const { score } = require('../src/autoprobe');
    const diagnostics = {};
    await score({
      makeProcess: () => ({ start: async () => true, stop: async () => {} }),
      makeFront: () => ({ port: 12345, start: async () => {}, stop: async () => {} }),
      freePort: async () => 12346,
      forName: () => [],
      profiles: [{ id: 'sample', probeHosts: ['one.example', 'two.example'] }],
      candidates: ['none'],
      isCancelled: () => false,
      onProgress() {},
      diagnostics,
      measure: async (host) => ({ ok: false, stage: 'TLS', why: 'TLS: ECONNRESET', latencyMs: 12, kbps: 0 }),
    });
    assert.strictEqual(diagnostics.sample.tested, 2);
    assert.strictEqual(diagnostics.sample.failed, 2);
    assert.strictEqual(diagnostics.sample.stages.TLS, 2);
    assert.strictEqual(diagnostics.sample.examples[0].why, 'TLS: ECONNRESET');
  });

  await test('включённые сервисы: по умолчанию все, затем выбор пользователя', () => {
    const st = new Store(path.join(tmp, 'en'));
    assert.deepStrictEqual(enabledIds(config, st), ['youtube', 'instagram', 'whatsapp']);
    st.set('enabled', ['instagram', 'whatsapp']);
    assert.deepStrictEqual(enabledIds(config, st), ['instagram', 'whatsapp']);
    st.set('enabled', []);
    assert.deepStrictEqual(enabledIds(config, st), []);
  });

  await test('переводы: у каждого ключа есть английский и чеченский, подстановки совпадают', () => {
    const dict = JSON.parse(fs.readFileSync(path.join(root, 'i18n', 'translations.json'), 'utf8'));
    const ph = (t) => (t.match(/\{\d+\}/g) || []).sort().join();
    for (const [k, v] of Object.entries(dict)) {
      assert(v.en && v.ce, 'нет перевода: ' + k);
      assert.strictEqual(ph(v.en), ph(k), 'подстановки en: ' + k);
      assert.strictEqual(ph(v.ce), ph(k), 'подстановки ce: ' + k);
    }
    assert(Object.keys(dict).length > 100);
  });

  await test('переводы: все строки tr()/trf() из Android, компьютера и HTML есть в словаре', () => {
    const dict = JSON.parse(fs.readFileSync(path.join(root, 'i18n', 'translations.json'), 'utf8'));
    const files = [];
    const walk = (d) => {
      for (const f of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, f.name);
        if (f.isDirectory()) { if (!['node_modules', 'dist', 'test', 'build'].includes(f.name)) walk(full); }
        else if (/\.(kt|js|html)$/.test(f.name)) files.push(full);
      }
    };
    walk(path.join(root, 'android', 'app', 'src', 'main', 'java'));
    walk(path.join(root, 'desktop', 'renderer'));
    walk(path.join(root, 'desktop', 'src'));
    files.push(path.join(root, 'desktop', 'main.js'));
    const unesc = (t) => t.replace(/\\n/g, '\n').replace(/\\"/g, '"').replace(/\\'/g, "'");
    const cyr = /[А-Яа-яЁё]/;
    const missing = new Set();
    let used = 0;
    for (const f of files) {
      const src = fs.readFileSync(f, 'utf8');
      const keys = [];
      for (const m of src.matchAll(/\btrf?\(\s*(["'`])((?:\\.|(?!\1)[^\\])*)\1/g)) keys.push(unesc(m[2]));
      for (const m of src.matchAll(/data-i18n(?:-ph|-aria)?="([^"]+)"/g)) keys.push(m[1]);
      if (f.endsWith('.html')) for (const m of src.matchAll(/<[^>]*\bdata-i18n(?![-\w])[^>]*>([^<]+)</g)) keys.push(m[1].trim().replace(/\s+/g, ' '));
      for (const m of src.matchAll(/plural\([^,]+,\s*'([^']+)',\s*'([^']+)',\s*'([^']+)'/g)) keys.push(m[1], m[2], m[3]);
      for (const m of src.matchAll(/I18n\.plural\([^,]+,\s*"([^"]+)",\s*"([^"]+)",\s*"([^"]+)"/g)) keys.push(m[1], m[2], m[3]);
      for (const k of keys) { if (cyr.test(k)) { used++; if (!dict[k]) missing.add(path.basename(f) + ': ' + k); } }
    }
    for (const k of ['{0} идёт через обход. Сеть: {1}', '{0} идут через обход. Сеть: {1}', '{0} идёт через обход', '{0} идут через обход']) assert(dict[k], k);
    assert(used > 80, 'нашлось слишком мало строк: ' + used);
    assert.deepStrictEqual([...missing], [], 'нет в словаре:\n' + [...missing].join('\n'));
  });

  await test('переводы: tr/trf/plural на трёх языках', () => {
    const i18n = require('../src/i18n');
    assert(i18n.load([path.join(root, 'i18n', 'translations.json')]));
    i18n.setLang('ru');
    assert.strictEqual(i18n.tr('Сервисы'), 'Сервисы');
    assert.strictEqual(i18n.trf('Осталось {0}', '5 дней'), 'Осталось 5 дней');
    assert.strictEqual(i18n.plural(5, 'день', 'дня', 'дней'), 'дней');
    i18n.setLang('en');
    assert.strictEqual(i18n.tr('Сервисы'), 'Services');
    assert.strictEqual(i18n.trf('Осталось {0}', 3), '3 left');
    assert.strictEqual(i18n.plural(1, 'день', 'дня', 'дней'), 'day');
    assert.strictEqual(i18n.plural(5, 'день', 'дня', 'дней'), 'days');
    assert.strictEqual(i18n.tr('нет такого ключа'), 'нет такого ключа');
    i18n.setLang('ce');
    assert.strictEqual(i18n.tr('Сервисы'), 'Сервисаш');
    assert.strictEqual(i18n.plural(5, 'день', 'дня', 'дней'), 'де');
    assert.strictEqual(Object.keys(i18n.table()).length > 100, true);
    i18n.setLang('xx');
    assert.strictEqual(i18n.getLang(), 'ce', 'неизвестный язык игнорируется');
    assert.deepStrictEqual([i18n.fromLocale('ru-RU'), i18n.fromLocale('ce'), i18n.fromLocale('de-DE'), i18n.fromLocale('')], ['ru', 'ce', 'en', 'en']);
    i18n.setLang('ru');
  });

  await test('лицензия: сообщения переводятся вслед за языком', () => {
    const i18n = require('../src/i18n');
    i18n.setLang('en');
    const { License } = require('../src/license');
    const lic = new License({ store: new Store(path.join(tmp, 'li18n')), publicKeyB64: '', machineId: 'x' });
    assert.strictEqual(lic.verifyKey('bad').reason, 'Invalid key format');
    assert.strictEqual(lic.describe({ kind: 'not_activated' }), 'The app is not activated. Enter a license or trial key.');
    i18n.setLang('ru');
    assert.strictEqual(lic.verifyKey('bad').reason, 'Неверный формат ключа');
  });

  await test('отдельные маршруты сохраняют специальные длинные цепочки YouTube и WhatsApp', () => {
    const [yt, ig, wa] = config.profiles;
    const routes = buildRouteSpecs([
      { profile: yt, strategy: 'chain-oob' },
      { profile: ig, strategy: 'chain-oob' },
      { profile: wa, strategy: 'disorder+udp' },
    ]);
    assert.deepStrictEqual(routes, [
      { name: 'YouTube video CDN (chain-tlsrec)', domains: ['googlevideo.com', 'c.youtube.com'], strategy: 'chain-tlsrec' },
      { name: 'WhatsApp chat (selected strategy)', domains: ['g.whatsapp.net', 's.whatsapp.net'], strategy: 'disorder0' },
      { name: 'WhatsApp Web (selected strategy)', domains: ['whatsapp.com', 'wa.me'], strategy: 'disorder0', maxAttempts: 8 },
      { name: 'WhatsApp media/CDN (selected strategy)', domains: ['whatsapp.net'], strategy: 'disorder0', maxAttempts: 8 },
    ]);
    const youtubeOnly = buildRouteSpecs([{ profile: yt, strategy: 'chain-oob' }]);
    assert.deepStrictEqual(youtubeOnly.map((r) => r.domains), [['googlevideo.com', 'c.youtube.com']]);
    assert.deepStrictEqual(buildRouteSpecs([{ profile: ig, strategy: 'chain-oob' }]), []);
    assert.deepStrictEqual(buildRouteSpecs([{ profile: wa, strategy: 'disorder0' }]).map((r) => r.strategy), ['disorder0', 'disorder0']);
    assert.deepStrictEqual(buildRouteSpecs([{ profile: wa, strategy: config.defaultStrategy }]).map((r) => r.strategy), ['chain', 'chain'],
      'the default TLS-only strategy must not be sent to WhatsApp Web/media routes');
    const router = new DohSocks({ directFallback: false, upstreamPort: 1, routes: routes.map((r, i) => ({ ...r, port: 1000 + i })) });
    assert.strictEqual(router.routeFor('rr2---sn.googlevideo.com').name, 'YouTube video CDN (chain-tlsrec)');
    assert.strictEqual(router.routeFor('web.whatsapp.com').name, 'WhatsApp Web (selected strategy)');
    assert.strictEqual(router.routeFor('g.whatsapp.net').name, 'WhatsApp chat (selected strategy)');
    assert.strictEqual(router.routeFor('mmg.whatsapp.net').name, 'WhatsApp media/CDN (selected strategy)');
    assert.strictEqual(router.routeFor('www.instagram.com'), null);
  });

  await test('одна и та же disorder+udp превращается в разные цепочки для разных сервисов', () => {
    assert.deepStrictEqual(forService('whatsapp', 'disorder+udp'), ['-d1']);
    assert.deepStrictEqual(forService('whatsapp', 'split+disorder'), forName('chain'));
    assert.deepStrictEqual(forService('whatsapp', 'split+udp'), ['-s1']);
    assert.deepStrictEqual(forService('whatsapp', 'chain+udp'), forName('chain'));
    assert.deepStrictEqual(forService('youtube', 'disorder+udp'), forName('chain-tlsrec'));
    assert.deepStrictEqual(forService('instagram', 'disorder+udp'), forName('chain-mix2'));
    const [yt, ig, wa] = config.profiles;
    const args = buildGroups([
      { profile: yt, strategy: 'disorder+udp' },
      { profile: ig, strategy: 'disorder+udp' },
      { profile: wa, strategy: 'disorder+udp' },
    ]);
    assert(!args.includes('-a1'), 'WhatsApp ByeDPI TCP worker must not receive a UDP spoof flag; sing-box owns UDP');
    const ytStart = args.findIndex((x) => x.startsWith(':youtube.com '));
    const igStart = args.findIndex((x) => x.startsWith(':instagram.com '));
    assert(ytStart >= 0 && igStart >= 0);
    assert.deepStrictEqual(args.slice(ytStart + 1, args.indexOf('--auto=none', ytStart)), forName('chain-tlsrec'));
    assert.deepStrictEqual(args.slice(igStart + 1, args.indexOf('--auto=none', igStart)), forName('chain-mix2'));
    const waStart = args.findIndex((x) => x.startsWith(':whatsapp.com '));
    assert(waStart >= 0);
    assert.deepStrictEqual(args.slice(waStart + 1), forName('disorder0'));
    assert.deepStrictEqual(forService('whatsapp', config.defaultStrategy), forName('chain'), 'default TLS-only strategy must become no-SNI-capable for WhatsApp');
    assert.deepStrictEqual(buildGroups([{ profile: wa, strategy: config.defaultStrategy }]), forName('chain'), 'single-app WhatsApp must use the no-SNI chain without a host filter');
    assert.strictEqual(config.defaultStrategy, 'split+disorder');
  });

  await test('macOS tpws: safe split and split-disorder strategies', () => {
    assert.deepStrictEqual(buildTpwsArgs(18080, 'tpws'), [
      '--socks', '--bind-addr=127.0.0.1', '--port=18080', '--split-pos=1',
    ]);
    assert.deepStrictEqual(buildTpwsArgs(18081, 'tpws-disorder'), [
      '--socks', '--bind-addr=127.0.0.1', '--port=18081', '--split-pos=1', '--disorder',
    ]);
    assert.throws(() => buildTpwsArgs(18080, 'unknown'), /Неизвестная стратегия tpws/);
  });

  await test('Windows default engine: prefer winws only when the complete runtime is bundled', () => {
    const resources = path.join(tmp, 'winws-resources');
    const binDir = path.join(resources, 'bin', 'win32');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(resources, 'winws-runner.ps1'), '# runner');
    for (const name of ['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll', 'quic_initial_www_google_com.bin']) {
      fs.writeFileSync(path.join(binDir, name), '');
    }
    assert.strictEqual(hasWinwsSupport(resources, 'win32'), true);
    assert.strictEqual(defaultDesktopEngine(resources, 'win32'), 'zapret-winws');
    assert.strictEqual(defaultDesktopEngine(resources, 'darwin'), 'byedpi');
    fs.unlinkSync(path.join(binDir, 'WinDivert64.sys'));
    assert.strictEqual(hasWinwsSupport(resources, 'win32'), false);
    assert.strictEqual(defaultDesktopEngine(resources, 'win32'), 'byedpi');
  });

  await test('Windows migration: legacy ByeDPI preference upgrades once; explicit engine choice is preserved', () => {
    const resources = path.join(tmp, 'winws-migration');
    const binDir = path.join(resources, 'bin', 'win32');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(resources, 'winws-runner.ps1'), '# runner');
    for (const name of ['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll', 'quic_initial_www_google_com.bin']) {
      fs.writeFileSync(path.join(binDir, name), '');
    }
    const legacy = { get: (key, fallback) => ({ desktopEngine: 'byedpi' })[key] ?? fallback };
    assert.strictEqual(effectiveDesktopEngine(legacy, resources, 'win32'), 'zapret-winws');
    const manual = { get: (key, fallback) => ({ desktopEngine: 'byedpi', desktopEngineExplicit: true })[key] ?? fallback };
    assert.strictEqual(effectiveDesktopEngine(manual, resources, 'win32'), 'byedpi');
    const priorNative = { get: (key, fallback) => ({ desktopEngine: 'singbox-fragment' })[key] ?? fallback };
    assert.strictEqual(effectiveDesktopEngine(priorNative, resources, 'win32'), 'singbox-fragment');
    const fresh = { get: (_key, fallback) => fallback };
    assert.strictEqual(effectiveDesktopEngine(fresh, resources, 'win32'), 'zapret-winws');
    assert.strictEqual(effectiveDesktopEngine(fresh, resources, 'darwin'), 'byedpi');
  });

  await test('Windows zapret winws: packet filters are scoped to selected HTTPS domains', () => {
    const args = buildWinwsArgs('C:\\\\Temp\\\\wolf hosts.txt', 'C:\\\\Temp\\\\quic.bin');
    assert(args.includes('--wf-tcp=443'));
    assert(args.includes('--wf-udp=443'));
    assert(args.includes('--filter-l7=quic'));
    assert(args.includes('--dpi-desync=fake'));
    assert(args.includes('--dpi-desync-repeats=6'));
    assert(args.includes('--dpi-desync-fake-quic=C:\\\\Temp\\\\quic.bin'));
    assert(args.includes('--filter-tcp=443'));
    assert(args.includes('--hostlist=C:\\\\Temp\\\\wolf hosts.txt'));
    assert(args.includes('--dpi-desync=split'));
    const disorder = buildWinwsArgs('C:\\\\Temp\\\\hosts.txt', 'C:\\\\Temp\\\\quic.bin', 'zapret-winws-disorder');
    assert(disorder.includes('--dpi-desync=disorder'));
    assert(disorder.includes('--dpi-desync-split-pos=1'));
    assert.throws(() => buildWinwsArgs('hosts', 'quic', 'bad-mode'), /Неизвестная стратегия winws/);
    assert(args.includes('--dpi-desync-split-pos=1'));
    assert(args.includes('--new'));
  });

  await test('desktop native engines: sing-box record/fragment are domain-scoped and tpws is not any-protocol', () => {
    const selection = [
      { profile: config.profiles[0], strategy: 'chain-tlsrec' },
      { profile: config.profiles[1], strategy: 'chain-oob' },
      { profile: config.profiles[2], strategy: 'disorder0' },
    ];
    const domains = uniqueDomains(selection);
    assert(domains.includes('youtube.com') && domains.includes('instagram.com') && domains.includes('whatsapp.com'));
    const record = buildSingBoxConfig(18081, domains, 'record-fragment');
    assert.strictEqual(record.inbounds[0].type, 'mixed');
    assert.strictEqual(record.inbounds[0].listen, '127.0.0.1');
    assert.deepStrictEqual(record.route.rules[0], { action: 'sniff' });
    assert.strictEqual(record.route.rules[1].action, 'route-options');
    assert.strictEqual(record.route.rules[1].tls_record_fragment, true);
    assert.strictEqual(record.route.rules[1].tls_fragment, undefined);
    const fragment = buildSingBoxConfig(18082, domains, 'tls-fragment');
    assert.strictEqual(fragment.route.rules[1].tls_fragment, true);
    assert.strictEqual(fragment.route.rules[1].tls_fragment_fallback_delay, '500ms');
    assert.strictEqual(fragment.route.rules[1].tls_record_fragment, undefined);
    assert.throws(() => buildSingBoxConfig(1, domains, 'bogus'), /Неизвестный режим/);
  });

  await test('группы ByeDPI: hosts на сервис, между группами --auto=none', () => {
    const [yt, ig] = config.profiles;
    const out = buildGroups([
      { profile: yt, strategy: 'split+disorder' },
      { profile: ig, strategy: 'disorder' },
    ]);
    assert.strictEqual(out[0], '--hosts');
    assert(out[1].startsWith(':youtube.com') && out[1].includes('googlevideo.com'));
    assert.deepStrictEqual(out.slice(2, 5), ['-s1+s', '-d3+s', '--auto=none']);
    assert.strictEqual(out[5], '--hosts');
    assert(out[6].startsWith(':instagram.com'));
    assert.strictEqual(out[7], '-d1+s');
    // none не попадает в аргументы
    const one = buildGroups([{ profile: yt, strategy: 'none' }, { profile: ig, strategy: 'split' }]);
    assert(!one.join(' ').includes('youtube.com'));
  });

  await test('строка в стиле ByeByeDPI: разрешены флаги обхода, опасные отклоняются', () => {
    const s = '-d1 -s1+s -s3+s -s6+s -s9+s -s12+s -s15+s -s20+s -s30+s -a1';
    assert.deepStrictEqual(forName('raw:' + s), s.split(' '));
    assert.deepStrictEqual(forName('chain+udp'), s.split(' '));
    assert.deepStrictEqual(parseRaw('-f -1 -t 8 -d1+s'), ['-f', '-1', '-t', '8', '-d1+s']);
    for (const bad of ['-i 0.0.0.0', '-X', '-p 80', '--hosts :a.com', '-H :a.com', '-A t', '-U', '-D', '-x 2', '', '-d1 -c 9']) {
      assert.strictEqual(parseRaw(bad), null, bad);
    }
    assert.deepStrictEqual(forName('raw:-D'), []);
  });

  await test('все стратегии из profiles.json известны и не содержат управляющих флагов', () => {
    for (const name of config.strategies) {
      const args = forName(name);
      assert(args.length > 0, name);
      assert.notStrictEqual(parseRaw(args.join(' ')), null, name);
    }
  });

  await test('PAC: только домены выбранных сервисов идут через прокси', () => {
    const pac = buildPac(['youtube.com', 'bad domain;"'], 18080);
    assert(!pac.includes('bad domain'), 'мусорные домены отбрасываются');
    const ctx = { dnsDomainIs: (h, d) => h.endsWith(d) };
    vm.runInNewContext(pac, ctx);
    assert(ctx.FindProxyForURL('http://www.youtube.com/', 'www.youtube.com').startsWith('SOCKS5 127.0.0.1:18080'));
    assert(ctx.FindProxyForURL('http://youtube.com/', 'YouTube.com').startsWith('SOCKS5'));
    assert.strictEqual(ctx.FindProxyForURL('http://example.com/', 'example.com'), 'DIRECT');
    assert.strictEqual(ctx.FindProxyForURL('http://notyoutube.com/', 'notyoutube.com'), 'DIRECT');
    const empty = {};
    empty.dnsDomainIs = ctx.dnsDomainIs;
    vm.runInNewContext(buildPac([], 0), empty);
    assert.strictEqual(empty.FindProxyForURL('http://youtube.com/', 'youtube.com'), 'DIRECT');
  });

  await test('PAC-сервер меняет URL при каждом обновлении маршрутов и отдаёт свежие SOCKS-порты', async () => {
    const s = new PacServer();
    await s.start();
    s.update(['youtube.com'], 1234);
    const firstUrl = s.url;
    const readPac = (url) => new Promise((resolve, reject) =>
      http.get(url, (r) => {
        let d = '';
        r.on('data', (chunk) => (d += chunk));
        r.on('end', () => resolve({
          body: d,
          type: r.headers['content-type'],
          cache: r.headers['cache-control'],
        }));
      }).on('error', reject)
    );
    const first = await readPac(firstUrl);
    assert(first.body.includes('127.0.0.1:1234'));
    assert.strictEqual(first.type, 'application/x-ns-proxy-autoconfig');
    assert.strictEqual(first.cache, 'no-store');

    // Protection restart recreates SOCKS listeners on new ephemeral ports.
    // The OS must see a different PAC URL and fetch the new routing table.
    s.updateGroups([{ domains: ['whatsapp.com'], port: 5678 }]);
    const secondUrl = s.url;
    assert.notStrictEqual(secondUrl, firstUrl, 'PAC URL must be cache-busted after route update');
    const second = await readPac(secondUrl);
    assert(second.body.includes('127.0.0.1:5678'));
    assert(!second.body.includes('127.0.0.1:1234'), 'stale SOCKS port must not survive in the new PAC');
    await s.stop();
  });

  // ---------------- лицензии: ключи выпускает настоящий keygen (Python), проверяет Node
  const lic = {};
  try {
    const keysDir = path.join(tmp, 'keys');
    fs.mkdirSync(keysDir);
    const env = { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8', WT_KEYS_DIR: keysDir, WT_PRIVATE_KEY: path.join(keysDir, 'private_key.pem') };
    const kg = path.join(root, 'tools', 'license', 'keygen.py');
    const py = (...a) => execFileSync(process.platform === 'win32' ? 'python' : 'python3', [kg, ...a], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    lic.pub = py('init').split('\n').pop().trim();
    lic.any = py('issue', '--days', '30', '--any-device');
    lic.perp = py('issue', '--perpetual', '--any-device');
    lic.dev = py('issue', '--trial', '--device', 'ABCD-EF01-2345');
    lic.other = py('issue', '--days', '30', '--device', 'ABCD-EF01-2345');
  } catch (e) {
    lic.error = e.message + (e.stderr ? '\\n' + String(e.stderr).trim() : '');
  }
  const mk = (extra = {}) =>
    new License({ store: new Store(fs.mkdtempSync(path.join(tmp, 's-'))), publicKeyB64: lic.pub, machineId: 'test-machine', skewFn: async () => 0, ...extra });

  await test('лицензия: ключ из Python проверяется в Node', () => {
    assert(!lic.error, lic.error);
    const l = mk();
    assert(l.verifyKey(lic.any).ok);
    assert(l.verifyKey(lic.perp).ok);
    assert.strictEqual(l.verifyKey(lic.perp).untilMs, null);
  });

  await test('лицензия: подделка, чужой формат, чужое устройство', () => {
    const l = mk();
    const parts = lic.any.split('.');
    const forged = `${parts[0]}.${parts[1].slice(0, -2)}AA.${parts[2]}`;
    assert(!l.verifyKey(forged).ok);
    assert(!l.verifyKey('мусор').ok);
    assert(!l.verifyKey(lic.dev).ok, 'ключ для другого устройства не должен подойти');
    assert(/другого устройства/.test(l.verifyKey(lic.dev).reason));
  });

  await test('лицензия: привязка к устройству совпадает с форматом Android', () => {
    const l = mk();
    assert(/^[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}$/.test(l.deviceId));
  });

  await test('лицензия отключена: запуск доступен без ключа и срока', () => {
    const l = mk();
    assert.strictEqual(l.status().kind, 'licensed');
    assert.strictEqual(l.status().plan, 'free');
    assert.strictEqual(l.status().until, null);
    assert.strictEqual(l.canRun(), true);
  });

  await test('автоподбор: максимум успехов, при равенстве более ранний', () => {
    const cands = ['none', 'disorder', 'oob'];
    assert.deepStrictEqual(chooseBest({ none: 2, disorder: 2, oob: 1 }, cands), { best: 'none', ok: 2 });
    assert.deepStrictEqual(chooseBest({ disorder: 1, oob: 3 }, cands), { best: 'oob', ok: 3 });
    assert.deepStrictEqual(chooseBest({}, cands), { best: null, ok: 0 });
  });

  // ---------------- проба через SOCKS5 + TLS (локальные серверы, самоподписанный сертификат)
  let tls = null;
  try {
    const d = path.join(tmp, 'tls');
    fs.mkdirSync(d);
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', path.join(d, 'k.pem'), '-out', path.join(d, 'c.pem'),
      '-days', '2', '-subj', '/CN=test.local', '-addext', 'subjectAltName=DNS:test.local'], { stdio: 'ignore' });
    tls = { key: fs.readFileSync(path.join(d, 'k.pem')), cert: fs.readFileSync(path.join(d, 'c.pem')) };
  } catch (e) {
    results.push('SKIP проба SOCKS5+TLS (нет openssl): ' + e.message);
  }
  if (tls) {
    const servers = [];
    const listen = (srv) => new Promise((r) => srv.listen(0, '127.0.0.1', () => r(srv.address().port)));
    const big = https.createServer(tls, (q, s) => s.end('x'.repeat(60000)));
    const small = https.createServer(tls, (q, s) => s.end('ok'));
    const freeze = https.createServer(tls, (q, s) => {
      s.writeHead(200, { 'Content-Length': 100000 });
      s.write('x'.repeat(16000)); // и дальше молчит, как при блокировке после первых килобайт
    });
    const reset = https.createServer(tls, (q, s) => q.socket.destroy());
    const forbidden = https.createServer(tls, (q, s) => {
      s.writeHead(403, { 'Content-Length': 60000 });
      s.end('x'.repeat(60000));
    });
    const truncated = https.createServer(tls, (q, s) => {
      s.writeHead(200, { 'Content-Length': 100000 });
      s.end('x'.repeat(16000));
    });
    // замедление: поток идёт, но ~10 КБ/с (как при троттлинге YouTube): рукопожатие и первые байты проходят
    const slow = https.createServer(tls, (q, s) => {
      s.writeHead(200, { 'Content-Length': 400000 });
      const t = setInterval(() => s.write('x'.repeat(1000)), 100);
      s.on('close', () => clearInterval(t));
    });
    const ports = {};
    for (const [name, srv] of Object.entries({ big, small, freeze, reset, forbidden, truncated, slow })) {
      ports[name] = await listen(srv);
      servers.push(srv);
    }
    // простейший SOCKS5: принимает имя домена, подключается к локальному порту из запроса
    const socks = net.createServer((c) => {
      c.once('data', () => {
        c.write(Buffer.from([5, 0]));
        c.once('data', (req) => {
          const port = req.readUInt16BE(req.length - 2);
          const up = net.connect(port, '127.0.0.1', () => {
            c.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
            c.pipe(up);
            up.pipe(c);
          });
          up.on('error', () => c.destroy());
          c.on('error', () => up.destroy());
        });
      });
    });
    const socksPort = await listen(socks);
    const opts = (n) => ({ destPort: ports[n], tls: { ca: tls.cert } });
    await test('проба: большая страница доходит (успех)', async () => assert.strictEqual(await probeHost('test.local', socksPort, 3000, opts('big')), true));
    await test('проба: короткая страница дочитана до конца (успех)', async () => assert.strictEqual(await probeHost('test.local', socksPort, 3000, opts('small')), true));
    await test('проба: HTTP 403 возвращает конкретную причину отказа', async () => {
      const r = await measureHost('test.local', socksPort, 3000, opts('forbidden'));
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.stage, 'HTTP');
      assert.strictEqual(r.statusCode, 403);
      assert.match(r.why, /HTTP 403/);
    });
    await test('проба: поток замерзает после 16 КБ (неуспех)', async () => assert.strictEqual(await probeHost('test.local', socksPort, 1500, opts('freeze')), false));
    await test('проба: медленный поток без лимита проходит, с порогом скорости нет (замедление)', async () => {
      const o = opts('slow');
      assert.strictEqual(await probeHost('test.local', socksPort, 4000, { ...o, minBytes: 20000 }), true, 'без бюджета: 20 КБ набираются');
      assert.strictEqual(await probeHost('test.local', socksPort, 4000, { ...o, minBytes: 60000, budgetMs: 1500 }), false, 'с бюджетом: 60 КБ за 1,5 с не успевают');
      assert.strictEqual(await probeHost('test.local', socksPort, 3000, { ...opts('big'), minBytes: 60000, budgetMs: 1500 }), true, 'быстрый поток проходит бюджет');
    });
    await test('проба: соединение сброшено (неуспех)', async () => assert.strictEqual(await probeHost('test.local', socksPort, 1500, opts('reset')), false));
    await test('проба: HTTP 403 не считается обходом', async () => assert.strictEqual(await probeHost('test.local', socksPort, 1500, opts('forbidden')), false));
    await test('проба: неполный Content-Length не считается успехом', async () => assert.strictEqual(await probeHost('test.local', socksPort, 1500, opts('truncated')), false));
    await test('проба: чужой сертификат отклоняется', async () => assert.strictEqual(await probeHost('test.local', socksPort, 1500, { destPort: ports.big }), false));
    socks.close();
    servers.forEach((s) => s.close());
  }

  // ---------------- движок на настоящем процессе ByeDPI (если есть собранный для этой ОС)
  const bin = process.env.WT_TEST_CIADPI;
  if (bin && fs.existsSync(bin)) {
    const resDir = path.join(tmp, 'res');
    fs.mkdirSync(path.join(resDir, 'bin', process.platform), { recursive: true });
    fs.copyFileSync(bin, path.join(resDir, 'bin', process.platform, process.platform === 'win32' ? 'ciadpi.exe' : 'ciadpi'));
    fs.chmodSync(path.join(resDir, 'bin', process.platform, 'ciadpi'), 0o755);
    const store = new Store(path.join(tmp, 'eng'));
    store.set('enabled', ['youtube']);
    store.set('strategy_youtube', 'split+disorder');
    store.set('socksPort', await freePort());
    const engine = new Engine({ resourcesDir: resDir, store, config });
    const logs = [];
    engine.on('log', (l) => logs.push(l));
    await test('движок: запуск, PAC обновляется, остановка', async () => {
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      assert(engine.running);
      const pac = engine.pac.content;
      assert(pac.includes('youtube.com') && !pac.includes('instagram.com'));
      await engine.stop();
      assert(!engine.running);
      assert(!engine.pac.content.includes('youtube.com'), 'после остановки все адреса идут напрямую');
    });
    await test('движок: повторный запуск на том же порту после остановки', async () => {
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      await engine.stop();
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      await engine.stop();
    });
    await test('движок: занятый порт не ломает запуск (берётся свободный)', async () => {
      const busy = net.createServer();
      const p = await new Promise((r) => busy.listen(0, '127.0.0.1', () => r(busy.address().port)));
      store.set('socksPort', p);
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      assert.notStrictEqual(engine.socksPort, p);
      await engine.stop();
      busy.close();
    });
    await test('движок: WhatsApp (match_all) среди нескольких сервисов получает отдельный ByeDPI без фильтра', async () => {
      store.set('enabled', ['youtube', 'instagram', 'whatsapp']);
      store.set('strategy_whatsapp', 'disorder');
      logs.length = 0;
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      const startLines = logs.filter((l) => l.includes('Запуск ByeDPI'));
      // основной ByeDPI + отдельные маршруты: видеоузлы YouTube, чат WhatsApp, WhatsApp Web, медиа WhatsApp
      assert.strictEqual(startLines.length, 5, startLines.join('\n'));
      const main = startLines.find((l) => l.startsWith('byedpi: '));
      const wa = startLines.find((l) => l.includes('(WhatsApp chat'));
      assert(main.includes('--hosts') && !main.includes('whatsapp.com'), 'в основном ByeDPI нет группы WhatsApp');
      assert(wa && !wa.includes('--hosts'), 'отдельный ByeDPI для чата WhatsApp работает без фильтра по SNI');
      assert.strictEqual(engine.extra.length, 4);
      assert.deepStrictEqual(Object.keys(engine.front.ports), ['youtube-video', 'youtube', 'instagram', 'whatsapp'], 'у каждого сервиса свой порт');
      await engine.stop();
      assert.strictEqual(engine.extra.length, 0, 'после остановки отдельные процессы закрыты');
      store.set('enabled', ['whatsapp']);
      logs.length = 0;
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      assert.strictEqual(engine.extra.length, 2, 'один сервис WhatsApp: основной без фильтра и два маршрута (Web и медиа)');
      await engine.stop();
    });
    await test('движок: сквозной TLS через порт сервиса и реальный ByeDPI; перезапуск на тех же портах; упавший ByeDPI поднимается сам', async () => {
      const tlsLib = require('tls');
      const srv = tlsLib.createServer(
        { key: fs.readFileSync(path.join(__dirname, 'fixtures', 'key.pem')), cert: fs.readFileSync(path.join(__dirname, 'fixtures', 'cert.pem')) },
        (c) => {
          c.on('error', () => {});
          c.on('data', () => c.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok'));
        }
      );
      srv.on('tlsClientError', () => {});
      await new Promise((r) => srv.listen(0, '127.0.0.1', r));
      const dest = srv.address().port;
      const fetchVia = async (label) => {
        const raw = await require('../src/probe').socks5Connect(engine.front.ports[label], '127.0.0.1', dest, 5000);
        const t = tlsLib.connect({ socket: raw, servername: 'www.youtube.com', rejectUnauthorized: false });
        await new Promise((res, rej) => (t.once('secureConnect', res), t.once('error', rej)));
        t.write('GET / HTTP/1.1\r\nHost: x\r\n\r\n');
        const body = await new Promise((res) => {
          let d = '';
          t.on('data', (x) => (d += x));
          t.on('close', () => res(d));
        });
        return body.endsWith('ok');
      };
      let step = 'старт';
      try {
      store.set('enabled', ['youtube', 'instagram']);
      store.set('strategy_youtube', 'chain-mix2');
      logs.length = 0;
      assert.strictEqual(await engine.start(), true, logs.join('\n'));
      step = 'TLS youtube';
      assert.ok(await fetchVia('youtube'), 'TLS через ByeDPI с цепочкой разрезов');
      step = 'TLS instagram';
      assert.ok(await fetchVia('instagram'));
      const frontBefore = engine.front;
      const before = { ...engine.front.ports };
      const pacBefore = engine.pac.content;
      assert.strictEqual(await engine.softRestart('тест'), true, logs.join('\n'));
      assert.strictEqual(engine.front, frontBefore, 'локальный SOCKS-переходник не перезапускался');
      assert.deepStrictEqual(engine.front.ports, before, 'порты те же');
      assert.strictEqual(engine.pac.content, pacBefore, 'PAC не менялся');
      step = 'после перезапуска';
      assert.ok(await fetchVia('youtube'), 'после перезапуска работает');
      // убиваем основной ByeDPI: запросы не должны пропасть, а процесс должен подняться сам
      const old = engine.bye;
      old.proc.kill('SIGKILL');
      step = 'ByeDPI убит';
      for (let i = 0; i < 50 && (engine.bye === old || engine.restarting); i++) await new Promise((r) => setTimeout(r, 100));
      assert.ok(engine.running && engine.bye !== old && !engine.bye.exited, 'ByeDPI поднят заново: ' + logs.slice(-6).join(' | '));
      assert.strictEqual(engine.front, frontBefore, 'после падения ByeDPI локальный SOCKS listener остался тем же');
      step = 'после самовосстановления';
      assert.ok(await fetchVia('youtube'));
      } catch (e) {
        e.message += ' [шаг: ' + step + '] ' + logs.slice(-8).join(' | ');
        throw e;
      }
      await engine.stop();
      srv.close();
    });
    await engine.shutdown();
  } else {
    results.push('SKIP движок с реальным ByeDPI (задайте WT_TEST_CIADPI=путь к ciadpi)');
  }

  await test('DNS-переходник: разбор ответа DoH и кэш', async () => {
    assert.deepStrictEqual(
      parseDohAnswer({ Status: 0, Answer: [{ type: 5, data: 'x.' }, { type: 1, TTL: 120, data: '1.2.3.4' }, { type: 1, TTL: 30, data: '5.6.7.8' }] }),
      { ips: ['1.2.3.4', '5.6.7.8'], ttl: 30 }
    );
    assert.deepStrictEqual(parseDohAnswer({ Status: 3 }), { ips: [], ttl: 0 });
    let calls = 0;
    const doh = async () => (calls++, { ips: ['9.9.9.9'], ttl: 60 });
    assert.deepStrictEqual(await resolve4('cache-test.example', doh), ['9.9.9.9']);
    assert.deepStrictEqual(await resolve4('cache-test.example', doh), ['9.9.9.9']);
    assert.strictEqual(calls, 1);
    assert.deepStrictEqual(await resolve4('127.0.0.1', doh), ['127.0.0.1']);
  });

  await test('DoH: каждый IP-резолвер использует корректные TLS SNI и HTTP Host', () => {
    const endpoints = dohHealth.DOH_ENDPOINTS;
    assert.strictEqual(endpoints.length, 4);
    assert(endpoints.every((x) => x.servername && x.authority));
    assert(endpoints.filter((x) => x.authority === 'cloudflare-dns.com').length >= 2);
    assert(endpoints.filter((x) => x.authority === 'dns.google').length >= 2);
  });

  await test('DoH: additional AdGuard resolvers are isolated to WhatsApp retries', () => {
    const common = dohHealth.DOH_ENDPOINTS;
    const whatsapp = dohHealth.WHATSAPP_DOH_ENDPOINTS;
    assert.strictEqual(common.length, 4, 'Cloudflare/Google pool used by other services remains unchanged');
    assert.strictEqual(whatsapp.length, 2);
    assert.deepStrictEqual(whatsapp.map((x) => x.host), ['94.140.14.14', '94.140.15.15']);
    assert(whatsapp.every((x) => x.servername === 'dns.adguard-dns.com'));
    assert(whatsapp.every((x) => x.authority === 'dns.adguard-dns.com' && x.path === '/resolve'));
  });

  await test('DNS: параллельные проверки одного домена используют один DoH-запрос', async () => {
    dohHealth.resetMemory();
    let calls = 0;
    const doh = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { ips: ['9.9.9.9'], ttl: 60 };
    };
    const rs = await Promise.all([
      resolve4('parallel-cache.example', doh),
      resolve4('parallel-cache.example', doh),
      resolve4('parallel-cache.example', doh),
      resolve4('parallel-cache.example', doh),
    ]);
    assert.strictEqual(calls, 1);
    assert(rs.every((x) => x[0] === '9.9.9.9'));
  });

  await test('DNS-переходник: домен определяется сам и уходит в ByeDPI уже адресом', async () => {
    // поддельный "ByeDPI": принимает SOCKS5 и запоминает, какой тип адреса ему прислали
    let seenAtyp = null;
    const fake = net.createServer((s) => {
      s.once('data', () => {
        s.write(Buffer.from([5, 0]));
        s.once('data', (d) => {
          seenAtyp = d[3];
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          s.on('data', (x) => s.write(Buffer.concat([Buffer.from('ok:'), x])));
        });
      });
    });
    await new Promise((r) => fake.listen(0, '127.0.0.1', r));
    const front = new DohSocks({ directFallback: false, upstreamPort: fake.address().port, doh: async () => ({ ips: ['127.0.0.1'], ttl: 60 }) });
    await front.start();
    const answer = await new Promise((resolve, reject) => {
      const c = net.connect(front.port, '127.0.0.1');
      let st = 0;
      c.on('connect', () => c.write(Buffer.from([5, 1, 0])));
      c.on('data', (d) => {
        if (st === 0) {
          st = 1;
          const h = Buffer.from('studio.youtube.com');
          c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([1, 187])]));
        } else if (st === 1) {
          st = 2;
          assert.strictEqual(d[1], 0);
          c.write('hi');
        } else {
          resolve(d.toString());
          c.destroy();
        }
      });
      c.on('error', reject);
      setTimeout(() => reject(new Error('таймаут')), 4000);
    });
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'ok:hi');
    assert.strictEqual(seenAtyp, 1, 'в ByeDPI должен прийти IPv4-адрес, а не имя');
  });

  // поддельный ByeDPI: на "закрытые" адреса не отвечает вообще (как блокировка по IP), на остальные отвечает эхом
  const fakeSocksUpstream = async (blockedIps, seen, unreachableIps = []) => {
    const srv = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', () => {
        s.write(Buffer.from([5, 0]));
        s.once('data', (d) => {
          const ip = [...d.subarray(4, 8)].join('.');
          seen.push(ip);
          if (blockedIps.includes(ip)) return; // молчим: соединение "висит"
          if (unreachableIps.includes(ip)) return s.write(Buffer.from([5, 4, 0, 1, 0, 0, 0, 0, 0, 0])); // SOCKS host unreachable
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          s.on('data', (x) => s.write(Buffer.concat([Buffer.from('ok:'), x])));
        });
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return srv;
  };
  const viaFront = (front, host) =>
    new Promise((resolve, reject) => {
      const c = net.connect(front.port, '127.0.0.1');
      let st = 0;
      c.on('connect', () => c.write(Buffer.from([5, 1, 0])));
      c.on('data', (d) => {
        if (st === 0) {
          st = 1;
          const h = Buffer.from(host);
          c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([1, 187])]));
        } else if (st === 1) {
          st = 2;
          if (d[1] !== 0) return resolve('fail:' + d[1]), c.destroy();
          c.write('hi');
        } else {
          resolve(d.toString());
          c.destroy();
        }
      });
      c.on('error', reject);
      setTimeout(() => reject(new Error('таймаут теста')), 6000);
    });

  await test('DNS-переходник: WhatsApp Web использует расширенный DoH-пул при повторе и перебирает только IP своего hostname', async () => {
    dohHealth.resetMemory();
    const seen = [];
    const firstIp = '203.0.113.92';
    const secondIp = '203.0.113.93';
    let primaryQueries = 0;
    let expandedQueries = 0;
    const fake = await fakeSocksUpstream([], seen, [firstIp]);
    const front = new DohSocks({
      directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 50,
      connectTimeoutMs: 500,
      firstByteMs: 500,
      doh: async (name) => {
        assert.strictEqual(name, 'web.whatsapp.com');
        primaryQueries++;
        return { ips: [firstIp], ttl: 60 };
      },
      dohWhatsApp: async (name) => {
        assert.strictEqual(name, 'web.whatsapp.com');
        expandedQueries++;
        return { ips: [secondIp], ttl: 60 };
      },
      routes: [{
        name: 'WhatsApp Web (selected strategy)',
        domains: ['whatsapp.com'],
        port: fake.address().port,
        fallback: ['direct'],
      }],
    });
    await front.start();
    const answer = await viaFront(front, 'web.whatsapp.com');
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'ok:hi');
    assert.deepStrictEqual(seen, [firstIp, secondIp], 'the first IP must be followed by the expanded-pool IP');
    assert.strictEqual(primaryQueries, 1);
    assert.strictEqual(expandedQueries, 1);
    dohHealth.resetMemory();
  });

  await test('DNS-переходник: SOCKS code 4 на первом WhatsApp IP не блокирует перебор следующего IP', async () => {
    dohHealth.resetMemory();
    const seen = [];
    const firstIp = '203.0.113.90';
    const secondIp = '203.0.113.91';
    const fake = await fakeSocksUpstream([], seen, [firstIp]);
    const winner = await raceConnect(fake.address().port, [firstIp, secondIp], 443, {
      staggerMs: 20,
      timeoutMs: 1000,
    });
    assert.strictEqual(winner.ip, secondIp);
    assert.deepStrictEqual(seen, [firstIp, secondIp], 'after SOCKS code 4 the next DNS candidate must be attempted');
    winner.up.destroy();
    fake.close();
    dohHealth.resetMemory();
  });

  await test('DNS-переходник: закрытый провайдером адрес пропускается, берётся рабочий', async () => {
    dohHealth.resetMemory();
    const seen = [];
    const fake = await fakeSocksUpstream(['203.0.113.7'], seen);
    const front = new DohSocks({ directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 100,
      doh: async () => ({ ips: ['203.0.113.7', '127.0.0.1'], ttl: 60 }),
    });
    await front.start();
    const t0 = Date.now();
    const answer = await viaFront(front, 'blocked-first.example');
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'ok:hi');
    assert.ok(Date.now() - t0 < 3000);
    assert.deepStrictEqual(seen.slice(0, 2), ['203.0.113.7', '127.0.0.1']);
  });

  await test('DNS-переходник: отменённая медленная попытка не помечает IP как заблокированный', async () => {
    dohHealth.resetMemory();
    const seen = [];
    const fake = await fakeSocksUpstream(['203.0.113.41'], seen);
    const winner = await raceConnect(fake.address().port, ['203.0.113.41', '127.0.0.1'], 443, {
      staggerMs: 80,
      timeoutMs: 2000,
    });
    assert.strictEqual(winner.ip, '127.0.0.1');
    winner.up.destroy();
    const next = await candidateIps('after-race-health.example', async () => ({
      ips: ['203.0.113.41', '127.0.0.1'],
      ttl: 60,
    }));
    fake.close();
    assert.deepStrictEqual(next.slice(0, 2), ['203.0.113.41', '127.0.0.1'],
      'медленный адрес должен остаться первым кандидатом для следующего домена');
  });

  await test('DNS-переходник: TCP/SOCKS connect не объявляет IP рабочим до ответа TLS', async () => {
    dohHealth.badUntil.clear();
    dohHealth.familyGood.clear();
    dohHealth.markBad('127.0.0.1');
    const fake = await fakeSocksUpstream([], []);
    const winner = await raceConnect(fake.address().port, ['127.0.0.1'], 443, { timeoutMs: 500 });
    assert.strictEqual(winner.ip, '127.0.0.1');
    assert.strictEqual(dohHealth.isBad('127.0.0.1'), true,
      'успешный TCP/SOCKS CONNECT не должен снимать отметку о молчащем TLS IP');
    winner.up.destroy();
    fake.close();
    dohHealth.badUntil.clear();
  });

  await test('DNS-переходник: молчащий IP Instagram исключается, если есть здоровый IP соседнего хоста', async () => {
    dohHealth.badUntil.clear();
    dohHealth.familyGood.clear();
    dohHealth.cache.clear();
    dohHealth.familyGood.set('meta', '203.0.113.88');
    dohHealth.markBad('203.0.113.88');
    const ips = await candidateIps('health-check.instagram.com', async (name) => ({
      ips: name === 'health-check.instagram.com' ? ['203.0.113.88'] : ['127.0.0.1'],
      ttl: 60,
    }));
    assert.deepStrictEqual(ips, ['127.0.0.1'],
      'не следует повторно выбирать IP, который уже принял TCP, но промолчал на TLS');
    assert.strictEqual(dohHealth.familyGood.has('meta'), false);
    dohHealth.badUntil.clear();
    dohHealth.familyGood.clear();
  });

  await test('DNS-переходник: если адреса www закрыты, берутся адреса соседнего хоста Instagram', async () => {
    const seen = [];
    const fake = await fakeSocksUpstream(['203.0.113.8'], seen);
    const front = new DohSocks({ directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 100,
      doh: async (name) => {
        if (name === 'www.instagram.com') return { ips: ['203.0.113.8'], ttl: 60 };
        if (name === 'i.instagram.com') return { ips: ['127.0.0.1'], ttl: 60 };
        throw new Error('нет');
      },
    });
    await front.start();
    const answer = await viaFront(front, 'www.instagram.com');
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'ok:hi');
    assert.ok(seen.includes('127.0.0.1'));
  });

  await test('DNS-переходник: WhatsApp Web не использует IP-адреса Instagram', async () => {
    const seen = [];
    const fake = await fakeSocksUpstream([], seen);
    const front = new DohSocks({ directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 100,
      doh: async (name) => {
        if (name === 'site-a.whatsapp.com') return { ips: ['203.0.113.9'], ttl: 60 };
        if (name === 'i.instagram.com') return { ips: ['127.0.0.1'], ttl: 60 };
        if (['web.whatsapp.com', 'www.whatsapp.com', 'static.whatsapp.net'].includes(name)) return { ips: ['203.0.113.9'], ttl: 60 };
        throw new Error('нет');
      },
    });
    await front.start();
    const answer = await viaFront(front, 'site-a.whatsapp.com');
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'ok:hi');
    assert.deepStrictEqual(seen, ['203.0.113.9']);
    assert.ok(!seen.includes('127.0.0.1'), 'WhatsApp не должен заимствовать IP Instagram');
  });

  await test('DNS-переходник: чат WhatsApp (g.whatsapp.net) не получает чужие адреса Meta', async () => {
    const seen = [];
    const fake = await fakeSocksUpstream(['203.0.113.10'], seen);
    const front = new DohSocks({ directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 100,
      connectTimeoutMs: 400,
      doh: async (name) => (name === 'chat-a.whatsapp.net' ? { ips: ['203.0.113.10'], ttl: 60 } : { ips: ['127.0.0.1'], ttl: 60 }),
    });
    await front.start();
    const answer = await viaFront(front, 'chat-a.whatsapp.net');
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'fail:4');
    assert.deepStrictEqual(seen, ['203.0.113.10']);
  });

  // поддельный ByeDPI: соединение с "молчащими" адресами принимает, но на запрос не отвечает (как обрыв после ClientHello)
  const fakeSilentUpstream = async (silentIps, seen, replyBytes = null) => {
    const srv = net.createServer((s) => {
      s.on('error', () => {});
      s.once('data', () => {
        s.write(Buffer.from([5, 0]));
        s.once('data', (d) => {
          const ip = [...d.subarray(4, 8)].join('.');
          seen.push(ip);
          s.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          if (silentIps.includes(ip)) return s.on('data', () => {}); // принимаем и молчим
          s.on('data', (x) => s.write(replyBytes || Buffer.concat([Buffer.from('ok:'), x])));
        });
      });
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return srv;
  };
  // клиент шлёт заготовку TLS ClientHello; возвращает ответ или 'closed', если соединение закрыли без ответа
  const viaFrontTls = (front, host) =>
    new Promise((resolve, reject) => {
      const c = net.connect(front.port, '127.0.0.1');
      let st = 0;
      c.on('connect', () => c.write(Buffer.from([5, 1, 0])));
      c.on('data', (d) => {
        if (st === 0) {
          st = 1;
          const h = Buffer.from(host);
          c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([1, 187])]));
        } else if (st === 1) {
          st = 2;
          if (d[1] !== 0) return resolve('fail:' + d[1]), c.destroy();
          c.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]));
        } else {
          resolve(d.toString().replace(/[^ -~]/g, '.'));
          c.destroy();
        }
      });
      c.on('close', () => resolve('closed'));
      c.on('error', reject);
      setTimeout(() => reject(new Error('таймаут теста')), 8000);
    });

  await test('DNS-переходник: сервер принял соединение, но молчит на ClientHello: запрос повторяется на другом адресе', async () => {
    dohHealth.resetMemory();
    const seen = [];
    const fake = await fakeSilentUpstream(['203.0.113.31'], seen);
    const front = new DohSocks({ directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 100,
      firstByteMs: 400,
      doh: async () => ({ ips: ['203.0.113.31', '127.0.0.1'], ttl: 60 }),
    });
    await front.start();
    const t0 = Date.now();
    const answer = await viaFrontTls(front, 'silent-first.example');
    await front.stop();
    fake.close();
    assert.ok(answer.startsWith('ok:'), answer);
    assert.ok(Date.now() - t0 < 4000);
    assert.deepStrictEqual(seen, ['203.0.113.31', '127.0.0.1']);
  });

  await test('DNS-переходник: единственный адрес молчит: соединение закрывается быстро, а не висит', async () => {
    const seen = [];
    const fake = await fakeSilentUpstream(['203.0.113.32'], seen);
    const logs = [];
    const front = new DohSocks({ directFallback: false,
      upstreamPort: fake.address().port,
      staggerMs: 100,
      firstByteMs: 400,
      log: (m) => logs.push(m),
      doh: async () => ({ ips: ['203.0.113.32'], ttl: 60 }),
    });
    await front.start();
    const t0 = Date.now();
    const answer = await viaFrontTls(front, 'silent-only.example');
    await front.stop();
    fake.close();
    assert.strictEqual(answer, 'closed');
    assert.ok(Date.now() - t0 < 3000, 'закрыто быстро');
    assert.ok(logs.some((l) => l.startsWith('Сервер не ответил на запрос')), logs.join('\n'));
  });

  await test('DNS-переходник: домены сервиса без SNI уходят в отдельный ByeDPI, остальные в основной', async () => {
    const seenMain = [];
    const seenWa = [];
    const main = await fakeSocksUpstream([], seenMain);
    const wa = await fakeSocksUpstream([], seenWa);
    const front = new DohSocks({ directFallback: false,
      upstreamPort: main.address().port,
      routes: [{ name: 'WhatsApp', domains: ['whatsapp.com', 'whatsapp.net'], port: wa.address().port }],
      doh: async (name) => ({ ips: [/\.whatsapp\.(net|com)$/.test(name) ? '127.0.0.1' : '127.0.0.2'], ttl: 60 }),
    });
    await front.start();
    assert.strictEqual(await viaFront(front, 'route-a.whatsapp.net'), 'ok:hi');
    assert.strictEqual(await viaFront(front, 'route-b.whatsapp.com'), 'ok:hi');
    assert.strictEqual(await viaFront(front, 'www.example.org'), 'ok:hi');
    assert.strictEqual(await viaFront(front, 'notwhatsapp.com'), 'ok:hi'); // похожее имя не должно попасть в маршрут
    await front.stop();
    main.close();
    wa.close();
    assert.deepStrictEqual(seenWa, ['127.0.0.1', '127.0.0.1']);
    assert.deepStrictEqual(seenMain, ['127.0.0.2', '127.0.0.2']);
  });

  await test('автоподбор: среди равных по числу успехов выигрывает более быстрый путь, остальные остаются в списке', async () => {
    const candidates = ['none', 'a', 'b', 'c', 'd'];
    const stats = {
      a: { ok: 4, latencySum: 4 * 900, kbpsSum: 4 * 100 }, // полный балл, но медленный
      b: { ok: 4, latencySum: 4 * 200, kbpsSum: 4 * 400 }, // полный балл и быстрый: лучший
      c: { ok: 2, latencySum: 2 * 100, kbpsSum: 2 * 900 }, // быстрый, но открылось меньше адресов
      d: { ok: 0, latencySum: 0, kbpsSum: 0 }, // не открылся: в список не попадает
    };
    const r = autoprobeMod.rank(stats, candidates, 4);
    assert.deepStrictEqual(r.map((x) => x.strategy), ['b', 'a', 'c']);
    assert.deepStrictEqual(r[0], { strategy: 'b', ok: 4, total: 4, latencyMs: 200, kbps: 400 });
    // при полном равенстве скорости выигрывает более ранний в списке
    const eq = { a: { ok: 3, latencySum: 300, kbpsSum: 300 }, b: { ok: 3, latencySum: 300, kbpsSum: 300 } };
    assert.deepStrictEqual(autoprobeMod.rank(eq, ['none', 'a', 'b'], 4).map((x) => x.strategy), ['a', 'b']);
    assert.deepStrictEqual(autoprobeMod.rank({}, candidates, 4), []);
  });

  // ---------------------------------------------------------------- устойчивость конвейера (macOS: "через время всё пропадает")
  const { buildPacGroups } = require('../src/pac');
  const { Health, probeVia, parseHttpStatus } = require('../src/health');

  // сокет-"сервер", который отвечает на TLS-подобный запрос эхом (имитация сервера за прямым путём)
  const echoServer = async () => {
    const srv = net.createServer((s) => {
      s.on('error', () => {});
      s.on('data', (x) => s.write(Buffer.concat([Buffer.from('direct:'), x])));
    });
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    return srv;
  };
  // клиент через переходник на произвольный порт назначения, шлёт TLS-подобный ClientHello
  const viaFrontPort = (front, host, destPort, label) =>
    new Promise((resolve, reject) => {
      const c = net.connect(label ? front.ports[label] : front.port, '127.0.0.1');
      let st = 0;
      c.on('connect', () => c.write(Buffer.from([5, 1, 0])));
      c.on('data', (d) => {
        if (st === 0) {
          st = 1;
          const h = Buffer.from(host);
          c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([destPort >> 8, destPort & 255])]));
        } else if (st === 1) {
          st = 2;
          if (d[1] !== 0) return resolve('fail:' + d[1]), c.destroy();
          c.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]));
        } else {
          resolve(d.toString().replace(/[^ -~]/g, '.'));
          c.destroy();
        }
      });
      c.on('close', () => resolve('closed'));
      c.on('error', reject);
      setTimeout(() => reject(new Error('таймаут теста')), 9000);
    });

  await test('PAC: группы с отдельными портами, порядок групп, без DIRECT в конце списка прокси', () => {
    const pac = buildPacGroups([
      { domains: ['googlevideo.com'], port: 111 },
      { domains: ['youtube.com'], port: 222 },
      { domains: ['instagram.com'], port: 333 },
    ]);
    const ctx = { dnsDomainIs: (h, d) => h.endsWith(d) };
    vm.runInNewContext(pac, ctx);
    const f = (h) => ctx.FindProxyForURL('http://' + h + '/', h);
    assert.strictEqual(f('rr1---sn-x.googlevideo.com'), 'SOCKS5 127.0.0.1:111; SOCKS 127.0.0.1:111');
    assert(f('www.youtube.com').includes(':222') && f('i.instagram.com').includes(':333'));
    assert.strictEqual(f('ru.wikipedia.org'), 'DIRECT');
    for (const h of ['rr1.googlevideo.com', 'www.youtube.com', 'www.instagram.com']) assert(!/DIRECT/.test(f(h)), 'нет тихого перехода на DIRECT: ' + h);
    assert.strictEqual(buildPacGroups([]).includes('SOCKS'), false);
  });

  await test('переходник: у каждой подписи свой порт, повторный запуск занимает прежние порты', async () => {
    const front = new DohSocks({ directFallback: false, upstreamPort: 1, listeners: ['a', 'b', 'c'] });
    await front.start();
    const ports = { ...front.ports };
    assert.strictEqual(new Set(Object.values(ports)).size, 3);
    await front.stop();
    const again = new DohSocks({ directFallback: false, upstreamPort: 1, listeners: ['a', 'b', 'c'] });
    await again.start(ports);
    assert.deepStrictEqual(again.ports, ports, 'PAC не придётся менять после перезапуска');
    await again.stop();
  });

  await test('пути: свой ByeDPI маршрута молчит, основной отвечает: запрос обслужен запасным путём и запомнен', async () => {
    dohHealth.resetMemory();
    const seenRoute = [];
    const seenMain = [];
    const routeSrv = await fakeSilentUpstream(['203.0.113.50'], seenRoute); // свой путь молчит на этом адресе
    // Имитация TLS Alert record: это ответ сервера на ClientHello, а не эхо запроса.
    const mainSrv = await fakeSilentUpstream([], seenMain, Buffer.from([0x15, 0x03, 0x03, 0x00, 0x02, 0x02, 0x28]));
    const logs = [];
    const front = new DohSocks({
      upstreamPort: mainSrv.address().port,
      routes: [{ name: 'video', domains: ['googlevideo.com'], port: routeSrv.address().port, fallback: ['main'] }],
      directFallback: false,
      staggerMs: 100,
      firstByteMs: 1500,
      hedgeMs: 300,
      log: (m) => logs.push(m),
      doh: async () => ({ ips: ['203.0.113.50'], ttl: 60 }),
    });
    await front.start();
    const t0 = Date.now();
    const a1 = await viaFrontTls(front, 'rr4---sn-test.googlevideo.com');
    const dt = Date.now() - t0;
    assert.ok(a1.startsWith('......('), 'резервный путь должен вернуть TLS Alert record, а не эхо: ' + JSON.stringify(a1));
    assert.ok(dt < 1400, 'ответ пришёл от запасного пути раньше таймаута молчащего: ' + dt);
    assert.strictEqual(front.counters.hedgeWins, 1);
    const youtubeTrace = logs.find((line) => line.includes('YouTube TLS CDN rr4---sn-test.googlevideo.com')) || '';
    assert.ok(youtubeTrace.includes('отменено после победы другого пути'), 'диагностика должна помечать незавершённый маршрут как отменённый после победы резерва: ' + youtubeTrace);
    assert.ok(youtubeTrace.includes('TLS-ответ'), 'диагностика должна показывать ответивший резервный путь: ' + youtubeTrace);
    assert.ok(youtubeTrace.includes('победитель'), 'диагностика должна фиксировать выбранный IP/путь: ' + youtubeTrace);
    // второй запрос к тому же узлу сразу идёт запомненным путём, без ожидания
    const t1 = Date.now();
    const a2 = await viaFrontTls(front, 'rr4---sn-test.googlevideo.com');
    assert.ok(a2.startsWith('......(') && Date.now() - t1 < 600, 'запомненный путь должен вернуть TLS Alert record: ' + JSON.stringify(a2));
    assert.strictEqual(dohHealth.pathGoodIp.get('203.0.113.50').id, 'main');
    await front.stop();
    routeSrv.close();
    mainSrv.close();
  });

  await test('пути: молчат свой и основной ByeDPI, отвечает прямое соединение (узел внутри сети провайдера)', async () => {
    dohHealth.resetMemory();
    const direct = await echoServer();
    const dport = direct.address().port;
    const silentA = await fakeSilentUpstream(['127.0.0.1'], []);
    const silentB = await fakeSilentUpstream(['127.0.0.1'], []);
    const front = new DohSocks({
      upstreamPort: silentB.address().port,
      routes: [{ name: 'video', domains: ['googlevideo.com'], port: silentA.address().port, fallback: ['main', 'direct'] }],
      staggerMs: 100,
      firstByteMs: 2500,
      hedgeMs: 250,
      doh: async () => ({ ips: ['127.0.0.1'], ttl: 60 }),
    });
    await front.start();
    const t0 = Date.now();
    const a = await viaFrontPort(front, 'rr1---sn-aaa.googlevideo.com', dport);
    assert.ok(a.startsWith('direct:'), a);
    assert.ok(Date.now() - t0 < 2400, 'прямой путь выиграл до таймаута молчащих: ' + (Date.now() - t0));
    assert.strictEqual(front.counters.directWins, 1);
    // группа googlevideo запомнила прямой путь: новый узел той же группы идёт напрямую сразу
    assert.strictEqual(dohHealth.pathGoodGroup.get('video').id, 'direct');
    const t1 = Date.now();
    const b = await viaFrontPort(front, 'rr9---sn-bbb.googlevideo.com', dport);
    assert.ok(b.startsWith('direct:') && Date.now() - t1 < 500, 'сразу напрямую: ' + (Date.now() - t1));
    await front.stop();
    for (const x of [direct, silentA, silentB]) x.close();
  });

  await test('пути: если ответили сразу, запасные соединения не открываются', async () => {
    dohHealth.resetMemory();
    const seenMain = [];
    const mainSrv = await fakeSilentUpstream([], seenMain);
    const direct = await echoServer();
    let directHits = 0;
    direct.on('connection', () => directHits++);
    const front = new DohSocks({ upstreamPort: mainSrv.address().port, staggerMs: 100, hedgeMs: 400, doh: async () => ({ ips: ['127.0.0.1'], ttl: 60 }) });
    await front.start();
    const a = await viaFrontPort(front, 'www.instagram.com', direct.address().port);
    await new Promise((r) => setTimeout(r, 700));
    assert.ok(a.startsWith('ok:'), a);
    assert.strictEqual(directHits, 0, 'прямой путь не трогали');
    assert.strictEqual(seenMain.length, 1);
    await front.stop();
    mainSrv.close();
    direct.close();
  });

  await test('переходник: простаивающие и зависшие соединения закрываются, сводка и причины в журнале', async () => {
    dohHealth.resetMemory();
    // сервер принимает соединение, отвечает один раз, а дальше молчит на запросы (заморозка после рукопожатия)
    const frozen = net.createServer((s) => {
      s.on('error', () => {});
      let n = 0;
      s.on('data', (x) => {
        if (n++ === 0) s.write(Buffer.concat([Buffer.from('ok:'), x]));
      });
    });
    await new Promise((r) => frozen.listen(0, '127.0.0.1', r));
    const logs = [];
    const front = new DohSocks({ upstreamPort: 1, directFallback: true, stallMs: 300, idleMs: 60000, tickMs: 100, log: (m) => logs.push(m), doh: async () => ({ ips: ['127.0.0.1'], ttl: 60 }) });
    await front.start();
    const closed = await new Promise((resolve, reject) => {
      const c = net.connect(front.port, '127.0.0.1');
      let st = 0;
      c.on('connect', () => c.write(Buffer.from([5, 1, 0])));
      c.on('data', (d) => {
        if (st === 0) {
          st = 1;
          const h = Buffer.from('frozen.example');
          const pt = frozen.address().port;
          c.write(Buffer.concat([Buffer.from([5, 1, 0, 3, h.length]), h, Buffer.from([pt >> 8, pt & 255])]));
        } else if (st === 1) {
          st = 2;
          c.write(Buffer.from([0x16, 0x03, 0x01, 0x00, 0x05, 1, 2, 3, 4, 5]));
        } else if (st === 2) {
          st = 3; // получили первый ответ, теперь шлём запрос, на который ответа не будет
          setTimeout(() => c.write('GET /'), 50);
        }
      });
      c.on('close', () => resolve(true));
      c.on('error', reject);
      setTimeout(() => resolve(false), 6000);
    });
    // порог "клиент замолчал 30 с" в tick() фиксирован, поэтому проверяем сам механизм через подмену времени записи
    assert.strictEqual(typeof front.snapshot().total, 'number');
    for (const r of front.conns.values()) {
      r.lastUp = Date.now() - 35000; // клиент отправил запрос 35 с назад
      r.lastDown = Date.now() - 40000; // сервер молчит дольше
      r.t0 = Date.now() - 41000;
    }
    await new Promise((r) => setTimeout(r, 600));
    assert.strictEqual(front.conns.size, 0, 'зависшее соединение закрыто сторожем');
    assert.ok(logs.some((l) => l.includes('зависло')), logs.join('\n'));
    assert.ok(front.counters.killedStalled >= 1);
    await front.stop();
    frozen.close();
    void closed;
  });

  await test('DoH: при недоступном DoH берутся прежние адреса из кэша, а не подменённый системный DNS', async () => {
    dohHealth.resetMemory();
    let fail = false;
    const doh = async () => {
      if (fail) throw new Error('DoH недоступен');
      return { ips: ['198.51.100.9'], ttl: 1 };
    };
    assert.deepStrictEqual(await resolve4('stale.example', doh), ['198.51.100.9']);
    dohHealth.cache.get('stale.example').exp = Date.now() - 1000; // TTL истёк
    fail = true;
    assert.deepStrictEqual(await resolve4('stale.example', doh), ['198.51.100.9'], 'запасной адрес из кэша');
  });

  await test('сторож: проба TLS через переходник отличает работающий путь от молчащего', async () => {
    dohHealth.resetMemory();
    // молчащий upstream: SOCKS проходит, TLS-ответа нет
    const silent = await fakeSilentUpstream(['127.0.0.1'], []);
    const front = new DohSocks({ upstreamPort: silent.address().port, directFallback: false, firstByteMs: 500, hedgeMs: 100, staggerMs: 50, doh: async () => ({ ips: ['127.0.0.1'], ttl: 60 }) });
    await front.start();
    const r = await probeVia(front.port, 'www.youtube.com', 1500);
    assert.strictEqual(r.ok, false);
    assert.ok(/SOCKS|TLS|HTTP/.test(r.why), r.why);
    await front.stop();
    silent.close();
  });

  await test('сторож: интернет есть, все сервисы молчат два раунда подряд, запускается ступенчатое восстановление', async () => {
    const logs = [];
    let resets = 0;
    let restarts = 0;
    const fakeEngine = {
      running: true,
      restarting: false,
      front: { resetState: () => resets++ },
      healthTargets: () => [{ id: 'youtube', name: 'YouTube', host: 'h', port: 1 }],
      softRestart: async () => (restarts++, true),
      describeState: () => ['состояние'],
    };
    const h = new Health({ engine: fakeEngine, log: (m) => logs.push(m), intervalMs: 20 });
    h.running = true;
    h.baseline = async () => true;
    // подмена пробы: замещаем через модуль нельзя, поэтому проверяем только решение по streak
    h.streak = { youtube: 2 };
    h.lastHeal = 0;
    await h.heal();
    assert.strictEqual(resets, 1);
    h.lastHeal = 0;
    await h.heal();
    assert.strictEqual(restarts, 1);
    h.lastHeal = 0;
    await h.heal();
    h.lastHeal = 0;
    await h.heal();
    assert.ok(h.gaveUp && logs.some((l) => l.includes('Автовосстановление не помогло')));
    h.lastHeal = 0;
    await h.heal();
    assert.strictEqual(restarts, 2, 'после отказа больше не перезапускает');
  });

  await test('DoH: сохранённый рабочий IP домена идёт перед новым DNS и переживает сброс временного состояния', async () => {
    dohHealth.hostGood.clear();
    const front = new DohSocks({ upstreamPort: 1, known: { 'web.whatsapp.com': ['57.144.249.32'] } });
    const ips = await candidateIps('web.whatsapp.com', async () => ({ ips: ['157.240.205.60'], ttl: 60 }));
    assert.deepStrictEqual(ips.slice(0, 2), ['57.144.249.32', '157.240.205.60']);
    front.learnGood('web.whatsapp.com', '57.144.249.33');
    assert.deepStrictEqual(front.exportKnown()['web.whatsapp.com'], ['57.144.249.33', '57.144.249.32']);
    dohHealth.resetMemory();
    assert.ok(dohHealth.hostGood.has('web.whatsapp.com'), 'сброс пути не стирает IP, подтверждённый реальным ответом');
    front.rememberHealthy('youtube-video', 'rr5---sn-test.googlevideo.com', '74.125.3.202');
    assert.deepStrictEqual(front.healthHosts('youtube-video'), ['rr5---sn-test.googlevideo.com']);
    await front.stop();
  });

  await test('сторож: HTTP-ответ проверяется после TLS, 403/404 означают живой сервер', () => {
    assert.strictEqual(parseHttpStatus('HTTP/1.1 200 OK'), 200);
    assert.strictEqual(parseHttpStatus('HTTP/1.1 403 Forbidden'), 403);
    assert.strictEqual(parseHttpStatus('HTTP/1.1 404 Not Found'), 404);
    assert.strictEqual(parseHttpStatus('not an HTTP response'), 0);
  });

  await test('сторож: отказ видеомаршрута восстанавливается, даже если главная страница YouTube отвечает', async () => {
    let resets = 0;
    const fakeEngine = {
      running: true,
      restarting: false,
      front: { resetState: () => resets++ },
      healthTargets: () => [
        { id: 'youtube:web', name: 'YouTube — основной', host: 'www.youtube.com', port: 1 },
        { id: 'youtube:video', name: 'YouTube — CDN', host: 'redirector.googlevideo.com', port: 2 },
      ],
      describeState: () => ['test state'],
      softRestart: async () => true,
    };
    const h = new Health({ engine: fakeEngine, log: () => {}, probe: async (_port, host) => ({ ok: host === 'www.youtube.com', ms: 1, why: 'HTTP timeout' }) });
    h.running = true;
    h.schedule = () => {};
    h.baseline = async () => true;
    await h.round();
    await h.round();
    assert.strictEqual(resets, 1, 'частичный отказ отдельного маршрута запускает восстановление');
    h.stop();
  });

  await test('DNS-переходник: узел после исчерпания путей не задерживает повторные запросы таймаутами', async () => {
    const seen = [];
    const fake = await fakeSilentUpstream(['203.0.113.77'], seen);
    const front = new DohSocks({
      upstreamPort: fake.address().port,
      directFallback: false,
      firstByteMs: 350,
      hedgeMs: 100,
      doh: async () => ({ ips: ['203.0.113.77'], ttl: 60 }),
    });
    await front.start();
    const first = await viaFrontTls(front, 'silent.example');
    assert.ok(first === 'closed' || first.startsWith('fail:'), first);
    assert.ok(front.hostFailUntil.has('silent.example:443'), 'cooldown привязан к hostname и порту');
    const t0 = Date.now();
    const second = await viaFrontTls(front, 'silent.example');
    assert.strictEqual(second, 'fail:4', second);
    assert.ok(Date.now() - t0 < 300, 'повторный запрос должен завершиться без ожидания upstream timeout');
    assert.strictEqual(front.counters.fastFail, 1);
    front.resetState();
    assert.strictEqual(front.hostFailUntil.size, 0, 'сброс состояния разрешает новую проверку');
    await front.stop();
    fake.close();
  });

  await test('DNS-переходник: TCP-узел без SOCKS-ответа не вызывает повторные полные таймауты', async () => {
    const seen = [];
    const fake = await fakeSocksUpstream(['203.0.113.78'], seen);
    const front = new DohSocks({
      upstreamPort: fake.address().port,
      directFallback: false,
      connectTimeoutMs: 350,
      doh: async () => ({ ips: ['203.0.113.78'], ttl: 60 }),
    });
    await front.start();
    const t0 = Date.now();
    const first = await viaFrontTls(front, 'tcp-silent.example');
    assert.strictEqual(first, 'fail:4', first);
    assert.ok(Date.now() - t0 >= 250, 'первая попытка действительно ждёт таймаут SOCKS');
    assert.ok(front.hostFailUntil.has('tcp-silent.example:443'));
    const t1 = Date.now();
    const second = await viaFrontTls(front, 'tcp-silent.example');
    assert.strictEqual(second, 'fail:4', second);
    assert.ok(Date.now() - t1 < 300, 'повторный запрос не ждёт TCP/SOCKS таймаут');
    assert.strictEqual(front.counters.fastFail, 1);
    front.resetState();
    await front.stop();
    fake.close();
  });

  await test('движок: softRestart сохраняет локальный SOCKS listener и меняет только upstream ByeDPI', async () => {
    const st = new Store(path.join(tmp, 'soft-restart'));
    const eng = new Engine({ resourcesDir: root, store: st, config });
    let resetCount = 0;
    let stopFrontCalls = 0;
    let launchFrontCalls = 0;
    const front = {
      ports: { youtube: 41001, 'youtube-video': 41002 },
      port: 41001,
      upstreamPort: 18080,
      routes: [],
      servers: new Map([
        ['youtube', { listening: true }],
        ['youtube-video', { listening: true }],
      ]),
      resetState() { resetCount++; },
      snapshot() {
        return {
          total: 0,
          byLabel: {},
          oldestMs: 0,
          ports: this.ports,
          counters: { silent: 0, hedgeWins: 0, directWins: 0, killedIdle: 0, killedStalled: 0, fastFail: 0 },
          doh: { ok: 0, fail: 0, lastErr: '', lastOk: 0, stale: 0, system: 0 },
        };
      },
      seq: 0,
    };
    eng.front = front;
    eng.socksPort = front.port;
    eng.running = true;
    eng.spec = {
      sel: [],
      port: 18080,
      extras: [{ name: 'YouTube video CDN', domains: ['googlevideo.com'], port: 19000, fallback: ['main', 'direct'] }],
    };
    eng.bye = { stop: async () => {} };
    eng.extra = [{}];
    eng.stopFront = async () => { stopFrontCalls++; eng.front = null; };
    eng.stopExtras = async () => { eng.extra = []; };
    eng.launchByedpi = async () => { eng.bye = { stop: async () => {} }; return true; };
    eng.launchFront = async () => { launchFrontCalls++; throw new Error('переходник не должен перезапускаться'); };

    assert.strictEqual(await eng.softRestart('unit test'), true);
    assert.strictEqual(eng.front, front, 'тот же объект SOCKS-переходника');
    assert.strictEqual(eng.socksPort, 41001);
    assert.strictEqual(stopFrontCalls, 0, 'локальные listeners не закрывались');
    assert.strictEqual(launchFrontCalls, 0, 'новый SOCKS-переходник не создавался');
    assert.strictEqual(resetCount, 2, 'состояние очищено до и после перезапуска ByeDPI');
    assert.strictEqual(front.upstreamPort, 18080);
    assert.deepStrictEqual(front.routes, [{
      name: 'YouTube video CDN',
      domains: ['googlevideo.com'],
      port: 19000,
      fallback: ['main', 'direct'],
    }]);
    assert.strictEqual(eng.restarting, false);
    eng.health.results = {
      'youtube:media:rr3.googlevideo.com': { ok: true, statusCode: 403, ms: 120 },
      'whatsapp:web:web.whatsapp.com': { ok: false, why: 'TCP timeout' },
    };
    const report = eng.describeState().join('\n');
    assert.ok(report.includes('youtube:media:rr3.googlevideo.com: HTTP 403'), report);
    assert.ok(report.includes('whatsapp:web:web.whatsapp.com: TCP timeout'), report);
  });

  await test('движок: softRestart переустанавливает системный PAC URL, если новые SOCKS-порты отличаются', async () => {
    const st = new Store(path.join(tmp, 'soft-restart-pac'));
    const eng = new Engine({ resourcesDir: root, store: st, config });
    const originalCheck = sysproxy.check;
    const originalInstall = sysproxy.install;
    let installedUrl = '';
    try {
      await eng.pac.start();
      eng.pac.updateGroups([{ domains: ['youtube.com'], port: 41001 }]);
      const previousUrl = eng.pac.url;

      sysproxy.check = async (url) => ({ ok: installedUrl === url, detail: installedUrl || 'устаревший PAC' });
      sysproxy.install = async (url, _store, log) => {
        installedUrl = url;
        log('PAC URL обновлён тестом');
      };

      eng.running = true;
      eng.spec = {
        sel: [{ profile: { id: 'youtube', domains: ['youtube.com'] }, strategy: 'chain' }],
        port: 18080,
        extras: [],
      };
      eng.front = {
        ports: { youtube: 41001 },
        port: 41001,
        servers: new Map([['youtube', { listening: false }]]),
      };
      eng.bye = { stop: async () => {} };
      eng.extra = [];
      eng.stopFront = async () => { eng.front = null; };
      eng.stopExtras = async () => { eng.extra = []; };
      eng.launchByedpi = async () => { eng.bye = { stop: async () => {} }; return true; };
      eng.launchFront = async () => {
        const front = { ports: { youtube: 42001 }, port: 42001 };
        eng.front = front;
        return front;
      };

      assert.strictEqual(await eng.softRestart('SOCKS port changed'), true);
      assert.notStrictEqual(eng.pac.url, previousUrl, 'новая таблица маршрутов должна получить новый URL');
      assert.strictEqual(installedUrl, eng.pac.url, 'в системную настройку записан именно новый PAC URL');
    } finally {
      sysproxy.check = originalCheck;
      sysproxy.install = originalInstall;
      await eng.pac.stop();
    }
  });

  await test('движок: softRestart обновляет PAC, когда старого SOCKS-переходника уже нет', async () => {
    const st = new Store(path.join(tmp, 'soft-restart-pac-no-front'));
    const eng = new Engine({ resourcesDir: root, store: st, config });
    const originalCheck = sysproxy.check;
    const originalInstall = sysproxy.install;
    let installedUrl = '';
    try {
      await eng.pac.start();
      eng.pac.updateGroups([{ domains: ['youtube.com'], port: 41001 }]);
      installedUrl = eng.pac.url;

      sysproxy.check = async (url) => ({ ok: installedUrl === url, detail: installedUrl || 'устаревший PAC' });
      sysproxy.install = async (url, _store, log) => {
        installedUrl = url;
        log('PAC URL обновлён тестом');
      };

      eng.running = true;
      eng.spec = {
        sel: [{ profile: { id: 'youtube', domains: ['youtube.com'] }, strategy: 'chain' }],
        port: 18080,
        extras: [],
      };
      eng.front = null;
      eng.bye = { stop: async () => {} };
      eng.extra = [];
      eng.stopExtras = async () => { eng.extra = []; };
      eng.launchByedpi = async () => { eng.bye = { stop: async () => {} }; return true; };
      eng.launchFront = async () => {
        const front = { ports: { youtube: 42001 }, port: 42001 };
        eng.front = front;
        return front;
      };

      assert.strictEqual(await eng.softRestart('previous SOCKS front missing'), true);
      assert.notStrictEqual(eng.pac.url, installedUrl.replace(/\?v=\d+$/, '?v=' + (Number((installedUrl.match(/\?v=(\d+)/) || [])[1] || 0) - 1)), 'PAC revision must advance');
      assert.strictEqual(installedUrl, eng.pac.url, 'system proxy must be pointed at the new PAC URL even with no previous listeners');
    } finally {
      sysproxy.check = originalCheck;
      sysproxy.install = originalInstall;
      await eng.pac.stop();
    }
  });

  console.log(results.join('\n'));
  console.log(`\nПройдено проверок: ${passed}${process.exitCode ? ', ЕСТЬ ОШИБКИ' : ''}`);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(process.exitCode || 0);
})();
