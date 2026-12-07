import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { runLab } from '../src/run.mjs';
import { startMock } from '../src/mock.mjs';

const execFileAsync = promisify(execFile);

test('non-200 observer responses cancel unread bodies before aborting delivery', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const config = { endpoint: 'http://127.0.0.1:3000/webhook', observer: 'http://127.0.0.1:3000/state' };
  for (const status of [302, 503]) {
    for (const cancelFails of [false, true]) {
      let cancellations = 0;
      let deliveries = 0;
      await assert.rejects(runLab(config, { secret, request: async (_url, init) => {
        if (init.method === 'POST') {
          deliveries++;
          return new Response(null, { status: 200 });
        }
        return new Response(new ReadableStream({ cancel() {
          cancellations++;
          if (cancelFails) throw new Error('PRIVATE_CANCEL_DETAIL');
        } }), { status });
      } }), { message: `Observer returned HTTP ${status}` });
      assert.equal(cancellations, 1);
      assert.equal(deliveries, 0);
    }
  }
});

test('invalid resource-state evidence stops ordering checks without exposing its contents', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const marker = 'PRIVATE_RESOURCE_STATE';
  for (const option of ['outOfOrderStateTransitions', 'delayedCreationReplayAfterActivation']) {
    for (const resourceState of [marker, { detail: marker }, [marker], 1, false]) {
      const receiver = await startMock({ secret });
      let resourceObservations = 0;
      try {
        await assert.rejects(runLab({ ...receiver.config, [option]: true }, {
          secret, request: async (url, init) => {
            const response = await fetch(url, init);
            if (init.method !== 'GET' || !new URL(url).searchParams.has('resourceId')) return response;
            resourceObservations++;
            const state = await response.json();
            return new Response(JSON.stringify({ ...state, resourceState }), { status: 200 });
          },
        }), { message: 'Observer must return missing, created or activated resourceState' });
        assert.equal(resourceObservations, 1);
      } finally {
        await receiver.stop();
      }
    }
  }
});

test('observer counts that round to integers abort before delivery', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const config = { endpoint: 'http://127.0.0.1:3000/webhook', observer: 'http://127.0.0.1:3000/state' };
  for (const literal of ['1.00000000000000001', '0.99999999999999999', '1e-9999', '-1e-9999']) {
    let deliveries = 0;
    await assert.rejects(runLab(config, { secret, request: async (_url, init) => {
      if (init.method === 'POST') {
        deliveries++;
        return new Response(null, { status: 200 });
      }
      return new Response(`{"processedCount":${literal}}`, { status: 200 });
    } }), /Observer must return non-negative integer processedCount/, literal);
    assert.equal(deliveries, 0, literal);
  }
});

test('exact integer observer counts may use decimal or exponent notation', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  try {
    const result = await runLab(receiver.config, { secret, request: async (url, init) => {
      const response = await fetch(url, init);
      if (init.method !== 'GET') return response;
      const { processedCount } = await response.json();
      const literal = processedCount === 0 ? '0.000e-9999' : `${processedCount}00e-2`;
      return new Response(`{"processed\\u0043ount":${literal}}`, { status: 200 });
    } });
    assert.equal(result.success, true);
  } finally {
    await receiver.stop();
  }
});

test('ambiguous top-level observer JSON fields abort before delivery', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const config = { endpoint: 'http://127.0.0.1:3000/webhook', observer: 'http://127.0.0.1:3000/state' };
  for (const body of [
    '{"processedCount":1,"processedCount":0}',
    '{"processedCount":0,"processedCount":0}',
    '{"processedCount":1,"processed\\u0043ount":0}',
    '{"processedCount":0,"resourceVersion":3,"resourceVersion":1}',
  ]) {
    let deliveries = 0;
    await assert.rejects(runLab(config, { secret, request: async (_url, init) => {
      if (init.method === 'POST') {
        deliveries++;
        return new Response(null, { status: 200 });
      }
      return new Response(body, { status: 200 });
    } }), { name: 'SyntaxError', message: 'Observer JSON must have unique top-level fields' });
    assert.equal(deliveries, 0);
  }
});

test('ambiguous observer evidence after a delivery stops verification', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const config = { endpoint: 'http://127.0.0.1:3000/webhook', observer: 'http://127.0.0.1:3000/state' };
  let deliveries = 0;
  await assert.rejects(runLab(config, { secret, request: async (_url, init) => {
    if (init.method === 'POST') {
      deliveries++;
      return new Response(null, { status: 200 });
    }
    return new Response(deliveries === 0 ? '{"processedCount":0}' :
      '{"processedCount":0,"processedCount":1}', { status: 200 });
  } }), { name: 'SyntaxError', message: 'Observer JSON must have unique top-level fields' });
  assert.equal(deliveries, 1);
});

