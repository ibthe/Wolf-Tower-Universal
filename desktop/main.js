const { app, BrowserWindow, Tray, Menu, nativeImage, ipcMain, clipboard, shell, powerMonitor } = require('electron');
const fs = require('fs');
const path = require('path');
const { Store } = require('./src/store');
const { loadConfig, forName, buildGroups, parseRaw, supported, enabledIds: enabledOf, BASE } = require('./src/profiles');
const { Engine, ByeDpi, freePort } = require('./src/engine');
const { hasWinwsSupport, effectiveDesktopEngine } = require('./src/native-engines');
const i18n = require('./src/i18n');
const { tr, trf } = i18n;
const autoprobe = require('./src/autoprobe');
const { dohStat, resetMemory } = require('./src/dohsocks');
const { buildReport } = require('./src/diag');

if (process.env.WT_USER_DATA) app.setPath('userData', process.env.WT_USER_DATA);

// Приложение живёт в трее с закрытым окном и при этом само пропускает через себя трафик браузера (SOCKS-переходник).
// Chromium и macOS (App Nap) притормаживают таймеры и ввод-вывод скрытых приложений: прокси "замирает", а у пользователя
// пропадают только заблокированные сайты. Отключаем троттлинг фоновых окон и таймеров. App Nap на macOS отключён
// в Info.plist (NSAppSleepDisabled, см. package.json).
app.commandLine.appendSwitch('disable-background-timer-throttling');
app.commandLine.appendSwitch('disable-renderer-backgrounding');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const smokeShot = process.env.WT_SMOKE_SHOT || '';
if (!smokeShot && !app.requestSingleInstanceLock()) app.quit();

const resourcesDir = app.isPackaged ? path.join(process.resourcesPath, 'resources') : path.join(__dirname, 'resources');

let win = null;
let tray = null;
let store;
let config;
let engine;
let quitting = false;
let busy = false;
let probeCancel = false;
let probe = { running: false, done: false, progress: '', report: '', scores: {} };
const logs = [];

const enabledIds = () => enabledOf(config, store);
const strategyFor = (id) => store.get('strategy_' + id, config.defaultStrategy);

function appendLog(msg) {
  const t = new Date().toTimeString().slice(0, 8);
  const line = `${t} ${msg}`;
  logs.push(line);
  if (logs.length > 1000) logs.shift();
  if (win && !win.isDestroyed()) win.webContents.send('log', line);
}

function snapshot() {
  const chosen = {};
  const ranking = {};
  for (const p of config.profiles) {
    chosen[p.id] = strategyFor(p.id);
    ranking[p.id] = store.get('ranking_' + p.id, []);
  }
  return {
    platform: process.platform,
    engineMode: effectiveDesktopEngine(store, resourcesDir),
    engineModes: [
      { id: 'byedpi', label: 'ByeDPI' },
      ...(hasWinwsSupport(resourcesDir) ? [{ id: 'zapret-winws', label: tr('zapret winws: split') },
        { id: 'zapret-winws-disorder', label: tr('zapret winws: disorder') }] : []),
      ...(process.platform === 'darwin' && fs.existsSync(path.join(resourcesDir, 'bin', 'darwin', 'hev-socks5-tunnel')) && fs.existsSync(path.join(resourcesDir, 'bin', 'darwin', 'macos-utun-supervisor.sh')) ? [
        { id: 'macos-utun', label: 'macOS: полный utun (экспериментальный)' },
      ] : []),
      ...(process.platform === 'darwin' && fs.existsSync(path.join(resourcesDir, 'bin', 'darwin', 'tpws')) ? [
        { id: 'tpws', label: tr('zapret tpws: split') },
        { id: 'tpws-disorder', label: tr('zapret tpws: split + disorder') },
      ] : []),
      ...(fs.existsSync(path.join(resourcesDir, 'bin', process.platform, process.platform === 'win32' ? 'sing-box.exe' : 'sing-box')) ? [
        { id: 'singbox-record', label: tr('sing-box: фрагментация TLS-записей') },
        { id: 'singbox-fragment', label: tr('sing-box: фрагментация TLS') },
      ] : []),
    ],
    running: engine.running,
    busy,
    lang: i18n.getLang(),
    langs: i18n.LANGS,
    dict: i18n.table(),
    profiles: config.profiles.map((p) => ({ id: p.id, name: p.name })),
    strategies: config.strategies.filter((s) => supported(s)),
    enabled: enabledIds(),
    chosen,
    ranking, // найденные автоподбором пути по сервисам: лучший первым, с замерами
    license: { plan: 'free' },
    probe,
    port: engine.socksPort || store.get('socksPort', 18080),
  };
}

