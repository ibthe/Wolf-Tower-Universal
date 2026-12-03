const net = require('net');
const tls = require('tls');

/** Страница должна дочитаться до конца или дойти хотя бы до этого размера (ловит обрыв после ~16 КБ). */
const MIN_BYTES = 40000;

class Reader {
  constructor(sock) {
    this.sock = sock;
    this.buf = Buffer.alloc(0);
    this.waiters = [];
    this.err = null;
    this.ended = false;
    this.onData = (d) => {
      this.buf = Buffer.concat([this.buf, d]);
      this.pump();
    };
    this.onError = (e) => {
      this.err = e;
      this.pump();
    };
    this.onClose = () => {
      this.ended = true;
      this.pump();
    };
    sock.on('data', this.onData);
    sock.on('error', this.onError);
    sock.on('close', this.onClose);
  }

  pump() {
    while (this.waiters.length) {
      const w = this.waiters[0];
      if (this.buf.length >= w.n) {
        this.waiters.shift();
        const out = this.buf.subarray(0, w.n);
        this.buf = this.buf.subarray(w.n);
        w.resolve(out);
      } else if (this.err || this.ended) {
        this.waiters.shift();
        w.reject(this.err || new Error('соединение закрыто'));
      } else {
        break;
      }
    }
  }

  read(n) {
    return new Promise((resolve, reject) => {
      this.waiters.push({ n, resolve, reject });
      this.pump();
    });
  }

  detach() {
    this.sock.removeListener('data', this.onData);
    this.sock.removeListener('close', this.onClose);
  }
}

/** Подключение к host:port через локальный SOCKS5 (имя домена передаётся прокси). */
async function socks5Connect(proxyPort, host, destPort, timeoutMs) {
  const sock = net.connect({ host: '127.0.0.1', port: proxyPort });
  sock.setNoDelay(true);
  const timer = setTimeout(() => sock.destroy(new Error('таймаут')), timeoutMs);
  const r = new Reader(sock);
  try {
    await new Promise((resolve, reject) => {
      sock.once('connect', resolve);
      sock.once('error', reject);
    });
    sock.write(Buffer.from([5, 1, 0]));
    const g = await r.read(2);
    if (g[1] !== 0) throw new Error('SOCKS: авторизация не принята');
    const hb = Buffer.from(host, 'ascii');
    sock.write(Buffer.concat([Buffer.from([5, 1, 0, 3, hb.length]), hb, Buffer.from([destPort >> 8, destPort & 255])]));
    const h = await r.read(4);
    if (h[1] !== 0) throw new Error('SOCKS: отказ ' + h[1]);
    const skip = h[3] === 1 ? 4 : h[3] === 4 ? 16 : (await r.read(1))[0];
    await r.read(skip + 2);
    r.detach();
    clearTimeout(timer);
    return sock;
  } catch (e) {
    clearTimeout(timer);
    sock.destroy();
    throw e;
  }
}

function withTimeout(promise, ms) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(new Error('таймаут')), ms);
    }),
  ]).finally(() => clearTimeout(t));
}

