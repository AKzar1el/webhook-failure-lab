import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, readdir, unlink, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';
import { startMock } from '../src/mock.mjs';

const exec = promisify(execFile);
const secret = 'whsec_' + randomBytes(32).toString('base64');
const run = (...args) => exec(process.execPath, ['bin/wfl.mjs', ...args], {
  env: { ...process.env, WFL_SECRET: secret }, timeout: 15000,
}).then(result => ({ ...result, code: 0 }), error => {
  if ([1, 2].includes(error.code)) return error;
  throw error;
});

async function withDirectory(callback) {
  const directory = await mkdtemp(join(tmpdir(), 'wfl-report-output-'));
  try { await callback(directory); }
  finally {
    for (const file of await readdir(directory)) await unlink(join(directory, file));
    await rmdir(directory);
  }
}

test('CLI saves passing and failing receiver reports in all formats without redirection', async () => {
  await withDirectory(async directory => {
    for (const broken of [false, true]) {
      const receiver = await startMock({ secret, unsafeAcceptDuplicateDataKey: broken });
      try {
        const configPath = join(directory, 'lab.json');
        await writeFile(configPath, JSON.stringify({
          ...receiver.config, rejectDuplicateJsonDataKey: true,
        }));
        for (const format of ['json', 'junit', 'sarif']) {
          const output = join(directory, `${broken} report.${format}`);
          const result = await run('run', configPath, '--format', format, '--output', output);
          assert.equal(result.code, broken ? 1 : 0, result.stderr);
          assert.equal(result.stdout, '');
          const report = await readFile(output, 'utf8');
          assert.ok(!report.includes(secret));
          assert.ok(!report.includes(receiver.config.endpoint));
          assert.equal(report.charCodeAt(0) === 0xfeff, false);
          if (format === 'json') {
            assert.equal(JSON.parse(report).success, !broken);
          } else if (format === 'junit') {
            assert.match(report, new RegExp(`<testsuites tests="5" failures="${broken ? 1 : 0}" errors="0">`));
          } else {
            const sarif = JSON.parse(report).runs[0];
            assert.equal(sarif.invocations[0].executionSuccessful, true);
            assert.equal(sarif.results.length, broken ? 1 : 0);
          }
        }
      } finally { await receiver.stop(); }
    }
  });
});

test('CLI preserves existing report files and rejects unusable output before delivering webhooks', async () => {
  await withDirectory(async directory => {
    const receiver = await startMock({ secret });
    try {
      const configPath = join(directory, 'lab.json');
      const output = join(directory, 'existing.xml');
      await writeFile(configPath, JSON.stringify(receiver.config));
      await writeFile(output, 'prior evidence');
      for (const target of [output, configPath, join(directory, 'missing-parent', 'report.xml')]) {
        const result = await run('run', configPath, '--format', 'junit', '--output', target);
        assert.equal(result.code, 2);
        assert.equal(result.stdout, '');
        assert.match(result.stderr, /report output/i);
        const state = await fetch(receiver.config.observer).then(response => response.json());
        assert.equal(state.processedCount, 0);
      }
      assert.equal(await readFile(output, 'utf8'), 'prior evidence');
      assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), receiver.config);
    } finally { await receiver.stop(); }
  });
});

test('CLI rejects a directory-shaped output path before any receiver effect', async () => {
  await withDirectory(async directory => {
    const receiver = await startMock({ secret });
    try {
      const configPath = join(directory, 'lab.json');
      await writeFile(configPath, JSON.stringify(receiver.config));
      for (const format of ['json', 'junit', 'sarif']) {
        for (const separator of new Set([sep, '/'])) {
          const output = join(directory, `report-${format}`) + separator;
          const result = await run('run', configPath, '--format', format, '--output', output);
          const state = await fetch(receiver.config.observer).then(response => response.json());
          assert.equal(state.processedCount, 0, 'invalid report path must not deliver events');
          assert.equal(result.code, 2);
          assert.equal(result.stdout, '');
          assert.match(result.stderr, /Invalid report output/);
        }
      }
      assert.deepEqual(await readdir(directory), ['lab.json']);
    } finally { await receiver.stop(); }
  });
});

test('CLI saves execution-error JUnit and SARIF without inventing a JSON receiver verdict', async () => {
  await withDirectory(async directory => {
    const configPath = join(directory, 'invalid.json');
    await writeFile(configPath, 'SYNTHETIC_PRIVATE_INPUT');
    for (const format of ['json', 'junit', 'sarif']) {
      const output = join(directory, `error.${format}`);
      const result = await run('run', configPath, '--format', format, '--output', output);
      assert.equal(result.code, 2);
      assert.equal(result.stdout, '');
      if (format === 'json') {
        await assert.rejects(readFile(output), { code: 'ENOENT' });
        continue;
      }
      const report = await readFile(output, 'utf8');
      assert.doesNotMatch(report, /SYNTHETIC_PRIVATE_INPUT|whsec_/);
      if (format === 'junit') assert.match(report, /failures="0" errors="1"/);
      else {
        const sarif = JSON.parse(report).runs[0];
        assert.equal(sarif.invocations[0].executionSuccessful, false);
        assert.deepEqual(sarif.results, []);
      }
    }
  });
});

test('CLI rejects missing, duplicate or unsupported output options', async () => {
  for (const args of [
    ['run', 'missing.json', '--output'],
    ['run', 'missing.json', '--output', '--format', 'junit'],
    ['run', 'missing.json', '--output', 'one.xml', '--output', 'two.xml'],
    ['check-config', 'missing.json', '--output', 'one.xml'],
  ]) {
    const result = await run(...args);
    assert.equal(result.code, 2);
    assert.match(result.stderr, /Usage:/);
    assert.equal(result.stdout, '');
  }
});
