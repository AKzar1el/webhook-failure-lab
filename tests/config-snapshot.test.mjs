import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runLab } from '../src/run.mjs';
import { startMock } from '../src/mock.mjs';

test('explicit null HTTP status and timeout options reject before any requests', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const config = { endpoint: 'http://127.0.0.1:3000/webhook',
    observer: 'http://127.0.0.1:3000/state' };
  for (const [field, message] of [
    ['successStatus', /Invalid expected HTTP statuses/],
    ['rejectionStatuses', /Invalid expected HTTP statuses/],
    ['timeoutMs', /timeoutMs must be between/],
  ]) {
    let requests = 0;
    await assert.rejects(runLab({ ...config, [field]: null }, { secret,
      request: async () => { requests++; throw new Error('unexpected request'); },
    }), message, field);
    assert.equal(requests, 0, field);
  }
});

test('oversized rejection status policies reject before inspecting entries or sending requests', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const rejectionStatuses = Array(101).fill(400);
  let entryReads = 0;
  let requests = 0;
  Object.defineProperty(rejectionStatuses, 0, { get: () => { entryReads++; return 400; } });
  await assert.rejects(runLab({ endpoint: 'http://127.0.0.1:3000/webhook',
    observer: 'http://127.0.0.1:3000/state', rejectionStatuses }, {
    secret, request: async () => { requests++; throw new Error('unexpected request'); },
  }), /Invalid expected HTTP statuses/);
  assert.equal(entryReads, 0);
  assert.equal(requests, 0);
});

test('all 100 HTTP 4xx rejection status codes remain valid', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  try {
    const rejectionStatuses = Array.from({ length: 100 }, (_, index) => 400 + index);
    const result = await runLab({ ...receiver.config, rejectionStatuses }, { secret });
    assert.equal(result.success, true);
    assert.equal(result.scenarios.length, 4);
  } finally {
    await receiver.stop();
  }
});

test('opt-in probes use the validated config snapshot throughout an async run', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const baseline = ['valid_delivery', 'duplicate_delivery', 'tampered_body', 'stale_timestamp'];
  const optional = ['malformed_signed_payload_retry', 'versioned_out_of_order_update'];

  for (const initiallyEnabled of [false, true]) {
    const receiver = await startMock({ secret });
    try {
      const config = { ...receiver.config,
        rejectMalformedSignedPayload: initiallyEnabled,
        versionedOutOfOrderUpdates: initiallyEnabled };
      let changed = false;
      const result = await runLab(config, { secret, request: (url, init) => {
        if (!changed) {
          changed = true;
          // A caller can reuse or update config while the first observer awaits.
          config.rejectMalformedSignedPayload = !initiallyEnabled;
          config.versionedOutOfOrderUpdates = !initiallyEnabled;
        }
        return fetch(url, init);
      } });

      assert.equal(changed, true);
      assert.equal(result.success, true);
      assert.deepEqual(result.scenarios.map(({ scenario }) => scenario),
        initiallyEnabled ? [...baseline, ...optional] : baseline);
    } finally {
      await receiver.stop();
    }
  }
});

test('rejection status policy cannot be widened after validation', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret, unsafeAcknowledgeTamperedDuplicate: true });
  try {
    const rejectionStatuses = [400, 401, 403];
    let changed = false;
    const result = await runLab({ ...receiver.config, rejectionStatuses,
      rejectTamperedDuplicateSignature: true }, { secret, request: (url, init) => {
      if (!changed) {
        changed = true;
        rejectionStatuses.push(200);
      }
      return fetch(url, init);
    } });

    assert.equal(changed, true);
    assert.equal(result.success, false);
    assert.ok(result.scenarios.slice(0, 4).every((report) => report.passed));
    const replay = result.scenarios.at(-1);
    assert.equal(replay.scenario, 'tampered_duplicate_signature');
    assert.deepEqual(replay.httpStatuses, [200, 200]);
    assert.deepEqual(replay.observedCounts, [2, 2]);
    assert.equal(replay.passed, false);
  } finally {
    await receiver.stop();
  }
});

test('rejection status snapshots ignore custom iteration and read each entry only once', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret, unsafeAcknowledgeTamperedDuplicate: true });
  try {
    const customIterator = [400, 401, 403];
    customIterator[Symbol.iterator] = function* () { yield 400; yield 401; yield 403; yield 200; };
    const changingEntry = [400, 401, 403];
    let reads = 0;
    Object.defineProperty(changingEntry, 0, { get: () => reads++ === 0 ? 400 : 200 });
    for (const rejectionStatuses of [customIterator, changingEntry]) {
      const result = await runLab({ ...receiver.config, rejectionStatuses,
        rejectTamperedDuplicateSignature: true }, { secret });
      assert.equal(result.success, false);
      assert.ok(result.scenarios.slice(0, 4).every((report) => report.passed));
      const replay = result.scenarios.at(-1);
      assert.equal(replay.scenario, 'tampered_duplicate_signature');
      assert.deepEqual(replay.httpStatuses, [200, 200]);
      assert.equal(replay.passed, false);
    }
    assert.equal(reads, 1);
  } finally {
    await receiver.stop();
  }
});

test('rejection status validation does not trust caller-controlled array methods', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const invalid = [200];
  invalid.findIndex = () => -1;
  for (const rejectionStatuses of [invalid, [400, , 403]]) {
    let requests = 0;
    await assert.rejects(runLab({ endpoint: 'http://127.0.0.1:3000/webhook',
      observer: 'http://127.0.0.1:3000/state', rejectionStatuses }, {
      secret, request: async () => { requests++; throw new Error('unexpected request'); },
    }), /Invalid expected HTTP statuses/);
    assert.equal(requests, 0);
  }
});

test('async acknowledgement wait validation reads the configured value once', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  try {
    let reads = 0;
    const config = { ...receiver.config, asyncAckDelivery: true,
      get asyncAckWaitMs() { return reads++ === 0 ? 250 : 99; } };
    const result = await runLab(config, { secret });
    assert.equal(result.success, true);
    assert.equal(result.scenarios.at(-1).scenario, 'async_ack_dedupe');
    assert.equal(reads, 1);
  } finally {
    await receiver.stop();
  }
});

test('async acknowledgement wait cannot disappear during dependency validation', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  let reads = 0;
  let requests = 0;
  const config = { endpoint: 'http://127.0.0.1:3000/webhook',
    observer: 'http://127.0.0.1:3000/state', asyncAckDelivery: false,
    get asyncAckWaitMs() { return reads++ < 2 ? 250 : undefined; } };
  await assert.rejects(runLab(config, { secret,
    request: async () => { requests++; throw new Error('unexpected request'); },
  }), /asyncAckWaitMs requires asyncAckDelivery/);
  assert.equal(requests, 0);
  assert.equal(reads, 1);
});
