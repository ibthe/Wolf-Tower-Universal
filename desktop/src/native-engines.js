const { spawn, execFileSync } = require('child_process');
const EventEmitter = require('events');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function executable(resourcesDir, name) {
  const ext = process.platform === 'win32' ? '.exe' : '';
  return path.join(resourcesDir, 'bin', process.platform, name + ext);
}

/** True only when the complete Windows packet-engine runtime is bundled. */
function hasWinwsSupport(resourcesDir, platform = process.platform) {
  if (platform !== 'win32') return false;
  const binDir = path.join(resourcesDir, 'bin', 'win32');
  return fs.existsSync(path.join(resourcesDir, 'winws-runner.ps1')) &&
    ['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll', 'quic_initial_www_google_com.bin']
      .every((name) => fs.existsSync(path.join(binDir, name)));
}

/** Prefer packet-level Windows routing when fully bundled; otherwise keep portable ByeDPI. */
function defaultDesktopEngine(resourcesDir, platform = process.platform) {
  return hasWinwsSupport(resourcesDir, platform) ? 'zapret-winws' : 'byedpi';
}

/**
 * Migrate pre-engine-selector installs to the Windows packet engine once.
 * A user's explicit choice made in the current selector is preserved.
 */
function effectiveDesktopEngine(store, resourcesDir, platform = process.platform) {
  const explicit = store.get('desktopEngineExplicit', false) === true;
  const saved = store.get('desktopEngine', null);
  if (explicit && typeof saved === 'string') return saved;
  // Preserve prior non-ByeDPI selections; only migrate the legacy default/ambiguous ByeDPI value.
  if (typeof saved === 'string' && saved !== 'byedpi') return saved;
  return defaultDesktopEngine(resourcesDir, platform);
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const finish = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(150, () => finish(false));
    socket.once('connect', () => finish(true));
    socket.once('error', () => finish(false));
  });
}

function uniqueDomains(selection) {
  return [...new Set(selection.filter((x) => x.strategy !== 'none').flatMap((x) => x.profile.domains || []).map((x) => String(x).toLowerCase()).filter((x) => /^[a-z0-9.-]+$/.test(x)))];
}

function buildTpwsArgs(port, mode = 'tpws') {
  if (!['tpws', 'tpws-disorder'].includes(mode)) throw new Error('Неизвестная стратегия tpws: ' + mode);
  const args = ['--socks', '--bind-addr=127.0.0.1', '--port=' + port, '--split-pos=1'];
  if (mode === 'tpws-disorder') args.push('--disorder');
  return args;
}

/** sing-box 1.12.x config for a local mixed SOCKS inbound and domain-scoped TLS fragmentation. */
function buildSingBoxConfig(port, domains, mode) {
  if (!['record-fragment', 'tls-fragment'].includes(mode)) throw new Error('Неизвестный режим sing-box: ' + mode);
  const rules = [{ action: 'sniff' }];
  if (domains.length) {
    const opts = mode === 'record-fragment'
      ? { action: 'route-options', tls_record_fragment: true }
      : { action: 'route-options', tls_fragment: true, tls_fragment_fallback_delay: '500ms' };
    rules.push({ domain_suffix: domains, ...opts });
  }
  return {
    log: { level: 'info', timestamp: true },
    inbounds: [{ type: 'mixed', tag: 'in', listen: '127.0.0.1', listen_port: port }],
    outbounds: [{ type: 'direct', tag: 'direct' }],
    route: { rules, final: 'direct' },
  };
}

/** Managed tpws / sing-box subprocess with explicit readiness and deterministic cleanup. */
class NativeEngineProcess extends EventEmitter {
  constructor({ resourcesDir, mode, log = () => {} }) {
    super();
    this.resourcesDir = resourcesDir;
    this.mode = mode;
    this.log = log;
    this.proc = null;
    this.exited = true;
    this.lastError = '';
    this.configPath = '';
  }

  prepareBinary(bin) {
    if (process.platform === 'win32') return;
    fs.chmodSync(bin, 0o755);
    if (process.platform === 'darwin') {
      try { execFileSync('xattr', ['-d', 'com.apple.quarantine', bin], { stdio: 'ignore' }); } catch (_) {}
      try { execFileSync('codesign', ['--force', '--sign', '-', bin], { stdio: 'ignore' }); } catch (_) {}
    }
  }

