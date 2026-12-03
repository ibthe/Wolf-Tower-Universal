// macOS: подписываем приложение "ad hoc" (без сертификата разработчика).
// Без подписи на Mac с чипом Apple приложение не запустится.
const { execFileSync } = require('child_process');
const path = require('path');

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const app = path.join(context.appOutDir, `${context.packager.appInfo.productFilename}.app`);
  // Подписываем каждый нативный исполняемый файл до подписи .app.
  // Apple Silicon блокирует неподписанные Mach-O даже если Electron-приложение подписано ad hoc.
  const binDir = path.join(app, 'Contents', 'Resources', 'resources', 'bin', 'darwin');
  if (require('fs').existsSync(binDir)) {
    for (const name of require('fs').readdirSync(binDir)) {
      const file = path.join(binDir, name);
      if (!require('fs').statSync(file).isFile()) continue;
      const kind = execFileSync('file', ['-b', file], { encoding: 'utf8' });
      // Sign Mach-O binaries only. Shell supervisors/config helpers are resources, not code-signable executables.
      if (!/Mach-O|Universal binary/.test(kind)) continue;
      require('fs').chmodSync(file, 0o755);
      execFileSync('codesign', ['--force', '--sign', '-', file], { stdio: 'inherit' });
    }
  }
  console.log('ad hoc подпись:', app);
  execFileSync('codesign', ['--force', '--deep', '--sign', '-', app], { stdio: 'inherit' });
};
