const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { execFile } = require('child_process');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function physicalInterface() {
  const out = execFileSync('route', ['-n', 'get', '-inet', 'default'], { encoding: 'utf8', timeout: 5000 });
  const match = out.match(/^\s*interface:\s*(\S+)/m);
  if (!match || !/^[a-z0-9_.-]+$/i.test(match[1])) {
    throw new Error('Не удалось определить физический интерфейс текущего маршрута IPv4');
  }
  if (match[1].startsWith('utun')) throw new Error('Текущий default route уже указывает на utun; сначала восстановите прежний маршрут');
  if (!physicalInterfaceActive(match[1])) throw new Error('Физический интерфейс ' + match[1] + ' сейчас неактивен');
  return match[1];
}

function physicalRoute() {
  const out = execFileSync('netstat', ['-rn', '-f', 'inet'], { encoding: 'utf8', timeout: 5000 });
  for (const line of out.split(/\r?\n/)) {
    const columns = line.trim().split(/\s+/);
    if (columns[0] === 'default' && columns.length >= 4 && !String(columns[3]).startsWith('utun')) {
      return { gateway: columns[1], interface: columns[3] };
    }
  }
  throw new Error('Не удалось определить текущий физический default route');
}

function physicalGateway() {
  const out = execFileSync('route', ['-n', 'get', '-inet', 'default'], { encoding: 'utf8', timeout: 5000 });
  const match = out.match(/^\s*gateway:\s*(\S+)/m);
  if (!match || !/^\d+\.\d+\.\d+\.\d+$/.test(match[1])) {
    throw new Error('Не удалось определить IPv4-шлюз физического интерфейса для исключений DoH');
  }
  return match[1];
}

function physicalInterfaceActive(name) {
  try {
    const out = execFileSync('ifconfig', [name], { encoding: 'utf8', timeout: 3000 });
    return /status:\s*active/i.test(out);
  } catch (_) {
    return false;
  }
}

function physicalIPv4(name) {
  const out = execFileSync('ifconfig', [name], { encoding: 'utf8', timeout: 3000 });
  const matches = [...out.matchAll(/\binet\s+(\d+\.\d+\.\d+\.\d+)/g)].map((x) => x[1]);
  const address = matches.find((x) => !x.startsWith('127.'));
  if (!address) throw new Error('На физическом интерфейсе ' + name + ' нет IPv4-адреса для привязки DoH');
  return address;
}

function buildMacUtunSingBoxConfig({ inboundPort, physicalIf, tcpProxyPort, youtubeEnabled = false }) {
  for (const [name, value] of [['SOCKS-порт sing-box', inboundPort], ['TCP front port', tcpProxyPort]]) {
    if (!Number.isInteger(value) || value < 1 || value > 65535) throw new Error('Некорректный ' + name);
  }
  if (!/^[a-z0-9_.-]+$/i.test(physicalIf)) throw new Error('Некорректное имя физического интерфейса');
  const rules = [{ action: 'sniff' }];
  if (youtubeEnabled) {
    rules.push({
      domain_suffix: ['googlevideo.com', 'c.youtube.com'],
      network: 'udp',
      port: 443,
      action: 'reject',
    });
  }
  rules.push({ network: 'tcp', outbound: 'tcp-proxy' });
  rules.push({ network: 'udp', outbound: 'udp-direct' });
  return {
    log: { level: 'info', timestamp: true },
    dns: {
      servers: [{
        type: 'https',
        tag: 'physical-doh',
        server: '1.1.1.1',
        server_port: 443,
        path: '/dns-query',
        tls: { enabled: true, server_name: 'cloudflare-dns.com' },
        bind_interface: physicalIf,
      }],
      final: 'physical-doh',
      strategy: 'prefer_ipv4',
    },
    inbounds: [{ type: 'mixed', tag: 'wolf-tun-in', listen: '127.0.0.1', listen_port: inboundPort }],
    outbounds: [
      { type: 'socks', tag: 'tcp-proxy', server: '127.0.0.1', server_port: tcpProxyPort, version: '5' },
      { type: 'direct', tag: 'udp-direct', bind_interface: physicalIf },
    ],
    route: { rules, final: 'udp-direct' },
  };
}