  command(port, selection) {
    if (this.mode === 'tpws' || this.mode === 'tpws-disorder') {
      const bin = executable(this.resourcesDir, 'tpws');
      if (!fs.existsSync(bin)) throw new Error('В сборке отсутствует zapret tpws: ' + bin);
      this.prepareBinary(bin);
      // Без --split-any-protocol: tpws обрабатывает распознанные HTTP/TLS, не портит произвольные TCP-протоколы.
      return { bin, args: buildTpwsArgs(port, this.mode) };
    }
    const bin = executable(this.resourcesDir, 'sing-box');
    if (!fs.existsSync(bin)) throw new Error('В сборке отсутствует sing-box: ' + bin);
    this.prepareBinary(bin);
    const mode = this.mode === 'singbox-fragment' ? 'tls-fragment' : 'record-fragment';
    const config = buildSingBoxConfig(port, uniqueDomains(selection), mode);
    this.configPath = path.join(os.tmpdir(), 'wolf-tower-singbox-' + process.pid + '-' + Date.now() + '.json');
    fs.writeFileSync(this.configPath, JSON.stringify(config, null, 2), { mode: 0o600 });
    try {
      execFileSync(bin, ['check', '-c', this.configPath], { windowsHide: true, timeout: 15000, stdio: 'pipe' });
    } catch (e) {
      const detail = String(e.stderr || e.stdout || e.message).trim();
      throw new Error('sing-box отклонил конфигурацию: ' + detail);
    }
    return { bin, args: ['run', '-c', this.configPath] };
  }

  async start(port, selection) {
    let spec;
    try { spec = this.command(port, selection); }
    catch (e) { this.lastError = e.message; this.log(e.message); return false; }
    this.log('Запуск ' + this.mode + ': ' + spec.bin + ' ' + spec.args.join(' '));
    try {
      this.proc = spawn(spec.bin, spec.args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) {
      this.lastError = e.message;
      this.cleanupConfig();
      return false;
    }
    this.exited = false;
    this.proc.stdout.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((x) => this.log('native: ' + x)));
    this.proc.stderr.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((x) => this.log('native: ' + x)));
    this.proc.once('error', (e) => { this.exited = true; this.lastError = e.message; this.emit('exit', null); });
    this.proc.once('exit', (code, signal) => { this.exited = true; this.emit('exit', code, signal); });
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      if (this.exited) {
        this.lastError = this.lastError || ('процесс завершился (код ' + this.proc.exitCode + ')');
        await this.stop();
        return false;
      }
      if (await canConnect(port)) return true;
      await sleep(100);
    }
    this.lastError = 'локальный SOCKS-порт ' + port + ' не открылся за 5 секунд';
    await this.stop();
    return false;
  }

  cleanupConfig() {
    if (this.configPath) {
      try { fs.unlinkSync(this.configPath); } catch (_) {}
      this.configPath = '';
    }
  }

  async stop() {
    const p = this.proc;
    this.proc = null;
    if (p && !this.exited) {
      const exited = new Promise((resolve) => p.once('exit', resolve));
      try { p.kill(); } catch (_) {}
      const done = await Promise.race([exited.then(() => true), sleep(900).then(() => false)]);
      if (!done) {
        try { p.kill('SIGKILL'); } catch (_) {}
        await Promise.race([exited, sleep(1000)]);
      }
    }
    this.exited = true;
    this.cleanupConfig();
  }
}


function buildWinwsArgs(hostlistPath, quicSamplePath, mode = 'zapret-winws') {
  if (!['zapret-winws', 'zapret-winws-disorder'].includes(mode)) throw new Error('Неизвестная стратегия winws: ' + mode);
  const tcpDesync = mode === 'zapret-winws-disorder' ? 'disorder' : 'split';
  return [
    '--wf-tcp=443',
    '--wf-udp=443',
    '--filter-tcp=443',
    '--hostlist=' + hostlistPath,
    '--dpi-desync=' + tcpDesync,
    '--dpi-desync-split-pos=1',
    '--new',
    '--filter-l7=quic',
    '--hostlist=' + hostlistPath,
    '--dpi-desync=fake',
    '--dpi-desync-repeats=6',
    '--dpi-desync-fake-quic=' + quicSamplePath,
  ];
}

