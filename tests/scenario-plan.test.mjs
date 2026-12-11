import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startMock } from '../src/mock.mjs';
import { validateLabConfig } from '../src/run.mjs';
import { planScenarios, requireScenarios } from '../src/scenario-plan.mjs';

const exec = promisify(execFile);
const secret = 'whsec_' + Buffer.alloc(32, 1).toString('base64');
const previous = 'whsec_' + Buffer.alloc(32, 2).toString('base64');
const retired = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
const baseCoverage = ['valid_delivery', 'duplicate_delivery', 'tampered_body', 'stale_timestamp'];

test('offline catalog discovers stable IDs and individually valid enabling configuration', async () => {
  const env = {};
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const cli = (...args) => exec(process.execPath, ['bin/wfl.mjs', ...args], { env, timeout: 15000 });
  const { stdout, stderr } = await cli('list-scenarios');
  assert.equal(stderr, '');
  const { scenarios } = JSON.parse(stdout);
  assert.deepEqual(scenarios.slice(0, 4), baseCoverage.map(id => ({ id, configuration: {} })));
  const ids = scenarios.map(scenario => scenario.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.length > 60);
  assert.doesNotThrow(() => requireScenarios(ids, ids));
  const byId = new Map(scenarios.map(scenario => [scenario.id, scenario]));
  assert.deepEqual(byId.get('concurrent_duplicate_delivery').configuration, { concurrentDuplicateDeliveries: 2 });
  assert.deepEqual(byId.get('secret_rotation_grace_and_retirement').additionalSecrets,
    ['WFL_PREVIOUS_SECRET', 'WFL_RETIRED_SECRET']);
  assert.deepEqual(byId.get('tenant_scoped_signed_event_ids').additionalSecrets, ['WFL_TENANT_B_SECRET']);
  assert.deepEqual(byId.get('crash_after_persist_parallel_retries'), {
    id: 'crash_after_persist_parallel_retries',
    configuration: { crashAfterPersist: true, parallelCrashRecoveryRetries: 2 },
    controller: 'recoverReceiver',
  });
  assert.equal(byId.get('restart_preserves_idempotency').controller, 'restartReceiver');
  assert.equal(byId.get('retention_boundary_stale_replay').controller, 'advanceReceiverTime');

  // Validate each independent fragment without starting a receiver or invoking a controller.
  const config = { endpoint: 'http://127.0.0.1:1/webhook', observer: 'http://127.0.0.1:1/state' };
  const tenantBSecret = 'whsec_' + Buffer.alloc(32, 4).toString('base64');
  const credentials = { secret, previousSecret: previous, retiredSecret: retired, tenantBSecret,
    strictConfigFields: true };
  for (const { id, configuration, controller, additionalSecrets = [] } of scenarios) {
    const keys = { secret, strictConfigFields: true };
    if (additionalSecrets.includes('WFL_PREVIOUS_SECRET')) keys.previousSecret = previous;
    if (additionalSecrets.includes('WFL_RETIRED_SECRET')) keys.retiredSecret = retired;
    if (additionalSecrets.includes('WFL_TENANT_B_SECRET')) keys.tenantBSecret = tenantBSecret;
    if (controller) keys[controller] = () => { throw new Error('Controller must not run'); };
    const options = validateLabConfig({ ...config, ...configuration }, keys);
    assert.deepEqual(planScenarios(options), baseCoverage.includes(id) ? baseCoverage : [...baseCoverage, id], id);
    if (controller) assert.throws(() => validateLabConfig({ ...config, ...configuration }, credentials));
  }
  assert.doesNotMatch(stdout, /whsec_|127\.0\.0\.1/);
  for (const args of [['list-scenarios', 'lab.json'], ['list-scenarios', '--plan']]) {
    await assert.rejects(cli(...args), error => error.code === 2 && error.stdout === '');
  }
});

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
    const required = ['--require-scenario', 'concurrent_duplicate_delivery',
      '--require-scenario', 'retry_after_rate_limit'];
    const plan = JSON.parse((await cli('check-config', path, '--plan', ...required)).stdout);
    const after = await fetch(receiver.config.observer).then(r => r.json());
    assert.deepEqual(after, before);
    assert.deepEqual(plan, { configurationValid: true, receiverVerified: false,
      plannedScenarios: [...baseCoverage, 'mixed_case_header_replay', 'concurrent_duplicate_delivery',
        'retry_after_rate_limit', 'secret_rotation_grace_and_retirement'] });
    const report = JSON.parse((await cli('run', path, ...required, '--format', 'json')).stdout);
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

test('required scenarios fail closed before any receiver request, in every report mode', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  const dir = await mkdtemp(join(tmpdir(), 'wfl-required-'));
  const path = join(dir, 'lab.json');
  const env = { WFL_SECRET: secret };
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const cli = (...args) => exec(process.execPath, ['bin/wfl.mjs', ...args], { env, timeout: 15000 });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    await writeFile(path, JSON.stringify({ endpoint: `${base}/webhook`, observer: `${base}/state`,
      rejectMissingSignatureRetry: false, metadata: { rejectMissingSignatureRetry: true } }));
    const accepted = await cli('check-config', path, '--require-scenario', 'duplicate_delivery');
    assert.deepEqual(JSON.parse(accepted.stdout), { configurationValid: true, receiverVerified: false });

    for (const [command, flags] of [['check-config', ['--plan']], ['run', []],
      ['run', ['--format', 'junit']], ['run', ['--format', 'sarif']]]) {
      await assert.rejects(cli(command, path, ...flags, '--require-scenario', 'missing_signature_retry'), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /Required scenario is not enabled: missing_signature_retry/);
        assert.doesNotMatch(error.stderr + error.stdout, /whsec_|127\.0\.0\.1/);
        if (flags.includes('sarif')) {
          const run = JSON.parse(error.stdout).runs[0];
          assert.equal(run.invocations[0].executionSuccessful, false);
          assert.deepEqual(run.results, []);
        } else if (flags.includes('junit')) {
          assert.match(error.stdout, /<testsuites tests="1" failures="0" errors="1">/);
        } else {
          assert.equal(error.stdout, '');
        }
        return true;
      });
    }
    for (const command of ['check-config', 'run']) {
      await assert.rejects(cli(command, path, '--require-scenario', 'PRIVATE_FIXTURE'), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /Unknown required scenario ID/);
        assert.doesNotMatch(error.stderr + error.stdout, /PRIVATE_FIXTURE/);
        return true;
      });
      await assert.rejects(cli(command, path, '--require-scenario'), { code: 2 });
    }
    assert.equal(requests, 0);
  } finally {
    try { await new Promise(resolve => server.close(resolve)); }
    finally { await unlink(path); await rmdir(dir); }
  }
});
