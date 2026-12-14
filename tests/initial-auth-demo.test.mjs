import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = (...args) => promisify(execFile)(process.execPath, args, { timeout: 15000 });
const demo = (...args) => exec('scripts/demo.mjs', '--initial-auth-recovery', ...args);
const ids = ['missing_signature_retry', 'unsupported_signature_version_retry',
  'missing_timestamp_retry', 'missing_event_id_retry', 'retry_after_rejected_signature'];
const files = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`initial authentication recovery exports ${broken ? 'failed' : 'passing'} committed-effect evidence`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-initial-auth-'));
    const dir = join(root, 'reports');
    const ignoreAbsent = error => { if (error.code !== 'ENOENT') throw error; };
    t.after(async () => {
      for (const file of files) await unlink(join(dir, file)).catch(ignoreAbsent);
      await rmdir(dir).catch(ignoreAbsent);
      await rmdir(root);
    });
    const result = await demo('--report-dir', dir, ...(broken ? ['--broken'] : []))
      .then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(result.code, broken ? 1 : 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.deepEqual((await readdir(dir)).sort(), files);
    const artifacts = await Promise.all(files.map(file => readFile(join(dir, file), 'utf8')));
    const [json, sarifText, junit] = artifacts;
    const report = JSON.parse(json);
    const sarif = JSON.parse(sarifText).runs[0];
    assert.equal(report.success, !broken);
    assert.equal(report.scenarios.length, 9);
    assert.deepEqual(report.coverage.slice(-5), ids);
    for (const [index, id] of ids.entries()) {
      const scenario = report.scenarios[index + 4];
      const before = index + 1;
      const counts = [before, before + 1, before + 1];
      const failed = broken && id === ids.at(-1);
      assert.equal(scenario.scenario, id);
      assert.equal(scenario.passed, !failed);
      assert.deepEqual(scenario.httpStatuses, [401, 200, 200]);
      assert.equal(scenario.expectedProcessedCount, before + 1);
      assert.deepEqual(scenario.observedCounts, failed ? [before, before, before] : counts);
    }
    const failures = broken ? [ids.at(-1)] : [];
    assert.deepEqual(report.scenarios.filter(s => !s.passed).map(s => s.scenario), failures);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="9" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="retry_after_rejected_signature">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[5,5,5\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[5,5,5\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
    const checked = await exec('bin/wfl.mjs', 'check-bundle', dir,
      ...ids.flatMap(id => ['--require-scenario', id]))
      .then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(checked.code, broken ? 1 : 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).success, !broken);
  });
}

test('initial authentication recovery rejects conflicting modes as usage errors', async () => {
  await assert.rejects(demo('--cached-auth'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});