/**
 * Windows-only packet engine. winws uses WinDivert and must run elevated;
 * a short-lived PowerShell runner owns the elevated child and watches a heartbeat
 * so winws is stopped even if Wolf Tower crashes.
 */
class WinwsEngineProcess extends EventEmitter {
  constructor({ resourcesDir, mode = 'zapret-winws', log = () => {} }) {
    super();
    this.resourcesDir = resourcesDir;
    this.mode = mode;
    this.log = log;
    this.tempDir = '';
    this.statusPath = '';
    this.stopPath = '';
    this.heartbeatPath = '';
    this.logPath = '';
    this.pollTimer = null;
    this.launcher = null;
    this.launcherExited = false;
    this.launcherError = '';
    this.stopping = false;
    this.logOffset = 0;
    this.logErrOffset = 0;
    this.lastStatus = '';
  }

  readStatus() {
    try { return fs.readFileSync(this.statusPath, 'utf8').replace(String.fromCharCode(0xFEFF), '').trim(); } catch (_) { return ''; }
  }

  tailLog(file, offsetKey) {
    try {
      const data = fs.readFileSync(file);
      const key = offsetKey === 'out' ? 'logOffset' : 'logErrOffset';
      const chunk = data.subarray(this[key]);
      this[key] = data.length;
      if (chunk.length) String(chunk).split(/\\r?\\n/).filter(Boolean).forEach((line) => this.log('winws: ' + line));
    } catch (_) {}
  }

  startPolling() {
    this.pollTimer = setInterval(() => {
      try { fs.writeFileSync(this.heartbeatPath, String(Date.now()), 'utf8'); } catch (_) {}
      this.tailLog(this.logPath, 'out');
      this.tailLog(this.logPath + '.err', 'err');
      const status = this.readStatus();
      if (status && status !== this.lastStatus) {
        this.lastStatus = status;
        if (status === 'stopped' && !this.stopping) this.emit('exit', null);
        if (status.startsWith('error:') && !this.stopping) {
          this.log(status);
          this.emit('exit', null);
        }
      }
    }, 400);
  }

