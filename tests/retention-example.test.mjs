import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = (...args) => promisify(execFile)(process.execPath,
  ['examples/retention-window.mjs', ...args], { timeout: 15000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1/;

for (const broken of [false, true]) {
  test(`retention example exports one ${broken ? 'failed' : 'passing'} run for offline CI`, async t => {
    const root = await mkdtemp(join(tmpdir(), 'wfl-retention-bundle-'));
    const directory = join(root, 'retention evidence');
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
    const report = JSON.parse(artifacts[0]);
    assert.equal(report.success, !broken);
    assert.equal(report.scenarios.length, 5);
    const scenario = report.scenarios.at(-1);
    assert.equal(scenario.scenario, 'retention_boundary_stale_replay');
    assert.deepEqual(scenario.httpStatuses, [200, 200, 401]);
    assert.deepEqual(scenario.observedCounts, broken ? [2, 3, 3] : [2, 2, 2]);
    assert.equal(scenario.passed, !broken);
    const check = await promisify(execFile)(process.execPath, ['bin/wfl.mjs', 'check-bundle', directory,
      '--require-scenario', 'retention_boundary_stale_replay'], { timeout: 15000 })
      .then(value => ({ ...value, code: 0 }), error => error);
    assert.equal(check.code, broken ? 1 : 0, check.stderr);
    assert.deepEqual(JSON.parse(check.stdout), { bundleConsistent: true, success: !broken, coverage: report.coverage });
    for (const artifact of artifacts) assert.doesNotMatch(artifact, privateData);
    await assert.rejects(run(...args), error => error.code === 2 && error.stdout === '');
    assert.deepEqual(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))), artifacts);
  });
}

test('retention example exercises the boundary with a synthetic clock', async () => {
  const { stdout, stderr } = await run();
  const report = JSON.parse(stdout);
  assert.equal(report.success, true);
  assert.equal(report.scenarios.length, 5);
  assert.ok(report.scenarios.every(({ passed }) => passed));
  assert.equal(report.coverage.at(-1), 'retention_boundary_stale_replay');
  const retention = report.scenarios.at(-1);
  assert.equal(retention.retentionWindowSeconds, 60);
  assert.deepEqual(retention.httpStatuses, [200, 200, 401]);
  assert.deepEqual(retention.observedCounts, [2, 2, 2]);
  assert.doesNotMatch(stdout + stderr, privateData);
});

test('premature eviction is detected in each CI report format', async () => {
  for (const format of ['json', 'junit', 'sarif']) {
    await assert.rejects(run('--broken', '--format', format), error => {
      assert.equal(error.code, 1);
      if (format === 'json') {
        const report = JSON.parse(error.stdout);
        assert.equal(report.success, false);
        assert.equal(report.scenarios.length, 5);
        const failed = report.scenarios.filter(({ passed }) => !passed);
        assert.equal(failed.length, 1);
        assert.equal(failed[0].scenario, 'retention_boundary_stale_replay');
        assert.deepEqual(failed[0].httpStatuses, [200, 200, 401]);
        assert.deepEqual(failed[0].observedCounts, [2, 3, 3]);
        assert.equal(failed[0].expectedProcessedCount, 2);
      } else if (format === 'junit') {
        assert.match(error.stdout, /<testsuites tests="5" failures="1" errors="0">/);
        assert.match(error.stdout, /name="retention_boundary_stale_replay">\s*<failure/);
      } else {
        const report = JSON.parse(error.stdout).runs[0];
        assert.equal(report.invocations[0].executionSuccessful, true);
        assert.equal(report.results.length, 1);
        assert.equal(report.results[0].ruleId, 'WFL_RETENTION_BOUNDARY_STALE_REPLAY');
      }
      assert.doesNotMatch(error.stdout + error.stderr, privateData);
      return true;
    });
  }
});

test('retention example rejects invalid arguments without starting a receiver', async () => {
  for (const args of [['--unknown'], ['--format'], ['--format', 'xml'],
    ['--broken', '--broken'], ['--format', 'json', '--format', 'junit'],
    ['--report-dir'], ['--report-dir', '--broken'],
    ['--report-dir', 'unused', '--format', 'json'], ['--report-dir', 'unused', '--report-dir', 'unused2']]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});
