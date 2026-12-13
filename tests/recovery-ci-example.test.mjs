import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtemp, readFile, readdir, unlink, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = (...args) => promisify(execFile)(process.execPath,
  ['examples/crash-recovery.mjs', ...args], { timeout: 30000 });
const privateData = /whsec_|webhook-signature|127\.0\.0\.1|durable\.json/;

test('CI recovery matrix preserves both commit-boundary reports and verdicts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wfl-recovery-ci-'));
  try {
    for (const broken of [false, true]) {
      const directory = join(root, broken ? 'broken reports' : 'healthy reports');
      const args = ['--ci-dir', directory, ...(broken ? ['--broken'] : [])];
      if (broken) {
        await assert.rejects(run(...args), error => error.code === 1);
      } else {
        await run(...args);
      }
      assert.deepEqual((await readdir(directory)).sort(),
        ['postcommit.xml', 'precommit.xml']);
      for (const [file, scenario] of [
        ['postcommit.xml', 'crash_after_persist_before_ack'],
        ['precommit.xml', 'crash_before_commit_parallel_retries'],
      ]) {
        const report = await readFile(join(directory, file), 'utf8');
        assert.match(report, /^<\?xml version="1.0" encoding="UTF-8"\?>/);
        assert.match(report, new RegExp(`<testsuites tests="5" failures="${broken ? 1 : 0}" errors="0">`));
        assert.match(report, new RegExp(broken ?
          `name="${scenario}">\\s*<failure type="receiver-contract">` :
          `name="${scenario}" />`));
        assert.doesNotMatch(report, privateData);
      }
      const prior = await readFile(join(directory, 'postcommit.xml'), 'utf8');
      await assert.rejects(run(...args), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /new writable directory/);
        return true;
      });
      assert.equal(await readFile(join(directory, 'postcommit.xml'), 'utf8'), prior);
    }
  } finally {
    for (const name of ['healthy reports', 'broken reports']) {
      const directory = join(root, name);
      for (const file of ['postcommit.xml', 'precommit.xml']) {
        await unlink(join(directory, file)).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
      }
      await rmdir(directory).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    await rmdir(root);
  }
});

test('CI recovery matrix rejects conflicting or missing options', async () => {
  for (const args of [
    ['--ci-dir'], ['--ci-dir', '--broken'], ['--ci-dir', 'unused', '--format', 'junit'],
    ['--ci-dir', 'unused', '--precommit-race'], ['--ci-dir', 'unused', '--ci-dir', 'other'],
  ]) {
    await assert.rejects(run(...args), error => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /Usage:/);
      return true;
    });
  }
});

test('CI recovery matrix identifies execution stages without exposing local paths', async () => {
  const root = await mkdtemp(join(tmpdir(), 'wfl-recovery-error-'));
  const directory = join(root, 'reports');
  const unavailable = join(root, 'missing-temp');
  const options = { timeout: 30000,
    env: { ...process.env, TMPDIR: unavailable, TMP: unavailable, TEMP: unavailable } };
  try {
    await assert.rejects(promisify(execFile)(process.execPath,
      ['examples/crash-recovery.mjs', '--ci-dir', directory], options), error => {
      assert.equal(error.code, 2);
      assert.match(error.stderr, /postcommit.*temporary-state-setup/);
      assert.match(error.stderr, /precommit.*temporary-state-setup/);
      assert.doesNotMatch(error.stderr, privateData);
      assert.ok(!error.stderr.includes(root));
      return true;
    });
    for (const file of ['postcommit.xml', 'precommit.xml']) {
      const report = await readFile(join(directory, file), 'utf8');
      assert.match(report, /<testsuites tests="1" failures="0" errors="1">/);
      assert.match(report, /no contract verdict established/);
      assert.doesNotMatch(report, privateData);
      assert.ok(!report.includes(root));
    }
    for (const format of ['json', 'junit', 'sarif']) {
      await assert.rejects(promisify(execFile)(process.execPath,
        ['examples/crash-recovery.mjs', '--format', format], options), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /temporary-state-setup/);
        assert.doesNotMatch(error.stdout + error.stderr, privateData);
        assert.ok(!(error.stdout + error.stderr).includes(root));
        if (format === 'json') assert.equal(error.stdout, '');
        else if (format === 'junit') assert.match(error.stdout, /<testsuites tests="1" failures="0" errors="1">/);
        else {
          const report = JSON.parse(error.stdout).runs[0];
          assert.equal(report.invocations[0].executionSuccessful, false);
          assert.deepEqual(report.results, []);
        }
        return true;
      });
    }
  } finally {
    for (const file of ['postcommit.xml', 'precommit.xml']) {
      await unlink(join(directory, file)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
    await rmdir(directory).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    await rmdir(root);
  }
});
