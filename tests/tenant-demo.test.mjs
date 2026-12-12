import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--tenant-isolation', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('tenant demo proves independently scoped IDs and authenticated retries through the CLI', async () => {
  const { stdout, stderr } = await demo();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 5);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const tenant = report.scenarios.at(-1);
  assert.equal(tenant.scenario, 'tenant_scoped_signed_event_ids');
  assert.deepEqual(tenant.httpStatuses, [200, 200, 401, 200, 200]);
  assert.deepEqual(tenant.expectedCounts, [2, 3, 3, 3, 3]);
  assert.deepEqual(tenant.observedCounts, [2, 3, 3, 3, 3]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('broken tenant demo exposes silent cross-tenant event loss in every report format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 5);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'tenant_scoped_signed_event_ids');
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 401, 200, 200]);
        assert.deepEqual(failed[0].expectedCounts, [2, 3, 3, 3, 3]);
        assert.deepEqual(failed[0].observedCounts, [2, 2, 2, 2, 2]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="tenant_scoped_signed_event_ids">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_TENANT_SCOPED_SIGNED_EVENT_IDS');
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('tenant demo rejects duplicate and conflicting modes', async () => {
  for (const mode of ['--tenant-isolation', '--key-rotation', '--identity-conflicts']) {
    await assert.rejects(demo(mode), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
