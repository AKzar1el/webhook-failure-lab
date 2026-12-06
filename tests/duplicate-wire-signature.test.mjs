import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { request } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runLab } from '../src/run.mjs';
import { startMock } from '../src/mock.mjs';
import { sign } from '../src/standard.mjs';

const execFileAsync = promisify(execFile);
const secret = `whsec_${randomBytes(32).toString('base64')}`;

async function withReceiver(options, fn) {
  const server = await startMock({ secret, ...options });
  try { return await fn(server.config); }
  finally { await server.stop(); }
}

test('two physical webhook-signature fields in either order reject before dedupe, then corrected retry succeeds', async () => {
  await withReceiver({}, async (config) => {
    const result = await runLab({ ...config, rejectDuplicateWireSignatureRetry: true }, { secret });
    assert.equal(result.success, true);
    const report = result.scenarios.at(-1);
    assert.equal(report.scenario, 'duplicate_wire_signature_retry');
    assert.deepEqual(report.httpStatuses, [400, 400, 200, 200]);
    assert.deepEqual(report.observedCounts, [1, 1, 2, 2]);
  });
});

test('ordinary event IDs reject physical duplicate signatures before any side effect', async () => {
  await withReceiver({}, async ({ endpoint, observer }) => {
    const id = 'evt_ordinary_duplicate_signature';
    const timestamp = Math.floor(Date.now() / 1000);
    const body = '{"data":{"id":"resource"}}';
    const valid = sign({ secret, id, timestamp, body });
    const invalid = 'v1,' + Buffer.alloc(32).toString('base64');
    const send = (signatures) => new Promise((resolve, reject) => {
      const req = request(endpoint, { method: 'POST', headers: [
        'Host', new URL(endpoint).host,
        'Content-Type', 'application/json', 'Content-Length', String(Buffer.byteLength(body)),
        'Connection', 'close', 'Webhook-Id', id, 'Webhook-Timestamp', String(timestamp),
        ...signatures.flatMap((signature) => ['Webhook-Signature', signature]),
      ] }, (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
        res.once('error', reject);
      });
      req.once('error', reject);
      req.setTimeout(2000, () => req.destroy(new Error('request timeout')));
      req.end(body);
    });
    const count = async () => (await fetch(observer, { signal: AbortSignal.timeout(2000) })
      .then((response) => response.json())).processedCount;
    for (const signatures of [[invalid, valid], [valid, invalid], [valid, valid]]) {
      assert.equal(await send(signatures), 400);
      assert.equal(await count(), 0);
    }
    // Rotation tokens in one physical field remain legal.
    assert.equal(await send([`${invalid} ${valid}`]), 200);
    assert.equal(await count(), 1);
    assert.equal(await send([valid, valid]), 400);
    assert.equal(await count(), 1);
    assert.equal(await send([valid]), 200);
    assert.equal(await count(), 1);
  });
});

test('detects first-wins authentication of two physical signature fields', async () => {
  await withReceiver({ unsafeAcceptDuplicateWireSignature: true }, async (config) => {
    const result = await runLab({ ...config, rejectDuplicateWireSignatureRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [200, 401, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [2, 2, 2, 2]);
  });
});

test('detects last-wins authentication of two physical signature fields', async () => {
  await withReceiver({ unsafeAcceptLastDuplicateWireSignature: true }, async (config) => {
    const result = await runLab({ ...config, rejectDuplicateWireSignatureRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [401, 200, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [1, 2, 2, 2]);
  });
});

test('detects a receiver that caches the rejected ID for duplicate signature fields', async () => {
  await withReceiver({ unsafeCacheDuplicateWireSignature: true }, async (config) => {
    const result = await runLab({ ...config, rejectDuplicateWireSignatureRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [400, 400, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [1, 1, 1, 1]);
  });
});

test('detects commit-before-reject for duplicated signature fields', async () => {
  await withReceiver({ unsafeCommitDuplicateWireSignatureBeforeReject: true }, async (config) => {
    const result = await runLab({ ...config, rejectDuplicateWireSignatureRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [400, 400, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [2, 3, 3, 3]);
  });
});

test('duplicate physical signature option rejects nonboolean values before any HTTP request', async () => {
  await withReceiver({}, async (config) => {
    for (const rejectDuplicateWireSignatureRetry of [0, 1, 'true', null, {}, []]) {
      let requested = false;
      await assert.rejects(() => runLab({ ...config, rejectDuplicateWireSignatureRetry }, {
        secret, request: () => { requested = true; throw new Error('Unexpected request'); },
      }), /rejectDuplicateWireSignatureRetry/);
      assert.equal(requested, false);
    }
  });
});

test('physical duplicate signature rejection composes with valid space-separated signature tokens', async () => {
  await withReceiver({}, async (config) => {
    const result = await runLab({ ...config, multiSignatureHeader: true,
      rejectDuplicateWireSignatureRetry: true }, { secret });
    assert.equal(result.success, true);
    assert.deepEqual(result.scenarios.slice(-2).map(({ scenario }) => scenario),
      ['duplicate_wire_signature_retry', 'multi_signature_header']);
    assert.deepEqual(result.scenarios.at(-2).observedCounts, [1, 1, 2, 2]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [3, 3, 3]);
  });
});

test('CLI reports physical duplicate signature rejection without disclosing secret or signature', async () => {
  await withReceiver({}, async (config) => {
    const directory = await mkdtemp(join(tmpdir(), 'wfl-duplicate-wire-signature-'));
    try {
      const file = join(directory, 'local.json');
      await writeFile(file, JSON.stringify({ ...config, rejectDuplicateWireSignatureRetry: true }));
      const { stdout, stderr } = await execFileAsync(process.execPath,
        ['bin/wfl.mjs', 'run', file], { env: { ...process.env, WFL_SECRET: secret } });
      const result = JSON.parse(stdout);
      assert.equal(result.success, true);
      assert.equal(result.scenarios.at(-1).scenario, 'duplicate_wire_signature_retry');
      assert.ok(!stdout.includes(secret));
      assert.ok(!stderr.includes(secret));
      assert.ok(!stdout.includes('webhook-signature'));
      assert.ok(!stdout.includes('v1,'));
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
