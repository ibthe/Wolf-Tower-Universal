const { spawn, execFileSync } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const net = require('net');
const path = require('path');
const { buildGroups, enabledIds, supported, BASE, forName, serviceStrategyName } = require('./profiles');
const { PacServer } = require('./pac');
const { DohSocks, dohResolve, dohResolveWhatsApp } = require('./dohsocks');
const sysproxy = require('./sysproxy');
const { Health } = require('./health');
const { physicalInterface, physicalIPv4, physicalGateway, buildMacUtunSingBoxConfig, MacUtunSingBox, MacUtunController } = require('./macos-utun');

const VIDEO_DOMAINS = ['googlevideo.com', 'c.youtube.com'];
const { NativeEngineProcess, WinwsEngineProcess, effectiveDesktopEngine } = require('./native-engines');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Отдельные маршруты сохраняют проверенные транспортные цепочки:
 * - YouTube video CDN: TLS-record + длинное SNI-разбиение;
 * - WhatsApp chat, Web и media: абсолютное TCP-смещение, работающее и без SNI;
 *   UDP отдельно обслуживается транспортным маршрутизатором.
 */
function buildRouteSpecs(selection) {
  const active = selection.filter((s) => s.strategy !== 'none');
  const routes = [];
  if (active.some((s) => s.profile.id === 'youtube')) {
    routes.push({
      name: 'YouTube video CDN (chain-tlsrec)',
      domains: ['googlevideo.com', 'c.youtube.com'],
      strategy: 'chain-tlsrec',
    });
  }
  const whatsapp = active.find((s) => s.profile.id === 'whatsapp');
  if (whatsapp) {
    if (active.length > 1) {
      routes.push({
        name: 'WhatsApp chat (selected strategy)',
        domains: ['g.whatsapp.net', 's.whatsapp.net'],
        strategy: serviceStrategyName('whatsapp', whatsapp.strategy),
      });
    }
    routes.push({
      name: 'WhatsApp Web (selected strategy)',
      domains: ['whatsapp.com', 'wa.me'],
      strategy: serviceStrategyName('whatsapp', whatsapp.strategy),
      maxAttempts: 8,
    });
    routes.push({
      name: 'WhatsApp media/CDN (selected strategy)',
      domains: ['whatsapp.net'],
      strategy: serviceStrategyName('whatsapp', whatsapp.strategy),
      maxAttempts: 8,
    });
  }
  return routes;
}
function binaryPath(resourcesDir) {
  const name = process.platform === 'win32' ? 'ciadpi.exe' : 'ciadpi';
  return path.join(resourcesDir, 'bin', process.platform, name);
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

function canListen(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const s = net.connect({ host: '127.0.0.1', port });
    const finish = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(150, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
  });
}

/** Один процесс ByeDPI (SOCKS5 на localhost). */
class ByeDpi extends EventEmitter {
  constructor(bin, env = {}) {
    super();
    this.bin = bin;
    this.env = env;
    this.proc = null;
    this.exited = true;
    this.exitCode = null;
    this.lastError = ''; // причина последнего неудачного запуска (для сообщения пользователю)
    this.recent = [];
  }

  /** macOS/Linux: бинарник мог потерять бит исполнения, а на macOS ещё получить карантин после скачивания. */
  prepareBinary() {
    if (process.platform === 'win32') return;
    try {
      fs.chmodSync(this.bin, 0o755);
    } catch (_) {
      /* ignore */
    }
    if (process.platform === 'darwin') {
      try {
        execFileSync('xattr', ['-d', 'com.apple.quarantine', this.bin], { stdio: 'ignore' });
      } catch (_) {
        /* атрибута нет: это нормально */
      }
    }
  }

