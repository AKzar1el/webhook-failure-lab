import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--resigned-retries', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('re-signed retry demo observes one effect for sequential and concurrent retries', async () => {
  const { stdout, stderr } = await demo();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 6);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [sequential, concurrent] = report.scenarios.slice(-2);
  assert.equal(sequential.scenario, 'resigned_duplicate_delivery');
  assert.deepEqual(sequential.httpStatuses, [200, 200]);
  assert.deepEqual(sequential.observedCounts, [2, 2]);
  assert.equal(concurrent.scenario, 'concurrent_resigned_duplicate_delivery');
  assert.equal(concurrent.distinctSignatures, true);
  assert.deepEqual(concurrent.httpStatuses, [200, 200, 200]);
  assert.deepEqual(concurrent.observedCounts, [3, 3]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('broken re-signed retry demo isolates a double commit race in all report formats', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 6);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'concurrent_resigned_duplicate_delivery');
        assert.equal(failed[0].distinctSignatures, true);
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 200]);
        assert.equal(failed[0].expectedProcessedCount, 3);
        assert.deepEqual(failed[0].observedCounts, [4, 4]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="6" failures="1" errors="0">/);
        assert.match(error.stdout, /name="concurrent_resigned_duplicate_delivery">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_CONCURRENT_RESIGNED_DUPLICATE_DELIVERY');
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('re-signed retry demo rejects duplicate and conflicting modes', async () => {
  for (const mode of ['--resigned-retries', '--concurrency', '--version-order']) {
    await assert.rejects(demo(mode), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
