import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const demo = (args = []) => execFileAsync(process.execPath,
  ['scripts/demo.mjs', ...args], { timeout: 15000 });

test('demo runs the actual CLI against a healthy synthetic receiver', async () => {
  const { stdout, stderr } = await demo();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 4);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('demo exposes duplicate processing and preserves CLI exit 1', async () => {
  await assert.rejects(demo(['--broken']), (error) => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.success, false);
    const duplicate = report.scenarios.find(({ scenario }) => scenario === 'duplicate_delivery');
    assert.equal(duplicate.passed, false);
    assert.equal(duplicate.expectedProcessedCount, 1);
    assert.equal(duplicate.observedProcessedCount, 2);
    assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
    return true;
  });
});

test('demo rejects unknown arguments with exit 2 before starting', async () => {
  await assert.rejects(demo(['--unknown']), (error) => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});

test('demo produces a healthy JUnit report through the actual CLI', async () => {
  const { stdout, stderr } = await demo(['--format', 'junit']);
  assert.match(stdout, /<testsuites tests="4" failures="0" errors="0">/);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('demo preserves the broken receiver verdict in JUnit', async () => {
  await assert.rejects(demo(['--broken', '--format', 'junit']), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /name="duplicate_delivery">\s*<failure type="receiver-contract">/);
    assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
    return true;
  });
});

test('demo produces healthy and broken SARIF reports with matching verdicts', async () => {
  const healthy = await demo(['--format', 'sarif']);
  const report = JSON.parse(healthy.stdout);
  assert.equal(report.version, '2.1.0');
  assert.equal(report.runs[0].invocations[0].executionSuccessful, true);
  assert.deepEqual(report.runs[0].results, []);
  await assert.rejects(demo(['--format', 'sarif', '--broken']), (error) => {
    assert.equal(error.code, 1);
    const run = JSON.parse(error.stdout).runs[0];
    assert.equal(run.invocations[0].executionSuccessful, true);
    assert.ok(run.results.some(({ ruleId, level }) => ruleId === 'WFL_DUPLICATE_DELIVERY' && level === 'error'));
    assert.doesNotMatch(healthy.stdout + healthy.stderr + error.stdout + error.stderr,
      /whsec_|webhook-signature|127\.0\.0\.1/);
    return true;
  });
});

test('demo explicit JSON format preserves default behavior', async () => {
  const { stdout } = await demo(['--format', 'json']);
  assert.equal(JSON.parse(stdout).success, true);
});

test('demo rejects missing, invalid and duplicate format options', async () => {
  for (const args of [['--format'], ['--format', 'xml'], ['--format', 'json', '--format', 'json'],
    ['--broken', '--broken'], ['--format', 'junit', '--unknown']]) {
    await assert.rejects(demo(args), (error) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('lost-ack demo observes a committed effect before retry and no repeat effect', async () => {
  const { stdout, stderr } = await demo(['--lost-ack']);
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 5);
  const lost = report.scenarios.find(({ scenario }) => scenario === 'lost_ack_after_commit');
  assert.equal(lost.passed, true);
  assert.equal(lost.firstAttemptOutcome, 'transport_error');
  assert.equal(lost.observedCountAfterLostAck, lost.expectedProcessedCount);
  assert.equal(lost.observedProcessedCount, lost.expectedProcessedCount);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('broken lost-ack demo isolates the lost dedupe record from baseline checks', async () => {
  await assert.rejects(demo(['--broken', '--lost-ack']), (error) => {
    assert.equal(error.code, 1);
    const report = JSON.parse(error.stdout);
    assert.equal(report.success, false);
    assert.equal(report.scenarios.length, 5);
    const failed = report.scenarios.filter(({ passed }) => !passed);
    assert.equal(failed.length, 1);
    assert.equal(failed[0].scenario, 'lost_ack_after_commit');
    assert.equal(failed[0].firstAttemptOutcome, 'transport_error');
    assert.equal(failed[0].observedCountAfterLostAck, failed[0].expectedProcessedCount);
    assert.equal(failed[0].observedProcessedCount, failed[0].expectedProcessedCount + 1);
    return true;
  });
});

test('lost-ack demo reports the isolated failure in JUnit and rejects duplicate flags', async () => {
  await assert.rejects(demo(['--lost-ack', '--broken', '--format', 'junit']), (error) => {
    assert.equal(error.code, 1);
    assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
    assert.match(error.stdout, /name="lost_ack_after_commit">\s*<failure type="receiver-contract">/);
    assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
    return true;
  });
  await assert.rejects(demo(['--lost-ack', '--lost-ack']), (error) => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});

test('timeout demo distinguishes pre-commit and post-commit deadlines through the actual CLI', async () => {
  const { stdout, stderr } = await demo(['--timeouts']);
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 6);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [after, before] = report.scenarios.slice(-2);
  assert.equal(after.scenario, 'client_timeout_after_commit');
  assert.equal(after.firstAttemptOutcome, 'client_timeout');
  assert.equal(after.observedCountAfterTimeout, 2);
  assert.equal(after.retryHttpStatus, 200);
  assert.equal(after.observedProcessedCount, 2);
  assert.equal(before.scenario, 'client_timeout_before_commit');
  assert.equal(before.firstAttemptOutcome, 'client_timeout');
  assert.equal(before.observedCountAfterTimeout, 2);
  assert.equal(before.retryHttpStatus, 200);
  assert.equal(before.observedCountAfterRetry, 3);
  assert.equal(before.replayHttpStatus, 200);
  assert.equal(before.observedProcessedCount, 3);
  assert.match(report.caveat, /not independently proven/);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('demo rejects repeated or conflicting deadline modes', async () => {
  for (const args of [['--timeouts', '--timeouts'], ['--timeouts', '--lost-ack'],
    ['--lost-ack', '--timeouts']]) {
    await assert.rejects(demo(args), (error) => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('retry matrix demo distinguishes rejected, throttled and committed deliveries', async () => {
  const { stdout, stderr } = await demo(['--retry-matrix']);
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 7);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [transient, rateLimit, committed] = report.scenarios.slice(-3);
  assert.equal(transient.scenario, 'retry_after_transient_failure');
  assert.deepEqual(transient.httpStatuses, [503, 200]);
  assert.equal(transient.observedCountAfterFailure, 1);
  assert.equal(transient.observedProcessedCount, 2);
  assert.equal(rateLimit.scenario, 'retry_after_rate_limit');
  assert.deepEqual(rateLimit.httpStatuses, [429, 200, 200]);
  assert.equal(rateLimit.retryAfterZero, true);
  assert.deepEqual(rateLimit.observedCounts, [2, 3, 3]);
  assert.equal(committed.scenario, 'retry_after_committed_503');
  assert.deepEqual(committed.httpStatuses, [503, 200]);
  assert.deepEqual(committed.observedCounts, [4, 4]);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('broken retry matrix isolates lost post-commit deduplication in all report formats', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo(['--retry-matrix', '--broken', '--format', format]), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 7);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'retry_after_committed_503');
        assert.deepEqual(failed[0].expectedCounts, [4, 4]);
        assert.deepEqual(failed[0].observedCounts, [4, 5]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="7" failures="1" errors="0">/);
        assert.match(error.stdout, /name="retry_after_committed_503">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_RETRY_AFTER_COMMITTED_503');
      }
      assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
      return true;
    });
  }
});

test('retry matrix demo rejects duplicate and conflicting mode flags', async () => {
  for (const args of [['--retry-matrix', '--retry-matrix'], ['--retry-matrix', '--lost-ack'],
    ['--lost-ack', '--retry-matrix'], ['--retry-matrix', '--timeouts'], ['--timeouts', '--retry-matrix']]) {
    await assert.rejects(demo(args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('concurrency demo distinguishes simultaneous duplicates from distinct events', async () => {
  const { stdout, stderr } = await demo(['--concurrency']);
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 6);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [duplicate, distinct] = report.scenarios.slice(-2);
  assert.equal(duplicate.scenario, 'concurrent_duplicate_delivery');
  assert.equal(duplicate.expectedProcessedCount, 2);
  assert.equal(duplicate.observedProcessedCount, 2);
  assert.deepEqual(duplicate.httpStatuses, [200, 200, 200, 200]);
  assert.equal(distinct.scenario, 'concurrent_distinct_delivery');
  assert.equal(distinct.expectedProcessedCount, 6);
  assert.equal(distinct.observedProcessedCount, 6);
  assert.deepEqual(distinct.httpStatuses, [200, 200, 200, 200]);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('broken concurrency demo detects silently lost distinct events in every report format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo(['--concurrency', '--broken', '--format', format]), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 6);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'concurrent_distinct_delivery');
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 200, 200]);
        assert.equal(failed[0].expectedProcessedCount, 6);
        assert.equal(failed[0].observedProcessedCount, 3);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="6" failures="1" errors="0">/);
        assert.match(error.stdout, /name="concurrent_distinct_delivery">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_CONCURRENT_DISTINCT_DELIVERY');
      }
      assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
      return true;
    });
  }
});

test('concurrency demo rejects repeated and conflicting modes', async () => {
  for (const args of [['--concurrency', '--concurrency'],
    ...['--lost-ack', '--timeouts', '--retry-matrix'].flatMap(mode =>
      [['--concurrency', mode], [mode, '--concurrency']])]) {
    await assert.rejects(demo(args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('identity conflict demo distinguishes authenticated conflicts from tampering', async () => {
  const { stdout, stderr } = await demo(['--identity-conflicts']);
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 7);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const [race, sequential, unauthenticated] = report.scenarios.slice(-3);
  assert.equal(race.scenario, 'concurrent_signed_event_id_collision');
  assert.deepEqual(race.httpStatuses, [200, 409]);
  assert.equal(race.observedProcessedCount, 2);
  assert.equal(sequential.scenario, 'signed_event_id_payload_conflict');
  assert.deepEqual(sequential.httpStatuses, [200, 200, 409]);
  assert.deepEqual(sequential.observedCounts, [3, 3, 3]);
  assert.equal(unauthenticated.scenario, 'unauthenticated_event_id_collision');
  assert.deepEqual(unauthenticated.httpStatuses, [200, 401]);
  assert.deepEqual(unauthenticated.observedCounts, [4, 4]);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('broken identity conflict demo catches authentication-order failure in every format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo(['--identity-conflicts', '--broken', '--format', format]), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 7);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'unauthenticated_event_id_collision');
        assert.deepEqual(failed[0].httpStatuses, [200, 409]);
        assert.deepEqual(failed[0].observedCounts, [4, 4]);
        assert.equal(failed[0].expectedProcessedCount, 4);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="7" failures="1" errors="0">/);
        assert.match(error.stdout, /name="unauthenticated_event_id_collision">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_UNAUTHENTICATED_EVENT_ID_COLLISION');
      }
      assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
      return true;
    });
  }
});

test('identity conflict demo rejects repeated and incompatible modes', async () => {
  for (const args of [['--identity-conflicts', '--identity-conflicts'],
    ...['--lost-ack', '--timeouts', '--retry-matrix', '--concurrency'].flatMap(mode =>
      [['--identity-conflicts', mode], [mode, '--identity-conflicts']])]) {
    await assert.rejects(demo(args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('async acknowledgement demo verifies settlement and exact replay through the actual CLI', async () => {
  const { stdout, stderr } = await demo(['--async-ack']);
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 5);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  const probe = report.scenarios.at(-1);
  assert.equal(probe.scenario, 'async_ack_dedupe');
  assert.deepEqual(probe.httpStatuses, [202, 202, 202]);
  assert.deepEqual(probe.expectedCounts, [2, 2]);
  assert.deepEqual(probe.observedCounts, [2, 2]);
  assert.doesNotMatch(stdout + stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
});

test('broken async acknowledgement demo exposes requeued settled work in every report format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(demo(['--async-ack', '--broken', '--format', format]), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 5);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'async_ack_dedupe');
        assert.deepEqual(failed[0].httpStatuses, [202, 202, 202]);
        assert.deepEqual(failed[0].expectedCounts, [2, 2]);
        assert.deepEqual(failed[0].observedCounts, [2, 3]);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="async_ack_dedupe">\s*<failure/);
      } else {
        const run = JSON.parse(error.stdout).runs[0];
        assert.equal(run.invocations[0].executionSuccessful, true);
        assert.equal(run.results.length, 1);
        assert.equal(run.results[0].ruleId, 'WFL_ASYNC_ACK_DEDUPE');
      }
      assert.doesNotMatch(error.stdout + error.stderr, /whsec_|webhook-signature|127\.0\.0\.1/);
      return true;
    });
  }
});

test('async acknowledgement demo rejects repeated and incompatible modes', async () => {
  for (const args of [['--async-ack', '--async-ack'],
    ...['--lost-ack', '--timeouts', '--retry-matrix', '--concurrency', '--identity-conflicts'].flatMap(mode =>
      [['--async-ack', mode], [mode, '--async-ack']])]) {
    await assert.rejects(demo(args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

const cachedAuthDemo = (...args) => demo(['--cached-auth', ...args]);
const cachedAuthScenarios = ['tampered_duplicate_signature', 'unsigned_cached_duplicate',
  'stale_cached_duplicate_signature', 'future_cached_duplicate_signature'];

for (const broken of [false, true]) {
  test(`cached authentication demo saves one ${broken ? 'failing' : 'passing'} CI bundle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-cached-auth-'));
    const directory = join(root, 'reports');
    const files = ['report.json', 'report.sarif', 'report.xml'];
    const absent = error => { if (error.code !== 'ENOENT') throw error; };
    t.after(async () => {
      for (const file of files) await unlink(join(directory, file)).catch(absent);
      await rmdir(directory).catch(absent);
      await rmdir(root);
    });
    const args = ['--report-dir', directory, ...(broken ? ['--broken'] : [])];
    const result = await cachedAuthDemo(...args).then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(result.code, broken ? 1 : 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.deepEqual((await readdir(directory)).sort(), files);
    const artifacts = await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')));
    const [json, sarifText, junit] = artifacts;
    const report = JSON.parse(json);
    const sarif = JSON.parse(sarifText).runs[0];
    assert.equal(report.success, !broken);
    assert.equal(report.scenarios.length, 8);
    assert.deepEqual(report.coverage.slice(-4), cachedAuthScenarios);
    const failures = report.scenarios.filter(scenario => !scenario.passed).map(scenario => scenario.scenario);
    assert.deepEqual(failures, broken ? [cachedAuthScenarios[3]] : []);
    const cached = report.scenarios.slice(-4);
    for (const [index, scenario] of cached.entries()) {
      const count = index + 2;
      assert.deepEqual(scenario.httpStatuses, index === 1 ? [200, 401, 200] : [200, 401]);
      assert.deepEqual(scenario.observedCounts, index === 1 ? [count, count, count] :
        [count, count + Number(broken && index === 3)]);
    }
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(finding => finding.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="8" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="future_cached_duplicate_signature">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[5,6\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[5,6\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
    await assert.rejects(cachedAuthDemo(...args), error => error.code === 2);
    assert.deepEqual(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))), artifacts);
  });
}

test('cached authentication demo rejects conflicting modes and report options', async () => {
  for (const args of [['--cached-auth'], ['--concurrency'], ['--report-dir'],
    ['--format', 'json', '--report-dir', 'unused'], ['--report-dir', 'unused', '--format', 'junit'],
    ['--report-dir', 'unused', '--report-dir', 'unused']]) {
    await assert.rejects(cachedAuthDemo(...args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
