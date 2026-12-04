const dns = require('dns');
const https = require('https');
const net = require('net');

/**
 * ByeDPI сам определяет адрес домена через системный DNS (getaddrinfo). Если DNS провайдера режет или подменяет
 * ответ для домена (в журнале: "byedpi: not resolved: studio.youtube.com"), страница не открывается, хотя сам обход
 * работает. Этот модуль стоит перед ByeDPI: принимает SOCKS5 от браузера, сам определяет IPv4 через DNS-over-HTTPS
 * (серверы адресуются по IP, без SNI, поэтому по имени их не заблокировать), а ByeDPI отдаёт уже готовый адрес.
 * Подбор группы стратегии в ByeDPI идёт по SNI, поэтому от адреса вместо имени ничего не меняется.
 */

// JSON-API DoH: TCP подключается к известному IP, но TLS проверяет сертификат по DNS-имени через SNI/Host.
const DOH_ENDPOINTS = [
  { host: '1.1.1.1', servername: 'cloudflare-dns.com', authority: 'cloudflare-dns.com', path: '/dns-query' },
  { host: '1.0.0.1', servername: 'cloudflare-dns.com', authority: 'cloudflare-dns.com', path: '/dns-query' },
  { host: '8.8.8.8', servername: 'dns.google', authority: 'dns.google', path: '/resolve' },
  { host: '8.8.4.4', servername: 'dns.google', authority: 'dns.google', path: '/resolve' },
];

// Без keep-alive: запросы редкие, а простаивающее соединение с DoH-сервером провайдер может молча оборвать.
// Тогда следующий запрос уходит в "мёртвый" сокет, оба DoH-сервера "не отвечают", и берётся системный DNS с подменой.
const agent = new https.Agent({ keepAlive: false, maxSockets: 8 });
const dohStat = { ok: 0, fail: 0, lastOk: 0, lastFail: 0, lastErr: '', stale: 0, system: 0 };
const STALE_MS = 12 * 60 * 60 * 1000; // сколько после истечения TTL адрес ещё годится как запасной
const cache = new Map(); // IPv4 host -> { ips, exp }
const inflight = new Map();
const cache6 = new Map(); // IPv6 host -> { ips, exp }
const inflight6 = new Map(); // host -> Promise: не дублируем параллельные DoH-запросы одного домена
const MIN_TTL = 60;
const MAX_TTL = 600;

/** Достаёт IPv4-адреса (запись типа A) и TTL из ответа DoH в формате JSON. */
function parseDohAnswer(json, family = 4) {
  if (!json || json.Status !== 0 || !Array.isArray(json.Answer)) return { ips: [], ttl: 0 };
  const recordType = family === 6 ? 28 : 1;
  const a = json.Answer.filter((r) => r && r.type === recordType && net.isIP(String(r.data)) === family);
  return {
    ips: a.map((r) => String(r.data)),
    ttl: a.length ? Math.min(...a.map((r) => Number(r.TTL) || 0)) : 0,
  };
}

