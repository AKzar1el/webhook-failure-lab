import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtemp, mkdir, readFile, readdir, unlink, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
const check = (...args) => exec(process.execPath, ['bin/wfl.mjs', 'check-bundle', ...args], {
  env: process.platform === 'win32' && process.env.SystemRoot ?
    { SystemRoot: process.env.SystemRoot } : {}, timeout: 15000,
}).then(result => ({ ...result, code: 0 }), error => {
  if ([1, 2].includes(error.code)) return error;
  throw error;
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'wfl-report-bundle-'));
  const config = join(root, 'lab.json');
  const plan = join(root, 'plan.json');
  const directory = join(root, 'CI evidence');
  const files = ['report.json', 'report.sarif', 'report.xml'];
  const absent = error => { if (error.code !== 'ENOENT') throw error; };
  t.after(async () => {
    for (const file of files) await unlink(join(directory, file)).catch(absent);
    await rmdir(directory).catch(absent);
    await unlink(config).catch(absent);
    await unlink(plan).catch(absent);
    await rmdir(root);
  });
  return { root, config, plan, directory, files };
}

for (const broken of [false, true]) {
  test(`one CLI run saves consistent ${broken ? 'failing' : 'passing'} reports`, async t => {
    const { config, plan, directory, files } = await fixture(t);
    const receiver = await startMock({ secret, unsafeAcceptDuplicateDataKey: broken });
    try {
      await writeFile(config, JSON.stringify({ ...receiver.config, rejectDuplicateJsonDataKey: true }));
      const planned = await run('check-config', config, '--plan', '--output', plan,
        '--require-scenario', 'duplicate_json_data_key_retry');
      assert.equal(planned.code, 0, planned.stderr);
      assert.equal(planned.stdout, '');
      assert.equal(planned.stderr, '');
      const result = await run('run', config, '--report-dir', directory,
        '--match-plan', plan, '--require-scenario', 'duplicate_json_data_key_retry');
      assert.equal(result.code, broken ? 1 : 0, result.stderr);
      assert.equal(result.stdout, '');
      assert.deepEqual((await readdir(directory)).sort(), files);
      const [json, sarifText, junit] = await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')));
      const report = JSON.parse(json);
      const sarif = JSON.parse(sarifText).runs[0];
      assert.equal(report.success, !broken);
      assert.equal(report.scenarios.length, 5);
      assert.deepEqual(sarif.properties.coverage, report.coverage);
      assert.equal(sarif.invocations[0].executionSuccessful, true);
      assert.equal(sarif.results.length, broken ? 1 : 0);
      assert.match(junit, new RegExp(`<testsuites tests="5" failures="${broken ? 1 : 0}" errors="0">`));
      if (broken) {
        assert.equal(sarif.results[0].ruleId, 'WFL_DUPLICATE_JSON_DATA_KEY_RETRY');
        assert.match(junit, /name="duplicate_json_data_key_retry">\s*<failure/);
      }
      const state = await fetch(receiver.config.observer).then(response => response.json());
      assert.equal(state.processedCount, 2, 'the receiver must observe one run, not one run per report');
      for (const artifact of [json, sarifText, junit]) {
        assert.ok(!artifact.includes(secret));
        assert.ok(!artifact.includes(receiver.config.endpoint));
      }
    } finally { await receiver.stop(); }
    // Archive consumers need neither a running receiver nor its signing key.
    const originals = await Promise.all(files.map(file => readFile(join(directory, file), 'utf8')));
    const report = JSON.parse(originals[0]);
    const checked = await check(directory, '--require-scenario', 'duplicate_json_data_key_retry');
    assert.equal(checked.code, broken ? 1 : 0, checked.stderr);
    assert.equal(checked.stderr, '');
    assert.deepEqual(JSON.parse(checked.stdout), { bundleConsistent: true,
      success: !broken, coverage: report.coverage });
    const matched = await check(directory, '--match-plan', plan);
    assert.equal(matched.code, broken ? 1 : 0, matched.stderr);
    assert.deepEqual(JSON.parse(matched.stdout), JSON.parse(checked.stdout));
    const originalPlan = JSON.parse(await readFile(plan, 'utf8'));
    await writeFile(plan, '\uFEFF' + JSON.stringify(originalPlan));
    assert.equal((await check(directory, '--match-plan', plan)).code, broken ? 1 : 0);
    for (const plannedScenarios of [originalPlan.plannedScenarios.slice(0, -1),
      [...originalPlan.plannedScenarios, 'concurrent_duplicate_delivery'],
      [...originalPlan.plannedScenarios].reverse()]) {
      await writeFile(plan, JSON.stringify({ ...originalPlan, plannedScenarios }));
      const mismatch = await check(directory, '--match-plan', plan);
      assert.equal(mismatch.code, 2);
      assert.equal(mismatch.stdout, '');
      assert.match(mismatch.stderr, /coverage does not match/);
    }
    if (!broken) {
      for (const invalid of ['PRIVATE_SYNTHETIC_PLAN',
        JSON.stringify({ ...originalPlan, receiverVerified: true }),
        JSON.stringify(originalPlan).replace('"configurationValid":true', '"configurationValid":false,"configurationValid":true')]) {
        await writeFile(plan, invalid);
        const malformed = await check(directory, '--match-plan', plan);
        assert.equal(malformed.code, 2);
        assert.equal(malformed.stdout, '');
        assert.match(malformed.stderr, /Invalid plan/);
        assert.doesNotMatch(malformed.stderr, /PRIVATE_SYNTHETIC_PLAN/);
      }
      await writeFile(plan, Buffer.alloc(1024 * 1024 + 1, 0x20));
      const oversized = await check(directory, '--match-plan', plan);
      assert.equal(oversized.code, 2);
      assert.match(oversized.stderr, /up to 1 MiB/);
      await unlink(plan);
      const missingPlan = await check(directory, '--match-plan', plan);
      assert.equal(missingPlan.code, 2);
      assert.match(missingPlan.stderr, /Cannot read plan file/);
      for (const flags of [['--match-plan'], ['--match-plan', plan, '--match-plan', plan]]) {
        const invalidFlag = await check(directory, ...flags);
        assert.equal(invalidFlag.code, 2);
        assert.match(invalidFlag.stderr, /Usage:/);
      }
      const invalidRun = await run('check-config', config, '--match-plan', plan);
      assert.equal(invalidRun.code, 2);
      assert.match(invalidRun.stderr, /Usage:/);
    }
    assert.deepEqual(await Promise.all(files.map(file => readFile(join(directory, file), 'utf8'))), originals);
    const missing = await check(directory, '--require-scenario', 'concurrent_duplicate_delivery');
    assert.equal(missing.code, 2);
    assert.equal(missing.stdout, '');
    assert.match(missing.stderr, /Required scenario/);
    if (!broken) {
      const sarifPath = join(directory, 'report.sarif');
      await writeFile(sarifPath, 'PRIVATE_SYNTHETIC_ARTIFACT');
      const mismatch = await check(directory);
      assert.equal(mismatch.code, 2);
      assert.equal(mismatch.stdout, '');
      assert.match(mismatch.stderr, /report\.sarif/);
      assert.doesNotMatch(mismatch.stderr, /PRIVATE_SYNTHETIC_ARTIFACT/);
      assert.equal(await readFile(sarifPath, 'utf8'), 'PRIVATE_SYNTHETIC_ARTIFACT');
      await writeFile(sarifPath, originals[1]);
      const xmlPath = join(directory, 'report.xml');
      await writeFile(xmlPath, originals[2].replace('failures="0"', 'failures="1"'));
      const xmlMismatch = await check(directory);
      assert.equal(xmlMismatch.code, 2);
      assert.match(xmlMismatch.stderr, /report\.xml/);
      await writeFile(xmlPath, originals[2]);
      const jsonPath = join(directory, 'report.json');
      await writeFile(jsonPath, JSON.stringify({ ...report, coverage: report.coverage.slice(1) }, null, 2) + '\n');
      const invalid = await check(directory);
      assert.equal(invalid.code, 2);
      assert.match(invalid.stderr, /report\.json/);
      await writeFile(jsonPath, JSON.stringify({ ...report, success: false }, null, 2) + '\n');
      assert.equal((await check(directory)).code, 2);
      await writeFile(jsonPath, Buffer.alloc(1024 * 1024 + 1, 0x20));
      const oversized = await check(directory);
      assert.equal(oversized.code, 2);
      assert.match(oversized.stderr, /up to 1 MiB/);
      await writeFile(jsonPath, Buffer.from([0xff]));
      assert.equal((await check(directory)).code, 2);
      await writeFile(jsonPath, originals[0]);
      const unknown = await check(directory, '--require-scenario', 'PRIVATE_SYNTHETIC_ID');
      assert.equal(unknown.code, 2);
      assert.doesNotMatch(unknown.stderr, /PRIVATE_SYNTHETIC_ID/);
      for (const flag of ['--plan', '--format', '--output', '--report-dir']) {
        const usage = await check(directory, flag, 'json');
        assert.equal(usage.code, 2);
        assert.match(usage.stderr, /Usage:/);
      }
    }
  });
}

