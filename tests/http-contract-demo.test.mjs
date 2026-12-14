import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--http-contract-recovery', ...args], { timeout: 15000 });
const probes = [
  ['wrong_content_type_retry', [415, 200, 200], [1, 2, 2]],
  ['wrong_http_method_retry', [405, 200, 200], [2, 3, 3]],
  ['unsupported_content_encoding_retry', [415, 200, 200], [3, 4, 4]],
];
const files = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`HTTP contract demo exports ${broken ? 'failed' : 'passing'} effects in one CI bundle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-http-contract-'));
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
    assert.equal(report.scenarios.length, 7);
    assert.deepEqual(report.coverage.slice(-3), probes.map(([id]) => id));
    for (const [index, [id, statuses, counts]] of probes.entries()) {
      const scenario = report.scenarios[index + 4];
      const failed = broken && id === 'unsupported_content_encoding_retry';
      assert.equal(scenario.scenario, id);
      assert.equal(scenario.passed, !failed);
      assert.deepEqual(scenario.httpStatuses, statuses);
      assert.deepEqual(scenario.expectedCounts, counts);
      assert.deepEqual(scenario.observedCounts, failed ? [3, 3, 3] : counts);
      if (id === 'wrong_http_method_retry') assert.equal(scenario.allowPost, true);
    }
    const failures = report.scenarios.filter(s => !s.passed).map(s => s.scenario);
    assert.deepEqual(failures, broken ? ['unsupported_content_encoding_retry'] : []);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="7" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="unsupported_content_encoding_retry">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[3,3,3\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[3,3,3\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
  });
}

test('HTTP contract demo rejects conflicting modes as usage errors', async () => {
  await assert.rejects(demo('--wire-header-recovery'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});
