import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const run = (...args) => promisify(execFile)(process.execPath,
  ['examples/crash-recovery.mjs', ...args], { timeout: 20000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1|durable\.json/;

test('crash recovery example observes the persisted effect across real process replacement', async () => {
  const { stdout, stderr } = await run();
  const result = JSON.parse(stdout);
  assert.equal(result.success, true);
  assert.equal(result.scenarios.length, 5);
  assert.ok(result.scenarios.every(({ passed }) => passed));
  const recovery = result.scenarios.at(-1);
  assert.equal(recovery.scenario, 'crash_after_persist_before_ack');
  assert.equal(recovery.firstAttemptOutcome, 'transport_error');
  assert.equal(recovery.receiverInstanceChanged, true);
  assert.deepEqual(recovery.observedCounts, [1, 2, 2]);
  assert.deepEqual(recovery.expectedCounts, [1, 2, 2]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('broken crash recovery example reports a lost dedupe key in every report format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(run('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const result = JSON.parse(error.stdout);
        assert.equal(result.success, false);
        assert.equal(result.scenarios.length, 5);
        const failed = result.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'crash_after_persist_before_ack');
        assert.equal(failed[0].receiverInstanceChanged, true);
        assert.deepEqual(failed[0].expectedCounts, [1, 2, 2]);
        assert.deepEqual(failed[0].observedCounts, [1, 2, 3]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="crash_after_persist_before_ack">\s*<failure/);
      } else {
        const report = JSON.parse(error.stdout).runs[0];
        assert.equal(report.invocations[0].executionSuccessful, true);
        assert.equal(report.results.length, 1);
        assert.equal(report.results[0].ruleId, 'WFL_CRASH_AFTER_PERSIST_BEFORE_ACK');
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('crash recovery example rejects unsupported arguments without running a receiver', async () => {
  for (const args of [['--unknown'], ['--format'], ['--format', 'xml'],
    ['--broken', '--broken'], ['--format', 'json', '--format', 'junit'],
    ['--precommit-race', '--precommit-race']]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('precommit recovery example acknowledges four parallel retries with one new effect', async () => {
  const { stdout, stderr } = await run('--precommit-race');
  const result = JSON.parse(stdout);
  assert.equal(result.success, true);
  assert.equal(result.scenarios.length, 5);
  assert.ok(result.scenarios.every(({ passed }) => passed));
  const recovery = result.scenarios.at(-1);
  assert.equal(recovery.scenario, 'crash_before_commit_parallel_retries');
  assert.equal(recovery.firstAttemptOutcome, 'transport_error');
  assert.equal(recovery.receiverInstanceChanged, true);
  assert.deepEqual(recovery.retryHttpStatuses, [200, 200, 200, 200]);
  assert.equal(recovery.replayHttpStatus, 200);
  assert.deepEqual(recovery.expectedCounts, [1, 1, 2, 2]);
  assert.deepEqual(recovery.observedCounts, [1, 1, 2, 2]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('precommit recovery example detects a restarted receiver race in JSON, JUnit and SARIF', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(run('--precommit-race', '--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const result = JSON.parse(error.stdout);
        assert.equal(result.success, false);
        assert.equal(result.scenarios.length, 5);
        const failed = result.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'crash_before_commit_parallel_retries');
        assert.equal(failed[0].receiverInstanceChanged, true);
        assert.deepEqual(failed[0].expectedCounts, [1, 1, 2, 2]);
        assert.deepEqual(failed[0].observedCounts.slice(0, 2), [1, 1]);
        assert.ok(failed[0].observedCounts[2] > 2);
        assert.equal(failed[0].observedCounts[3], failed[0].observedCounts[2]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="crash_before_commit_parallel_retries">\s*<failure/);
        assert.match(error.stdout, /&quot;expectedCounts&quot;:\[1,1,2,2\]/);
      } else {
        const report = JSON.parse(error.stdout).runs[0];
        assert.equal(report.invocations[0].executionSuccessful, true);
        assert.equal(report.results.length, 1);
        assert.equal(report.results[0].ruleId, 'WFL_CRASH_BEFORE_COMMIT_PARALLEL_RETRIES');
        assert.match(report.results[0].message.text, /"expectedCounts":\[1,1,2,2\]/);
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('precommit poison example detects acknowledged retries that never commit an effect', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(run('--precommit-poison', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const result = JSON.parse(error.stdout);
        assert.equal(result.success, false);
        assert.equal(result.scenarios.length, 5);
        const failed = result.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'crash_before_commit_parallel_retries');
        assert.equal(failed[0].firstAttemptOutcome, 'transport_error');
        assert.equal(failed[0].receiverInstanceChanged, true);
        assert.deepEqual(failed[0].retryHttpStatuses, [200, 200, 200, 200]);
        assert.equal(failed[0].replayHttpStatus, 200);
        assert.deepEqual(failed[0].expectedCounts, [1, 1, 2, 2]);
        assert.deepEqual(failed[0].observedCounts, [1, 1, 1, 1]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="crash_before_commit_parallel_retries">\s*<failure/);
        assert.match(error.stdout, /&quot;observedCounts&quot;:\[1,1,1,1\]/);
      } else {
        const report = JSON.parse(error.stdout).runs[0];
        assert.equal(report.invocations[0].executionSuccessful, true);
        assert.equal(report.results.length, 1);
        assert.equal(report.results[0].ruleId, 'WFL_CRASH_BEFORE_COMMIT_PARALLEL_RETRIES');
        assert.match(report.results[0].message.text, /"observedCounts":\[1,1,1,1\]/);
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('precommit poison rejects ambiguous fault selections', async () => {
  for (const args of [['--precommit-poison', '--broken'], ['--precommit-poison', '--precommit-race'],
    ['--precommit-race', '--precommit-poison'], ['--precommit-poison', '--precommit-poison'],
    ['--precommit-poison', '--ci-dir', '.']]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