test('direct plan export is offline, UTF-8, and never replaces an existing artifact', async t => {
  const { root, config, plan } = await fixture(t);
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const input = JSON.stringify({ endpoint: `${base}/webhook`, observer: `${base}/state`,
      concurrentDuplicateDeliveries: 2, metadata: { note: 'PRIVATE_PLAN_INPUT' } });
    await writeFile(config, input);
    const flags = ['--plan', '--require-scenario', 'concurrent_duplicate_delivery'];
    const stdoutPlan = await run('check-config', config, ...flags);
    assert.equal(stdoutPlan.code, 0, stdoutPlan.stderr);
    const exported = await run('check-config', config, '--output', plan, ...flags);
    assert.equal(exported.code, 0, exported.stderr);
    assert.equal(exported.stdout + exported.stderr, '');
    const contents = await readFile(plan, 'utf8');
    assert.equal(contents, stdoutPlan.stdout);
    assert.equal(contents.charCodeAt(0), 0x7b);
    assert.doesNotMatch(contents, /whsec_|127\.0\.0\.1|PRIVATE_PLAN_INPUT/);
    for (const target of [plan, config, join(root, 'missing-parent', 'plan.json')]) {
      const rejected = await run('check-config', config, '--plan', '--output', target);
      assert.equal(rejected.code, 2);
      assert.equal(rejected.stdout, '');
      assert.match(rejected.stderr, /Invalid plan output/);
    }
    assert.equal(await readFile(plan, 'utf8'), contents);
    assert.equal(await readFile(config, 'utf8'), input);
    await unlink(plan);
    const missing = await run('check-config', config, '--plan', '--output', plan,
      '--require-scenario', 'retry_after_rate_limit');
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /Required scenario/);
    assert.equal(missing.stdout, '');
    await assert.rejects(readFile(plan), { code: 'ENOENT' });
    await writeFile(config, 'PRIVATE_PLAN_INPUT');
    const invalid = await run('check-config', config, '--plan', '--output', plan);
    assert.equal(invalid.code, 2);
    assert.equal(invalid.stdout, '');
    assert.doesNotMatch(invalid.stderr, /PRIVATE_PLAN_INPUT/);
    await assert.rejects(readFile(plan), { code: 'ENOENT' });
    assert.equal(requests, 0);
  } finally { await new Promise(resolve => server.close(resolve)); }
});

