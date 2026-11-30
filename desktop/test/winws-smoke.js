// Non-elevated parser/runtime smoke test. Actual WinDivert interception requires UAC and a real Windows device.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const resourcesDir = path.join(__dirname, '..', 'resources');
const binDir = path.join(resourcesDir, 'bin', 'win32');
assert(fs.existsSync(path.join(resourcesDir, 'winws-runner.ps1')), 'missing external WinDivert PowerShell runner');
for (const name of ['winws.exe', 'WinDivert.dll', 'WinDivert64.sys', 'cygwin1.dll', 'quic_initial_www_google_com.bin']) {
  assert(fs.existsSync(path.join(binDir, name)), 'missing bundled WinDivert file: ' + name);
}
const filterPath = path.join(os.tmpdir(), 'wolf-tower-winws-filter-' + process.pid + '.txt');
try {
  const result = spawnSync(path.join(binDir, 'winws.exe'), ['--wf-save=' + filterPath, '--wf-tcp=443', '--wf-udp=443'], {
    cwd: binDir,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10000,
  });
  if (result.error) throw result.error;
  assert.strictEqual(result.status, 0, String(result.stderr || result.stdout));
  assert(fs.existsSync(filterPath), 'winws did not write the requested WinDivert filter');
  process.stdout.write('OK winws executable and WinDivert filter parser\\n');
} finally {
  try { fs.unlinkSync(filterPath); } catch (_) {}
}