  /** true только если процесс жив и порт принимает соединения. */
  async start(port, args, signedRetry = false) {
    if (!fs.existsSync(this.bin)) {
      this.lastError = `не найден файл ${this.bin}`;
      this.emit('log', `Не найден ${this.bin}`);
      return false;
    }
    this.prepareBinary();
    this.recent = [];
    this.emit('log', `Запуск ByeDPI на порту ${port}: ${args.join(' ')}`);
    let proc;
    try {
      proc = spawn(this.bin, ['-i', '127.0.0.1', '-p', String(port), ...args], { windowsHide: true, env: { ...process.env, ...this.env } });
    } catch (e) {
      this.lastError = e.message;
      this.emit('log', `Ошибка запуска: ${e.message}`);
      return false;
    }
    this.proc = proc;
    this.exited = false;
    this.exitCode = null;
    const onData = (d) =>
      String(d)
        .split(/\r?\n/)
        .filter(Boolean)
        .forEach((l) => {
          this.recent = [...this.recent.slice(-2), l];
          this.emit('log', l);
        });
    proc.stdout.on('data', onData);
    proc.stderr.on('data', onData);
    proc.on('error', (e) => {
      this.exited = true;
      this.lastError = e.code === 'EACCES' ? 'нет права запускать ciadpi (chmod +x)' : e.message;
      this.emit('log', `Ошибка процесса: ${e.message}`);
    });
    proc.on('exit', (code, signal) => {
      this.exited = true;
      this.exitCode = code;
      this.exitSignal = signal;
      this.emit('exit', code);
    });

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (this.exited) {
        // macOS убивает бинарник без подписи сигналом (код null): подписываем ad hoc и пробуем один раз ещё
        if (process.platform === 'darwin' && !signedRetry && this.exitSignal && this.exitSignal !== 'SIGTERM') {
          try {
            execFileSync('codesign', ['--force', '--sign', '-', this.bin], { stdio: 'ignore' });
            this.emit('log', `ByeDPI был остановлен системой (${this.exitSignal}): бинарник подписан ad hoc, повтор`);
            return await this.start(port, args, true);
          } catch (_) {
            /* codesign недоступен: сообщаем причину ниже */
          }
        }
        const why = this.exitSignal ? `сигнал ${this.exitSignal}` : `код ${this.exitCode}`;
        this.lastError = `процесс завершился сразу (${why})` + (this.recent.length ? `: ${this.recent.join(' | ')}` : '');
        this.emit('log', `ByeDPI завершился сразу после запуска (${why}): порт занят, неверные параметры или система не разрешила запуск`);
        return false;
      }
      if (await canConnect(port)) return true;
      await sleep(80);
    }
    this.lastError = `не открыл порт ${port} за 2,5 с`;
    this.emit('log', `ByeDPI не открыл порт ${port} за 2,5 с`);
    await this.stop();
    return false;
  }

  /** Мягкая остановка, затем принудительная: иначе старый процесс может держать порт. */
  async stop() {
    const p = this.proc;
    if (!p) return;
    this.proc = null;
    if (this.exited) return;
    const exited = new Promise((resolve) => p.once('exit', resolve));
    try {
      p.kill();
    } catch (_) {
      /* ignore */
    }
    const ok = await Promise.race([exited.then(() => true), sleep(700).then(() => false)]);
    if (!ok) {
      try {
        p.kill('SIGKILL');
      } catch (_) {
        /* ignore */
      }
      await Promise.race([exited, sleep(1000)]);
    }
  }
}

/** Защита: ByeDPI + PAC-сервер + системная автонастройка прокси. */
class Engine extends EventEmitter {
  constructor({ resourcesDir, store, config, userDataPath }) {
    super();
    this.resourcesDir = resourcesDir;
    this.defaultEngine = effectiveDesktopEngine(store, resourcesDir);
    this.bin = binaryPath(resourcesDir);
    this.store = store;
    this.config = config;
    this.userDataPath = userDataPath || require('os').tmpdir();
    this.pac = new PacServer();
    this.bye = null;
    this.front = null; // SOCKS5-переходник с DNS-over-HTTPS перед ByeDPI
    this.extra = []; // отдельные ByeDPI для сервисов без SNI (match_all), когда включено несколько сервисов
    this.running = false;
    this.socksPort = 0;
    this.nativeProc = null;
    this.winwsProc = null;
    this.macTun = null;
    this.macSingBox = null;
    this.byedpiEnv = {};
    this.spec = null; // параметры запуска ByeDPI и маршрутов (для перезапуска на тех же портах)
    this.restarting = false;
    this.crashes = [];
    this.health = new Health({ engine: this, log: (m) => this.log(m) });
  }

  log(msg) {
    this.emit('log', msg);
  }

  /** Включённые сервисы (выбор пользователя; по умолчанию все). */
  enabledIds() {
    return enabledIds(this.config, this.store);
  }

  strategyFor(id) {
    return this.store.get('strategy_' + id, this.config.defaultStrategy);
  }

  selection() {
    const ids = this.enabledIds();
    return this.config.profiles
      .filter((p) => ids.includes(p.id))
      .map((profile) => {
        let strategy = this.strategyFor(profile.id);
        if (!supported(strategy)) {
          this.log(`Стратегия ${strategy} не поддерживается на этой ОС, используется ${this.config.defaultStrategy}`);
          strategy = this.config.defaultStrategy;
        }
        return { profile, strategy };
      });
  }

