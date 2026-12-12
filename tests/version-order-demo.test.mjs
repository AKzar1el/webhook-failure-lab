import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--version-order', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('version-order demo proves a stale update cannot roll back committed state', async () => {
  const { stdout, stderr } = await demo();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 5);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const result = report.scenarios.at(-1);
  assert.equal(result.scenario, 'versioned_out_of_order_update');
  assert.deepEqual(result.httpStatuses, [200, 200, 409]);
  assert.deepEqual(result.expectedCounts, [2, 3, 3]);
  assert.deepEqual(result.observedCounts, [2, 3, 3]);
  assert.deepEqual(result.expectedResourceVersions, [1, 3, 3]);
  assert.deepEqual(result.observedResourceVersions, [1, 3, 3]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('broken version-order demo exposes rollback despite rejection in all report formats', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 5);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'versioned_out_of_order_update');
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 409]);
        assert.deepEqual(failed[0].expectedCounts, [2, 3, 3]);
        assert.deepEqual(failed[0].observedCounts, [2, 3, 4]);
        assert.deepEqual(failed[0].expectedResourceVersions, [1, 3, 3]);
        assert.deepEqual(failed[0].observedResourceVersions, [1, 3, 2]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="versioned_out_of_order_update">\s*<failure/);
        assert.match(error.stdout, /&quot;observedResourceVersions&quot;:\[1,3,2\]/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_VERSIONED_OUT_OF_ORDER_UPDATE');
        assert.match(run.results[0].message.text, /"observedResourceVersions":\[1,3,2\]/);
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('version-order demo rejects conflicting and duplicate modes', async () => {
  for (const mode of ['--version-order', '--tenant-isolation', '--retry-matrix']) {
    await assert.rejects(demo(mode), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
