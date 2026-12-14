import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--wire-header-recovery', ...args], { timeout: 15000 });
const scenarios = [
  ['duplicate_wire_event_id_retry', [400, 200, 200], [1, 2, 2]],
  ['identical_duplicate_wire_event_id_retry', [400, 200, 200], [2, 3, 3]],
  ['duplicate_wire_timestamp_retry', [400, 400, 200, 200], [3, 3, 4, 4]],
  ['duplicate_wire_signature_retry', [400, 400, 200, 200], [4, 4, 5, 5]],
  ['duplicate_wire_content_type_retry', [400, 400, 200, 200], [5, 5, 6, 6]],
  ['duplicate_wire_content_encoding_retry', [400, 400, 200, 200], [6, 6, 7, 7]],
];
const files = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`wire header recovery demo exports ${broken ? 'failing' : 'passing'} CI evidence`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-wire-demo-'));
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
    assert.equal(report.scenarios.length, 10);
    assert.deepEqual(report.coverage.slice(-6), scenarios.map(([id]) => id));
    for (const [index, [id, statuses, counts]] of scenarios.entries()) {
      const scenario = report.scenarios[index + 4];
      const failed = broken && id === 'duplicate_wire_content_encoding_retry';
      assert.equal(scenario.scenario, id);
      assert.equal(scenario.passed, !failed);
      assert.deepEqual(scenario.httpStatuses, statuses);
      assert.equal(scenario.expectedProcessedCount, counts.at(-1));
      assert.deepEqual(scenario.observedCounts, failed ? [6, 6, 6, 6] : counts);
    }
    const failures = report.scenarios.filter(s => !s.passed).map(s => s.scenario);
    assert.deepEqual(failures, broken ? ['duplicate_wire_content_encoding_retry'] : []);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="10" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="duplicate_wire_content_encoding_retry">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[6,6,6,6\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[6,6,6,6\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
  });
}

test('wire header recovery demo rejects conflicting modes without a receiver verdict', async () => {
  await assert.rejects(demo('--payload-validation'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});
