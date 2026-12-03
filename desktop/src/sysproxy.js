const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { windowsHide: true, timeout: 60000, ...opts }, (err, stdout, stderr) => {
      if (err) {
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout: String(stdout), stderr: String(stderr) });
      }
    });
  });
}

// ------------------------------------------------------------------ Windows (реестр WinINET, без прав администратора)

const WIN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';

/** Значение из вывода `reg query`. */
function parseRegValue(stdout, name) {
  const m = String(stdout).match(new RegExp(name + '\\s+REG_\\w+\\s+(.*)'));
  return m ? m[1].trim() : null;
}

async function winGet(name) {
  try {
    const { stdout } = await run('reg', ['query', WIN_KEY, '/v', name]);
    return parseRegValue(stdout, name);
  } catch (_) {
    return null;
  }
}

async function winSet(name, value) {
  await run('reg', ['add', WIN_KEY, '/v', name, '/t', 'REG_SZ', '/d', value, '/f']);
}

async function winDelete(name) {
  try {
    await run('reg', ['delete', WIN_KEY, '/v', name, '/f']);
  } catch (_) {
    /* значения могло не быть */
  }
}

async function winRefresh() {
  const script =
    "$sig='[DllImport(\"wininet.dll\", SetLastError=true)] public static extern bool InternetSetOption(IntPtr h, int o, IntPtr b, int l);';" +
    '$t=Add-Type -MemberDefinition $sig -Name WI -Namespace WT -PassThru;' +
    '$t::InternetSetOption([IntPtr]::Zero,39,[IntPtr]::Zero,0)|Out-Null;' +
    '$t::InternetSetOption([IntPtr]::Zero,37,[IntPtr]::Zero,0)|Out-Null';
  try {
    await run('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script]);
  } catch (_) {
    /* настройка применится при следующем обновлении системы */
  }
}

// ------------------------------------------------------------------ macOS (networksetup, нужен пароль администратора)

const sq = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;

async function macServices() {
  const { stdout } = await run('networksetup', ['-listallnetworkservices']);
  return stdout
    .split('\n')
    .slice(1)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('*'));
}

/** Разбор вывода `networksetup -getautoproxyurl`. */
function parseAutoProxy(stdout) {
  const url = (String(stdout).match(/^URL:\s*(.*)$/m) || [])[1] || '';
  const enabled = /yes/i.test((String(stdout).match(/^Enabled:\s*(.*)$/m) || [])[1] || '');
  return { url: url.trim() === '(null)' ? '' : url.trim(), enabled };
}

async function macGetAuto(service) {
  try {
    const { stdout } = await run('networksetup', ['-getautoproxyurl', service]);
    return parseAutoProxy(stdout);
  } catch (_) {
    return { url: '', enabled: false };
  }
}

async function macAdmin(lines) {
  const file = path.join(os.tmpdir(), `wt-proxy-${process.pid}-${Date.now()}.sh`);
  fs.writeFileSync(file, lines.join('\n') + '\n', { mode: 0o700 });
  try {
    const apple = String(file).replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    await run('osascript', ['-e', `do shell script "/bin/sh ${apple}" with administrator privileges`], { timeout: 120000 });
  } finally {
    try {
      fs.unlinkSync(file);
    } catch (_) {
      /* ignore */
    }
  }
}

// ------------------------------------------------------------------ общий интерфейс

/**
 * Включает автоматическую настройку прокси (PAC) в системе. Прежние значения запоминаются для восстановления.
 * Флаг sysproxyInstalled ставится только ПОСЛЕ успешного применения: иначе отменённый запрос пароля на macOS
 * оставлял флаг включённым, и следующий запуск защиты пропускал настройку (защита "включена", а PAC в системе нет).
 * Если настройки уже были установлены нами, прежние значения не перезаписываются (иначе потеряется оригинал).
 */