  async start() {
    if (this.running) return true;
    const sel = this.selection();
    if (!sel.length) {
      this.log('Не выбран ни один сервис');
      return false;
    }
    const engineMode = effectiveDesktopEngine(this.store, this.resourcesDir);
    if (engineMode === 'macos-utun') return this.startMacUtun(sel);
    if (engineMode !== 'byedpi') {
      const activeSelection = sel.map((s) => ({ ...s, strategy: 'active' }));
      this.log('Движок: ' + engineMode + '; сервисы: ' + activeSelection.map((s) => s.profile.name).join(', '));
      if (engineMode.startsWith('zapret-winws')) return this.startWinws(activeSelection, engineMode);
      return this.startNative(activeSelection, engineMode);
    }
    this.log('Стратегии: ' + sel.map((s) => `${s.profile.name}=${s.strategy}`).join(', '));
    return this.startByedpi(sel);
  }

  /** Подписи входных портов переходника: видеоузлы YouTube отдельно, затем по порту на каждый сервис. */
  listenerLabels(sel) {
    const labels = [];
    if (sel.some((s) => s.profile.id === 'youtube')) labels.push('youtube-video');
    for (const s of sel) labels.push(s.profile.id);
    return labels;
  }

  /**
   * Группы PAC: у каждого сервиса свой порт SOCKS. Браузер считает соединения и сбои отдельно по каждому адресу
   * прокси: так перегруженные или молчащие видеоузлы YouTube не занимают лимит (Chrome: 32 соединения на прокси)
   * Instagram и WhatsApp и не заставляют браузер считать прокси \"плохим\" для всех сервисов сразу.
   */
  pacGroups(sel, ports) {
    const groups = [];
    if (ports['youtube-video']) groups.push({ domains: VIDEO_DOMAINS, port: ports['youtube-video'] });
    for (const s of sel) groups.push({ domains: s.profile.domains, port: ports[s.profile.id] || this.front.port });
    return groups;
  }

  /** Применяет текущую версию PAC в системе и проверяет результат. */
  async applyPacSettings() {
    let state = await sysproxy.check(this.pac.url);
    if (!state.ok) {
      await sysproxy.install(this.pac.url, this.store, (m) => this.log(m));
      state = await sysproxy.check(this.pac.url);
    }
    if (!state.ok) throw new Error('система не приняла настройку прокси (' + state.detail + ')');
    this.log('Системный прокси: PAC ' + this.pac.url + ' активен');
  }

  async startByedpi(sel) {
    // Сервисы match_all (чат WhatsApp идёт по Noise без SNI) не может поймать фильтр --hosts: он смотрит только на SNI.
    // Когда включено несколько сервисов, такому сервису нужен свой ByeDPI без фильтра; переходник направляет в него
    // домены сервиса по имени (имя известно до подключения, в отличие от трафика без SNI).
    const activeSel = sel.filter((s) => s.strategy !== 'none');
    const dedicated = activeSel.length > 1 ? activeSel.filter((s) => s.profile.matchAll) : [];
    const args = buildGroups(sel.filter((s) => !dedicated.includes(s)));

    const preferred = this.store.get('socksPort', 18080);
    const port = (await canListen(preferred)) ? preferred : await freePort();
    if (port !== preferred) this.log(`Порт ${preferred} занят, используется ${port}`);

    this.spec = {
      sel,
      port,
      args: [...BASE, ...args],
      extras: buildRouteSpecs(sel).map((r) => ({
        name: r.name,
        domains: r.domains.map((x) => x.toLowerCase()),
        args: [...BASE, ...forName(r.strategy)],
        // Видеоузлы YouTube: если свой путь молчит, пробуем основной ByeDPI, затем напрямую. Остальным только напрямую.
        fallback: r.domains.includes('googlevideo.com') ? ['main', 'direct'] : ['direct'],
        maxAttempts: r.maxAttempts,
        port: 0,
      })),
    };
    if (!(await this.launchByedpi())) {
      this.spec = null;
      return false;
    }
    const bye = this.bye;

    // Браузер ходит не прямо в ByeDPI, а через переходник: он сам определяет адрес домена через DNS-over-HTTPS.
    // Системный DNS провайдера часто режет или подменяет адреса (в журнале: "byedpi: not resolved: ..."), а ByeDPI
    // использует именно его.
    let front;
    try {
      front = await this.launchFront({});
    } catch (e) {
      this.log('Не удалось запустить DNS-переходник: ' + e.message);
      await this.stopExtras();
      await bye.stop();
      this.bye = null;
      return false;
    }

    try {
      await this.pac.start();
      this.pac.onFetch = (n, since) => {
        if (n <= 3) this.log(`PAC запрошен системой или браузером (${n}-й раз)`);
      };
      this.pac.updateGroups(this.pacGroups(sel, front.ports));
      // Проверяем фактический URL в настройках ОС: после остановки/перезапуска версия PAC меняется.
      await this.applyPacSettings();
    } catch (e) {
      this.log('Не удалось настроить системный прокси: ' + e.message);
      this.pac.update([], 0);
      await this.stopFront();
      await this.stopExtras();
      await bye.stop();
      this.bye = null;
      return false;
    }

    this.running = true;
    const ports = Object.entries(front.ports).map(([k, v]) => `${k}:${v}`).join(' ');
    this.log(`Защита включена. SOCKS5 127.0.0.1 [${ports}] (DNS через DoH) -> ByeDPI :${port}`);
    this.health.start();
    this.emit('changed');
    return true;
  }