function dohQuery(ep, name, timeoutMs, localAddress = null, recordType = 'A') {
  return new Promise((resolve, reject) => {
    const opts = {
      host: ep.host,
      servername: ep.servername,
      port: ep.port || 443,
      path: `${ep.path}?name=${encodeURIComponent(name)}&type=${recordType}`,
      method: 'GET',
      headers: { Accept: 'application/dns-json', Host: ep.authority },
      agent,
      timeout: timeoutMs,
      ...(localAddress ? { localAddress } : {}),
    };
    const req = https.request(opts, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error('HTTP ' + res.statusCode));
      }
      const parts = [];
      res.on('data', (d) => parts.push(d));
      res.on('end', () => {
        try {
          const r = parseDohAnswer(JSON.parse(Buffer.concat(parts).toString('utf8')), recordType === 'AAAA' ? 6 : 4);
          r.ips.length ? resolve(r) : reject(new Error('нет записей ' + recordType));
        } catch (e) {
          reject(e);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('таймаут')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Адреса от всех DoH-серверов сразу (параллельно). Возвращаем, как только пришёл первый ответ, плюс короткая пауза
 * на остальные: разные серверы отдают разные адреса, а часть адресов провайдер может блокировать по IP
 * (например, у Instagram один адрес закрыт, а другой открывается).
 */
// Additional endpoints are consulted only after a WhatsApp Web/media failure.
// Each endpoint is pinned by IP, while TLS SNI and HTTP Host remain the resolver hostname.
const WHATSAPP_DOH_ENDPOINTS = [
  { host: '94.140.14.14', servername: 'dns.adguard-dns.com', authority: 'dns.adguard-dns.com', path: '/resolve' },
  { host: '94.140.15.15', servername: 'dns.adguard-dns.com', authority: 'dns.adguard-dns.com', path: '/resolve' },
];

function dohResolveFromEndpoints(name, endpoints, timeoutMs, graceMs, localAddress, recordType) {
  return new Promise((resolve, reject) => {
    let left = endpoints.length;
    let lastErr;
    const ips = [];
    let ttl = Infinity;
    let timer = null;
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      ips.length
        ? resolve({ ips: [...new Set(ips)], ttl: Number.isFinite(ttl) ? ttl : 0 })
        : reject(lastErr || new Error('нет ответов DoH'));
    };
    for (const ep of endpoints) {
      dohQuery(ep, name, timeoutMs, localAddress, recordType).then(
        (r) => {
          ips.push(...r.ips);
          ttl = Math.min(ttl, r.ttl);
          if (!timer) timer = setTimeout(finish, graceMs);
          if (--left === 0) finish();
        },
        (e) => {
          lastErr = e;
          if (--left === 0) finish();
        }
      );
    }
  });
}

function dohResolve(name, timeoutMs = 3000, graceMs = 250, localAddress = null, recordType = 'A') {
  return dohResolveFromEndpoints(name, DOH_ENDPOINTS, timeoutMs, graceMs, localAddress, recordType);
}

/** Expanded independent resolver pool, used only for retries of WhatsApp Web/media hostnames. */
function dohResolveWhatsApp(name, timeoutMs = 3000, graceMs = 700, localAddress = null, recordType = 'A') {
  return dohResolveFromEndpoints(
    name,
    [...DOH_ENDPOINTS, ...WHATSAPP_DOH_ENDPOINTS],
    timeoutMs,
    graceMs,
    localAddress,
    recordType
  );
}

/**
 * IPv4-адреса домена: сначала DoH, при недоступности DoH системный DNS. Результат кэшируется.
 * @param {(name: string) => Promise<{ips: string[], ttl: number}>} [doh] подмена для тестов
 */
async function resolve4(host, doh = dohResolve, lookup = dns.promises.lookup, { fresh = false } = {}) {
  if (net.isIPv4(host)) return [host];
  const key = host.toLowerCase();
  // WhatsApp may need a new DNS view after SOCKS reports host-unreachable; do not reuse the still-live TTL cache.
  const hit = fresh ? null : cache.get(key);
  if (hit && hit.exp > Date.now()) return hit.ips;
  if (!fresh && inflight.has(key)) return inflight.get(key);

  const pending = (async () => {
    let res = null;
    try {
      res = await doh(key);
      dohStat.ok++;
      dohStat.lastOk = Date.now();
    } catch (e) {
      /* DoH недоступен */
      dohStat.fail++;
      dohStat.lastFail = Date.now();
      dohStat.lastErr = e && e.message ? e.message : String(e);
    }
    if (!res || !res.ips.length) {
      // Адреса, полученные раньше через DoH, надёжнее системного DNS: провайдер подменяет его ответы.
      if (hit && Date.now() - hit.exp < STALE_MS) {
        dohStat.stale++;
        cache.set(key, { ips: hit.ips, exp: Date.now() + 30 * 1000 });
        return hit.ips;
      }
      dohStat.system++;
      const list = await lookup(key, { family: 4, all: true });
      res = { ips: list.map((x) => x.address), ttl: MIN_TTL };
    }
    const ttl = Math.max(MIN_TTL, Math.min(MAX_TTL, res.ttl || MIN_TTL));
    cache.set(key, { ips: res.ips, exp: Date.now() + ttl * 1000 });
    return res.ips;
  })();
  inflight.set(key, pending);
  try {
    return await pending;
  } finally {
    if (inflight.get(key) === pending) inflight.delete(key);
  }
}

async function resolve6(host, doh = (name) => dohResolve(name, 3000, 250, null, 'AAAA'), lookup = dns.promises.lookup) {
  const literal = String(host).split('%')[0];
  if (net.isIP(literal) === 6) return [literal];
  const key = String(host).toLowerCase();
  const hit = cache6.get(key);
  if (hit && hit.exp > Date.now()) return hit.ips;
  if (inflight6.has(key)) return inflight6.get(key);
  const pending = (async () => {
    let res = null;
    try {
      res = await doh(key);
      dohStat.ok++;
      dohStat.lastOk = Date.now();
    } catch (e) {
      dohStat.fail++;
      dohStat.lastFail = Date.now();
      dohStat.lastErr = e && e.message ? e.message : String(e);
    }
    if (!res || !res.ips.length) {
      if (hit && Date.now() - hit.exp < STALE_MS) {
        dohStat.stale++;
        cache6.set(key, { ips: hit.ips, exp: Date.now() + 30 * 1000 });
        return hit.ips;
      }
      dohStat.system++;
      const list = await lookup(key, { family: 6, all: true });
      res = { ips: list.map((x) => x.address), ttl: MIN_TTL };
    }
    const ttl = Math.max(MIN_TTL, Math.min(MAX_TTL, res.ttl || MIN_TTL));
    cache6.set(key, { ips: res.ips, exp: Date.now() + ttl * 1000 });
    return res.ips;
  })();
  inflight6.set(key, pending);
  try { return await pending; } finally {
    if (inflight6.get(key) === pending) inflight6.delete(key);
  }
}

/** Читает из сокета ровно n байт (остаток остаётся в сокете). */
function readExact(sock, n) {
  return new Promise((resolve, reject) => {
    const tryRead = () => {
      const chunk = sock.read(n);
      if (chunk) return cleanup(), resolve(chunk);
    };
    const onErr = (e) => (cleanup(), reject(e || new Error('закрыто')));
    const onEnd = () => onErr(new Error('соединение закрыто'));
    const cleanup = () => {
      sock.off('readable', tryRead);
      sock.off('error', onErr);
      sock.off('close', onEnd);
      sock.off('end', onEnd);
    };
    sock.on('readable', tryRead);
    sock.once('error', onErr);
    sock.once('close', onEnd);
    sock.once('end', onEnd);
    tryRead();
  });
}

function ipv6ToBuffer(address) {
  let value = String(address).split('%')[0].toLowerCase();
  if (net.isIP(value) !== 6) throw new Error('Некорректный IPv6-адрес: ' + address);
  if (value.includes('.')) {
    const at = value.lastIndexOf(':');
    const octets = value.slice(at + 1).split('.').map(Number);
    if (octets.length !== 4 || octets.some((x) => !Number.isInteger(x) || x < 0 || x > 255)) {
      throw new Error('Некорректный IPv4 suffix в IPv6-адресе');
    }
    value = value.slice(0, at) + ':' + ((octets[0] << 8) | octets[1]).toString(16) + ':' + ((octets[2] << 8) | octets[3]).toString(16);
  }
  const halves = value.split('::');
  if (halves.length > 2) throw new Error('Некорректное сжатие IPv6');
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const zeros = 8 - left.length - right.length;
  if ((halves.length === 1 && zeros !== 0) || zeros < 0) throw new Error('Некорректное количество IPv6-групп');
  const groups = [...left, ...Array(zeros).fill('0'), ...right];
  if (groups.length !== 8) throw new Error('Некорректное количество IPv6-групп');
  const out = Buffer.alloc(16);
  groups.forEach((group, i) => {
    if (!/^[0-9a-f]{1,4}$/.test(group)) throw new Error('Некорректная IPv6-группа');
    out.writeUInt16BE(parseInt(group, 16), i * 2);
  });
  return out;
}

/** Подключается к ByeDPI по SOCKS5 и просит соединение с IPv4:портом. Возвращает сокет и ответ ByeDPI. */
async function connectViaUpstream(upstreamPort, ip, port, timeoutMs = 8000, track = () => {}) {
  const up = net.connect({ host: '127.0.0.1', port: upstreamPort });
  track(up);
  up.setNoDelay(true);
  up.on('error', () => {});
  up.setTimeout(timeoutMs, () => up.destroy(new Error('таймаут подключения')));
  await new Promise((res, rej) => {
    up.once('connect', res);
    up.once('error', rej);
  });
  up.write(Buffer.from([5, 1, 0]));
  const hello = await readExact(up, 2);
  if (hello[0] !== 5 || hello[1] !== 0) throw new Error('ByeDPI отказал в SOCKS5');
  const address = String(ip).split('%')[0];
  const family = net.isIP(address);
  let req;
  if (family === 4) {
    req = Buffer.alloc(10);
    req.set([5, 1, 0, 1], 0);
    address.split('.').forEach((o, i) => (req[4 + i] = Number(o)));
    req.writeUInt16BE(port, 8);
  } else if (family === 6) {
    req = Buffer.alloc(22);
    req.set([5, 1, 0, 4], 0);
    ipv6ToBuffer(address).copy(req, 4);
    req.writeUInt16BE(port, 20);
  } else {
    throw new Error('ByeDPI SOCKS5: некорректный адрес назначения ' + ip);
  }
  up.write(req);
  const head = await readExact(up, 4);
  let tail;
  if (head[3] === 1) tail = await readExact(up, 6);
  else if (head[3] === 4) tail = await readExact(up, 18);
  else if (head[3] === 3) {
    const len = await readExact(up, 1);
    tail = Buffer.concat([len, await readExact(up, len[0] + 2)]);
  } else throw new Error('ByeDPI SOCKS5 вернул неизвестный ATYP: ' + head[3]);
  up.setTimeout(0);
  return { up, rep: head[1], reply: Buffer.concat([head, tail]) };
}

const SUCCESS_REPLY = Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]);

/** Прямое соединение с адресом, без ByeDPI. Запасной путь для узлов, до которых обход только мешает. */
function connectDirect(ip, port, timeoutMs = 8000, track = () => {}) {
  return new Promise((resolve, reject) => {
    const up = net.connect({ host: ip, port });
    track(up);
    up.setNoDelay(true);
    const timer = setTimeout(() => up.destroy(new Error('таймаут подключения')), timeoutMs);
    const onErr = (e) => {
      clearTimeout(timer);
      reject(e);
    };
    up.once('error', onErr);
    up.once('connect', () => {
      clearTimeout(timer);
      up.removeListener('error', onErr);
      up.on('error', () => {});
      resolve({ up, rep: 0, reply: SUCCESS_REPLY });
    });
  });
}

/** ByeDPI запущен с -X (IPv4-only); IPv6 оставляем только для прямого резервного пути. */
function ipsForPath(path, ips) {
  return path && (path.direct || path.ipv6) ? ips : ips.filter((ip) => net.isIP(String(ip).split('%')[0]) === 4);
}

/** path: { id, port } (ByeDPI) или { id: 'direct', direct: true }. */
function connectPath(path, ip, port, timeoutMs, track) {
  return path && path.direct ? connectDirect(ip, port, timeoutMs, track) : connectViaUpstream(path.port, ip, port, timeoutMs, track);
}

/**
 * Серверы Meta принимают любое своё имя на любом своём адресе, а провайдер блокирует адреса по отдельности:
 * www.instagram.com может получить закрытый адрес, а i.instagram.com открытый. Для таких доменов добавляем в список
 * адреса соседних хостов и запоминаем адрес, на котором соединение прошло.
 */
const FAMILIES = [
  {
    key: 'meta',
    // Веб-хосты WhatsApp (сайт, статика, картинки) обслуживаются теми же серверами. Чат (g.whatsapp.net и т. п.)
    // говорит не по HTTPS, ему подходит только свой адрес, поэтому whatsapp.net целиком сюда не входит.
    suffixes: [
      'instagram.com', 'cdninstagram.com', 'instagr.am', 'ig.me', 'facebook.com', 'facebook.net', 'fb.com', 'fbcdn.net', 'fbsbx.com',
    ],
    siblings: ['i.instagram.com', 'graph.instagram.com', 'graph.facebook.com', 'static.xx.fbcdn.net'],
  },
  {
    key: 'whatsapp-web',
    // WhatsApp использует только A-записи исходного hostname: чужие Meta-host IP не гарантируют
    // совместимость с исходным TLS SNI. Никаких IP Instagram/Facebook в пул WhatsApp не добавляем.
    suffixes: ['whatsapp.com', 'wa.me', 'static.whatsapp.net', 'mmg.whatsapp.net', 'pps.whatsapp.net', 'cdn.whatsapp.net', 'crashlogs.whatsapp.net'],
    siblings: [],
    hostScoped: true,
    ownLimit: 12,
    siblingLimit: 0,
    maxIps: 12,
  },
];

function familyOf(host) {
  const h = host.toLowerCase();
  return FAMILIES.find((f) => f.suffixes.some((x) => h === x || h.endsWith('.' + x))) || null;
}

const BAD_MS = 10 * 60 * 1000;
const badUntil = new Map(); // ip -> время, до которого адрес считаем закрытым
const familyGood = new Map(); // семейство -> адрес, на котором соединение прошло

const markBad = (ip) => {
  badUntil.set(ip, Date.now() + BAD_MS);
  // Не оставляем адрес, который уже молчал на TLS ClientHello, в качестве "рабочего" адреса семейства.
  for (const [key, value] of familyGood) if (value === ip) familyGood.delete(key);
};
const markGood = (ip) => badUntil.delete(ip);
const isBad = (ip) => (badUntil.get(ip) || 0) > Date.now();
// Если есть хотя бы один адрес, не помеченный как молчащий, не ставим заведомо плохие адреса впереди него.
const byHealth = (ips) => {
  const healthy = ips.filter((i) => !isBad(i));
  return healthy.length ? healthy : ips;
};

// Пути к одному адресу: через ByeDPI сервиса, через основной ByeDPI, напрямую. Что сработало, запоминаем:
// стратегия, которой не отвечает один узел, может отлично работать на другом, а у узла внутри сети провайдера
// прямое соединение нередко единственное, что работает.
const PATH_BAD_MS = 10 * 60 * 1000;
const PATH_GOOD_MS = 30 * 60 * 1000;
const HOST_RETRY_MS = 30 * 1000; // после исчерпания всех путей не ждём таймауты на каждом повторном запросе
const pathBad = new Map(); // "ip|путь" -> время, до которого путь считаем молчащим
const pathGoodIp = new Map(); // ip -> { id, exp }
const pathGoodGroup = new Map(); // группа хостов -> { id, exp }
const HOST_GOOD_MS = 7 * 24 * 60 * 60 * 1000;
const hostGood = new Map(); // host -> { ips: [IPv4], exp }: IPs that actually returned application data

const markPathBad = (ip, id) => pathBad.set(ip + '|' + id, Date.now() + PATH_BAD_MS);
const isPathBad = (ip, id) => (pathBad.get(ip + '|' + id) || 0) > Date.now();
function markPathGood(ip, id, group) {
  pathBad.delete(ip + '|' + id);
  pathGoodIp.set(ip, { id, exp: Date.now() + PATH_GOOD_MS });
  if (group) pathGoodGroup.set(group, { id, exp: Date.now() + PATH_GOOD_MS });
}

/** Пути в порядке попыток: сначала проверенный на этом адресе, затем на группе хостов, молчавшие в конце. */
function orderPaths(paths, group, ip) {
  const now = Date.now();
  const gi = pathGoodIp.get(ip);
  const gg = group ? pathGoodGroup.get(group) : null;
  const score = (p) => {
    let s = paths.indexOf(p);
    if (isPathBad(ip, p.id)) s += 100;
    if (gi && gi.exp > now && gi.id === p.id) s -= 50;
    else if (gg && gg.exp > now && gg.id === p.id) s -= 20;
    return s;
  };
  return [...paths].sort((a, b) => score(a) - score(b));
}

function resetMemory() {
  badUntil.clear();
  familyGood.clear();
  pathBad.clear();
  pathGoodIp.clear();
  pathGoodGroup.clear();
  cache.clear();
  inflight.clear();
  cache6.clear();
  inflight6.clear();
}

/** Список адресов для попыток: свои, затем рабочий адрес семейства, затем адреса соседних хостов. */
async function candidateIps(host, doh = dohResolve, lookup = dns.promises.lookup, doh6 = null, options = {}) {
  const resolveAaaa = doh6;
  const literal = String(host).split('%')[0];
  if (net.isIP(literal)) return [literal];
  const fam = familyOf(host);
  const remembered = hostGood.get(host.toLowerCase());
  const rememberedIps = remembered && remembered.exp > Date.now() ? remembered.ips.filter((ip) => !isBad(ip)) : [];
  const [v4, v6] = await Promise.allSettled([
    resolve4(host, doh, lookup, { fresh: !!options.freshDns }),
    resolveAaaa ? resolve6(host, resolveAaaa, lookup) : Promise.resolve([]),
  ]);
  const ownRaw = v4.status === 'fulfilled' ? v4.value : [];
  const own6 = v6.status === 'fulfilled' ? v6.value : [];
  if (!ownRaw.length && !own6.length && !fam && !rememberedIps.length) {
    throw (v4.status === 'rejected' ? v4.reason : v6.status === 'rejected' ? v6.reason : new Error('нет записей A'));
  }
  let out;
  if (fam) {
    const sib = await Promise.allSettled(fam.siblings.map((h) => resolve4(h, doh, lookup)));
    const siblingRaw = sib.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
    const healthyOwn = ownRaw.filter((ip) => !isBad(ip));
    const healthySibling = siblingRaw.filter((ip) => !isBad(ip));
    const good = fam.hostScoped ? null : familyGood.get(fam.key);
    const ownLimit = fam.ownLimit || 2;
    const siblingLimit = fam.siblingLimit || 3;
    const healthy = [...healthyOwn.slice(0, ownLimit), ...(good && !isBad(good) ? [good] : []), ...healthySibling.slice(0, siblingLimit)];
    out = healthy.length
      ? [...healthy, ...own6]
      : [...ownRaw.slice(0, ownLimit), ...(good ? [good] : []), ...siblingRaw.slice(0, siblingLimit), ...ownRaw.slice(ownLimit, ownLimit + 1), ...own6];
  } else {
    out = [...byHealth(ownRaw).slice(0, 4), ...own6];
  }
  out = [...rememberedIps, ...out];
  const list = [...new Set(out)];
  if (!list.length) throw new Error('нет адресов');
  return list.slice(0, fam ? (fam.maxIps || 6) : 6);
}

/**
 * Пробует адреса по очереди со сдвигом: следующий запускается, если предыдущий не ответил за staggerMs или сразу
 * отказал. Побеждает первый, у кого соединение прошло; остальные закрываются.
 */
function raceConnect(upstreamPort, ips, port, { staggerMs = 1500, timeoutMs = 8000, track = () => {}, path = null } = {}) {
  return new Promise((resolve, reject) => {
    let started = 0;
    let finished = 0;
    let done = false;
    let timer = null;
    let lastErr = new Error('нет адресов');
    const socks = new Set();
    const pending = new Set();
    const trackAll = (sock) => {
      socks.add(sock);
      track(sock);
    };
    const next = () => {
      clearTimeout(timer);
      if (done || started >= ips.length) return;
      const ip = ips[started++];
      pending.add(ip);
      if (started < ips.length) timer = setTimeout(next, staggerMs);
      const fail = (e) => {
        pending.delete(ip);
        lastErr = e;
        finished++;
        if (done) return; // не штрафуем попытки, отменённые после победы другого IP
        if (started < ips.length) next();
        else if (finished >= ips.length) {
          done = true;
          reject(lastErr);
        }
      };
      (path ? connectPath(path, ip, port, timeoutMs, trackAll) : connectViaUpstream(upstreamPort, ip, port, timeoutMs, trackAll)).then(
        (r) => {
          if (done) return void r.up.destroy();
          if (r.rep !== 0) {
            r.up.destroy();
            return fail(new Error('код ответа ' + r.rep));
          }
          done = true;
          clearTimeout(timer);
          pending.delete(ip);
          // Остальные попытки отменяются только потому, что уже найден рабочий адрес.
          // Отсутствие ответа до победы гонки не доказывает блокировку IP: не штрафуем отменённые попытки.
          for (const s of socks) if (s !== r.up) s.destroy();
          // TCP/SOCKS CONNECT is not proof that the destination answers TLS; mark healthy only after application data.
          resolve({ ...r, ip, path });
        },
        fail
      );
    };
    next();
  });
}

/**
 * Первая порция данных клиента (для TLS собирается запись целиком). null, если клиент ничего не прислал за waitMs.
 * Поток после чтения на паузе.
 */
function readFirstChunk(sock, waitMs) {
  return new Promise((resolve) => {
    let buf = Buffer.alloc(0);
    let timer = null;
    const done = (v) => {
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('close', onEnd);
      sock.off('end', onEnd);
      sock.pause();
      resolve(v);
    };
    const onData = (d) => {
      buf = Buffer.concat([buf, d]);
      const want = buf[0] === 0x16 && buf.length >= 5 ? 5 + buf.readUInt16BE(3) : 0;
      if (buf[0] !== 0x16 || buf.length >= Math.min(want, 16384)) return done(buf);
      clearTimeout(timer);
      timer = setTimeout(() => done(buf), 2000); // запись пришла не целиком: ждём остаток недолго
    };
    const onEnd = () => done(buf.length ? buf : null);
    timer = setTimeout(() => done(null), waitMs);
    sock.on('data', onData);
    sock.once('close', onEnd);
    sock.once('end', onEnd);
    sock.resume();
  });
}

/** Отправляет hello и ждёт первый ответ сервера. null, если за ms ничего не пришло или соединение закрылось. */
function waitFirstByte(up, hello, ms) {
  return new Promise((resolve) => {
    let timer = null;
    const finish = (v) => {
      clearTimeout(timer);
      up.off('data', onData);
      up.off('close', onClose);
      up.off('error', onClose);
      if (v) up.pause();
      resolve(v);
    };
    const onData = (d) => finish(d);
    const onClose = () => finish(null);
    up.on('data', onData);
    up.once('close', onClose);
    up.once('error', onClose);
    timer = setTimeout(() => finish(null), ms);
    up.write(hello);
    up.resume();
  });
}

const FAIL = (code) => Buffer.from([5, code, 0, 1, 0, 0, 0, 0, 0, 0]);

class DohSocks {
  /**
   * @param {{upstreamPort: number, routes?: {name: string, domains: string[], port: number, fallback?: string[]}[], log?: Function}} o
   * routes: домены, которые идут не в основной ByeDPI, а в отдельный (для сервисов без SNI, например чат WhatsApp,
   * и для видеоузлов YouTube). route.fallback: запасные пути, если узел молчит: 'main' (основной ByeDPI), 'direct'.
   * listeners: подписи входных портов. Для каждой создаётся свой SOCKS-порт: PAC раскладывает сервисы по портам, и
   * лимит соединений браузера на один прокси-адрес (Chrome: 32) и его учёт сбоев не делятся между сервисами.
   */
  constructor({
    upstreamPort,
    routes = [],
    log = () => {},
    doh = dohResolve,
    dohWhatsApp = null,
    lookup = dns.promises.lookup,
    doh6 = null,
    ipv6Upstream = false,
    staggerMs = 1500,
    connectTimeoutMs = 8000,
    firstByteMs = 6000,
    listeners = ['main'],
    directFallback = true,
    hedgeMs = 2000,
    maxAttempts = 4,
    idleMs = 15 * 60 * 1000,
    stallMs = 120 * 1000,
    tickMs = 30 * 1000,
    known = null,
    onKnown = null,
  }) {
    this.upstreamPort = upstreamPort;
    this.routes = routes;
    this.seen = new Set(); // хосты, о первом соединении с которыми уже записано в журнал
    this.log = log;
    this.doh = doh;
    this.dohWhatsApp = typeof dohWhatsApp === 'function' ? dohWhatsApp : null;
    this.lookup = lookup;
    this.doh6 = doh6;
    this.ipv6Upstream = !!ipv6Upstream;
    this.staggerMs = staggerMs;
    this.connectTimeoutMs = connectTimeoutMs;
    this.firstByteMs = firstByteMs;
    this.listeners = listeners.length ? listeners : ['main'];
    this.directFallback = directFallback;
    this.hedgeMs = hedgeMs;
    this.maxAttempts = maxAttempts;
    this.idleMs = idleMs;
    this.stallMs = stallMs;
    this.tickMs = tickMs;
    this.onKnown = onKnown;
    this.knownTimer = null;
    this.recentHealthy = new Map(); // label -> [{ host, ip, at }], real hosts observed on successful traffic
    this.hostFailUntil = new Map(); // host -> timestamp: all current attempts failed, retry once cooldown expires
    if (known && typeof known === 'object') {
      for (const [h, ips] of Object.entries(known)) {
        if (!Array.isArray(ips)) continue;
        const key = h.toLowerCase();
        const prior = hostGood.get(key);
        const valid = ips.filter((ip) => net.isIP(ip) === 4).slice(0, 3);
        const merged = [...(prior && prior.exp > Date.now() ? prior.ips : []), ...valid];
        if (merged.length) hostGood.set(key, { ips: [...new Set(merged)].slice(0, 3), exp: Date.now() + HOST_GOOD_MS });
      }
    }
    this.servers = new Map(); // подпись -> net.Server
    this.ports = {}; // подпись -> порт
    this.port = 0;
    this.sockets = new Set();
    this.conns = new Map(); // id -> запись об активном соединении (для журнала и сторожей)
    this.seq = 0;
    this.ticks = 0;
    this.ticker = null;
    this.failed = new Map(); // домен -> время последнего сообщения об ошибке (чтобы не засорять журнал)
    this.counters = { accepted: 0, silent: 0, hedgeWins: 0, killedIdle: 0, killedStalled: 0, directWins: 0, fastFail: 0 };
  }

  /** prevPorts: подпись -> порт, который нужно занять снова (перезапуск без смены адресов в PAC). */
  async start(prevPorts = {}) {
    for (const label of this.listeners) {
      const server = net.createServer((c) => this.handle(c, label).catch(() => c.destroy()));
      await new Promise((resolve, reject) => {
        const onErr = (e) => {
          if (prevPorts[label]) {
            // прежний порт занят: берём любой, PAC после перезапуска нужно обновить
            server.removeListener('error', onErr);
            server.once('error', reject);
            server.listen(0, '127.0.0.1', resolve);
          } else reject(e);
        };
        server.once('error', onErr);
        server.listen(prevPorts[label] || 0, '127.0.0.1', resolve);
      });
      this.servers.set(label, server);
      this.ports[label] = server.address().port;
    }
    this.port = this.ports[this.listeners[0]];
    this.ticker = setInterval(() => this.tick(), this.tickMs);
    this.ticker.unref();
  }

  async stop() {
    if (this.knownTimer) {
      clearTimeout(this.knownTimer);
      this.knownTimer = null;
      try { if (this.onKnown) this.onKnown(this.exportKnown()); } catch (_) { /* сохранение не критично */ }
    }
    clearInterval(this.ticker);
    this.ticker = null;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.conns.clear();
    await Promise.all(
      [...this.servers.values()].map((srv) => new Promise((r) => srv.close(r)))
    );
    this.servers.clear();
  }

  /** Сброс накопленного состояния (запомненные "плохие" адреса и пути, кэш DNS) и закрытие всех соединений. */
  resetState() {
    resetMemory();
    this.seen.clear();
    this.failed.clear();
    this.hostFailUntil.clear();
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
  }

  /** Сводка для журнала и сторожа: сколько соединений на каждом порту, сколько из них без ответа. */
  snapshot() {
    const now = Date.now();
    const byLabel = {};
    let oldest = 0;
    let stalled = 0;
    for (const r of this.conns.values()) {
      const b = (byLabel[r.label] = byLabel[r.label] || { n: 0, stalled: 0 });
      b.n++;
      const waiting = r.up > 0 && r.lastUp > r.lastDown && now - r.lastUp > 20000 && now - Math.max(r.lastDown, r.t0) > 20000;
      if (waiting) {
        b.stalled++;
        stalled++;
      }
      oldest = Math.max(oldest, now - r.t0);
    }
    return { total: this.conns.size, byLabel, stalled, oldestMs: oldest, ports: { ...this.ports }, counters: { ...this.counters }, doh: { ...dohStat } };
  }

  /** Раз в tickMs: закрывает безнадёжно простаивающие и зависшие соединения, раз в минуту пишет сводку. */
  tick() {
    const now = Date.now();
    this.ticks++;
    for (const r of this.conns.values()) {
      const last = Math.max(r.lastUp, r.lastDown, r.t0);
      if (now - last > this.idleMs) {
        r.closer = 'таймаут простоя';
        this.counters.killedIdle++;
        r.kill();
        continue;
      }
      // Клиент что-то отправил, а сервер молчит дольше stallMs: путь "заморожен" (обрыв без сброса).
      // Закрываем, чтобы браузер не ждал и открыл новое соединение, а слот прокси освободился.
      if (r.up > 0 && r.lastUp > r.lastDown && now - r.lastUp > 30000 && now - Math.max(r.lastDown, r.t0) > this.stallMs) {
        r.closer = 'нет ответа ' + Math.round((now - Math.max(r.lastDown, r.t0)) / 1000) + ' с';
        this.counters.killedStalled++;
        this.noteOnce(r.host + '$', `Соединение зависло и закрыто: ${r.host} (${r.ip}), путь ${r.path}, отправлено ${r.up} Б, получено ${r.down} Б`);
        r.kill();
      }
    }
    if (this.ticks % 2 === 0 && this.conns.size) {
      const s = this.snapshot();
      const parts = Object.entries(s.byLabel).map(([k, v]) => `${k}: ${v.n}${v.stalled ? ` (без ответа ${v.stalled})` : ''}`);
      this.log(`Соединений: ${s.total} [${parts.join(', ')}], самое старое ${Math.round(s.oldestMs / 1000)} с`);
      for (const [k, v] of Object.entries(s.byLabel)) {
        if (v.n >= 26) this.noteOnce('limit' + k, `Порт ${k}: ${v.n} соединений. Браузеры ограничивают число соединений на один прокси (Chrome: 32), новые запросы могут ждать`);
      }
    }
  }

  /**
   * Итог одного соединения для диагностики: "без ответа" (отправили запрос, а в ответ ни байта: обрыв, сброс или
   * блокировка) и "работает". Сообщения по одному хосту не чаще раза в 20 секунд, чтобы не засорять журнал.
   */
  noteDone(host, ip, sent, got, ms, closer = '', path = null) {
    if (!sent && !got) return;
    const bad = got === 0;
    const key = host + (bad ? '!' : '+');
    const last = this.failed.get(key) || 0;
    if (Date.now() - last < 20000) return;
    this.failed.set(key, Date.now());
    const tail = (path && path.id ? `, путь ${path.id}` : '') + (closer ? `, закрыл: ${closer}` : '');
    this.log(
      bad
        ? `Соединение без ответа: ${host} (${ip}), отправлено ${sent} Б, получено 0 Б, ${ms} мс${tail}`
        : `Соединение работает: ${host} (${ip}), получено ${got} Б, ${ms} мс${tail}`
    );
  }

  noteOk(host, ip, ms, path = null) {
    const key = host + '~';
    const last = this.failed.get(key) || 0;
    if (Date.now() - last < 20000) return;
    this.failed.set(key, Date.now());
    this.log(`Подключено: ${host} (${ip}), ${ms} мс${path && path.id && path.id !== 'main' && path.id !== 'route' ? ', путь ' + path.id : ''}`);
  }

  /** Отдельный маршрут для домена (поддомены тоже) или null. */
  routeFor(host) {
    const h = host.toLowerCase();
    return this.routes.find((r) => r.domains.some((d) => h === d || h.endsWith('.' + d))) || null;
  }

  /** Пути к хосту по порядку: основной (свой ByeDPI маршрута или общий), затем запасные. */
  pathsFor(route) {
    const list = [route ? { id: 'route', port: route.port, ipv6: this.ipv6Upstream } : { id: 'main', port: this.upstreamPort, ipv6: this.ipv6Upstream }];
    if (route) {
      const fb = route.fallback || ['direct'];
      if (fb.includes('main')) list.push({ id: 'main', port: this.upstreamPort, ipv6: this.ipv6Upstream });
    }
    if (this.directFallback && (!route || (route.fallback || ['direct']).includes('direct'))) list.push({ id: 'direct', direct: true });
    return list;
  }

  noteFail(host, why, ips) {
    const last = this.failed.get(host) || 0;
    if (Date.now() - last > 30000) {
      this.failed.set(host, Date.now());
      this.log(
        ips
          ? `Не удалось подключиться к ${host} [${ips.join(', ')}] (${why}): адреса, вероятно, закрыты провайдером`
          : `DNS: не удалось определить адрес ${host} (${why})`
      );
    }
  }

  async handle(client, label = this.listeners[0]) {
    this.sockets.add(client);
    client.once('close', () => this.sockets.delete(client));
    client.on('error', () => {});
    client.setNoDelay(true);
    client.setTimeout(20000, () => client.destroy());

    const g = await readExact(client, 2);
    if (g[0] !== 5) return client.destroy();
    await readExact(client, g[1]); // список методов, поддерживаем только "без пароля"
    client.write(Buffer.from([5, 0]));

    const h = await readExact(client, 4);
    if (h[0] !== 5 || h[1] !== 1) {
      client.write(FAIL(7)); // команда не поддерживается (UDP и т. п.)
      return client.end();
    }
    let host;
    if (h[3] === 1) host = [...(await readExact(client, 4))].join('.');
    else if (h[3] === 3) {
      const len = (await readExact(client, 1))[0];
      host = (await readExact(client, len)).toString('latin1');
    } else {
      client.write(FAIL(8)); // IPv6 не используем (ByeDPI запущен с -X)
      return client.end();
    }
    const port = (await readExact(client, 2)).readUInt16BE(0);

    const hostKey = host.toLowerCase() + ':' + port;
    const retryUntil = this.hostFailUntil.get(hostKey) || 0;
    if (retryUntil > Date.now()) {
      this.counters.fastFail++;
      const waitSec = Math.max(1, Math.ceil((retryUntil - Date.now()) / 1000));
      this.noteOnce(hostKey + '^', `Узел ${host}:${port} недавно не ответил ни по одному пути: быстрый отказ, новая проверка через ${waitSec} с`);
      client.write(FAIL(4)); // узел недоступен; не заставляем браузер держать повторный запрос на таймаутах
      return client.end();
    }
    if (retryUntil) this.hostFailUntil.delete(hostKey);

    let ips;
    try {
      ips = await candidateIps(host, this.doh, this.lookup, this.doh6);
    } catch (e) {
      this.noteFail(host, e.message);
      client.write(FAIL(4)); // хост недостижим
      return client.end();
    }

    const route = this.routeFor(host);
    const group = route ? route.name : (familyOf(host) || {}).key || host.split('.').slice(-2).join('.');
    const paths = this.pathsFor(route);
    const ordered = orderPaths(paths, group, ips[0]);
    if (!this.seen.has(host) && this.seen.size < 150) {
      this.seen.add(host);
      this.log(`Запрос: ${host}:${port} [${ips.join(', ')}]${route ? ' -> отдельный ByeDPI ' + route.name : ''}${ordered[0].id === 'direct' ? ' (напрямую: так отвечал этот узел)' : ''}`);
    }
    const tRace = Date.now();
    let r = null;
    let lastErr = null;
    // Если путь отказывает уже при подключении (процесс ByeDPI упал, порт закрыт), пробуем остальные, а не сдаёмся.
    for (const path of ordered) {
      try {
        const pathIps = ipsForPath(path, ips);
        if (!pathIps.length) continue;
        r = await raceConnect(path.port, pathIps, port, {
          staggerMs: this.staggerMs,
          timeoutMs: this.connectTimeoutMs,
          path,
          track: (sock) => {
            this.sockets.add(sock);
            sock.once('close', () => this.sockets.delete(sock));
          },
        });
        break;
      } catch (e) {
        lastErr = e;
        if (client.destroyed) return;
      }
    }
    if (!r && route && route.name.startsWith('WhatsApp')) {
      // SOCKS code 4 / TCP timeout means the current resolved destination did not connect.
      // Refresh only this exact WhatsApp hostname, bypassing its still-valid 60s DNS cache;
      // never borrow addresses from Facebook/Instagram hostnames.
      try {
        const useExpandedWhatsAppDns = route.name.startsWith('WhatsApp Web') || route.name.startsWith('WhatsApp media/CDN');
        const refreshDoh = useExpandedWhatsAppDns && this.dohWhatsApp ? this.dohWhatsApp : this.doh;
        const refreshed = await candidateIps(host, refreshDoh, this.lookup, this.doh6, { freshDns: true });
        const tried = new Set(ips);
        const freshOnly = refreshed.filter((ip) => !tried.has(ip));
        if (freshOnly.length) {
          this.log(`WhatsApp DNS refresh: ${host}, новые адреса ${freshOnly.join(', ')}`);
          for (const path of ordered) {
            const pathIps = ipsForPath(path, freshOnly);
            if (!pathIps.length) continue;
            try {
              r = await raceConnect(path.port, pathIps, port, {
                staggerMs: this.staggerMs,
                timeoutMs: this.connectTimeoutMs,
                path,
                track: (sock) => {
                  this.sockets.add(sock);
                  sock.once('close', () => this.sockets.delete(sock));
                },
              });
              ips = [...ips, ...freshOnly];
              break;
            } catch (e) { lastErr = e; if (client.destroyed) return; }
          }
        } else {
          this.log(`WhatsApp DNS refresh: ${host}, новых адресов нет; ${useExpandedWhatsAppDns && this.dohWhatsApp ? 'расширенный пул DoH' : 'DoH'} вернул прежний набор`);
        }
      } catch (e) {
        this.log(`WhatsApp DNS refresh не удался для ${host}: ${e.message}`);
      }
    }
    if (!r) {
      this.noteFail(host, lastErr ? lastErr.message : 'нет путей', ips);
      this.coolHost(hostKey, host, port, 'все пути подключения отказали');
      // Код 4 (узел недоступен), а не 5 (отказ): так браузер понимает, что не отвечает адрес назначения, а сам прокси
      // исправен, и не помечает прокси неработающим (иначе он на время уходит напрямую, а там сервис заблокирован).
      client.write(FAIL(4));
      return client.end();
    }
    // Успешный SOCKS CONNECT подтверждает только TCP до прокси; реальную доступность сервера подтвердит relay.
    if (client.destroyed) return r.up.destroy();
    client.setTimeout(0);
    client.write(r.reply);
    await this.relay(client, r, { host, port, ips, route, label, group, paths, tRace });
  }

  /**
   * Первый ответ сервера на ClientHello. Если путь молчит (оператор пропустил соединение, но режет запрос),
   * через hedgeMs запускается следующий вариант (другой путь к тому же адресу или другой адрес), не дожидаясь
   * полного таймаута первого. Побеждает тот, кто ответил первым, остальные закрываются без штрафа.
   * Вариант, молчавший весь свой таймаут, помечается молчащим.
   * Возвращает { conn, reply } или null.
   */
  firstReply(client, hello, first, { host, port, ips, rec, group, paths, route }) {
    return new Promise((resolve) => {
      const firstPath = first.path || { id: 'main' };
      let extras = [];
      {
        const alt = orderPaths(paths, group, first.ip).filter((p) => p.id !== firstPath.id && ipsForPath(p, [first.ip]).length);
        const altOk = alt.filter((p) => !isPathBad(first.ip, p.id));
        for (const p of altOk.length ? altOk : alt) extras.push({ ip: first.ip, path: p });
        for (const ip of ips) {
          if (ip === first.ip) continue;
          const candidatePath = orderPaths(paths, group, ip).find((p) => ipsForPath(p, [ip]).length);
          if (candidatePath) extras.push({ ip, path: candidatePath });
        }
        const maxAttempts = route && Number.isInteger(route.maxAttempts) ? route.maxAttempts : this.maxAttempts;
        extras = extras.slice(0, Math.max(0, maxAttempts - 1));
      }
      const tried = [`${first.ip}/${firstPath.id}`];
      const attempts = [];
      const youtubeCdn = /(^|\.)(googlevideo\.com|c\.youtube\.com)$/i.test(host);
      const traceStarted = Date.now();
      let idx = 0;
      let live = 0;
      let done = false;
      let hedge = null;
      const finish = (win) => {
        if (done) return;
        done = true;
        clearTimeout(hedge);
        // Mark attempts still in setup as cancelled before writing the trace.
        // A faster fallback may win while another path is still negotiating SOCKS;
        // that path must not be reported as silently timing out on TLS.
        if (win) {
          for (const a of attempts) {
            if ((!a.conn || a.conn !== win.conn) && a.result === 'connecting') a.result = 'cancelled';
          }
        }
        if (youtubeCdn) {
          const summary = attempts.map((a) => {
            const target = `${a.spec.ip}/${a.spec.path.id}`;
            if (a.result === 'reply') return `${target}: TCP ${a.connectMs} мс, TLS-ответ ${a.waitMs} мс (${a.bytes} Б)`;
            if (a.result === 'silent') return `${target}: TCP установлен, TLS молчит ${a.waitMs} мс`;
            if (a.result === 'connect-error') return `${target}: TCP/SOCKS ошибка ${a.error}`;
            if (a.result === 'cancelled') return `${target}: отменено после победы другого пути`;
            return `${target}: ${a.result || 'не завершено'}`;
          });
          const winner = win
            ? `победитель ${win.conn.ip}/${win.conn.path.id}`
            : 'ни один путь не получил TLS-ответ';
          this.noteOnce(
            `youtube-tls:${host}:${win ? 'ok' : 'fail'}`,
            `YouTube TLS CDN ${host}:${port} — ${winner} за ${Date.now() - traceStarted} мс; попытки: ${summary.join('; ') || 'нет'}`
          );
        }
        for (const a of attempts) if (!win || a.conn !== win.conn) a.conn && a.conn.up.destroy();
        resolve(win);
      };
      const launchNext = () => {
        clearTimeout(hedge);
        if (done || idx >= extras.length) return;
        const spec = extras[idx++];
        tried.push(`${spec.ip}/${spec.path.id}`);
        run(spec, null, Math.max(2500, this.firstByteMs - 2000));
        if (idx < extras.length) hedge = setTimeout(launchNext, this.hedgeMs);
      };
      const lost = () => {
        live--;
        if (done) return;
        if (live === 0) {
          if (idx < extras.length) launchNext();
          else finish(null);
        }
      };
      const run = async (spec, pre, timeoutMs) => {
        live++;
        const attemptStarted = Date.now();
        const a = { spec, conn: null, result: 'connecting', waitMs: 0, bytes: 0, error: '' };
        attempts.push(a);
        let conn = pre;
        if (!conn) {
          try {
            conn = await connectPath(spec.path, spec.ip, port, this.connectTimeoutMs, (s) => {
              this.sockets.add(s);
              rec.extra.add(s);
              s.once('close', () => {
                this.sockets.delete(s);
                rec.extra.delete(s);
              });
            });
            if (conn.rep !== 0) throw new Error('код ответа ' + conn.rep);
          } catch (e) {
            a.result = 'connect-error';
            a.error = e && e.message ? e.message : String(e);
            if (conn && conn.up) conn.up.destroy();
            return lost();
          }
        }
        a.connectMs = Date.now() - attemptStarted;
        conn.ip = spec.ip;
        conn.path = spec.path;
        a.conn = conn;
        if (done) {
          a.result = 'cancelled';
          conn.up.destroy();
          live--;
          return;
        }
        const waitStarted = Date.now();
        const reply = await waitFirstByte(conn.up, hello, timeoutMs);
        a.waitMs = Date.now() - waitStarted;
        if (done) {
          a.result = 'cancelled';
          conn.up.destroy();
          live--;
          return;
        }
        if (reply) {
          a.result = 'reply';
          a.bytes = reply.length;
          live--;
          if (spec.ip !== first.ip || spec.path.id !== firstPath.id) {
            this.counters.hedgeWins++;
            if (spec.path.id === 'direct') this.counters.directWins++;
            this.noteOnce(host + '>', `Узел не отвечал на ${first.ip}/${firstPath.id}, ответил ${spec.ip}/${spec.path.id}: ${host}`);
          }
          return finish({ conn, reply, tried });
        }
        // TCP/SOCKS CONNECT прошёл, но TLS-ответа за отведённое время не было.
        a.result = 'silent';
        markBad(spec.ip);
        markPathBad(spec.ip, spec.path.id);
        conn.up.destroy();
        lost();
      };
      client.once('close', () => finish(null));
      run({ ip: first.ip, path: firstPath }, first, this.firstByteMs);
      if (extras.length) hedge = setTimeout(launchNext, this.hedgeMs);
    });
  }

  /**
   * Передача данных. Если клиент начинает с TLS ClientHello, а сервер за firstByteMs не ответил, запускаются
   * запасные пути и адреса (см. firstReply). Если ответа нет нигде, соединение закрывается сразу, а не через
   * 30 секунд, и браузер быстро переключается сам.
   */
  async relay(client, first, { host, port, ips, route, label, group, paths, tRace }) {
    let cur = first;
    const rec = {
      id: ++this.seq,
      host,
      label,
      ip: first.ip,
      path: first.path ? first.path.id : 'main',
      t0: Date.now(),
      up: 0,
      down: 0,
      lastUp: 0,
      lastDown: 0,
      closer: '',
      extra: new Set(),
      kill: () => client.destroy(),
    };
    this.conns.set(rec.id, rec);
    let reported = false;
    const report = () => {
      if (reported) return;
      reported = true;
      this.conns.delete(rec.id);
      this.noteDone(host, cur.ip, rec.up, rec.down, Date.now() - rec.t0, rec.closer, cur.path);
    };
    client.on('error', () => {});
    client.once('close', () => {
      rec.closer = rec.closer || 'браузер';
      report();
      cur.up.destroy();
      for (const s of rec.extra) s.destroy();
    });

    let healthConfirmed = false;
    const confirmHealthy = () => {
      if (healthConfirmed) return;
      healthConfirmed = true;
      markGood(cur.ip);
      this.hostFailUntil.delete(host.toLowerCase() + ':' + port);
      this.learnGood(host, cur.ip);
      this.rememberHealthy(label, host, cur.ip);
      if (cur.path) markPathGood(cur.ip, cur.path.id, group);
      const fam = familyOf(host);
      if (fam && !fam.hostScoped) familyGood.set(fam.key, cur.ip);
      this.noteOk(host, cur.ip, Date.now() - tRace, cur.path);
    };

    const hello = await readFirstChunk(client, 3000);
    if (client.destroyed) return;
    if (hello) {
      rec.up += hello.length;
      rec.lastUp = Date.now();
    }
    const isTls = hello && hello.length > 2 && hello[0] === 0x16 && hello[1] === 0x03;
    if (isTls) {
      const win = await this.firstReply(client, hello, cur, { host, port, ips, rec, group, paths, route });
      if (client.destroyed) return;
      if (!win) {
        this.counters.silent++;
        this.coolHost(host.toLowerCase() + ':' + port, host, port, 'TLS не ответил ни по одному пути');
        rec.closer = 'прокси (нет ответа сервера)';
        this.noteSilent(host, cur.ip, false);
        return client.destroy();
      }
      cur = win.conn;
      rec.ip = cur.ip;
      rec.path = cur.path ? cur.path.id : rec.path;
      rec.down += win.reply.length;
      rec.lastDown = Date.now();
      confirmHealthy();
      client.write(win.reply);
    } else if (hello) {
      cur.up.write(hello);
    }
    const up = cur.up;
    up.on('error', () => {
      rec.closer = rec.closer || 'сервер или сеть (ошибка сокета)';
      client.destroy();
    });
    up.once('close', () => {
      rec.closer = rec.closer || 'сервер';
      report();
      client.destroy();
    });
    client.on('data', (d) => {
      rec.up += d.length;
      rec.lastUp = Date.now();
    });
    up.on('data', (d) => {
      confirmHealthy();
      rec.down += d.length;
      rec.lastDown = Date.now();
    });
    rec.kill = () => {
      client.destroy();
      up.destroy();
    };
    client.pipe(up);
    up.pipe(client);
  }

  coolHost(key, host, port, reason) {
    this.hostFailUntil.set(key, Date.now() + HOST_RETRY_MS);
    if (this.hostFailUntil.size > 500) {
      for (const [h, until] of this.hostFailUntil) if (until <= Date.now()) this.hostFailUntil.delete(h);
      while (this.hostFailUntil.size > 500) this.hostFailUntil.delete(this.hostFailUntil.keys().next().value);
    }
    this.noteOnce(key + '^', `Узел ${host}:${port}: ${reason}; повторная проверка через ${HOST_RETRY_MS / 1000} с`);
  }

  rememberHealthy(label, host, ip) {
    const key = String(label || 'main');
    const prior = this.recentHealthy.get(key) || [];
    const next = [{ host: host.toLowerCase(), ip, at: Date.now() }, ...prior.filter((x) => x.host !== host.toLowerCase())].slice(0, 6);
    this.recentHealthy.set(key, next);
  }

  healthHosts(label, maxAgeMs = 30 * 60 * 1000) {
    const now = Date.now();
    return (this.recentHealthy.get(String(label || 'main')) || []).filter((x) => now - x.at <= maxAgeMs).map((x) => x.host);
  }

  learnGood(host, ip) {
    if (net.isIP(ip) !== 4) return;
    const key = host.toLowerCase();
    const prior = hostGood.get(key);
    const ips = [ip, ...(prior && prior.exp > Date.now() ? prior.ips.filter((x) => x !== ip) : [])].slice(0, 3);
    if (prior && prior.ips[0] === ip) {
      prior.exp = Date.now() + HOST_GOOD_MS;
      return;
    }
    hostGood.set(key, { ips, exp: Date.now() + HOST_GOOD_MS });
    if (this.onKnown && !this.knownTimer) {
      this.knownTimer = setTimeout(() => {
        this.knownTimer = null;
        try { this.onKnown(this.exportKnown()); } catch (_) { /* сохранение не критично */ }
      }, 30000);
      this.knownTimer.unref();
    }
  }

  exportKnown() {
    const out = {};
    const now = Date.now();
    for (const [h, v] of [...hostGood.entries()].slice(-200)) if (v.exp > now) out[h] = v.ips;
    return out;
  }

  noteSilent(host, ip, last) {
    this.noteOnce(host + '#', `Сервер не ответил на запрос: ${host} (${ip}), соединение закрыто${last ? '' : ', запасные пути и адреса не помогли'}`);
  }

  noteRetry(host, ip) {
    this.noteOnce(host + '>', `Адрес не ответил, повтор на другом: ${host} (${ip})`);
  }

  noteOnce(key, text) {
    const last = this.failed.get(key) || 0;
    if (Date.now() - last < 20000) return;
    this.failed.set(key, Date.now());
    this.log(text);
  }
}

module.exports = {
  DohSocks,
  resolve4,
  resolve6,
  parseDohAnswer,
  dohResolve,
  dohResolveWhatsApp,
  raceConnect,
  candidateIps,
  dohStat,
  resetMemory,
  _test: { markBad, markGood, isBad, badUntil, familyGood, cache, inflight, pathBad, pathGoodIp, pathGoodGroup, orderPaths, isPathBad, resetMemory, DOH_ENDPOINTS, WHATSAPP_DOH_ENDPOINTS, hostGood, ipv6ToBuffer, ipsForPath },
};
