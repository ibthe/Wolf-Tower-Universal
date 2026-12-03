const tls = require('tls');
const { socks5Connect } = require('./probe');

/**
 * Сторож: раз в intervalMs проверяет, что через локальный конвейер (SOCKS-переходник -> ByeDPI) реально проходит
 * TLS-рукопожатие до каждого включённого сервиса. Параллельно делает контрольную проверку напрямую (обычные сайты):
 * если не отвечает и она, пропал интернет, а не конвейер, и сторож ничего не трогает.
 * Если все сервисы молчат два раунда подряд при живой контрольной проверке, конвейер считается зависшим и
 * восстанавливается по ступеням: сброс состояния переходника, затем перезапуск ByeDPI и переходника.
 * Цель: после сбоя связь возвращается сама, а в журнале остаётся полная картина момента сбоя.
 */

function probeVia(port, host, timeoutMs, destPort = 443) {
  return new Promise((resolve) => {
    const t0 = Date.now();
    let raw = null;
    let secure = null;
    let finished = false;
    const done = (r) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      try {
        if (secure) secure.destroy();
      } catch (_) {
        /* ignore */
      }
      try {
        if (raw) raw.destroy();
      } catch (_) {
        /* ignore */
      }
      resolve({ ...r, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => done({ ok: false, why: raw ? 'TLS: сервер не ответил за ' + timeoutMs + ' мс' : 'SOCKS: нет ответа за ' + timeoutMs + ' мс' }), timeoutMs + 500);
    socks5Connect(port, host, destPort, timeoutMs).then(
      (sock) => {
        raw = sock;
        if (finished) return sock.destroy();
        secure = tls.connect({ socket: sock, servername: host, rejectUnauthorized: false });
        secure.once('secureConnect', () => done({ ok: true }));
        secure.once('error', (e) => done({ ok: false, why: 'TLS: ' + (e.code || e.message) }));
      },
      (e) => done({ ok: false, why: e.message })
    );
  });
}

function probeDirect(target, timeoutMs) {
  const host = typeof target === 'string' ? target : target.host;
  const port = typeof target === 'string' ? 443 : target.port;
  return new Promise((resolve) => {
    const t0 = Date.now();
    const s = tls.connect({ host, port, servername: host, rejectUnauthorized: false });
    const done = (ok) => {
      clearTimeout(timer);
      s.destroy();
      resolve({ ok, ms: Date.now() - t0 });
    };
    const timer = setTimeout(() => done(false), timeoutMs);
    s.once('secureConnect', () => done(true));
    s.once('error', () => done(false));
  });
}

class Health {
  constructor({ engine, log, intervalMs = 30000, firstDelayMs = 20000, lagWarnMs = 2000, probeTimeoutMs = 8000, healGapMs = 60000, baselineHosts = ['www.wikipedia.org', 'example.com'] }) {
    this.engine = engine;
    this.log = log;
    this.intervalMs = intervalMs;
    this.firstDelayMs = firstDelayMs;
    this.lagWarnMs = lagWarnMs;
    this.probeTimeoutMs = probeTimeoutMs;
    this.healGapMs = healGapMs;
    this.baselineHosts = baselineHosts;
    this.timer = null;
    this.lagTimer = null;
    this.running = false;
    this.busy = false;
    this.streak = {}; // id -> число неудач подряд
    this.last = ''; // подпись прошлого итога, чтобы не повторять одно и то же
    this.healLevel = 0;
    this.lastHeal = 0;
    this.gaveUp = false;
    this.netDown = false;
    this.maxLag = 0;
    this.lastLagLog = 0;
    this.results = {}; // id -> { ok, ms, why, at }
    this.rounds = 0;
  }

  start() {
    this.stop();
    this.running = true;
    this.streak = {};
    this.last = '';
    this.healLevel = 0;
    this.gaveUp = false;
    this.rounds = 0;
    let prev = Date.now();
    this.lagTimer = setInterval(() => {
      const now = Date.now();
      const lag = now - prev - 1000;
      prev = now;
      if (lag > this.maxLag) this.maxLag = lag;
      if (lag > this.lagWarnMs && now - this.lastLagLog > 20000) {
        this.lastLagLog = now;
        this.log(`Цикл событий приложения был заморожен на ${Math.round(lag / 1000)} с (сон, блокировка экрана или система притормозила процесс)`);
      }
    }, 1000);
    this.lagTimer.unref();
    this.schedule(this.firstDelayMs);
  }

  stop() {
    this.running = false;
    clearTimeout(this.timer);
    clearInterval(this.lagTimer);
    this.timer = null;
    this.lagTimer = null;
  }

  schedule(ms) {
    clearTimeout(this.timer);
    if (!this.running) return;
    this.timer = setTimeout(() => this.round().catch(() => {}), ms);
    this.timer.unref();
  }

  /** Внеочередная проверка (после пробуждения системы, смены сети). */
  kick(delayMs = 4000) {
    if (this.running) this.schedule(delayMs);
  }

  async baseline() {
    const rs = await Promise.all(this.baselineHosts.map((h) => probeDirect(h, 6000)));
    return rs.some((r) => r.ok);
  }

  async round() {
    const engine = this.engine;
    if (!this.running || this.busy || !engine.running || engine.restarting) return this.schedule(this.intervalMs);
    this.busy = true;
    try {
      this.rounds++;
      const targets = engine.healthTargets();
      if (!targets.length) return;
      const [netOk, ...res] = await Promise.all([this.baseline(), ...targets.map((t) => probeVia(t.port, t.host, this.probeTimeoutMs, t.destPort || 443))]);
      if (!this.running || !engine.running) return;
      if (!netOk) {
        if (!this.netDown) this.log('Проверка связи: обычные сайты напрямую тоже не отвечают, похоже, пропал интернет (сеть, Wi-Fi). Конвейер не трогаю');
        this.netDown = true;
        return;
      }
      if (this.netDown) {
        this.netDown = false;
        this.log('Проверка связи: интернет снова доступен');
      }
      const parts = [];
      let okCount = 0;
      targets.forEach((t, i) => {
        const r = res[i];
        this.results[t.id] = { ...r, at: Date.now() };
        this.streak[t.id] = r.ok ? 0 : (this.streak[t.id] || 0) + 1;
        if (r.ok) okCount++;
        parts.push(r.ok ? `${t.name} ок ${r.ms} мс` : `${t.name} НЕТ (${r.why})`);
      });
      const sig = targets.map((t, i) => (res[i].ok ? '1' : '0')).join('');
      if (sig !== this.last || okCount < targets.length) {
        this.log('Проверка связи: ' + parts.join('; '));
      }
      this.last = sig;

      if (okCount > 0) {
        if (this.healLevel > 0 && okCount === targets.length) this.log('Связь восстановлена');
        if (okCount === targets.length) {
          this.healLevel = 0;
          this.gaveUp = false;
        }
        // частичный сбой: подробности один раз на эпизод
        if (okCount < targets.length && targets.some((t) => this.streak[t.id] === 3)) this.dump('часть сервисов не отвечает');
        return;
      }
      // молчат все сервисы при живом интернете
      const worst = Math.min(...targets.map((t) => this.streak[t.id]));
      if (worst === 2) this.dump('все сервисы молчат');
      if (worst >= 2) await this.heal();
    } finally {
      this.busy = false;
      this.schedule(this.intervalMs);
    }
  }

  dump(why) {
    this.log('--- Состояние при сбое: ' + why + ' ---');
    for (const l of this.engine.describeState()) this.log('  ' + l);
  }

  async heal() {
    const now = Date.now();
    if (this.gaveUp || now - this.lastHeal < this.healGapMs) return;
    this.lastHeal = now;
    this.healLevel++;
    const engine = this.engine;
    if (this.healLevel === 1) {
      this.log('Автовосстановление, шаг 1: сброс состояния переходника и закрытие зависших соединений');
      if (engine.front) engine.front.resetState();
    } else if (this.healLevel <= 3) {
      this.log(`Автовосстановление, шаг ${this.healLevel}: перезапуск ByeDPI и переходника`);
      await engine.softRestart('сторож: сервисы не отвечают');
    } else {
      this.gaveUp = true;
      this.log('Автовосстановление не помогло. Проблема не в зависании конвейера: скопируйте журнал (кнопка диагностики) и пришлите разработчику');
      this.dump('автовосстановление исчерпано');
    }
  }
}

module.exports = { Health, probeVia, probeDirect };
