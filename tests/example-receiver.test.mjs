import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startExampleReceiver } from '../examples/local-receiver.mjs';

const cli = fileURLToPath(new URL('../bin/wfl.mjs', import.meta.url));
const execFileAsync = promisify(execFile);

// Copy this lifecycle into CI and replace startExampleReceiver with your
// own application startup and shutdown. Always await readiness before running.
for (const deduplicate of [true, false]) {
  test(`example receiver: ${deduplicate ? 'healthy' : 'broken'} committed-effect contract`, async () => {
    const secret = 'whsec_' + randomBytes(32).toString('base64');
    let receiver;
    try {
      receiver = await startExampleReceiver({ secret, deduplicate });
      const env = { WFL_SECRET: secret };
      if (process.platform === 'win32' && process.env.SystemRoot) {
        env.SystemRoot = process.env.SystemRoot;
      }
      const run = (command, ...args) => {
        const pending = execFileAsync(process.execPath, [cli, command, '-', ...args],
          { env, timeout: 10000 });
        pending.child.stdin.end(JSON.stringify(receiver.config));
        return pending;
      };
      const preflight = await run('check-config');
      assert.deepEqual(JSON.parse(preflight.stdout),
        { configurationValid: true, receiverVerified: false });
      const result = await run('run', '--require-scenario', 'duplicate_delivery').then(
        ({ stdout, stderr }) => ({ code: 0, stdout, stderr }),
        ({ code, stdout, stderr }) => ({ code, stdout, stderr }));
      assert.equal(result.code, deduplicate ? 0 : 1);
      const report = JSON.parse(result.stdout);
      assert.equal(report.success, deduplicate);
      assert.equal(report.scenarios.length, 4);
      const duplicate = report.scenarios.find(({ scenario }) => scenario === 'duplicate_delivery');
      assert.equal(duplicate.passed, deduplicate);
      assert.equal(duplicate.expectedProcessedCount, 1);
      assert.equal(duplicate.observedProcessedCount, deduplicate ? 1 : 2);
      const observed = await fetch(receiver.config.observer).then(response => response.json());
      assert.equal(observed.processedCount, deduplicate ? 1 : 2);
      assert.doesNotMatch(result.stdout + result.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
    } finally {
      if (receiver) await receiver.stop();
    }
  });
}