function pushState() {
  if (win && !win.isDestroyed()) win.webContents.send('state', snapshot());
  updateTray();
}

function updateTray() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    { label: tr('Открыть Wolf Tower'), click: showWindow },
    { label: engine.running ? tr('Выключить защиту') : tr('Включить защиту'), click: () => toggleProtection() },
    { type: 'separator' },
    { label: tr('Выход'), click: () => app.quit() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(engine.running ? tr('Wolf Tower: защита включена') : tr('Wolf Tower: защита выключена'));
}

function showWindow() {
  if (!win || win.isDestroyed()) createWindow();
  win.show();
  win.focus();
}

async function toggleProtection() {
  if (busy) return;
  busy = true;
  pushState();
  try {
    if (engine.running) {
      await engine.stop();
    } else {
      await engine.start();
    }
  } finally {
    busy = false;
    pushState();
  }
}

async function runProbe() {
  const ids = enabledIds();
  const profiles = config.profiles.filter((p) => ids.includes(p.id));
  if (probe.running || engine.running || !profiles.length) return;
  probeCancel = false;
  probe = { running: true, done: false, progress: tr('Подготовка…'), report: '', scores: {} };
  pushState();
  try {
    // Автоподбор запускается только при выключенной защите: очищаем DNS/health-кэш, чтобы все стратегии
    // проверялись на свежих DNS-ответах, а не наследовали адрес из предыдущего подбора.
    resetMemory();
    Object.assign(dohStat, { ok: 0, fail: 0, lastOk: 0, lastFail: 0, lastErr: '', stale: 0, system: 0 });
    const candidates = ['none', ...config.strategies.filter((s) => supported(s))];
    const stats = {};
    const diagnostics = {};
    const counts = await autoprobe.score({
      stats,
      diagnostics,
      makeProcess: () => new ByeDpi(engine.bin),
      freePort,
      forName: (s) => [...BASE, ...buildGroups(profiles.map((profile) => ({ profile, strategy: s })))],
      profiles,
      candidates,
      isCancelled: () => probeCancel,
      onProgress: (n) => {
        probe = { ...probe, progress: trf('Проверено вариантов: {0} из {1}', n, candidates.length) };
        pushState();
      },
    });
    if (probeCancel) {
      probe = { running: false, done: true, progress: '', report: tr('Подбор отменён, настройки не менялись'), scores: {} };
    } else {
      const lines = [];
      const scores = {};
      for (const p of profiles) {
        const total = p.probeHosts.length;
        if (!total) {
          lines.push(trf('{0}: нет адресов для проверки', p.name));
          continue;
        }
        // Проба смотрит только TLS: для match_all-сервиса "без обхода" не выбираем (чат идёт без SNI)
        const list = p.matchAll ? candidates.filter((c) => c !== 'none') : candidates;
        const ranking = autoprobe.rank(stats[p.id], list, total);
        store.set('ranking_' + p.id, ranking);
        const top = ranking[0];
        if (!top) {
          const d = diagnostics[p.id] || {};
          const stages = Object.entries(d.stages || {}).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}: ${v}`).join(', ') || 'нет данных';
          const examples = (d.examples || []).slice(0, 4).map((x) => `${x.host} — ${x.stage}: ${x.why}`).join('; ');
          lines.push(trf('{0}: ни одна стратегия не прошла проверку (0/{1}). Этапы отказа: {2}.', p.name, total, stages));
          if (examples) lines.push(trf('Примеры: {0}', examples));
        } else {
          store.set('strategy_' + p.id, top.strategy);
          scores[p.id] = `${top.ok}/${total}`;
          lines.push(
            trf(
              '{0}: {1} ({2}/{3}, {4} мс, {5} КБ/с), найдено путей: {6}',
              p.name,
              top.strategy === 'none' ? tr('обход не нужен') : top.strategy,
              top.ok,
              total,
              top.latencyMs,
              top.kbps,
              ranking.length
            )
          );
        }
      }
      lines.unshift(trf('DNS за время подбора: DoH успешно {0}, ошибок {1}, системный DNS {2}, старый кэш {3}{4}', dohStat.ok, dohStat.fail, dohStat.system, dohStat.stale, dohStat.lastErr ? trf('; последняя ошибка DoH: {0}', dohStat.lastErr) : ''));
      probe = { running: false, done: true, progress: '', report: lines.join('\n'), scores };
    }
  } catch (e) {
    probe = { running: false, done: true, progress: '', report: trf('Ошибка подбора: {0}', e.message), scores: {} };
  }
  pushState();
}

function createWindow() {
  win = new BrowserWindow({
    width: 560,
    height: smokeShot ? 1700 : 820,
    minWidth: 440,
    minHeight: 560,
    title: 'Wolf Tower',
    icon: path.join(resourcesDir, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  if (process.platform !== 'darwin') win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('close', (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });
  if (smokeShot) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        const img = await win.webContents.capturePage();
        fs.writeFileSync(smokeShot, img.toPNG());
        quitting = true;
        app.quit();
      }, 1500);
    });
  }
}

app.whenReady().then(async () => {
  store = new Store(app.getPath('userData'));
  i18n.load([path.join(resourcesDir, 'translations.json'), path.join(__dirname, '..', 'i18n', 'translations.json')]);
  i18n.setLang(store.get('lang', i18n.fromLocale(app.getLocale())));
  config = loadConfig([path.join(resourcesDir, 'profiles.json'), path.join(__dirname, '..', 'profiles', 'profiles.json')]);
  engine = new Engine({ resourcesDir, store, config, userDataPath: app.getPath('userData') });
  engine.on('log', appendLog);
  engine.on('changed', pushState);

  if (process.platform !== 'darwin') Menu.setApplicationMenu(null);

  // Если прошлый запуск завершился аварийно, возвращаем системные настройки прокси
  try {
    await require('./src/sysproxy').restore(store, appendLog);
  } catch (e) {
    appendLog('Не удалось вернуть прежние настройки прокси: ' + e.message);
  }

  createWindow();
  try {
    const icon = nativeImage.createFromPath(path.join(resourcesDir, 'icon.png')).resize({ width: 18, height: 18 });
    tray = new Tray(icon);
    tray.on('click', showWindow);
    updateTray();
  } catch (_) {
    tray = null;
  }

  app.on('activate', showWindow);

  // Сон, блокировка экрана и пробуждение попадают в журнал: сбой часто совпадает с ними. После пробуждения
  // старые соединения мертвы, поэтому сторож внепланово проверяет связь.
  try {
    for (const [ev, text] of [
      ['suspend', 'система засыпает'],
      ['resume', 'пробуждение'],
      ['lock-screen', 'экран заблокирован'],
      ['unlock-screen', 'экран разблокирован'],
    ]) {
      powerMonitor.on(ev, () => engine && engine.running && engine.noteSystem(ev === 'resume' || ev === 'unlock-screen' ? ev : text));
    }
  } catch (_) {
    /* powerMonitor недоступен: не критично */
  }
});

app.on('second-instance', showWindow);

app.on('before-quit', async (e) => {
  if (quitting) return;
  e.preventDefault();
  quitting = true;
  try {
    await engine.shutdown();
  } catch (_) {
    /* выходим в любом случае */
  }
  app.quit();
});

app.on('window-all-closed', () => {
  /* приложение остаётся в трее */
});

// ------------------------------------------------------------------ IPC

ipcMain.handle('state:get', () => snapshot());
ipcMain.handle('log:get', () => logs.slice());
ipcMain.handle('log:clear', () => {
  logs.length = 0;
});
ipcMain.handle('profile:strategy', (_e, id, s) => {
  if (engine.running) return false;
  if (!config.profiles.some((p) => p.id === id) || typeof s !== 'string') return false;
  // своя строка в стиле ByeByeDPI: "raw:-d1 -s1+s -a1" (только флаги обхода, см. parseRaw)
  const ok = (s === 'none' || config.strategies.includes(s) || (s.startsWith('raw:') && parseRaw(s.slice(4)) !== null)) && supported(s);
  if (ok) store.set('strategy_' + id, s);
  pushState();
  return ok;
});
ipcMain.handle('profile:enabled', (_e, id, on) => {
  if (engine.running || !config.profiles.some((p) => p.id === id)) return false;
  const cur = enabledIds().filter((x) => x !== id);
  store.set('enabled', on ? [...cur, id] : cur);
  pushState();
  return true;
});
ipcMain.handle('engine:set', (_e, mode) => {
  if (engine.running || !['byedpi', 'tpws', 'tpws-disorder', 'zapret-winws', 'zapret-winws-disorder', 'singbox-record', 'singbox-fragment'].includes(mode)) return false;
  if (mode !== 'byedpi') {
    const platformDir = path.join(resourcesDir, 'bin', process.platform === 'win32' ? 'win32' : 'darwin');
    if (mode.startsWith('zapret-winws')) {
      if (!['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll'].every((f) => fs.existsSync(path.join(platformDir, f)))) return false;
    } else {
      const file = mode.startsWith('tpws') ? 'tpws' : (process.platform === 'win32' ? 'sing-box.exe' : 'sing-box');
      if (!fs.existsSync(path.join(platformDir, file))) return false;
    }
  }
  store.set('desktopEngine', mode);
  store.set('desktopEngineExplicit', true);
  pushState();
  return true;
});
ipcMain.handle('protection:toggle', () => toggleProtection());
ipcMain.handle('probe:start', () => runProbe());
ipcMain.handle('probe:cancel', () => {
  probeCancel = true;
});
ipcMain.handle('copy', (_e, text) => clipboard.writeText(String(text)));
ipcMain.handle('lang:set', (_e, code) => {
  if (!i18n.LANGS.some(([c]) => c === code)) return false;
  i18n.setLang(code);
  store.set('lang', code);
  updateTray();
  pushState();
  return true;
});
ipcMain.handle('licenses:get', () => {
  let text = '';
  try { text = fs.readFileSync(path.join(resourcesDir, 'third_party_licenses.txt'), 'utf8'); } catch (_) {}
  const dir = path.join(resourcesDir, 'native_licenses');
  try {
    for (const name of fs.readdirSync(dir).sort()) {
      const file = path.join(dir, name);
      if (fs.statSync(file).isFile()) text += '\\n\\n===== ' + name + ' =====\\n' + fs.readFileSync(file, 'utf8');
    }
  } catch (_) {}
  return text || tr('Не удалось прочитать файл лицензий');
});
ipcMain.handle('diag:copy', () => {
  const text = buildReport({
    version: app.getVersion(),
    config,
    enabled: enabledIds(),
    strategyFor,
    probeReport: probe.report,
    port: engine.socksPort,
    running: engine.running,
    engineMode: effectiveDesktopEngine(store, resourcesDir),
    logs,
    state: engine.running ? engine.describeState() : [],
  });
  clipboard.writeText(text);
  return text.length;
});