async function install(pacUrl, store, log) {
  const already = store.get('sysproxyInstalled', false);
  if (process.platform === 'win32') {
    const prev = already ? store.get('sysproxyPrev', {}) : { AutoConfigURL: await winGet('AutoConfigURL') };
    await winSet('AutoConfigURL', pacUrl);
    await winRefresh();
    store.set('sysproxyPrev', prev);
    store.set('sysproxyInstalled', true);
    store.set('sysproxyUrl', pacUrl);
    log('Системный прокси: включена автонастройка (PAC)');
  } else if (process.platform === 'darwin') {
    const services = await macServices();
    const prev = already ? { ...store.get('sysproxyPrev', {}) } : {};
    for (const s of services) if (!(s in prev)) prev[s] = await macGetAuto(s);
    const lines = [];
    for (const s of services) {
      lines.push(`networksetup -setautoproxyurl ${sq(s)} ${sq(pacUrl)}`);
      lines.push(`networksetup -setautoproxystate ${sq(s)} on`);
    }
    await macAdmin(lines);
    store.set('sysproxyPrev', prev);
    store.set('sysproxyInstalled', true);
    store.set('sysproxyUrl', pacUrl);
    log('Системный прокси: включена автонастройка (PAC) для ' + services.length + ' сетевых служб');
  } else {
    log('Системный прокси: на этой ОС не настраивается (только для разработки)');
  }
}

/**
 * Проверяет, что в системе прямо сейчас стоит именно наш PAC (а не устаревший адрес прошлого запуска,
 * не сброшенный пользователем и не чужой). Возвращает { ok, detail } для сообщения в журнал.
 */
async function check(pacUrl) {
  try {
    if (process.platform === 'win32') {
      const cur = await winGet('AutoConfigURL');
      return { ok: cur === pacUrl, detail: cur || 'не задан' };
    }
    if (process.platform === 'darwin') {
      const services = await macServices();
      const bad = [];
      for (const s of services) {
        const a = await macGetAuto(s);
        if (!a.enabled || a.url !== pacUrl) bad.push(`${s}: ${a.enabled ? a.url || 'пусто' : 'выключен'}`);
      }
      return { ok: bad.length === 0, detail: bad.join('; ') };
    }
  } catch (e) {
    return { ok: false, detail: e.message };
  }
  return { ok: true, detail: '' };
}

/**
 * Быстрая проверка без прав администратора (для сторожа): стоит ли в системе наш PAC прямо сейчас.
 * macOS: один вызов scutil вместо networksetup по каждой службе. Заодно сообщает о ручных прокси, они могут мешать.
 */
async function quickCheck(pacUrl) {
  try {
    if (process.platform === 'darwin') {
      const { stdout } = await run('scutil', ['--proxy'], { timeout: 5000 });
      const en = /ProxyAutoConfigEnable\s*:\s*(\d)/.exec(stdout);
      const url = /ProxyAutoConfigURLString\s*:\s*(\S+)/.exec(stdout);
      const on = !!en && en[1] === '1';
      const manual = ['HTTPEnable', 'HTTPSEnable', 'SOCKSEnable'].filter((k) => new RegExp(k + '\\s*:\\s*1').test(stdout));
      const ok = on && !!url && url[1] === pacUrl;
      return { ok, detail: ok ? '' : on ? 'PAC ' + (url ? url[1] : 'без адреса') : 'автонастройка прокси выключена', manual };
    }
    const r = await check(pacUrl);
    return { ...r, manual: [] };
  } catch (e) {
    return { ok: true, detail: 'не удалось проверить: ' + e.message, manual: [] };
  }
}

/** Возвращает прежние настройки прокси. */
async function restore(store, log) {
  if (!store.get('sysproxyInstalled', false)) return;
  const prev = store.get('sysproxyPrev', {});
  if (process.platform === 'win32') {
    if (prev.AutoConfigURL) await winSet('AutoConfigURL', prev.AutoConfigURL);
    else await winDelete('AutoConfigURL');
    await winRefresh();
  } else if (process.platform === 'darwin') {
    const lines = [];
    for (const [s, v] of Object.entries(prev)) {
      if (v.url) lines.push(`networksetup -setautoproxyurl ${sq(s)} ${sq(v.url)}`);
      lines.push(`networksetup -setautoproxystate ${sq(s)} ${v.enabled ? 'on' : 'off'}`);
    }
    if (lines.length) await macAdmin(lines);
  }
  store.set('sysproxyInstalled', false);
  store.set('sysproxyUrl', '');
  log('Системный прокси: настройки возвращены');
}

/** Снимает настройки, оставшиеся после аварийного закрытия прошлого сеанса. */
async function cleanupStale(store, log) {
  if (store.get('sysproxyInstalled', false)) {
    log('Найдены настройки прокси от прошлого сеанса, возвращаю прежние');
    try {
      await restore(store, log);
    } catch (e) {
      log('Не удалось вернуть настройки прокси: ' + e.message);
    }
  }
}

module.exports = { install, check, quickCheck, restore, cleanupStale, run, sq, parseRegValue, parseAutoProxy };
