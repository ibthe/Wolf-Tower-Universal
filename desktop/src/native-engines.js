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
    if (this.mode === 'tpws') {
      const bin = executable(this.resourcesDir, 'tpws');
      if (!fs.existsSync(bin)) throw new Error('В сборке отсутствует zapret tpws: ' + bin);
      this.prepareBinary(bin);
      // Без --split-any-protocol: tpws обрабатывает распознанные HTTP/TLS, не портит произвольные TCP-протоколы.
      return { bin, args: ['--socks', '--bind-addr=127.0.0.1', '--port=' + port, '--split-pos=1'] };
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

module.exports = { NativeEngineProcess, buildSingBoxConfig, uniqueDomains, executable };