  /**
   * Полный macOS transport: system routes -> utun/Hev -> sing-box.
   * TCP -> per-service ByeDPI SOCKS; UDP -> sing-box direct bound to the physical uplink.
   * WhatsApp is the fallback TCP strategy so non-SNI Noise sessions remain covered.
   */
  async startMacUtun(selection) {
    if (process.platform !== 'darwin') {
      this.log('macOS utun доступен только на macOS');
      return false;
    }
    const active = selection.filter((s) => s.strategy !== 'none');
    if (!active.length) {
      this.log('Для utun включите хотя бы один сервис');
      return false;
    }
    this.macosUtunStarting = true;
    try {
      // Remove our stale PAC before installing a system-wide TUN route; preserve the user's original proxy settings.
      if (this.store.get('sysproxyInstalled', false)) {
        await sysproxy.restore(this.store, (m) => this.log(m));
      }
      const physicalIf = physicalInterface();
      const physicalIp = physicalIPv4(physicalIf);
      const physicalGw = physicalGateway();
      this.log('Физический интерфейс для обхода туннеля: ' + physicalIf + ' (' + physicalIp + '), gateway=' + physicalGw);
      this.byedpiEnv = { WT_BIND_INTERFACE: physicalIf };
      const fallback = active.find((s) => s.profile.id === 'whatsapp') || active[0];
      const base = BASE.filter((x) => x !== '-X'); // сохраняем IPv6 в полном TUN-режиме
      const preferred = this.store.get('socksPort', 18080);
      const port = (await canListen(preferred)) ? preferred : await freePort();
      const extras = [];
      // Video CDN gets its own proven TCP strategy and must precede the generic YouTube domain rule.
      if (active.some((s) => s.profile.id === 'youtube')) {
        extras.push({
          id: 'youtube-video',
          name: 'YouTube video CDN (chain-tlsrec)',
          domains: ['googlevideo.com', 'c.youtube.com'],
          args: [...base, ...forName('chain-tlsrec')],
          fallback: ['main'],
          port: 0,
        });
      }
      for (const service of active) {
        if (service === fallback) continue;
        extras.push({
          id: service.profile.id,
          name: service.profile.name,
          domains: service.profile.domains.map((x) => x.toLowerCase()),
          args: [...base, ...buildGroups([service])],
          fallback: ['main'],
          port: 0,
        });
      }
      this.spec = {
        sel: active,
        port,
        args: [...base, ...buildGroups([fallback])],
        extras,
      };
      if (!(await this.launchByedpi())) throw new Error('Не удалось запустить ByeDPI');
      // Hev's mapped DNS preserves the hostname. Resolve it via fixed-IP DoH endpoints
      // bound to the physical address; never fall back to system DNS (which points at mapdns).
      this.front = new DohSocks({
        upstreamPort: this.spec.port,
        routes: this.spec.extras.map((e) => ({
          name: e.name,
          domains: e.domains,
          port: e.port,
          fallback: e.fallback || ['main'],
        })),
        listeners: ['main'],
        log: (m) => this.log(m),
        doh: (name) => dohResolve(name, 3000, 250, physicalIp, 'A'),
        dohWhatsApp: (name) => dohResolveWhatsApp(name, 3000, 700, physicalIp, 'A'),
        doh6: (name) => dohResolve(name, 3000, 250, physicalIp, 'AAAA'),
        ipv6Upstream: true,
        lookup: async () => { throw new Error('system DNS disabled in full utun mode to prevent mapdns recursion'); },
        directFallback: false,
        known: this.store.get('knownGoodIps', {}),
        onKnown: (ips) => this.store.set('knownGoodIps', ips),
      });
      await this.front.start();
      this.socksPort = this.front.port;
      const singboxPort = await freePort();
      const singboxConfig = buildMacUtunSingBoxConfig({
        inboundPort: singboxPort,
        physicalIf,
        tcpProxyPort: this.front.port,
        youtubeEnabled: active.some((s) => s.profile.id === 'youtube'),
      });
      this.macSingBox = new MacUtunSingBox({
        resourcesDir: this.resourcesDir,
        config: singboxConfig,
        log: (m) => this.log(m),
      });
      await this.macSingBox.start();
      const pids = [
        this.bye && this.bye.proc && this.bye.proc.pid,
        ...this.extra.map((x) => x.proc && x.proc.pid),
        this.macSingBox.proc && this.macSingBox.proc.pid,
      ].filter((x) => Number.isInteger(x) && x > 1);
      this.macTun = new MacUtunController({
        resourcesDir: this.resourcesDir,
        userDataPath: this.userDataPath,
        physicalIf,
        physicalIp,
        physicalGateway: physicalGw,
        log: (m) => this.log(m),
        onFailure: (reason) => {
          if (!this.running || this.restarting) return;
          this.log('Авария utun: ' + reason + '; выключаю транспорт и восстанавливаю сеть');
          this.stop().then(() => this.emit('changed')).catch((e) => this.log('Ошибка аварийной остановки utun: ' + e.message));
        },
      });
      await this.macTun.start({ socksPort: this.macSingBox.port, pids, physicalIf, physicalGateway: physicalGw });
      this.socksPort = this.macSingBox.port;
      this.running = true;
      this.macosUtunStarting = false;
      const onExit = (what) => {
        if (!this.running || this.restarting) return;
        this.log(what + ' завершился во время работы utun; выполняю безопасное выключение');
        this.stop().then(() => this.emit('changed')).catch((e) => this.log('Ошибка остановки utun: ' + e.message));
      };
      if (this.macSingBox.proc) this.macSingBox.proc.once('exit', () => onExit('sing-box'));
      this.log('Защита включена: utun -> sing-box; TCP -> ByeDPI; UDP -> физический интерфейс ' + physicalIf);
      this.log('WhatsApp без SNI использует основной TCP-маршрут; YouTube QUIC/UDP 443 отклоняется для TCP fallback.');
      this.emit('changed');
      return true;
    } catch (e) {
      this.log('Не удалось включить macOS utun: ' + e.message);
      if (this.macTun) {
        await this.macTun.stop().catch((x) => this.log('Rollback маршрутов: ' + x.message));
        this.macTun = null;
      }
      if (this.macSingBox) {
        await this.macSingBox.stop().catch(() => {});
        this.macSingBox = null;
      }
      await this.stopFront();
      await this.stopExtras();
      if (this.bye) {
        await this.bye.stop().catch(() => {});
        this.bye = null;
      }
      this.byedpiEnv = {};
      this.macosUtunStarting = false;
      this.spec = null;
      this.running = false;
      return false;
    }
  }

