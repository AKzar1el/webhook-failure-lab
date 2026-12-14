import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const demo = (...args) => promisify(execFile)(process.execPath,
  ['scripts/demo.mjs', '--transport-framing', ...args], { timeout: 15000 });
const files = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`transport framing demo exports ${broken ? 'failed' : 'passing'} effects in one CI bundle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-transport-framing-'));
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
    assert.equal(report.scenarios.length, 6);
    assert.deepEqual(report.coverage.slice(-2),
      ['chunked_utf8_signed_replay', 'keep_alive_connection_isolation']);
    const [chunked, keepalive] = report.scenarios.slice(-2);
    assert.equal(chunked.passed, true);
    assert.deepEqual(chunked.httpStatuses, [200, 200]);
    assert.equal(chunked.expectedProcessedCount, 2);
    assert.deepEqual(chunked.observedCounts, [2, 2]);
    assert.equal(keepalive.passed, !broken);
    assert.deepEqual(keepalive.httpStatuses, [200, 200, 200, 200]);
    assert.deepEqual(keepalive.expectedCounts, [3, 4, 4, 4]);
    assert.deepEqual(keepalive.observedCounts, broken ? [3, 4, 4, 5] : [3, 4, 4, 4]);
    assert.equal(keepalive.sameSocketReused, true);
    assert.equal(keepalive.freshSocketUsed, true);
    const failures = report.scenarios.filter(s => !s.passed).map(s => s.scenario);
    assert.deepEqual(failures, broken ? ['keep_alive_connection_isolation'] : []);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="6" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="keep_alive_connection_isolation">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[3,4,4,5\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[3,4,4,5\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
  });
}

test('transport framing demo rejects conflicting modes as usage errors', async () => {
  await assert.rejects(demo('--http-contract-recovery'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});
