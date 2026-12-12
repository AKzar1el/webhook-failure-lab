import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--key-rotation', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('key rotation demo verifies new and cached deliveries through the actual CLI', async () => {
  const { stdout, stderr } = await demo();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 6);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [rotation, cached] = report.scenarios.slice(-2);
  assert.equal(rotation.scenario, 'secret_rotation_grace_and_retirement');
  assert.deepEqual(rotation.httpStatuses, [200, 401]);
  assert.deepEqual(rotation.observedCounts, [2, 2]);
  assert.equal(cached.scenario, 'retired_key_cached_duplicate');
  assert.deepEqual(cached.httpStatuses, [200, 401]);
  assert.deepEqual(cached.observedCounts, [3, 3]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('broken key rotation demo detects a hidden effect despite rejection in all formats', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 6);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'retired_key_cached_duplicate');
        assert.deepEqual(failed[0].httpStatuses, [200, 401]);
        assert.deepEqual(failed[0].observedCounts, [3, 4]);
        assert.equal(failed[0].expectedProcessedCount, 3);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="6" failures="1" errors="0">/);
        assert.match(error.stdout, /name="retired_key_cached_duplicate">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_RETIRED_KEY_CACHED_DUPLICATE');
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('key rotation demo rejects repeated and conflicting modes', async () => {
  for (const mode of ['--key-rotation', '--lost-ack', '--timeouts', '--retry-matrix',
    '--concurrency', '--identity-conflicts', '--async-ack']) {
    await assert.rejects(demo(mode), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