  /** Запускает основной ByeDPI и отдельные ByeDPI маршрутов по this.spec. true, если все поднялись. */
  async launchByedpi() {
    const spec = this.spec;
    const bye = new ByeDpi(this.bin, this.byedpiEnv);
    bye.on('log', (l) => this.log('byedpi: ' + l));
    if (!(await bye.start(spec.port, spec.args))) return false;
    this.bye = bye;
    for (const e of spec.extras) {
      const extra = new ByeDpi(this.bin, this.byedpiEnv);
      extra.on('log', (l) => this.log(`byedpi (${e.name}): ` + l));
      const dport = e.port && (await canListen(e.port)) ? e.port : await freePort();
      if (!(await extra.start(dport, e.args))) {
        this.log(`Не удалось запустить отдельный маршрут ${e.name}`);
        await this.stopExtras();
        await bye.stop();
        this.bye = null;
        return false;
      }
      e.port = dport;
      this.extra.push(extra);
    }
    const onExit = (what) => () => {
      if (this.macosUtunStarting || this.macTun) {
        if (!this.running || this.restarting) return;
        this.log(what + ' завершился во время работы utun; выполняю безопасное выключение');
        this.stop().then(() => this.emit('changed')).catch((e) => this.log('Ошибка остановки utun: ' + e.message));
        return;
      }
      if (this.restarting || !this.running || this.bye !== bye) return;
      this.onUnexpectedExit(what);
    };
    bye.on('exit', onExit('ByeDPI'));
    for (const x of this.extra) x.on('exit', onExit('Отдельный ByeDPI'));
    return true;
  }

  /** Поднимает переходник. prevPorts: порты, которые нужно занять снова (чтобы не менять PAC). */
  async launchFront(prevPorts) {
    const spec = this.spec;
    const front = new DohSocks({
      upstreamPort: spec.port,
      routes: spec.extras.map((e) => ({ name: e.name, domains: e.domains, port: e.port, fallback: e.fallback })),
      listeners: this.listenerLabels(spec.sel),
      log: (m) => this.log(m),
      dohWhatsApp: dohResolveWhatsApp,
      known: this.store.get('knownGoodIps', {}),
      onKnown: (ips) => this.store.set('knownGoodIps', ips),
    });
    await front.start(prevPorts);
    this.front = front;
    this.socksPort = front.port;
    return front;
  }

