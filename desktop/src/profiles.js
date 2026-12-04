const fs = require('fs');

// Имена стратегий -> аргументы ByeDPI. Те же, что в Android (StrategyArgs.kt).
// Флаги, общие для всех запусков ByeDPI (рабочего и пробного). -X: только IPv4 (прокси и mapdns IPv4-only,
// иначе при двойном стеке ByeDPI мог бы уйти на IPv6 мимо проверенного пути).
const BASE = ['-X'];

const LIBRARY = {
  // Для TLS-сервисов (YouTube, Instagram). split + disorder: рекомендация README ByeDPI для Windows,
  // где одиночный disorder не работает; на Linux/macOS тоже подходит.
  'split+disorder': ['-s1+s', '-d3+s'],
  // Цепочки в стиле ByeByeDPI: много разрезов по SNI подряд, часть из них disorder/oob (без UDP-части -a1).
  'chain-oob': ['-o1', '-s1+s', '-s3+s', '-s6+s', '-s9+s', '-s12+s', '-s15+s', '-s20+s', '-s30+s'],
  'chain-mix': ['-d1', '-s1+s', '-d3+s', '-s6+s', '-d9+s', '-s12+s', '-d15+s', '-s20+s', '-d25+s', '-s30+s', '-d35+s'],
  'chain-mix2': ['-o1', '-s1+s', '-d1+s', '-s3+s', '-d6+s', '-s12+s', '-d14+s', '-s20+s', '-d24+s', '-s30+s'],
  'chain-dis': ['-d1', '-d3+s', '-s6+s', '-d9+s', '-s20+s', '-d25+s', '-s30+s'],
  'chain-tlsrec': ['-r1+s', '-s1+s', '-s3+s', '-s6+s', '-s9+s', '-s12+s', '-s15+s', '-s20+s', '-s30+s'],
  'chain-fake': ['-f-1', '-t', '8', '-s1+s', '-s3+s', '-s6+s', '-s9+s', '-s12+s', '-s15+s', '-s20+s', '-s30+s'],
  'chain-fine': ['-s1+s', '-s2+s', '-s3+s', '-s4+s', '-s5+s', '-s6+s', '-s7+s', '-s8+s'],
  'oob-rec-split': ['-o1', '-d1', '-r1+s', '-s1+s', '-d3+s'],
  // Фейк с подменой SNI (-n), случайным содержимым (-Q rand) или TCP MD5 (-S, только Linux/Android).
  // Значения по README ByeDPI, в сетях операторов не проверялись: решает автоподбор.
  'fake-sni+disorder': ['-f-1', '-t', '8', '-n', 'www.iana.org', '-d1+s'],
  'fake-rand+disorder': ['-f-1', '-t', '8', '-Q', 'rand', '-d1+s'],
  'fake-md5+disorder': ['-f-1', '-S', '-d1+s'],
  'chain-fake-sni': ['-f-1', '-t', '8', '-n', 'www.iana.org', '-s1+s', '-s3+s', '-s6+s', '-s9+s', '-s12+s', '-s15+s', '-s20+s', '-s30+s'],
  'oob-sack': ['-s1', '-q1', '-Y', '-f-1', '-r1+s'],
  // Дополнительные цепочки только для macOS: применяются лишь на уже поддерживаемых флагах ByeDPI.
  'mac-split2+disorder': ['-s2+s', '-d1+s'],
  'mac-split3+disorder': ['-s3+s', '-d1+s'],
  'mac-split5+disorder': ['-s5+s', '-d1+s'],
  'mac-disorder+split3': ['-d1+s', '-s3+s'],
  'mac-disorder+split6': ['-d1+s', '-s6+s'],
  'mac-oob+split': ['-o1+s', '-s3+s'],
  'mac-oob+disorder': ['-o1+s', '-d3+s'],
  'mac-tlsrec+split3': ['-r1+s', '-s3+s'],
  'mac-tlsrec+disorder3': ['-r1+s', '-d3+s'],
  'mac-tlsrec+oob': ['-r1+s', '-o1+s'],
  'mac-chain-split': ['-s1+s', '-s3+s', '-s5+s', '-s7+s', '-s9+s', '-s12+s'],
  'mac-chain-disorder': ['-d1+s', '-d3+s', '-d5+s', '-d7+s', '-d9+s'],
  // Только разделение TLS-записи по SNI, без трюков с TCP: самый мягкий вариант.
  tlsrec: ['-r1+s'],
  split: ['-s1+s'],
  disorder: ['-d1+s'],
  oob: ['-o1+s'],
  disoob: ['-q1+s'],
  'split+tlsrec': ['-s1+s', '-r1+s'],
  'disorder+tlsrec': ['-d1+s', '-r1+s'],
  'oob+tlsrec': ['-o1+s', '-r1+s'],
  'fake+disorder': ['-f-1', '-t', '8', '-d1+s'],
  'fake+oob': ['-f-1', '-t', '8', '-o1+s'],
  'fake+split': ['-f-1', '-t', '8', '-s1+s'],
  'fake+tlsrec': ['-f-1', '-t', '8', '-r1+s'],
  'fake3+disorder': ['-f-1', '-t', '3', '-d1+s'],
  'fake4+disorder': ['-f-1', '-t', '4', '-d1+s'],
  'fake6+disorder': ['-f-1', '-t', '6', '-d1+s'],
  'fake12+disorder': ['-f-1', '-t', '12', '-d1+s'],
  // Абсолютные смещения работают и на трафике без SNI (WhatsApp-чат идёт по Noise, не по TLS).
  disorder0: ['-d1'],
  split0: ['-s1'],
  // Цепочка мелких фрагментов + 1 поддельный UDP-пакет (-a1) для звонков.
  chain: ['-d1', '-s1+s', '-s3+s', '-s6+s', '-s9+s', '-s12+s', '-s15+s', '-s20+s', '-s30+s'],
  'chain+udp': ['-d1', '-s1+s', '-s3+s', '-s6+s', '-s9+s', '-s12+s', '-s15+s', '-s20+s', '-s30+s', '-a1'],
  'disorder0+udp': ['-d1', '-a1'],
  'split+udp': ['-s1+s', '-a1'],
  'disorder+udp': ['-d1+s', '-a1'],
};

