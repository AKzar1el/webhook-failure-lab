import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = (...args) => promisify(execFile)(process.execPath,
  ['examples/retention-window.mjs', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('retention example exercises the boundary with a synthetic clock', async () => {
  const { stdout, stderr } = await run();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 5);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  assert.equal(report.coverage.at(-1), 'retention_boundary_stale_replay');
  const retention = report.scenarios.at(-1);
  assert.equal(retention.retentionWindowSeconds, 60);
  assert.deepEqual(retention.httpStatuses, [200, 200, 401]);
  assert.deepEqual(retention.observedCounts, [2, 2, 2]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('premature eviction is detected in each CI report format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(run('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 5);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'retention_boundary_stale_replay');
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 401]);
        assert.deepEqual(failed[0].observedCounts, [2, 3, 3]);
        assert.equal(failed[0].expectedProcessedCount, 2);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="retention_boundary_stale_replay">\s*<failure/);
      } else {
        const report = JSON.parse(error.stdout).runs[0];
        assert.equal(report.invocations[0].executionSuccessful, true);
        assert.equal(report.results.length, 1);
        assert.equal(report.results[0].ruleId, 'WFL_RETENTION_BOUNDARY_STALE_REPLAY');
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('retention example rejects invalid arguments without starting a receiver', async () => {
  for (const args of [['--unknown'], ['--format'], ['--format', 'xml'],
    ['--broken', '--broken'], ['--format', 'json', '--format', 'junit']]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