  /** Перезапуск ByeDPI за работающим SOCKS-переходником; живые локальные listeners не закрываются. */
  async softRestart(reason) {
    if (!this.spec || this.restarting || !this.running) return false;
    this.restarting = true;
    this.log('Перезапуск конвейера: ' + reason);
    try {
      const existingFront = this.front;
      const prev = existingFront ? { ...existingFront.ports } : {};
      const keepFront = !!(
        existingFront &&
        existingFront.servers &&
        existingFront.servers.size === Object.keys(existingFront.ports || {}).length &&
        [...existingFront.servers.values()].every((server) => server.listening)
      );

      // Не закрываем локальные SOCKS listeners при обычном восстановлении ByeDPI:
      // Firefox может надолго исключить PAC-прокси после отказа самого proxy endpoint.
      if (keepFront) existingFront.resetState();
      else if (existingFront) await this.stopFront();

      await this.stopExtras();
      if (this.bye) {
        const b = this.bye;
        this.bye = null;
        await b.stop();
      }
      if (!(await this.launchByedpi())) throw new Error('ByeDPI не запустился');

      if (keepFront) {
        existingFront.upstreamPort = this.spec.port;
        existingFront.routes = this.spec.extras.map((r) => ({
          name: r.name,
          domains: r.domains,
          port: r.port,
          fallback: r.fallback,
        }));
        // Убираем временные ошибки, которые могли накопиться, пока ByeDPI перезапускался.
        existingFront.resetState();
        this.front = existingFront;
        this.socksPort = existingFront.port;
        this.log('Локальные SOCKS-порты сохранены; ByeDPI восстановлен за переходником');
      } else {
        const front = await this.launchFront(prev);
        const samePorts = Object.keys(prev).length === Object.keys(front.ports).length &&
          Object.entries(front.ports).every(([label, port]) => prev[label] === port);
        if (!samePorts) {
          this.pac.updateGroups(this.pacGroups(this.spec.sel, front.ports));
          // Одного обновления содержимого локального PAC недостаточно: ОС могла закэшировать старый URL.
          // Переустанавливаем новую версию URL после смены SOCKS-портов.
          await this.applyPacSettings();
          this.log('Порты переходника изменились, системный PAC обновлён');
        }
      }
      this.log('Конвейер перезапущен');
      return true;
    } catch (e) {
      this.log('Перезапуск не удался: ' + e.message);
      return false;
    } finally {
      this.restarting = false;
    }
  }

  /** Процесс ByeDPI умер сам: пробуем поднять заново (не чаще 3 раз за 5 минут), иначе выключаем защиту. */
  async onUnexpectedExit(what) {
    this.log(`${what} остановился неожиданно`);
    const now = Date.now();
    this.crashes = this.crashes.filter((t) => now - t < 5 * 60 * 1000);
    this.crashes.push(now);
    if (this.crashes.length <= 3 && (await this.softRestart(`${what} завершился сам`))) return;
    this.log('Не удалось восстановить, защита выключена');
    this.running = false;
    this.health.stop();
    this.pac.update([], 0);
    if (this.macTun) {
      const tunnel = this.macTun;
      this.macTun = null;
      await tunnel.stop().catch((e) => this.log('Ошибка восстановления маршрутов utun: ' + e.message));
    }
    if (this.macSingBox) {
      const sb = this.macSingBox;
      this.macSingBox = null;
      await sb.stop().catch(() => {});
    }
    this.byedpiEnv = {};
    await this.stopFront();
    await this.stopExtras();
    if (this.bye) {
      const b = this.bye;
      this.bye = null;
      await b.stop();
    }
    this.emit('changed');
  }

  /** Что проверять сторожу: основной адрес и отдельный media/CDN-маршрут каждого сервиса. */
  healthTargets() {
    if (!this.spec || !this.front) return [];
    const targets = [];
    for (const s of this.spec.sel) {
      if (s.strategy === 'none' || !s.profile.probeHosts.length) continue;
      const id = s.profile.id;
      const basePort = this.front.ports[id] || this.front.port;
      const baseHost = s.profile.probeHosts[0];
      targets.push({ id: id + ':web:' + baseHost, name: s.profile.name + ' — основной', host: baseHost, port: basePort });

      let mediaHost = '';
      let mediaPort = basePort;
      if (id === 'youtube') {
        mediaPort = this.front.ports['youtube-video'] || basePort;
        mediaHost = this.front.healthHosts('youtube-video').find((h) => h.endsWith('googlevideo.com') || h.endsWith('c.youtube.com')) ||
          s.profile.probeHosts.find((h) => h.endsWith('googlevideo.com')) || '';
      } else if (id === 'instagram') {
        mediaHost = this.front.healthHosts('instagram').find((h) => h !== baseHost && (h.endsWith('cdninstagram.com') || h.endsWith('fbcdn.net'))) ||
          s.profile.probeHosts.find((h) => h.startsWith('static.') && h.endsWith('cdninstagram.com')) || '';
      } else if (id === 'whatsapp') {
        mediaHost = this.front.healthHosts('whatsapp').find((h) => h !== baseHost && (h.endsWith('whatsapp.net') || h.endsWith('whatsapp.com'))) ||
          s.profile.probeHosts.find((h) => h.endsWith('whatsapp.net')) || '';
      }
      if (mediaHost && mediaHost !== baseHost) {
        targets.push({ id: id + ':media:' + mediaHost, name: s.profile.name + ' — CDN/медиа', host: mediaHost, port: mediaPort });
      }
    }
    return targets;
  }

