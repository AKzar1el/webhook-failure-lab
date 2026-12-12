import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--dependency-order', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('dependency-order demo verifies prerequisite recovery and harmless late creation replay', async () => {
  const { stdout, stderr } = await demo();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 6);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [prerequisite, replay] = report.scenarios.slice(-2);
  assert.equal(prerequisite.scenario, 'out_of_order_state_transition');
  assert.deepEqual(prerequisite.httpStatuses, [409, 200, 200]);
  assert.deepEqual(prerequisite.expectedCounts, [1, 2, 3]);
  assert.deepEqual(prerequisite.observedCounts, [1, 2, 3]);
  assert.deepEqual(prerequisite.observedResourceStates, ['missing', 'created', 'activated']);
  assert.equal(replay.scenario, 'delayed_creation_replay_after_activation');
  assert.deepEqual(replay.httpStatuses, [200, 200, 200]);
  assert.deepEqual(replay.expectedCounts, [4, 5, 5]);
  assert.deepEqual(replay.observedCounts, [4, 5, 5]);
  assert.deepEqual(replay.observedResourceStates, ['created', 'activated', 'activated']);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('broken dependency-order demo exposes a late creation replay that reverses activation', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 6);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'delayed_creation_replay_after_activation');
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 200]);
        assert.deepEqual(failed[0].expectedCounts, [4, 5, 5]);
        assert.deepEqual(failed[0].observedCounts, [4, 5, 6]);
        assert.deepEqual(failed[0].expectedResourceStates, ['created', 'activated', 'activated']);
        assert.deepEqual(failed[0].observedResourceStates, ['created', 'activated', 'created']);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="6" failures="1" errors="0">/);
        assert.match(error.stdout, /name="delayed_creation_replay_after_activation">\s*<failure/);
        assert.match(error.stdout, /&quot;observedResourceStates&quot;:\[&quot;created&quot;,&quot;activated&quot;,&quot;created&quot;\]/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_DELAYED_CREATION_REPLAY_AFTER_ACTIVATION');
        assert.match(run.results[0].message.text, /"observedResourceStates":\["created","activated","created"\]/);
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('dependency-order demo rejects conflicting and duplicate modes', async () => {
  for (const mode of ['--dependency-order', '--version-order', '--resigned-retries']) {
    await assert.rejects(demo(mode), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
