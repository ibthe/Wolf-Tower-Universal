const http = require('http');

const DOMAIN_OK = /^[a-z0-9.-]+$/i;

/**
 * Строка прокси для PAC. Намеренно БЕЗ "; DIRECT" в конце.
 *
 * Раньше PAC заканчивался на DIRECT. Для заблокированных провайдером сервисов прямое соединение всё равно не работает,
 * но браузер, получив от локального прокси сброс или обрыв, помечает прокси "плохим" (Chrome: минимум на 5 минут) и
 * на всё это время отправляет ВСЕ запросы сервиса напрямую. Снаружи это выглядит как "интернет пропал" только на
 * YouTube, Instagram и WhatsApp, тогда как обычные сайты (они и так идут напрямую) работают. Без DIRECT браузер
 * продолжает ходить через прокси: если все прокси в списке помечены плохими, их всё равно пробуют снова.
 * Возврат на прямое соединение для конкретных адресов делает сам DohSocks (см. пути обхода в dohsocks.js).
 */
function proxyString(port) {
  return `SOCKS5 127.0.0.1:${port}; SOCKS 127.0.0.1:${port}`;
}

/**
 * PAC-файл с несколькими группами доменов, у каждой группы свой порт SOCKS.
 * groups: [{ domains: string[], port: number }]. Первая подошедшая группа выигрывает. Остальное идёт напрямую.
 * Отдельные порты нужны, чтобы сервисы не мешали друг другу: браузер ограничивает число одновременных соединений
 * на один прокси-сервер (в Chrome 32) и ведёт учёт сбоев отдельно по каждому адресу прокси.
 */
function buildPacGroups(groups) {
  const clean = (groups || [])
    .map((g) => ({
      port: g.port,
      domains: (g.domains || []).filter((d) => DOMAIN_OK.test(d)).map((d) => d.toLowerCase()),
    }))
    .filter((g) => g.domains.length && g.port > 0);
  const data = clean.map((g) => ({ d: g.domains, p: proxyString(g.port) }));
  return (
    'function FindProxyForURL(url, host) {\n' +
    '  host = host.toLowerCase();\n' +
    `  var g = ${JSON.stringify(data)};\n` +
    '  for (var k = 0; k < g.length; k++) {\n' +
    '    for (var i = 0; i < g[k].d.length; i++) {\n' +
    '      if (host === g[k].d[i] || dnsDomainIs(host, "." + g[k].d[i])) return g[k].p;\n' +
    '    }\n' +
    '  }\n' +
    '  return "DIRECT";\n' +
    '}\n'
  );
}

/** PAC с одним портом для всех доменов (прежний интерфейс). */
function buildPac(domains, port) {
  return buildPacGroups(domains && domains.length ? [{ domains, port }] : []);
}

/** Локальный HTTP-сервер, который отдаёт текущий PAC. */
class PacServer {
  constructor() {
    this.content = buildPac([], 0);
    this.server = null;
    this.port = 0;
    // macOS/Windows may keep the PAC URL cached across protection restarts even when
    // the SOCKS listeners behind it have been recreated on different ephemeral ports.
    // A monotonically changing query token makes each routing table a new PAC URL.
    this.revision = 0;
    this.fetches = 0; // сколько раз система или браузер скачивали PAC
    this.lastFetch = 0;
    this.onFetch = null; // (count, sinceLastMs) => void
  }

  async start() {
    if (this.server) return;
    this.server = http.createServer((req, res) => {
      const now = Date.now();
      const since = this.lastFetch ? now - this.lastFetch : 0;
      this.fetches++;
      this.lastFetch = now;
      try {
        if (this.onFetch) this.onFetch(this.fetches, since);
      } catch (_) {
        /* журнал не должен ломать выдачу PAC */
      }
      res.writeHead(200, { 'Content-Type': 'application/x-ns-proxy-autoconfig', 'Cache-Control': 'no-store' });
      res.end(this.content);
    });
    this.server.on('clientError', (e, sock) => {
      try {
        sock.destroy();
      } catch (_) {
        /* ignore */
      }
    });
    await new Promise((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen(0, '127.0.0.1', resolve);
    });
    this.port = this.server.address().port;
  }

  get url() {
    return `http://127.0.0.1:${this.port}/proxy.pac?v=${this.revision}`;
  }

  /** domains пустой: все запросы идут напрямую (защита выключена). */
  update(domains, socksPort) {
    this.content = buildPac(domains, socksPort);
    this.revision++;
  }

  /** Несколько групп с разными портами; пустой список: всё напрямую. */
  updateGroups(groups) {
    this.content = buildPacGroups(groups);
    this.revision++;
  }

  async stop() {
    if (!this.server) return;
    const s = this.server;
    this.server = null;
    await new Promise((resolve) => s.close(resolve));
  }
}

module.exports = { buildPac, buildPacGroups, PacServer };
