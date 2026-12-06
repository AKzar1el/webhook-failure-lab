import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { runLab } from '../src/run.mjs';
import { startMock } from '../src/mock.mjs';

const execFileAsync = promisify(execFile);
const secret = `whsec_${randomBytes(32).toString('base64')}`;

async function withReceiver(options, fn) {
  const server = await startMock({ secret, ...options });
  try { return await fn(server.config); }
  finally { await server.stop(); }
}

test('identical repeated physical webhook-id fields reject without reserving the ID', async () => {
  await withReceiver({}, async (config) => {
    const result = await runLab({ ...config, rejectIdenticalWireEventIdRetry: true }, { secret });
    assert.equal(result.success, true);
    const report = result.scenarios.at(-1);
    assert.equal(report.scenario, 'identical_duplicate_wire_event_id_retry');
    assert.deepEqual(report.httpStatuses, [400, 200, 200]);
    assert.deepEqual(report.observedCounts, [1, 2, 2]);
  });
});

test('catches receiver accepting repeated equal ID fields as unambiguous', async () => {
  await withReceiver({ unsafeAcceptIdenticalDuplicateWireEventId: true }, async (config) => {
    const result = await runLab({ ...config, rejectIdenticalWireEventIdRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [200, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [2, 2, 2]);
  });
});

test('catches receiver reserving the ID despite rejecting identical duplicate fields', async () => {
  await withReceiver({ unsafeCacheDuplicateWireEventId: true }, async (config) => {
    const result = await runLab({ ...config, rejectIdenticalWireEventIdRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [400, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [1, 1, 1]);
  });
});

test('catches receiver committing an effect before rejecting equal duplicate fields', async () => {
  await withReceiver({ unsafeCommitDuplicateWireEventIdBeforeReject: true }, async (config) => {
    const result = await runLab({ ...config, rejectIdenticalWireEventIdRetry: true }, { secret });
    assert.equal(result.success, false);
    assert.deepEqual(result.scenarios.at(-1).httpStatuses, [400, 200, 200]);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [2, 2, 2]);
  });
});

test('identical duplicate wire ID option rejects non-boolean values before sending', async () => {
  await withReceiver({}, async (config) => {
    for (const rejectIdenticalWireEventIdRetry of [0, 1, 'true', null, {}, []]) {
      let requested = false;
      await assert.rejects(() => runLab({ ...config, rejectIdenticalWireEventIdRetry }, {
        secret, request: () => { requested = true; throw new Error('Unexpected request'); },
      }), /rejectIdenticalWireEventIdRetry/);
      assert.equal(requested, false);
    }
  });
});

test('equal and unequal duplicate wire ID probes compose without overlapping dedupe state', async () => {
  await withReceiver({}, async (config) => {
    const result = await runLab({ ...config, rejectDuplicateWireEventIdRetry: true,
      rejectIdenticalWireEventIdRetry: true }, { secret });
    assert.equal(result.success, true);
    assert.deepEqual(result.scenarios.slice(-2).map(({ scenario }) => scenario),
      ['duplicate_wire_event_id_retry', 'identical_duplicate_wire_event_id_retry']);
    assert.deepEqual(result.scenarios.at(-1).observedCounts, [2, 3, 3]);
  });
});

test('CLI fails a broken equal-duplicate receiver without printing synthetic secrets', async () => {
  await withReceiver({ unsafeAcceptIdenticalDuplicateWireEventId: true }, async (config) => {
    const directory = await mkdtemp(join(tmpdir(), 'wfl-equal-duplicate-wire-id-'));
    try {
      const file = join(directory, 'local.json');
      await writeFile(file, JSON.stringify({ ...config, rejectIdenticalWireEventIdRetry: true }));
      await assert.rejects(execFileAsync(process.execPath, ['bin/wfl.mjs', 'run', file],
        { env: { ...process.env, WFL_SECRET: secret } }), (error) => {
        assert.equal(error.code, 1);
        const report = JSON.parse(error.stdout).scenarios.at(-1);
        assert.equal(report.scenario, 'identical_duplicate_wire_event_id_retry');
        assert.equal(report.passed, false);
        assert.ok(!error.stdout.includes(secret));
        assert.ok(!error.stderr.includes(secret));
        assert.ok(!error.stdout.includes('webhook-signature'));
        return true;
      });
    } finally {
      await rm(directory, { recursive: true });
    }
  });
});