  /** Состояние для журнала в момент сбоя. */
  describeState() {
    const out = [];
    const alive = (b) => (b && !b.exited ? 'работает' : 'НЕ работает');
    out.push(`ByeDPI основной: ${alive(this.bye)}; отдельных: ${this.extra.length}, из них работают ${this.extra.filter((x) => !x.exited).length}`);
    if (this.front) {
      const sn = this.front.snapshot();
      const per = Object.entries(sn.byLabel).map(([k, v]) => `${k}=${v.n}${v.stalled ? '(без ответа ' + v.stalled + ')' : ''}`).join(' ') || 'нет';
      out.push(`Соединения: ${sn.total} (${per}); самое старое ${Math.round(sn.oldestMs / 1000)} с`);
      out.push(`Порты: ${Object.entries(sn.ports).map(([k, v]) => `${k}:${v}`).join(' ')}`);
      const c = sn.counters;
      out.push(`Счётчики: принято ${this.front.seq}, без ответа ${c.silent}, выиграли запасные пути ${c.hedgeWins} (напрямую ${c.directWins}), закрыто за простой ${c.killedIdle}, за зависание ${c.killedStalled}, быстрых отказов мёртвым узлам ${c.fastFail || 0}`);
      const d = sn.doh;
      const ago = (t) => (t ? Math.round((Date.now() - t) / 1000) + ' с назад' : 'не было');
      out.push(`DoH: успешно ${d.ok}, ошибок ${d.fail}${d.lastErr ? ' (' + d.lastErr + ')' : ''}, последний успех ${ago(d.lastOk)}, из кэша про запас ${d.stale}, системный DNS ${d.system}`);
    }
    out.push(`PAC запрошен ${this.pac.fetches} раз, последний ${this.pac.lastFetch ? Math.round((Date.now() - this.pac.lastFetch) / 1000) + ' с назад' : 'никогда'}`);
    const healthEntries = Object.entries(this.health.results || {});
    if (healthEntries.length) {
      const summary = healthEntries.map(([id, r]) => `${id}: ${r.ok ? 'HTTP ' + (r.statusCode || '?') + ' (' + r.ms + ' мс)' : (r.why || 'нет ответа')}`).join('; ');
      out.push('HTTP-проверки маршрутов: ' + summary);
    }
    out.push(`Максимальная задержка цикла событий: ${this.health.maxLag} мс`);
    sysproxy.quickCheck(this.pac.url).then((r) => this.log('  Системный прокси: ' + (r.ok ? 'наш PAC активен' : 'ИЗМЕНЁН: ' + r.detail) + (r.manual && r.manual.length ? '; заданы ручные прокси: ' + r.manual.join(', ') : '')));
    return out;
  }

  /** Событие системы (сон, пробуждение, блокировка экрана): в журнал и внеочередная проверка связи. */
  noteSystem(name) {
    const text = { resume: 'пробуждение после сна', 'unlock-screen': 'экран разблокирован' }[name] || name;
    this.log('Система: ' + text);
    if (name === 'resume' || name === 'unlock-screen') this.health.kick(5000);
  }

  /** Windows winws работает на уровне пакетов через WinDivert, без локального SOCKS/PAC. */
  async startWinws(selection, mode = 'zapret-winws') {
    const activeSelection = selection.filter((s) => s.strategy !== 'none');
    if (!activeSelection.length) {
      this.log('Для winws включите хотя бы один сервис.');
      return false;
    }
    const proc = new WinwsEngineProcess({ resourcesDir: this.resourcesDir, mode, log: (m) => this.log(m) });
    if (!(await proc.start(activeSelection))) return false;
    this.winwsProc = proc;
    // Если PAC уже был включён предыдущим движком, оставляем его в режиме DIRECT.
    this.pac.update([], 0);
    proc.once('exit', () => {
      if (this.winwsProc !== proc || !this.running) return;
      this.log('zapret winws завершился; защита выключена');
      this.running = false;
      this.winwsProc = null;
      proc.stop();
      this.emit('changed');
    });
    this.running = true;
    this.socksPort = 0;
    this.log('Защита включена: zapret winws + WinDivert; выбранные домены фильтруются на уровне TCP/443 и QUIC Initial.');
    this.log('WinDivert требует подтверждения UAC. Для QUIC используется fake Initial; произвольный UDP и UDP-звонки не обрабатываются.');
    this.emit('changed');
    return true;
  }