function buildHevConfig({ socksPort, interfaceName = 'utun0' }) {
  if (!Number.isInteger(socksPort) || socksPort < 1 || socksPort > 65535) throw new Error('Некорректный SOCKS-порт Hev');
  if (!/^utun\d+$/.test(interfaceName)) throw new Error('Некорректное имя utun');
  return [
    'tunnel:',
    '  name: ' + interfaceName,
    '  mtu: 1500',
    '  ipv4: 198.18.0.1',
    "  ipv6: 'fc00::1'",
    "  icmp: 'off'",
    'socks5:',
    '  address: 127.0.0.1',
    '  port: ' + socksPort,
    "  udp: 'udp'",
    'mapdns:',
    '  address: 198.18.0.2',
    '  port: 53',
    '  network: 100.64.0.0',
    '  netmask: 255.192.0.0',
    '  cache-size: 10000',
    'misc:',
    '  connect-timeout: 10000',
    '  tcp-read-write-timeout: 300000',
    '  udp-read-write-timeout: 60000',
    "  log-level: 'info'",
    '  limit-nofile: 65535',
    '',
  ].join('\n');
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

function canConnect(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok) => { socket.destroy(); resolve(ok); };
    socket.setTimeout(200, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

function shellQuote(value) {
  return "'" + String(value).replace(/'/g, "'\\''") + "'";
}

function appleQuote(value) {
  return String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

class MacUtunSingBox {
  constructor({ resourcesDir, config, log = () => {} }) {
    this.resourcesDir = resourcesDir;
    this.config = config;
    this.log = log;
    this.proc = null;
    this.exited = true;
    this.configPath = '';
    this.port = 0;
  }

  async start() {
    const bin = path.join(this.resourcesDir, 'bin', 'darwin', 'sing-box');
    if (!fs.existsSync(bin)) throw new Error('В сборке отсутствует sing-box: ' + bin);
    fs.chmodSync(bin, 0o755);
    try { execFileSync('xattr', ['-d', 'com.apple.quarantine', bin], { stdio: 'ignore' }); } catch (_) {}
    try { execFileSync('codesign', ['--force', '--sign', '-', bin], { stdio: 'ignore' }); } catch (_) {}
    this.port = this.config.inbounds[0].listen_port || await freePort();
    this.config.inbounds[0].listen_port = this.port;
    this.configPath = path.join(os.tmpdir(), 'wolf-tower-utun-singbox-' + process.pid + '-' + Date.now() + '.json');
    fs.writeFileSync(this.configPath, JSON.stringify(this.config, null, 2), { mode: 0o600 });
    try {
      execFileSync(bin, ['check', '-c', this.configPath], { timeout: 15000, stdio: 'pipe' });
    } catch (e) {
      const detail = String(e.stderr || e.stdout || e.message).trim();
      this.cleanup();
      throw new Error('sing-box отклонил utun-конфигурацию: ' + detail);
    }
    this.proc = spawn(bin, ['run', '-c', this.configPath], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    this.exited = false;
    this.proc.stdout.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((x) => this.log('sing-box: ' + x)));
    this.proc.stderr.on('data', (d) => String(d).split(/\r?\n/).filter(Boolean).forEach((x) => this.log('sing-box: ' + x)));
    this.proc.once('error', (e) => { this.exited = true; this.log('sing-box error: ' + e.message); });
    this.proc.once('exit', (code, signal) => { this.exited = true; this.log('sing-box exit: ' + (signal || code)); });
    const until = Date.now() + 6000;
    while (Date.now() < until) {
      if (this.exited) throw new Error('sing-box завершился до открытия SOCKS-порта');
      if (await canConnect(this.port)) return this.port;
      await sleep(100);
    }
    throw new Error('sing-box не открыл локальный SOCKS-порт за 6 секунд');
  }

  cleanup() {
    if (this.configPath) {
      try { fs.unlinkSync(this.configPath); } catch (_) {}
      this.configPath = '';
    }
  }

  async stop() {
    const proc = this.proc;
    this.proc = null;
    if (proc && !this.exited) {
      const ended = new Promise((resolve) => proc.once('exit', resolve));
      try { proc.kill('SIGTERM'); } catch (_) {}
      if (!(await Promise.race([ended.then(() => true), sleep(1000).then(() => false)]))) {
        try { proc.kill('SIGKILL'); } catch (_) {}
        await Promise.race([ended, sleep(1000)]);
      }
    }
    this.exited = true;
    this.cleanup();
  }
}

class MacUtunController {
  constructor({ resourcesDir, userDataPath, physicalIf, physicalIp, physicalGateway: gateway, log = () => {}, onFailure = () => {} }) {
    this.resourcesDir = resourcesDir;
    this.userDataPath = userDataPath;
    this.physicalIf = physicalIf;
    this.physicalIp = physicalIp;
    this.physicalGateway = gateway;
    this.log = log;
    this.onFailure = onFailure;
    this.stateDir = path.join(userDataPath, 'macos-utun');
    this.heartbeatPath = path.join(this.stateDir, 'heartbeat');
    this.stopPath = path.join(this.stateDir, 'stop');
    this.statePath = path.join(this.stateDir, 'state');
    this.pidsPath = path.join(this.stateDir, 'managed-pids');
    this.configPath = path.join(this.stateDir, 'hev.yml');
    this.logPath = path.join(this.stateDir, 'supervisor.log');
    this.helperPath = path.join(resourcesDir, 'bin', 'darwin', 'macos-utun-supervisor.sh');
    this.heartbeatTimer = null;
    this.active = false;
  }

  state() {
    try { return fs.readFileSync(this.statePath, 'utf8').trim(); } catch (_) { return ''; }
  }

  supervisorAlive() {
    try {
      const pid = Number(fs.readFileSync(path.join(this.stateDir, 'supervisor.pid'), 'utf8').trim());
      if (!Number.isInteger(pid) || pid < 2) return false;
      const command = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3000 });
      return command.includes('macos-utun-supervisor.sh') && command.includes('supervise');
    } catch (_) {
      return false;
    }
  }

  recover() {
    const command = '/bin/bash ' + [this.helperPath, 'recover', this.stateDir, this.pidsPath].map(shellQuote).join(' ');
    const script = 'do shell script "' + appleQuote(command) + '" with administrator privileges';
    execFileSync('osascript', ['-e', script], { timeout: 30000, stdio: 'pipe' });
  }

  heartbeat() {
    try { fs.writeFileSync(this.heartbeatPath, String(Date.now()), { mode: 0o600 }); } catch (_) {}
  }

  async start({ socksPort, pids = [], physicalIf, physicalGateway: gateway }) {
    if (process.platform !== 'darwin') throw new Error('utun доступен только на macOS');
    if (!fs.existsSync(this.helperPath)) throw new Error('В сборке отсутствует macOS utun supervisor');
    const hevBin = path.join(this.resourcesDir, 'bin', 'darwin', 'hev-socks5-tunnel');
    if (!fs.existsSync(hevBin)) throw new Error('В сборке отсутствует hev-socks5-tunnel');
    fs.mkdirSync(this.stateDir, { recursive: true, mode: 0o700 });
    if ((this.state() && this.state() !== 'STOPPED') || this.supervisorAlive()) {
      this.log('Обнаружен незавершённый предыдущий utun-сеанс; выполняю восстановление');
      this.recover();
    }
    try { fs.unlinkSync(this.stopPath); } catch (_) {}
    fs.writeFileSync(this.configPath, buildHevConfig({ socksPort }), { mode: 0o600 });
    fs.writeFileSync(path.join(this.stateDir, 'physical-if'), physicalIf + '\n', { mode: 0o600 });
    fs.writeFileSync(path.join(this.stateDir, 'physical-gateway'), gateway + '\n', { mode: 0o600 });
    fs.writeFileSync(this.pidsPath, pids.filter((x) => Number.isInteger(x) && x > 1).join('\n') + '\n', { mode: 0o600 });
    fs.writeFileSync(this.statePath, 'STARTING\n', { mode: 0o600 });
    this.heartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.heartbeat();
      if (this.active) {
        if (this.state() !== 'READY') {
          this.active = false;
          this.onFailure('supervisor сообщил о завершении туннеля: ' + this.state());
        } else if (!this.supervisorAlive()) {
          this.active = false;
          this.onFailure('utun supervisor неожиданно завершился');
        } else if (!physicalInterfaceActive(this.physicalIf)) {
          this.active = false;
          this.onFailure('физический интерфейс ' + this.physicalIf + ' отключился; восстанавливаю системные маршруты');
        } else {
          try {
            const currentIp = physicalIPv4(this.physicalIf);
            const uplink = physicalRoute();
            if (currentIp !== this.physicalIp || uplink.interface !== this.physicalIf || uplink.gateway !== this.physicalGateway) {
              this.active = false;
              this.onFailure('изменились IP, шлюз или физический интерфейс; безопасно восстанавливаю маршруты');
            }
          } catch (e) {
            this.active = false;
            this.onFailure('не удалось проверить физический маршрут: ' + e.message);
          }
        }
      }
    }, 2000);
    const command = '/bin/bash ' + [this.helperPath, 'start', this.configPath, this.stateDir, hevBin, this.pidsPath, this.logPath, physicalIf, gateway].map(shellQuote).join(' ');
    const script = 'do shell script "' + appleQuote(command) + '" with administrator privileges';
    try {
      execFileSync('osascript', ['-e', script], { timeout: 120000, stdio: 'pipe' });
    } catch (e) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      const detail = String(e.stderr || e.stdout || e.message).trim();
      throw new Error('Не удалось запустить привилегированный utun supervisor: ' + detail);
    }
    const until = Date.now() + 25000;
    while (Date.now() < until) {
      const state = this.state();
      if (state === 'READY') {
        this.active = true;
        this.log('macOS utun поднят; IPv4/IPv6 маршруты переключены, watchdog активен');
        return true;
      }
      if (state.startsWith('FAILED')) {
        await this.stop().catch(() => {});
        let log = '';
        try { log = fs.readFileSync(this.logPath, 'utf8').slice(-4000); } catch (_) {}
        throw new Error('Не удалось поднять utun: ' + state + (log ? '\n' + log : ''));
      }
      await sleep(250);
    }
    await this.stop().catch(() => {});
    throw new Error('utun supervisor не подтвердил готовность за 25 секунд');
  }

  async updatePids(pids) {
    fs.writeFileSync(this.pidsPath, pids.filter((x) => Number.isInteger(x) && x > 1).join('\n') + '\n', { mode: 0o600 });
  }

  async stop() {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    try { fs.writeFileSync(this.stopPath, 'stop\n', { mode: 0o600 }); } catch (_) {}
    const until = Date.now() + 15000;
    while (Date.now() < until) {
      const state = this.state();
      if (state === 'STOPPED') break;
      if (state.startsWith('FAILED') && !this.supervisorAlive()) break;
      if (!this.supervisorAlive()) break;
      await sleep(200);
    }
    this.active = false;
    const finalState = this.state();
    if (finalState !== 'STOPPED' && !finalState.startsWith('FAILED')) {
      try { this.recover(); } catch (e) { this.log('Аварийное восстановление маршрутов не удалось: ' + e.message); }
    }
    try { fs.unlinkSync(this.heartbeatPath); } catch (_) {}
    if (this.state() !== 'STOPPED' && !this.state().startsWith('FAILED')) this.log('ВНИМАНИЕ: supervisor не подтвердил восстановление маршрутов; см. ' + this.logPath);
  }
}

module.exports = {
  physicalInterface,
  physicalGateway,
  physicalRoute,
  physicalInterfaceActive,
  physicalIPv4,
  buildMacUtunSingBoxConfig,
  buildHevConfig,
  MacUtunSingBox,
  MacUtunController,
};
