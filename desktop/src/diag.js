const os = require('os');

/** Текст диагностики для поддержки. Без IP-адресов, трафика и самого ключа. */
function buildReport({ version, config, enabled, strategyFor, probeReport, port, running, logs, engineMode = 'byedpi', state = [] }) {
  const lines = [];
  lines.push(`Wolf Tower U ${version} (компьютер)`);
  lines.push(`ОС: ${process.platform} ${process.arch}, ${os.release()}`);
  lines.push(`Защита запущена: ${running}, движок: ${engineMode}, порт SOCKS: ${port || '-'}`);
  if (engineMode.startsWith('zapret-winws')) {
    lines.push('Маршрутизация: WinDivert packet filter; выбранные домены из hostlist, TCP/443 и QUIC Initial.');
    lines.push('Транспорт: zapret winws перехватывает и изменяет TCP-пакеты на уровне Windows; для запуска требуется UAC/администратор.');
    lines.push('QUIC: обрабатывается только Initial через fake; произвольный UDP/STUN и UDP-звонки не обрабатываются.');
  } else {
    lines.push('Маршрутизация: системный PAC-прокси; охват зависит от поддержки системного прокси приложением');
    lines.push('Транспорт: Desktop использует системный PAC + SOCKS5 + DoH-переходник; это не IP-туннель и не перехватывает произвольные UDP-пакеты.');
    lines.push('UDP: UNSUPPORTED в текущем Desktop PAC-режиме; DoH SOCKS-переходник отклоняет UDP ASSOCIATE. QUIC/STUN/UDP-звонки не маршрутизируются через Wolf Tower.');
  }
  lines.push('Границы диагностики: автоподбор проверяет SOCKS/TCP/TLS/HTTP GET, но не подтверждает функции WhatsApp, видеопотоки YouTube или API/медиа Instagram');
  lines.push('', 'Сервисы:');
  for (const p of config.profiles) {
    lines.push(`- ${p.name}: ${enabled.includes(p.id) ? 'вкл' : 'выкл'}, стратегия ${strategyFor(p.id)}`);
  }
  if (probeReport) lines.push('', 'Последний подбор:', probeReport);
  if (state.length) lines.push('', 'Состояние конвейера:', ...state.map((l) => '  ' + l));
  lines.push('', 'Лог (последние строки):', ...logs.slice(-120));
  return lines.join('\n');
}

module.exports = { buildReport };
