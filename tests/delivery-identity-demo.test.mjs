import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = (...args) => promisify(execFile)(process.execPath, args, { timeout: 15000 });
const demo = (...args) => exec('scripts/demo.mjs', '--delivery-identity', ...args);
const ids = ['distinct_events_same_resource', 'distinct_ids_identical_signed_body',
  'case_sensitive_event_ids', 'prototype_property_event_ids'];
const files = ['report.json', 'report.sarif', 'report.xml'];

for (const broken of [false, true]) {
  test(`delivery identity demo preserves ${broken ? 'failed' : 'passing'} committed-effect evidence`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-delivery-identity-'));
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
    assert.equal(report.scenarios.length, 8);
    assert.deepEqual(report.coverage.slice(-4), ids);
    for (const [index, id] of ids.entries()) {
      const scenario = report.scenarios[index + 4];
      const before = 1 + index * 2;
      const counts = [before + 1, before + 2, before + 2, before + 2];
      const failed = broken && id === 'prototype_property_event_ids';
      assert.equal(scenario.scenario, id);
      assert.equal(scenario.passed, !failed);
      assert.deepEqual(scenario.httpStatuses, [200, 200, 200, 200]);
      assert.deepEqual(scenario.expectedCounts, counts);
      assert.deepEqual(scenario.observedCounts, failed ? [before, before, before, before] : counts);
    }
    const failures = broken ? ['prototype_property_event_ids'] : [];
    assert.deepEqual(report.scenarios.filter(s => !s.passed).map(s => s.scenario), failures);
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(f => f.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="8" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.match(junit, /name="prototype_property_event_ids">\s*<failure type="receiver-contract">/);
      assert.match(junit, /&quot;observedCounts&quot;:\[7,7,7,7\]/);
      assert.match(sarif.results[0].message.text, /"observedCounts":\[7,7,7,7\]/);
    }
    for (const artifact of artifacts) assert.doesNotMatch(artifact, /whsec_|webhook-signature|127\.0\.0\.1/);
    const checked = await exec('bin/wfl.mjs', 'check-bundle', dir,
      ...ids.flatMap(id => ['--require-scenario', id]))
      .then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(checked.code, broken ? 1 : 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).success, !broken);
  });
}

test('delivery identity demo rejects conflicting modes as usage errors', async () => {
  await assert.rejects(demo('--transport-framing'), error => {
    assert.equal(error.code, 2);
    assert.equal(error.stdout, '');
    assert.match(error.stderr, /Usage:/);
    return true;
  });
});