const RAW_PREFIX = 'raw:';
// Разрешены только флаги самого обхода; фильтры групп, порты и режимы задаёт приложение.
const RAW_ALLOWED = 'sdoqftSnlOQeMrmaYR';

/** Строка в стиле ByeByeDPI ("raw:-d1 -s1+s -a1") -> аргументы или null, если есть недопустимые флаги. */
function parseRaw(text) {
  if (typeof text !== 'string' || text.length > 400) return null;
  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length || tokens.length > 40) return null;
  for (const tk of tokens) {
    if (tk.startsWith('--')) return null;
    if (tk[0] === '-' && tk.length >= 2 && !/[0-9]/.test(tk[1]) && !RAW_ALLOWED.includes(tk[1])) return null;
  }
  return tokens;
}

/** "none" и неизвестные имена = без обхода. */
function forName(name) {
  if (typeof name === 'string' && name.startsWith(RAW_PREFIX)) return parseRaw(name.slice(RAW_PREFIX.length)) || [];
  return LIBRARY[name] || [];
}

/**
 * Одинаковый UI-пункт не означает одинаковый набор пакетов для разных протоколов.
 * UDP-флаг -a1 относится к UDP/STUN и не должен добавляться к TLS-соединениям YouTube/Instagram.
 * Для них сохраняем длинные TCP/TLS-цепочки; WhatsApp получает UDP-вариант для чатового профиля.
 */
const SERVICE_STRATEGY_MAP = {
  // WhatsApp Noise/chat traffic has no TLS SNI. Never leave it on a +s-only strategy.
  // The former standalone WApp default was chain+udp; in Universal UDP is handled by sing-box,
  // so keep its proven absolute TCP prefix but do not pass the now-ineffective UDP spoof flag.
  whatsapp: {
    'split+disorder': 'chain',
    'disorder+udp': 'disorder0',
    'split+udp': 'split0',
    'disorder0+udp': 'disorder0',
    'split': 'split0',
    'disorder': 'disorder0',
    'tlsrec': 'chain',
    'split+tlsrec': 'chain',
    'disorder+tlsrec': 'chain',
    'oob+tlsrec': 'chain',
    'oob': 'disorder0',
    'disoob': 'disorder0',
    'chain-tlsrec': 'chain',
    'chain-fine': 'chain',
    'chain-fake': 'chain',
    'fake+disorder': 'chain',
    'fake+oob': 'chain',
    'fake+split': 'chain',
    'fake+tlsrec': 'chain',
    'fake3+disorder': 'chain',
    'fake4+disorder': 'chain',
    'fake6+disorder': 'chain',
    'fake12+disorder': 'chain',
    'fake-sni+disorder': 'chain',
    'fake-rand+disorder': 'chain',
    'fake-md5+disorder': 'chain',
    'chain-fake-sni': 'chain',
    'chain+udp': 'chain',
  },
  youtube: { 'disorder+udp': 'chain-tlsrec', 'chain+udp': 'chain-tlsrec', 'disorder0+udp': 'chain-tlsrec', 'split+udp': 'chain-tlsrec' },
  instagram: { 'disorder+udp': 'chain-mix2', 'chain+udp': 'chain-mix2', 'disorder0+udp': 'chain-mix2', 'split+udp': 'chain-mix2' },
};

