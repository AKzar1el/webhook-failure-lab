import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--gzip-recovery', ...args], { timeout: 15000 });
const scenarioIds = ['oversized_gzip_retry', 'malformed_gzip_retry'];
const filenames = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`gzip recovery demo writes a consistent ${broken ? 'failing' : 'passing'} CI bundle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-gzip-demo-'));
    const dir = join(root, 'reports');
    const ignoreAbsent = error => { if (error.code !== 'ENOENT') throw error; };
    t.after(async () => {
      for (const file of filenames) await unlink(join(dir, file)).catch(ignoreAbsent);
      await rmdir(dir).catch(ignoreAbsent);
      await rmdir(root);
    });
    const args = ['--report-dir', dir, ...(broken ? ['--broken'] : [])];
    const result = await demo(...args).then(value => ({ ...value, code: 0 }), error => error);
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
    const [size, malformed] = report.scenarios.slice(-2);
    assert.deepEqual(size.httpStatuses, [413, 200, 200]);
    assert.deepEqual(size.observedCounts, [1, 2, 2]);
    assert.deepEqual(size.expectedCounts, [1, 2, 2]);
    assert.deepEqual(malformed.httpStatuses, [400, 400, 200, 200]);
    assert.deepEqual(malformed.expectedCounts, [2, 2, 3, 3]);
    assert.deepEqual(malformed.observedCounts, broken ? [2, 2, 2, 2] : [2, 2, 3, 3]);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="6" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="malformed_gzip_retry">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[2,2,2,2\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[2,2,2,2\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
    await assert.rejects(demo(...args), error => error.code === 2);
    assert.deepEqual(await Promise.all(filenames.map(file => readFile(join(dir, file), 'utf8'))), artifacts);
  });
}

test('gzip recovery demo rejects repeated or incompatible modes', async () => {
  for (const mode of ['--gzip-recovery', '--cached-auth', '--retry-matrix']) {
    await assert.rejects(demo(mode), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