function readResponse(sock, timeoutMs, minBytes = MIN_BYTES, budgetMs = 0) {
  return new Promise((resolve) => {
    let total = 0;
    let header = '';
    let headerDone = false;
    let statusCode = 0;
    let contentLength = null;
    let chunked = false;
    let finished = false;
    let budgetTimer = null;
    const done = (ok, why = '') => {
      if (finished) return;
      finished = true;
      clearTimeout(budgetTimer);
      sock.removeAllListeners();
      sock.on('error', () => {});
      resolve({ ok, bytes: total, statusCode, why });
    };
    const complete = () => {
      if (!headerDone || statusCode < 200 || statusCode >= 400) return false;
      if (statusCode === 204 || statusCode === 304) return true;
      if (chunked) return total >= minBytes;
      if (contentLength !== null) return total >= contentLength && (total >= minBytes || total === contentLength);
      return total >= minBytes;
    };
    const failIncomplete = () => {
      if (!headerDone) return done(false, 'сервер закрыл соединение до HTTP-заголовков');
      if (statusCode < 200 || statusCode >= 400) return done(false, 'HTTP ' + (statusCode || 'неизвестный статус'));
      if (chunked && total < minBytes) return done(false, 'HTTP: получено ' + total + ' Б, требуется ' + minBytes + ' Б');
      if (contentLength !== null && total !== contentLength) return done(false, 'HTTP: неполное тело ' + total + '/' + contentLength + ' Б');
      return done(true);
    };
    const onData = (d) => {
      if (!headerDone) {
        header += d.toString('latin1');
        const split = header.indexOf('\\r\\n\\r\\n');
        if (split < 0) {
          if (header.length > 32768) done(false, 'HTTP: заголовки превышают 32 КБ');
          return;
        }
        const rawHeaders = header.slice(0, split);
        const lines = rawHeaders.split('\\r\\n');
        const match = /^HTTP\\/\\d(?:\\.\\d)?\\s+(\\d{3})(?:\\s|$)/i.exec(lines[0] || '');
        statusCode = match ? Number(match[1]) : 0;
        const headers = {};
        for (const line of lines.slice(1)) {
          const at = line.indexOf(':');
          if (at > 0) headers[line.slice(0, at).trim().toLowerCase()] = line.slice(at + 1).trim();
        }
        const length = headers['content-length'];
        if (length !== undefined && /^\\d+$/.test(length)) contentLength = Number(length);
        chunked = /chunked/i.test(headers['transfer-encoding'] || '');
        const bodyInFirstChunk = header.slice(split + 4);
        total += Buffer.byteLength(bodyInFirstChunk, 'latin1');
        header = '';
        headerDone = true;
        if (statusCode < 200 || statusCode >= 400) return done(false, 'HTTP ' + (statusCode || 'не удалось разобрать статус'));
      } else {
        total += d.length;
      }
      if (complete()) done(true);
    };
    if (budgetMs > 0) budgetTimer = setTimeout(() => done(false, 'превышен бюджет HTTP-пробы ' + budgetMs + ' мс'), budgetMs);
    sock.setTimeout(timeoutMs);
    sock.on('timeout', () => done(false, 'тайм-аут ожидания HTTP-ответа'));
    sock.on('error', (e) => done(false, 'ошибка HTTP-сокета: ' + (e.code || e.message)));
    sock.on('data', onData);
    sock.on('end', failIncomplete);
    sock.on('close', failIncomplete);
  });
}

/**
 * Успех = рукопожатие TLS прошло (с проверкой сертификата), сервер вернул успешный HTTP-статус (2xx/3xx) и ответ
 * дочитан до конца или дошёл минимум до MIN_BYTES. tlsOptions: destPort и tls нужны только тестам; minBytes и budgetMs
 * задают порог по размеру и времени (для сервисов с замедлением, YouTube).
 */
async function measureHost(host, proxyPort, timeoutMs = 5000, tlsOptions = {}) {
  let raw = null;
  let secure = null;
  let stage = 'SOCKS';
  const t0 = Date.now();
  try {
    raw = await socks5Connect(proxyPort, host, tlsOptions.destPort || 443, timeoutMs);
    stage = 'TLS';
    secure = tls.connect({ socket: raw, servername: host, ...tlsOptions.tls });
    await withTimeout(
      new Promise((resolve, reject) => {
        secure.once('secureConnect', resolve);
        secure.once('error', reject);
      }),
      timeoutMs
    );
    const latencyMs = Date.now() - t0;
    stage = 'HTTP';
    let wireBytes = 0;
    secure.on('data', (d) => (wireBytes += d.length));
    const t1 = Date.now();
    secure.write(
      `GET / HTTP/1.1\\r\\nHost: ${host}\\r\\nUser-Agent: Mozilla/5.0\\r\\nAccept: */*\\r\\n` +
        'Accept-Encoding: identity\\r\\nConnection: close\\r\\n\\r\\n'
    );
    const response = await readResponse(secure, timeoutMs, tlsOptions.minBytes || MIN_BYTES, tlsOptions.budgetMs || 0);
    const readMs = Math.max(1, Date.now() - t1);
    return {
      ...response,
      stage: response.ok ? 'complete' : 'HTTP',
      latencyMs,
      kbps: response.ok ? Math.round((wireBytes * 1000) / readMs / 1024) : 0,
      wireBytes,
    };
  } catch (e) {
    return {
      ok: false,
      stage,
      why: stage + ': ' + (e && (e.code || e.message) ? (e.code || e.message) : String(e)),
      latencyMs: Math.max(0, Date.now() - t0),
      kbps: 0,
      bytes: 0,
    };
  } finally {
    try { if (secure) secure.destroy(); } catch (_) {}
    try { if (raw) raw.destroy(); } catch (_) {}
  }
}

/** То же, что measureHost, но только успех или неудача. */
async function probeHost(host, proxyPort, timeoutMs = 5000, tlsOptions = {}) {
  return (await measureHost(host, proxyPort, timeoutMs, tlsOptions)).ok;
}

module.exports = { probeHost, measureHost, socks5Connect, readResponse, MIN_BYTES };
