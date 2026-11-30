// Runtime smoke test for bundled native desktop engines. Requires CI-built binaries in resources/bin/<platform>.
const assert = require('assert');
const path = require('path');
const { loadConfig } = require('../src/profiles');
const { NativeEngineProcess } = require('../src/native-engines');
const { freePort } = require('../src/engine');
const root = path.join(__dirname, '..', '..');
const resourcesDir = path.join(__dirname, '..', 'resources');
const config = loadConfig([path.join(root, 'profiles', 'profiles.json')]);
const selection = config.profiles.filter((p) => p.id !== 'whatsapp').map((profile) => ({ profile, strategy: 'active' }));

async function socksHandshake(port) {
  const net = require('net');
  const socket = net.connect({ host: '127.0.0.1', port });
  socket.setTimeout(3000);
  try {
    await new Promise((resolve, reject) => { socket.once('connect', resolve); socket.once('error', reject); });
    socket.write(Buffer.from([5, 1, 0]));
    const answer = await new Promise((resolve, reject) => {
      socket.once('data', resolve);
      socket.once('error', reject);
    });
    assert.deepStrictEqual([...answer.subarray(0, 2)], [5, 0], 'SOCKS5 no-auth negotiation');
  } finally {
    socket.destroy();
  }
}

(async () => {
  const modes = process.platform === 'darwin' ? ['tpws', 'tpws-disorder', 'singbox-record', 'singbox-fragment'] : ['singbox-record', 'singbox-fragment'];
  for (const mode of modes) {
    const port = await freePort();
    const proc = new NativeEngineProcess({ resourcesDir, mode, log: (line) => process.stdout.write(line + '\\n') });
    try {
      assert(await proc.start(port, selection), mode + ': ' + proc.lastError);
      await socksHandshake(port);
      process.stdout.write('OK native engine ' + mode + '\\n');
    } finally {
      await proc.stop();
    }
  }
})().catch((e) => { console.error(e); process.exitCode = 1; });
