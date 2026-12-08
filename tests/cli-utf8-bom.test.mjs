import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { startMock } from '../src/mock.mjs';

const execFileAsync = promisify(execFile);

test('CLI accepts UTF-8 BOM-prefixed local JSON configuration', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  const directory = await mkdtemp(join(tmpdir(), 'wfl-bom-'));
  try {
    const configPath = join(directory, 'config.json');
    await writeFile(configPath, '\uFEFF' + JSON.stringify(receiver.config), 'utf8');
    const { stdout } = await execFileAsync(process.execPath,
      ['bin/wfl.mjs', 'run', configPath],
      { env: { ...process.env, WFL_SECRET: secret } });
    const report = JSON.parse(stdout);
    assert.equal(report.success, true);
    assert.equal(report.scenarios.length, 4);
  } finally {
    await receiver.stop();
    await rm(directory, { recursive: true });
  }
});

test('CLI rejects malformed UTF-8 configuration before sending webhooks', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  const directory = await mkdtemp(join(tmpdir(), 'wfl-invalid-utf8-'));
  try {
    const configPath = join(directory, 'config.json');
    const config = { ...receiver.config, endpoint: `${receiver.config.endpoint}?fixture=INVALID_BYTE` };
    const [prefix, suffix] = JSON.stringify(config).split('INVALID_BYTE');
    await writeFile(configPath, Buffer.concat([Buffer.from(prefix), Buffer.from([0xff]), Buffer.from(suffix)]));
    for (const format of ['json', 'junit', 'sarif']) {
      const outcome = await execFileAsync(process.execPath,
        ['bin/wfl.mjs', 'run', configPath, '--format', format],
        { env: { ...process.env, WFL_SECRET: secret } })
        .then(() => 0, (error) => error.code);
      const state = await fetch(receiver.config.observer).then((response) => response.json());
      assert.deepEqual({ exitCode: outcome, processedCount: state.processedCount },
        { exitCode: 2, processedCount: 0 }, format);
    }
  } finally {
    await receiver.stop();
    await rm(directory, { recursive: true });
  }
});

test('CLI reports malformed JSON without echoing raw configuration fragments', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'wfl-invalid-json-'));
  try {
    const configPath = join(directory, 'config.json');
    const marker = 'PRIVATE_42';
    await writeFile(configPath, marker, 'utf8');
    for (const format of ['json', 'junit', 'sarif']) {
      await assert.rejects(execFileAsync(process.execPath,
        ['bin/wfl.mjs', 'run', configPath, '--format', format]), (error) => {
        assert.equal(error.code, 2);
        assert.ok(!error.stdout.includes(marker), format);
        assert.ok(!error.stderr.includes(marker), format);
        assert.match(error.stderr, /Unable to verify/);
        if (format === 'json') {
          assert.equal(error.stdout, '');
          assert.match(error.stderr, /Configuration is not valid JSON/);
        }
        return true;
      });
    }
  } finally {
    await rm(directory, { recursive: true });
  }
});

test('CLI rejects duplicate decoded configuration keys before any loopback traffic', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  const directory = await mkdtemp(join(tmpdir(), 'wfl-duplicate-config-'));
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const marker = 'PRIVATE_CONFIG_VALUE';
    const configPath = join(directory, 'config.json');
    const config = JSON.stringify({ endpoint: `${base}/webhook`, observer: `${base}/state`,
      rejectWrongHttpMethodRetry: false });
    for (const duplicate of [`"endpoint":"${marker}"`, `"endp\\u006fint":"${marker}"`,
      '"rejectWrongHttpMethodRetry":true']) {
      await writeFile(configPath, `{${duplicate},${config.slice(1)}`, 'utf8');
      for (const format of ['json', 'junit', 'sarif']) {
        await assert.rejects(execFileAsync(process.execPath,
          ['bin/wfl.mjs', 'run', configPath, '--format', format],
          { env: { ...process.env, WFL_SECRET: secret } }), (error) => {
          assert.equal(error.code, 2);
          assert.ok(!error.stdout.includes(marker));
          assert.ok(!error.stderr.includes(marker));
          if (format === 'json') {
            assert.match(error.stderr, /Configuration must have unique top-level fields/);
          } else if (format === 'junit') {
            assert.match(error.stdout, /errors="1"/);
          } else {
            assert.equal(JSON.parse(error.stdout).runs[0].invocations[0].executionSuccessful, false);
          }
          return true;
        });
        assert.equal(requests, 0, `${duplicate}: ${format}`);
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true });
  }
});

test('CLI does not mistake nested metadata or quoted strings for top-level configuration keys', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  const directory = await mkdtemp(join(tmpdir(), 'wfl-nested-config-'));
  try {
    const configPath = join(directory, 'config.json');
    const config = { ...receiver.config, metadata: { endpoint: 'metadata only',
      nested: [{ observer: 'metadata only' }], note: '"endpoint": { [ ] }' } };
    await writeFile(configPath, JSON.stringify(config), 'utf8');
    const { stdout } = await execFileAsync(process.execPath,
      ['bin/wfl.mjs', 'run', configPath], { env: { ...process.env, WFL_SECRET: secret } });
    assert.equal(JSON.parse(stdout).success, true);
  } finally {
    await receiver.stop();
    await rm(directory, { recursive: true });
  }
});

test('CLI rejects escaped unpaired surrogates in URLs before any loopback traffic', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  let requests = 0;
  const server = createServer((_request, response) => {
    requests++;
    response.writeHead(503).end();
  });
  const directory = await mkdtemp(join(tmpdir(), 'wfl-illformed-url-'));
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const configPath = join(directory, 'config.json');
    const config = { endpoint: `${base}/webhook`, observer: `${base}/state` };
    for (const [field, value] of [
      ['endpoint', `${base}/web\ud800hook`],
      ['observer', `${base}/state?q=\udc00`],
    ]) {
      await writeFile(configPath, JSON.stringify({ ...config, [field]: value }), 'utf8');
      for (const format of ['json', 'junit', 'sarif']) {
        await assert.rejects(execFileAsync(process.execPath,
          ['bin/wfl.mjs', 'run', configPath, '--format', format],
          { env: { ...process.env, WFL_SECRET: secret } }), (error) => {
          assert.equal(error.code, 2);
          if (format === 'json') {
            assert.match(error.stderr, /well-formed Unicode/);
          } else if (format === 'junit') {
            assert.match(error.stdout, /errors="1"/);
          } else {
            assert.equal(JSON.parse(error.stdout).runs[0].invocations[0].executionSuccessful, false);
          }
          return true;
        });
        assert.equal(requests, 0, `${field}: ${format}`);
      }
    }
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await rm(directory, { recursive: true });
  }
});