test('run rejects stale or invalid scenario plans before receiver effects', async t => {
  const { config, plan, directory } = await fixture(t);
  const receiver = await startMock({ secret });
  try {
    await writeFile(config, JSON.stringify({ ...receiver.config, rejectDuplicateJsonDataKey: true }));
    const planned = await run('check-config', config, '--plan');
    assert.equal(planned.code, 0, planned.stderr);
    const original = JSON.parse(planned.stdout);
    await writeFile(config, JSON.stringify(receiver.config));
    await writeFile(plan, planned.stdout);
    const mismatch = await run('run', config, '--match-plan', plan, '--report-dir', directory);
    assert.equal(mismatch.code, 2);
    assert.equal(mismatch.stdout, '');
    assert.match(mismatch.stderr, /coverage does not match planned scenarios/);
    assert.deepEqual((await readdir(directory)).sort(), ['report.sarif', 'report.xml']);
    const checked = await check(directory);
    assert.equal(checked.code, 2);
    assert.deepEqual(JSON.parse(checked.stdout), { bundleConsistent: true,
      executionSuccessful: false, coverage: [] });
    // Missing, malformed and reordered plans are input errors, not verdicts.
    for (const [contents, diagnostic] of [
      ['PRIVATE_SYNTHETIC_PLAN', /Invalid plan/],
      [JSON.stringify({ ...original, plannedScenarios: original.plannedScenarios.slice(0, -1).reverse() }), /coverage does not match/],
      [null, /Cannot read plan file/],
    ]) {
      if (contents === null) await unlink(plan);
      else await writeFile(plan, contents);
      const rejected = await run('run', config, '--match-plan', plan);
      assert.equal(rejected.code, 2);
      assert.equal(rejected.stdout, '');
      assert.match(rejected.stderr, diagnostic);
      assert.doesNotMatch(rejected.stderr, /PRIVATE_SYNTHETIC_PLAN|whsec_/);
    }
    const state = await fetch(receiver.config.observer).then(response => response.json());
    assert.equal(state.processedCount, 0);
  } finally { await receiver.stop(); }
});

