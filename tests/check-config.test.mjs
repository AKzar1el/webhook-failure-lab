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
const invoke = (command, path, env = {}) => exec(process.execPath,
  ['bin/wfl.mjs', command, path], { env: { ...environment, ...env } });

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
          return true;
        });
      }
      assert.equal(requests, 0, label);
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
