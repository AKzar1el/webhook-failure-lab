import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

const exec = promisify(execFile);
const secret = 'whsec_' + Buffer.alloc(32, 1).toString('base64');
const previous = 'whsec_' + Buffer.alloc(32, 2).toString('base64');
const retired = 'whsec_' + Buffer.alloc(32, 3).toString('base64');
const environment = { ...process.env, WFL_SECRET: secret,
  WFL_PREVIOUS_SECRET: '', WFL_RETIRED_SECRET: '', WFL_TENANT_B_SECRET: '' };
const invoke = (command, path, env = {}, extra = []) => exec(process.execPath,
  ['bin/wfl.mjs', command, path, ...extra], { env: { ...environment, ...env } });

const invokeStdin = (command, input, extra = []) => {
  const pending = exec(process.execPath, ['bin/wfl.mjs', command, '-', ...extra],
    { env: environment, timeout: 10000 });
  pending.child.stdin.on('error', error => {
    if (error.code !== 'EPIPE' && error.code !== 'ERR_STREAM_DESTROYED') throw error;
  });
  pending.child.stdin.end(input);
  return pending;
};

test('piped configuration uses the same offline plan and validation without receiver traffic', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const config = { endpoint: base + '/webhook', observer: base + '/state',
      concurrentDuplicateDeliveries: 2 };
    const input = '\uFEFF' + JSON.stringify(config);
    const { stdout, stderr } = await invokeStdin('check-config', input,
      ['--plan', '--require-scenario', 'concurrent_duplicate_delivery']);
    assert.deepEqual(JSON.parse(stdout), { configurationValid: true, receiverVerified: false,
      plannedScenarios: ['valid_delivery', 'duplicate_delivery', 'tampered_body',
        'stale_timestamp', 'concurrent_duplicate_delivery'] });
    assert.equal(stderr, '');
    assert.equal(requests, 0);

    const marker = 'PRIVATE_STDIN_MARKER';
    for (const [raw, expected] of [
      ['', /not valid JSON/],
      [marker, /not valid JSON/],
      [Buffer.from([0xff]), /UTF-8/i],
      ['{"endpoint":"' + marker + '",' + JSON.stringify(config).slice(1), /unique top-level fields/],
      [JSON.stringify({ ...config, endpoint: 'https://example.invalid/' + marker }), /loopback URL/],
      [JSON.stringify({ ...config, [marker]: secret }), /Unknown configuration field/],
      [' '.repeat(1024 * 1024 + 1), /stdin.*1 MiB/i],
    ]) {
      for (const command of ['check-config', 'run']) {
        await assert.rejects(invokeStdin(command, raw), error => {
          assert.equal(error.code, 2);
          assert.equal(error.stdout, '');
          assert.match(error.stderr, expected);
          assert.ok(!error.stderr.includes(marker));
          assert.ok(!error.stderr.includes(secret));
          return true;
        });
      }
    }
    for (const format of ['junit', 'sarif']) {
      await assert.rejects(invokeStdin('run', input,
        ['--format', format, '--require-scenario', 'retry_after_rate_limit']), error => {
        assert.equal(error.code, 2);
        assert.match(error.stderr, /Required scenario is not enabled/);
        if (format === 'junit') {
          assert.match(error.stdout, /<testsuites tests="1" failures="0" errors="1">/);
        } else {
          const run = JSON.parse(error.stdout).runs[0];
          assert.equal(run.invocations[0].executionSuccessful, false);
          assert.deepEqual(run.results, []);
        }
        assert.ok(!error.stdout.includes(base));
        assert.ok(!error.stdout.includes(secret));
        return true;
      });
    }
    assert.equal(requests, 0);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('check-config validates inputs without contacting an active receiver', async () => {
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  const dir = await mkdtemp(join(tmpdir(), 'wfl-check-config-'));
  try {
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const config = { endpoint: base + '/webhook', observer: base + '/state' };
    const path = join(dir, 'lab.json');
    await writeFile(path, '\uFEFF' + JSON.stringify(config));
    const { stdout, stderr } = await invoke('check-config', path);
    assert.deepEqual(JSON.parse(stdout), { configurationValid: true, receiverVerified: false });
    assert.equal(stderr, '');
    assert.equal(requests, 0);

    await writeFile(path, JSON.stringify({ ...config, metadata: {
      endpoint: 'ignored annotation', rejectMalformedSignedPaylod: true,
    } }));
    const annotated = await invoke('check-config', path);
    assert.deepEqual(JSON.parse(annotated.stdout), { configurationValid: true, receiverVerified: false });
    assert.equal(requests, 0);

    // Check the exact same option and signing-key validation as a real CLI run.
    await writeFile(path, JSON.stringify({ ...config, secretRotation: true }));
    const keys = { WFL_PREVIOUS_SECRET: previous, WFL_RETIRED_SECRET: retired };
    const rotated = await invoke('check-config', path, keys);
    assert.deepEqual(JSON.parse(rotated.stdout), { configurationValid: true, receiverVerified: false });
    assert.ok(!rotated.stdout.includes(secret));
    assert.ok(!rotated.stdout.includes(previous));
    assert.ok(!rotated.stdout.includes(retired));
    assert.ok(!rotated.stdout.includes(base));
    assert.equal(requests, 0);

    const marker = 'PRIVATE_FIXTURE_MARKER';
    for (const [label, raw, env, expected] of [
      ['invalid HTTP status', JSON.stringify({ ...config, successStatus: 500 }), {}, /Invalid expected HTTP statuses/],
      ['unsupported target', JSON.stringify({ ...config, endpoint: 'https://example.invalid/' + marker }), {}, /loopback URL/],
      ['duplicate key', '{"endp\\u006fint":"' + marker + '",' + JSON.stringify(config).slice(1), {}, /unique top-level fields/],
      ['misspelled opt-in', JSON.stringify({ ...config, rejectMalformedSignedPaylod: true }), {}, /Unknown configuration field/],
      ['unknown private key and value', JSON.stringify({ ...config, [marker]: secret }), {}, /Unknown configuration field/],
      ['inherited option name', JSON.stringify({ ...config, constructor: true }), {}, /Unknown configuration field/],
      ['prototype key', JSON.stringify({ ...config, ['__proto__']: true }), {}, /Unknown configuration field/],
      ['malformed JSON', marker, {}, /not valid JSON/],
      ['missing secret', JSON.stringify(config), { WFL_SECRET: '' }, /Secret must use/],
      ['missing rotation keys', JSON.stringify({ ...config, secretRotation: true }), {}, /Secret must use/],
      ['controller-only option', JSON.stringify({ ...config, restartAfterCommit: true }), {}, /restartReceiver must be/],
      ['invalid UTF-8', Buffer.from([0xff]), {}, /UTF-8/i],
    ]) {
      await writeFile(path, raw);
      for (const command of ['check-config', 'run']) {
        await assert.rejects(invoke(command, path, env), error => {
          assert.equal(error.code, 2, label);
          assert.equal(error.stdout, '', label);
          assert.match(error.stderr, expected, label);
          assert.ok(!error.stderr.includes(marker), label);
          assert.ok(!error.stderr.includes(secret), label);
          return true;
        });
      }
      assert.equal(requests, 0, label);
    }

    await writeFile(path, JSON.stringify({ ...config, rejectMalformedSignedPaylod: true }));
    for (const format of ['sarif', 'junit']) {
      await assert.rejects(invoke('run', path, {}, ['--format', format]), error => {
        assert.equal(error.code, 2);
        assert.ok(!error.stdout.includes(base));
        assert.ok(!error.stdout.includes(secret));
        if (format === 'sarif') {
          const run = JSON.parse(error.stdout).runs[0];
          assert.equal(run.invocations[0].executionSuccessful, false);
          assert.deepEqual(run.results, []);
        } else {
          assert.match(error.stdout, /<testsuites tests="1" failures="0" errors="1">/);
        }
        return true;
      });
      assert.equal(requests, 0, format);
    }

    await assert.rejects(invoke('check-config', join(dir, marker)), error => {
      assert.equal(error.code, 2);
      assert.equal(error.stdout, '');
      assert.match(error.stderr, /Cannot read local configuration file/);
      assert.ok(!error.stderr.includes(marker));
      return true;
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dir, { recursive: true });
  }
});
