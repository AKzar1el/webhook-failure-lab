import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startMock } from '../src/mock.mjs';

const exec = promisify(execFile);
const secret = 'whsec_' + Buffer.alloc(32, 1).toString('base64');
const previous = 'whsec_' + Buffer.alloc(32, 2).toString('base64');
const retired = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
const baseCoverage = ['valid_delivery', 'duplicate_delivery', 'tampered_body', 'stale_timestamp'];

test('offline plan lists only enabled scenarios, in actual execution order', async () => {
  const receiver = await startMock({ secret, previousSecret: previous, retiredSecret: retired });
  const dir = await mkdtemp(join(tmpdir(), 'wfl-plan-'));
  const path = join(dir, 'lab.json');
  const env = { WFL_SECRET: secret, WFL_PREVIOUS_SECRET: previous, WFL_RETIRED_SECRET: retired };
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const cli = (...args) => exec(process.execPath, ['bin/wfl.mjs', ...args], { env, timeout: 15000 });
  try {
    const config = { ...receiver.config, secretRotation: true, retryAfterRateLimit: true,
      concurrentDuplicateDeliveries: 3, mixedCaseWebhookHeaders: true,
      rejectMalformedSignedPayload: false, metadata: { rejectWrongHttpMethodRetry: true, note: 'PRIVATE_FIXTURE' } };
    await writeFile(path, JSON.stringify(config));
    const before = await fetch(receiver.config.observer).then(r => r.json());
    const plan = JSON.parse((await cli('check-config', path, '--plan')).stdout);
    const after = await fetch(receiver.config.observer).then(r => r.json());
    assert.deepEqual(after, before);
    assert.deepEqual(plan, { configurationValid: true, receiverVerified: false,
      plannedScenarios: [...baseCoverage, 'mixed_case_header_replay', 'concurrent_duplicate_delivery',
        'retry_after_rate_limit', 'secret_rotation_grace_and_retirement'] });
    const report = JSON.parse((await cli('run', path)).stdout);
    assert.equal(report.success, true);
    assert.deepEqual(report.coverage, plan.plannedScenarios);
    assert.doesNotMatch(JSON.stringify(plan), /whsec_|127\.0\.0\.1|PRIVATE_FIXTURE/);

    await writeFile(path, JSON.stringify(receiver.config));
    const baseline = JSON.parse((await cli('check-config', path, '--plan')).stdout);
    assert.deepEqual(baseline.plannedScenarios, baseCoverage);
    assert.deepEqual(JSON.parse((await cli('check-config', path)).stdout),
      { configurationValid: true, receiverVerified: false });

    await writeFile(path, JSON.stringify({ ...receiver.config, retryAfterRateLmit: true }));
    await assert.rejects(cli('check-config', path, '--plan'), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Unknown configuration field/);
      return true;
    });
  } finally {
    try { await receiver.stop(); }
    finally { await unlink(path); await rmdir(dir); }
  }
});
