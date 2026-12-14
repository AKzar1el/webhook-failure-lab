import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--aborted-uploads', ...args], { timeout: 15000 });
const scenarioIds = ['partial_body_upload_abort_retry', 'aborted_chunked_upload_retry'];
const filenames = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`aborted uploads demo exports one ${broken ? 'failing' : 'passing'} CI bundle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-aborted-demo-'));
    const dir = join(root, 'reports');
    const ignoreAbsent = error => { if (error.code !== 'ENOENT') throw error; };
    t.after(async () => {
      for (const file of filenames) await unlink(join(dir, file)).catch(ignoreAbsent);
      await rmdir(dir).catch(ignoreAbsent);
      await rmdir(root);
    });
    const result = await demo('--report-dir', dir, ...(broken ? ['--broken'] : []))
      .then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(result.code, broken ? 1 : 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.deepEqual((await readdir(dir)).sort(), filenames);
    const artifacts = await Promise.all(filenames.map(file => readFile(join(dir, file), 'utf8')));
    const [json, sarifText, junit] = artifacts;
    const report = JSON.parse(json);
    const sarif = JSON.parse(sarifText).runs[0];
    assert.equal(report.success, !broken);
    assert.equal(report.scenarios.length, 6);
    assert.deepEqual(report.coverage.slice(-2), scenarioIds);
    const failures = report.scenarios.filter(s => !s.passed).map(s => s.scenario);
    assert.deepEqual(failures, broken ? [scenarioIds[1]] : []);
    const [fixed, chunked] = report.scenarios.slice(-2);
    for (const scenario of [fixed, chunked]) {
      assert.equal(scenario.firstAttemptOutcome, 'transport_error');
      assert.deepEqual(scenario.httpStatuses, [200, 200]);
    }
    assert.deepEqual(fixed.expectedCounts, [1, 2, 2]);
    assert.deepEqual(fixed.observedCounts, [1, 2, 2]);
    assert.deepEqual(chunked.expectedCounts, [2, 3, 3]);
    assert.deepEqual(chunked.observedCounts, broken ? [2, 2, 2] : [2, 3, 3]);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="6" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="aborted_chunked_upload_retry">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[2,2,2\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[2,2,2\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
  });
}

test('aborted uploads demo rejects conflicting modes without a receiver verdict', async () => {
  await assert.rejects(demo('--gzip-recovery'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});