test('invalid UTF-8 in otherwise parseable observer JSON aborts before delivery', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  let deliveries = 0;
  const body = Buffer.concat([Buffer.from('{"processedCount":0,"note":"'),
    Buffer.from([0xc3, 0x28]), Buffer.from('"}')]);
  const server = createServer((request, response) => {
    if (request.method === 'POST') {
      deliveries++;
      request.resume();
      response.writeHead(200).end();
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' }).end(body);
  });
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    await assert.rejects(runLab({ endpoint: `${base}/webhook`, observer: `${base}/state` }, { secret }),
      { name: 'SyntaxError', message: 'Observer must return valid UTF-8 JSON' });
    assert.equal(deliveries, 0);
  } finally {
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('valid multibyte observer JSON remains usable', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  try {
    const result = await runLab(receiver.config, { secret, request: async (url, init) => {
      const response = await fetch(url, init);
      if (init.method !== 'GET') return response;
      const state = await response.json();
      const bytes = Buffer.from(JSON.stringify({ ...state, note: '\u20ac { "processedCount": 42 }',
        metadata: [{ processedCount: 7 }, { processedCount: 8 }] }));
      const split = bytes.indexOf(0xe2) + 1;
      return new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes.subarray(0, split));
        controller.enqueue(bytes.subarray(split));
        controller.close();
      } }), { status: response.status });
    } });
    assert.equal(result.success, true);
  } finally {
    await receiver.stop();
  }
});

test('oversized observer responses fail before any delivery, including chunked and gzip responses', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const payload = Buffer.alloc(65537, ' ');
  payload.write('{"processedCount":0}');
  for (const framing of ['fixed', 'chunked', 'gzip']) {
    let deliveries = 0;
    const server = createServer((request, response) => {
      if (request.method === 'POST') {
        deliveries++;
        request.resume();
        response.writeHead(200).end();
        return;
      }
      const body = framing === 'gzip' ? gzipSync(payload) : payload;
      response.writeHead(200, {
        'content-type': 'application/json',
        ...(framing === 'gzip' ? { 'content-encoding': 'gzip' } : {}),
        ...(framing !== 'chunked' ? { 'content-length': body.length } : {}),
      });
      if (framing === 'chunked') response.write(body.subarray(0, 32768));
      response.end(framing === 'chunked' ? body.subarray(32768) : body);
    });
    try {
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      const base = `http://127.0.0.1:${server.address().port}`;
      await assert.rejects(runLab({ endpoint: `${base}/webhook`, observer: `${base}/state` }, { secret }),
        { name: 'RangeError', message: 'Observer response exceeds 65536 bytes' }, framing);
      assert.equal(deliveries, 0, framing);
    } finally {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  }
});

test('observer JSON at the exact byte limit remains usable', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  try {
    const result = await runLab(receiver.config, { secret, request: async (url, init) => {
      const response = await fetch(url, init);
      if (init.method !== 'GET') return response;
      const payload = Buffer.alloc(65536, ' ');
      payload.write(await response.text());
      return new Response(payload, { status: response.status });
    } });
    assert.equal(result.success, true);
  } finally {
    await receiver.stop();
  }
});

test('malformed observer JSON fails closed without echoing response fragments', async () => {
  const marker = 'PRIVATE_42';
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  let observerRequests = 0;
  let webhookRequests = 0;
  const server = createServer((request, response) => {
    if (request.method === 'GET') observerRequests++;
    if (request.method === 'POST') webhookRequests++;
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(marker);
  });
  const directory = await mkdtemp(join(tmpdir(), 'wfl-observer-json-'));
  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = `http://127.0.0.1:${server.address().port}`;
    const configPath = join(directory, 'config.json');
    await writeFile(configPath, JSON.stringify({
      endpoint: `${base}/webhook`, observer: `${base}/state`,
    }));
    for (const format of ['json', 'junit', 'sarif']) {
      await assert.rejects(execFileAsync(process.execPath,
        ['bin/wfl.mjs', 'run', configPath, '--format', format],
        { env: { ...process.env, WFL_SECRET: secret } }), (error) => {
        assert.equal(error.code, 2);
        assert.ok(!error.stdout.includes(marker), format);
        assert.ok(!error.stderr.includes(marker), format);
        if (format === 'json') {
          assert.equal(error.stdout, '');
          assert.match(error.stderr, /Observer must return valid JSON/);
        } else if (format === 'junit') {
          assert.match(error.stdout, /<error type="execution">/);
        } else {
          assert.equal(JSON.parse(error.stdout).runs[0].invocations[0].executionSuccessful, false);
        }
        return true;
      });
    }
    assert.equal(observerRequests, 3);
    assert.equal(webhookRequests, 0);
  } finally {
    await new Promise((resolve, reject) => server.close((error) =>
      error ? reject(error) : resolve()));
    await rm(directory, { recursive: true });
  }
});
