import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { startExampleReceiver } from './local-receiver.mjs';

const cli = fileURLToPath(new URL('../bin/wfl.mjs', import.meta.url));
const exec = promisify(execFile);

async function main(args) {
  const bundle = args[0] === '--report-dir';
  const [reportPath, mode] = bundle ? args.slice(1) : args;
  if (!reportPath || reportPath.startsWith('-') || args.length > (bundle ? 3 : 2) ||
      (mode !== undefined && mode !== '--broken')) {
    console.error('Usage: node examples/ci-report.mjs <new-report.xml> [--broken]\n' +
      '       node examples/ci-report.mjs --report-dir <new-directory> [--broken]');
    return 2;
  }

  // Replace only this startup/shutdown with your own local application lifecycle.
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startExampleReceiver({ secret, deduplicate: mode !== '--broken' });
  try {
    const config = { ...receiver.config, concurrentDuplicateDeliveries: 4,
      concurrentDistinctDeliveries: 4 };
    const env = { WFL_SECRET: secret };
    if (process.platform === 'win32' && process.env.SystemRoot) {
      env.SystemRoot = process.env.SystemRoot;
    }
    // Let the real CLI reserve the artifact destination and serialize one run.
    const output = bundle ? ['--report-dir', reportPath] : ['--format', 'junit', '--output', reportPath];
    const pending = exec(process.execPath, [cli, 'run', '-', ...output,
      '--require-scenario', 'concurrent_duplicate_delivery',
      '--require-scenario', 'concurrent_distinct_delivery'],
    { env, timeout: 20000, windowsHide: true });
    // The child result is authoritative if it closes its stdin early.
    pending.child.stdin.on('error', () => {});
    pending.child.stdin.end(JSON.stringify(config));
    const { code, stdout } = await pending.then(
      result => ({ code: 0, stdout: result.stdout }),
      error => {
        if (!error.killed && [1, 2].includes(error.code)) {
          return { code: error.code, stdout: error.stdout };
        }
        throw error;
      });
    if (code === 2 || stdout !== '') throw new Error('CLI report execution failed');
    return code;
  } finally {
    await receiver.stop();
  }
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch {
  console.error('CI example execution failed: check local receiver and use a new writable report path');
  process.exitCode = 2;
}