  /** Запуск нативного TCP-движка через общий DoH SOCKS + PAC слой. */
  async startNative(selection, mode) {
    if (!['tpws', 'tpws-disorder', 'singbox-record', 'singbox-fragment'].includes(mode)) {
      this.log('Неизвестный движок: ' + mode);
      return false;
    }
    const activeSelection = selection.filter((s) => s.strategy !== 'none');
    if (!activeSelection.length) {
      this.log('Для выбранного движка включите хотя бы одну стратегию сервиса.');
      return false;
    }
    const preferred = this.store.get('socksPort', 18080);
    const port = (await canListen(preferred)) ? preferred : await freePort();
    if (port !== preferred) this.log(`Порт ${preferred} занят, используется ${port}`);

    const proc = new NativeEngineProcess({
      resourcesDir: this.resourcesDir,
      mode,
      log: (m) => this.log(m),
    });
    if (!(await proc.start(port, activeSelection))) return false;
    this.nativeProc = proc;

    const front = new DohSocks({ upstreamPort: port, log: (m) => this.log(m) });
    try {
      await front.start();
      this.front = front;
      this.socksPort = front.port;
      await this.pac.start();
      this.pac.update(activeSelection.flatMap((s) => s.profile.domains), front.port);
      let state = await sysproxy.check(this.pac.url);
      if (!state.ok) {
        await sysproxy.install(this.pac.url, this.store, (m) => this.log(m));
        state = await sysproxy.check(this.pac.url);
      }
      if (!state.ok) throw new Error('система не приняла настройку прокси (' + state.detail + ')');
    } catch (e) {
      this.log('Не удалось включить ' + mode + ': ' + e.message);
      this.pac.update([], 0);
      await this.stopFront();
      await proc.stop();
      this.nativeProc = null;
      return false;
    }

    proc.once('exit', () => {
      if (this.nativeProc !== proc || !this.running) return;
      this.log(mode + ' неожиданно остановился, защита выключена');
      this.running = false;
      this.pac.update([], 0);
      this.stopFront();
      proc.stop();
      this.nativeProc = null;
      this.emit('changed');
    });
    this.running = true;
    this.log(`Защита включена: ${mode}; SOCKS5 127.0.0.1:${front.port} -> ${mode} :${port}`);
    if (mode === 'tpws') this.log('Ограничение tpws: только TCP; UDP/QUIC и UDP-звонки не проходят через этот движок.');
    if (mode.startsWith('singbox')) this.log('sing-box фрагментирует TLS только для доменов выбранных сервисов; это не IP/UDP-обход.');
    this.emit('changed');
    return true;
  }

  async stopExtras() {
    const list = this.extra;
    this.extra = [];
    await Promise.all(list.map((x) => x.stop().catch(() => {})));
  }

  async stopFront() {
    const f = this.front;
    this.front = null;
    if (f) await f.stop().catch(() => {});
  }

  /** Выключает защиту. Системная настройка PAC остаётся, но отдаёт "напрямую" для всех адресов. */
  async stop() {
    const wasRunning = this.running || this.bye || this.nativeProc || this.winwsProc;
    this.running = false;
    this.health.stop();
    this.pac.update([], 0);
    await this.stopFront();
    await this.stopExtras();
    if (this.nativeProc) {
      const p = this.nativeProc;
      this.nativeProc = null;
      await p.stop();
    }
    if (this.winwsProc) {
      const p = this.winwsProc;
      this.winwsProc = null;
      await p.stop();
    }
    if (this.bye) {
      const b = this.bye;
      this.bye = null;
      await b.stop();
    }
    if (wasRunning) this.log('Защита выключена');
    this.emit('changed');
  }

  /** Полное завершение: остановка, возврат системных настроек, закрытие PAC-сервера. */
  async shutdown() {
    await this.stop();
    try {
      await sysproxy.restore(this.store, (m) => this.log(m));
    } catch (e) {
      this.log('Не удалось вернуть системные настройки прокси: ' + e.message);
    }
    await this.pac.stop();
  }
}

module.exports = { Engine, ByeDpi, binaryPath, freePort, canListen, buildRouteSpecs };