function serviceStrategyName(profileId, strategy) {
  return (SERVICE_STRATEGY_MAP[profileId] || {})[strategy] || strategy;
}

function forService(profileId, strategy) {
  return forName(serviceStrategyName(profileId, strategy));
}

/**
 * Своя стратегия для каждого сервиса: группы опций ByeDPI, разделённые --auto=none.
 * Группа по доменам срабатывает по SNI; для сервисов с ip_ranges (Telegram) добавляется
 * вторая группа по IP-диапазонам. selection: [{ profile, strategy }]
 */
function buildGroups(selection) {
  const out = [];
  const group = (profileId, flag, value, strategy) => {
    if (out.length) out.push('--auto=none');
    out.push(flag, ':' + value, ...forService(profileId, strategy));
  };
  const active = selection.filter((s) => s.strategy !== 'none');
  // Один активный сервис с match_all: без фильтра по SNI, иначе соединения без SNI (чат WhatsApp) не получают обхода.
  if (active.length === 1 && active[0].profile.matchAll) {
    out.push(...forService(active[0].profile.id, active[0].strategy));
    return out;
  }
  for (const { profile, strategy } of selection) {
    if (strategy === 'none') continue;
    if (profile.domains.length) group(profile.id, '--hosts', profile.domains.join(' '), strategy);
    if (profile.ipRanges.length) group(profile.id, '--ipset', profile.ipRanges.join(' '), strategy);
  }
  return out;
}

function parseConfig(json) {
  const profiles = (json.profiles || []).map((o) => ({
    id: o.id,
    name: o.name,
    domains: o.domains || [],
    ipRanges: o.ip_ranges || [],
    probeHosts: o.probe_hosts || [],
    blockQuic: !!o.block_quic,
    matchAll: !!o.match_all,
    // порог пробы при подборе: страница должна дойти до probeMinBytes за probeBudgetMs (0 = без лимита по времени)
    probeMinBytes: o.probe_min_bytes || 40000,
    probeBudgetMs: o.probe_budget_ms || 0,
  }));
  const strategies = [...(json.strategies || [])];
  if (process.platform === 'darwin') {
    const macOnly = [
      'mac-chain-split', 'mac-chain-disorder', 'mac-tlsrec+split3', 'mac-tlsrec+disorder3',
      'mac-oob+split', 'mac-oob+disorder', 'mac-tlsrec+oob', 'mac-split3+disorder',
      'mac-disorder+split3', 'mac-disorder+split6', 'mac-split2+disorder', 'mac-split5+disorder',
    ];
    strategies.splice(11, 0, ...macOnly.filter((name) => !strategies.includes(name)));
  }
  const defaultStrategy = json.default_strategy || strategies[0];
  return { profiles, strategies, defaultStrategy };
}

function loadConfig(paths) {
  for (const p of paths) {
    try {
      return parseConfig(JSON.parse(fs.readFileSync(p, 'utf8')));
    } catch (_) {
      /* пробуем следующий путь */
    }
  }
  throw new Error('Не найден profiles.json');
}

/**
 * ByeDPI на macOS собирается без FAKE_SUPPORT и TIMEOUT_SUPPORT (params.h): флагов -f -t -S -Y -T там нет,
 * и процесс с ними сразу завершается с ошибкой параметров. Такие стратегии на macOS не предлагаются и не запускаются.
 */
function strategyArgs(strategy) {
  const a = strategy.startsWith('raw:') ? parseRaw(strategy.slice(4)) : forName(strategy);
  return Array.isArray(a) ? a : [];
}

function supported(strategy, platform = process.platform) {
  if (platform === 'win32') return !strategyArgs(strategy).includes('-S'); // TCP MD5 есть только в Linux/Android
  if (platform !== 'darwin') return true;
  const args = strategy.startsWith('raw:') ? parseRaw(strategy.slice(4)) : forName(strategy);
  return Array.isArray(args) && !args.some((t) => /^-[ftSYT]/.test(t));
}

/** Включённые сервисы: сохранённый выбор, а пока его нет, все из конфигурации. */
function enabledIds(config, store) {
  const all = config.profiles.map((p) => p.id);
  const saved = store.get('enabled', null);
  return Array.isArray(saved) ? all.filter((id) => saved.includes(id)) : all;
}

module.exports = { BASE, supported, enabledIds, LIBRARY, forName, forService, serviceStrategyName, parseRaw, buildGroups, parseConfig, loadConfig };