  async start(selection) {
    if (process.platform !== 'win32') {
      this.log('zapret winws доступен только в Windows.');
      return false;
    }
    const binDir = path.join(this.resourcesDir, 'bin', 'win32');
    if (!fs.existsSync(path.join(this.resourcesDir, 'winws-runner.ps1'))) {
      this.log('В сборке отсутствует внешний PowerShell runner WinDivert.');
      return false;
    }
    for (const name of ['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll', 'quic_initial_www_google_com.bin']) {
      if (!fs.existsSync(path.join(binDir, name))) {
        this.log('В сборке отсутствует компонент WinDivert: ' + name);
        return false;
      }
    }
    const domains = uniqueDomains(selection);
    if (!domains.length) {
      this.log('Для winws не выбраны домены сервисов.');
      return false;
    }
    this.tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wolf-tower-winws-'));
    const hostlist = path.join(this.tempDir, 'hosts.txt');
    const argsPath = path.join(this.tempDir, 'args.json');
    this.stopPath = path.join(this.tempDir, 'stop');
    this.heartbeatPath = path.join(this.tempDir, 'heartbeat');
    this.statusPath = path.join(this.tempDir, 'status.txt');
    this.logPath = path.join(this.tempDir, 'winws.log');
    fs.writeFileSync(hostlist, domains.join('\n') + '\n', 'utf8');
    const quicSample = path.join(binDir, 'quic_initial_www_google_com.bin');
    fs.writeFileSync(argsPath, JSON.stringify(buildWinwsArgs(hostlist, quicSample, this.mode)), 'utf8');
    fs.writeFileSync(this.heartbeatPath, String(Date.now()), 'utf8');

    this.log('Запрашиваю UAC для WinDivert. Разрешите запуск драйвера, чтобы включить zapret winws.');
    this.log('WinDivert перехватывает выбранные домены на уровне сетевых пакетов; сторонние VPN и другие packet-filter драйверы могут конфликтовать.');
    const runner = path.join(this.resourcesDir, 'winws-runner.ps1');
    const command = `
      $ErrorActionPreference = "Stop";
      $runnerArgs = @("-NoProfile", "-ExecutionPolicy", "Bypass", "-File", $env:WT_RUNNER,
        "-BinDir", $env:WT_BIN_DIR, "-ArgsFile", $env:WT_ARGS_FILE,
        "-StopFile", $env:WT_STOP_FILE, "-HeartbeatFile", $env:WT_HEARTBEAT_FILE,
        "-StatusFile", $env:WT_STATUS_FILE, "-LogFile", $env:WT_LOG_FILE);
      $argLine = ($runnerArgs | ForEach-Object { '"' + $_ + '"' }) -join " ";
      Start-Process -FilePath "powershell.exe" -Verb RunAs -WindowStyle Hidden -ArgumentList $argLine
    `;
    try {
      this.launcher = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], {
        windowsHide: true,
        env: {
          ...process.env,
          WT_RUNNER: runner,
          WT_BIN_DIR: binDir,
          WT_ARGS_FILE: argsPath,
          WT_STOP_FILE: this.stopPath,
          WT_HEARTBEAT_FILE: this.heartbeatPath,
          WT_STATUS_FILE: this.statusPath,
          WT_LOG_FILE: this.logPath,
        },
        stdio: ['ignore', 'ignore', 'pipe'],
      });
      this.launcher.stderr.on('data', (d) => { this.launcherError += String(d); });
      this.launcher.once('error', (e) => { this.launcherError += e.message; this.launcherExited = true; });
      this.launcher.once('exit', () => { this.launcherExited = true; });
    } catch (e) {
      this.lastError = e.message;
      this.log('Не удалось запросить права администратора для WinDivert: ' + this.lastError);
      this.cleanup();
      return false;
    }

    const deadline = Date.now() + 60000;
    while (Date.now() < deadline) {
      try { fs.writeFileSync(this.heartbeatPath, String(Date.now()), 'utf8'); } catch (_) {}
      const status = this.readStatus();
      if (status.startsWith('running:')) {
        this.log('winws запущен с правами администратора, PID ' + status.slice(8));
        this.startPolling();
        return true;
      }
      if (status.startsWith('error:')) {
        this.lastError = status.slice(6);
        this.log('winws: ' + this.lastError);
        this.tailLog(this.logPath, 'out');
        this.tailLog(this.logPath + '.err', 'err');
        this.cleanup();
        return false;
      }
      if (status === 'stopped') {
        this.lastError = 'winws завершился сразу после запуска; проверьте журнал и совместимость WinDivert';
        this.tailLog(this.logPath, 'out');
        this.tailLog(this.logPath + '.err', 'err');
        this.log(this.lastError);
        this.cleanup();
        return false;
      }
      if (this.launcherExited && !status && Date.now() > deadline - 45000) {
        this.lastError = this.launcherError.trim() || 'запуск повышенного процесса отменён или завершился без статуса';
        this.log('WinDivert: ' + this.lastError);
        this.cleanup();
        return false;
      }
      await sleep(250);
    }
    this.lastError = 'не получено подтверждение запуска winws; проверьте запрос UAC';
    this.log(this.lastError);
    await this.stop();
    return false;
  }

  async stop() {
    this.stopping = true;
    if (this.pollTimer) clearInterval(this.pollTimer);
    this.pollTimer = null;
    if (this.launcher && !this.launcherExited) { try { this.launcher.kill(); } catch (_) {} }
    this.launcher = null;
    try { fs.writeFileSync(this.stopPath, 'stop'); } catch (_) {}
    const deadline = Date.now() + 7000;
    while (Date.now() < deadline) {
      if (this.readStatus() === 'stopped') break;
      await sleep(200);
    }
    this.cleanup();
    this.stopping = false;
  }

  cleanup() {
    if (this.tempDir) {
      try { fs.rmSync(this.tempDir, { recursive: true, force: true }); } catch (_) {}
      this.tempDir = '';
    }
  }
}

module.exports = { NativeEngineProcess, WinwsEngineProcess, buildSingBoxConfig, buildTpwsArgs, buildWinwsArgs, uniqueDomains, executable, hasWinwsSupport, defaultDesktopEngine, effectiveDesktopEngine };