test('bundle preserves execution-error reports without inventing a JSON receiver result', async t => {
  const { config, plan, directory } = await fixture(t);
  await writeFile(config, 'PRIVATE_SYNTHETIC_INPUT');
  const result = await run('run', config, '--report-dir', directory);
  assert.equal(result.code, 2);
  assert.equal(result.stdout, '');
  assert.deepEqual((await readdir(directory)).sort(), ['report.sarif', 'report.xml']);
  const junit = await readFile(join(directory, 'report.xml'), 'utf8');
  const sarifText = await readFile(join(directory, 'report.sarif'), 'utf8');
  const sarif = JSON.parse(sarifText).runs[0];
  assert.match(junit, /failures="0" errors="1"/);
  assert.equal(sarif.invocations[0].executionSuccessful, false);
  assert.deepEqual(sarif.results, []);
  assert.doesNotMatch(junit + sarifText + result.stderr, /PRIVATE_SYNTHETIC_INPUT|whsec_/);
  const checked = await check(directory);
  assert.equal(checked.code, 2);
  assert.equal(checked.stderr, '');
  assert.deepEqual(JSON.parse(checked.stdout), { bundleConsistent: true,
    executionSuccessful: false, coverage: [] });
  await writeFile(plan, JSON.stringify({ configurationValid: true, receiverVerified: false,
    plannedScenarios: ['valid_delivery', 'duplicate_delivery', 'tampered_body', 'stale_timestamp'] }));
  const unmatched = await check(directory, '--match-plan', plan);
  assert.equal(unmatched.code, 2);
  assert.equal(unmatched.stdout, '');
  assert.match(unmatched.stderr, /no completed coverage/);
  const required = await check(directory, '--require-scenario', 'duplicate_delivery');
  assert.equal(required.code, 2);
  assert.equal(required.stdout, '');
  assert.match(required.stderr, /Required scenario/);
  const jsonPath = join(directory, 'report.json');
  await writeFile(jsonPath, '{}');
  const mixed = await check(directory);
  assert.equal(mixed.code, 2);
  assert.equal(mixed.stdout, '');
  assert.match(mixed.stderr, /report\.json/);
  await unlink(jsonPath);
  const xmlPath = join(directory, 'report.xml');
  const sarifPath = join(directory, 'report.sarif');
  for (const [path, original, name] of [[xmlPath, junit, 'report.xml'],
    [sarifPath, sarifText, 'report.sarif']]) {
    await writeFile(path, 'PRIVATE_SYNTHETIC_ARTIFACT');
    const changed = await check(directory);
    assert.equal(changed.code, 2);
    assert.equal(changed.stdout, '');
    assert.ok(changed.stderr.includes(name));
    assert.doesNotMatch(changed.stderr, /PRIVATE_SYNTHETIC_ARTIFACT/);
    await unlink(path);
    const absent = await check(directory);
    assert.equal(absent.code, 2);
    assert.equal(absent.stdout, '');
    assert.ok(absent.stderr.includes(name));
    await writeFile(path, original);
  }
  assert.equal(await readFile(xmlPath, 'utf8'), junit);
  assert.equal(await readFile(sarifPath, 'utf8'), sarifText);
  assert.deepEqual((await readdir(directory)).sort(), ['report.sarif', 'report.xml']);
});

test('bundle refuses existing or invalid destinations before receiver effects', async t => {
  const { root, config, directory } = await fixture(t);
  const receiver = await startMock({ secret });
  try {
    await writeFile(config, JSON.stringify(receiver.config));
    await mkdir(directory);
    await writeFile(join(directory, 'report.xml'), 'prior evidence');
    for (const args of [
      ['--report-dir', directory], ['--report-dir', join(root, 'missing', 'child')],
    ]) {
      const result = await run('run', config, ...args);
      assert.equal(result.code, 2);
      assert.match(result.stderr, /Invalid report directory/);
    }
    for (const args of [
      ['--report-dir', directory, '--format', 'json'],
      ['--report-dir', directory, '--output', join(root, 'unused')],
      ['--report-dir', directory, '--report-dir', directory], ['--report-dir'],
    ]) {
      const result = await run('run', config, ...args);
      assert.equal(result.code, 2);
      assert.equal(result.stdout, '');
      assert.match(result.stderr, /Usage:/);
    }
    const check = await run('check-config', config, '--report-dir', directory);
    assert.equal(check.code, 2);
    assert.match(check.stderr, /Usage:/);
    const state = await fetch(receiver.config.observer).then(response => response.json());
    assert.equal(state.processedCount, 0);
    assert.equal(await readFile(join(directory, 'report.xml'), 'utf8'), 'prior evidence');
    assert.deepEqual(await readdir(directory), ['report.xml']);
  } finally { await receiver.stop(); }
});
