import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, writeFile, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const run = (...args) => exec(process.execPath, ['examples/ci-report.mjs', ...args],
  { timeout: 30000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

test('CI example saves the actual JUnit report and preserves healthy and broken verdicts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wfl-ci-example-'));
  const healthyPath = join(directory, 'healthy report.xml');
  const brokenPath = join(directory, 'broken report.xml');
  try {
    const healthy = await run(healthyPath);
    assert.equal(healthy.stdout, '');
    assert.equal(healthy.stderr, '');
    const report = await readFile(healthyPath, 'utf8');
    assert.match(report, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
    assert.match(report, /<testsuites tests="6" failures="0" errors="0">/);
    assert.match(report, /name="concurrent_duplicate_delivery" \/>/);
    assert.match(report, /name="concurrent_distinct_delivery" \/>/);
    assert.doesNotMatch(report, privateData);

    await assert.rejects(run(brokenPath, '--broken'), error => {
      assert.equal(error.code, 1);
      assert.equal(error.stdout, '');
      assert.doesNotMatch(error.stderr, privateData);
      return true;
    });
    const broken = await readFile(brokenPath, 'utf8');
    assert.match(broken, /<testsuites tests="6" failures="[1-6]" errors="0">/);
    assert.match(broken, /name="duplicate_delivery">\s*<failure type="receiver-contract">/);
    assert.match(broken, /name="concurrent_duplicate_delivery">\s*<failure type="receiver-contract">/);
    assert.match(broken, /&quot;expectedProcessedCount&quot;:2/);
    assert.match(broken, /&quot;observedProcessedCount&quot;:6/);
    assert.doesNotMatch(broken, privateData);
  } finally {
    for (const path of [healthyPath, brokenPath]) {
      await unlink(path).catch(error => { if (error.code !== 'ENOENT') throw error; });
    }
    await rmdir(directory);
  }
});

test('CI example rejects invalid arguments and never replaces an existing report', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wfl-ci-existing-'));
  const path = join(directory, 'existing.xml');
  try {
    await writeFile(path, 'existing evidence', { flag: 'wx' });
    await assert.rejects(run(path), error => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /CI example execution failed/);
      assert.doesNotMatch(error.stderr, privateData);
      return true;
    });
    assert.equal(await readFile(path, 'utf8'), 'existing evidence');
    for (const args of [[], [path, '--unknown'], [path, '--broken', '--broken']]) {
      await assert.rejects(run(...args), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /Usage:/);
        return true;
      });
    }
  } finally {
    await unlink(path);
    await rmdir(directory);
  }
});

for (const broken of [false, true]) {
  test(`CI example exports one consistent ${broken ? 'failing' : 'passing'} report bundle`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-ci-example-bundle-'));
    const directory = join(root, 'CI evidence');
    const files = ['report.json', 'report.sarif', 'report.xml'];
    const absent = error => { if (error.code !== 'ENOENT') throw error; };
    t.after(async () => {
      for (const file of files) await unlink(join(directory, file)).catch(absent);
      await rmdir(directory).catch(absent);
      await rmdir(root);
    });
    const args = ['--report-dir', directory, ...(broken ? ['--broken'] : [])];
    const result = await run(...args).then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(result.code, broken ? 1 : 0, result.stderr);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, '');
    assert.deepEqual((await readdir(directory)).sort(), files);
    const artifacts = await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')));
    const [json, sarifText, junit] = artifacts;
    const report = JSON.parse(json);
    const sarif = JSON.parse(sarifText).runs[0];
    const failures = report.scenarios.filter(scenario => !scenario.passed).map(scenario => scenario.scenario);
    assert.equal(report.success, !broken);
    assert.equal(report.scenarios.length, 6);
    assert.ok(report.coverage.includes('concurrent_duplicate_delivery'));
    assert.ok(report.coverage.includes('concurrent_distinct_delivery'));
    assert.deepEqual(sarif.properties.coverage, report.coverage);
    assert.equal(sarif.invocations[0].executionSuccessful, true);
    assert.deepEqual(sarif.results.map(finding => finding.ruleId), failures.map(id => `WFL_${id.toUpperCase()}`));
    assert.match(junit, new RegExp(`<testsuites tests="6" failures="${failures.length}" errors="0">`));
    if (broken) {
      assert.ok(failures.includes('duplicate_delivery'));
      assert.ok(failures.includes('concurrent_duplicate_delivery'));
    } else assert.deepEqual(failures, []);
    for (const artifact of artifacts) assert.doesNotMatch(artifact, privateData);

    // Reusing a path must not replace any evidence from the original execution.
    await assert.rejects(run(...args), error => error.code === 2 && /CI example execution failed/.test(error.stderr));
    assert.deepEqual(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))), artifacts);
  });
}
