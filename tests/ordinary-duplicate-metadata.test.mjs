import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { request } from 'node:http';
import { startMock } from '../src/mock.mjs';
import { sign } from '../src/standard.mjs';

const secret = `whsec_${randomBytes(32).toString('base64')}`;

for (const verifySignatures of [true, false]) {
  test(`ordinary duplicate metadata is rejected before dedupe (verifySignatures=${verifySignatures})`, async () => {
    const receiver = await startMock({ secret, verifySignatures });
    try {
      const { endpoint, observer } = receiver.config;
      const id = 'evt_ordinary_duplicate_metadata';
      const timestamp = Math.floor(Date.now() / 1000);
      const body = '{"data":{"id":"resource"}}';
      const signature = sign({ secret, id, timestamp, body });
      const send = (extra = []) => new Promise((resolve, reject) => {
        const req = request(endpoint, { method: 'POST', headers: [
          'Host', new URL(endpoint).host, 'Content-Length', String(Buffer.byteLength(body)),
          'Connection', 'close', 'Content-Type', 'application/json',
          'Webhook-Id', id, 'Webhook-Timestamp', String(timestamp), 'Webhook-Signature', signature,
          ...extra,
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
      const malformed = [
        ['webhook-id', id], ['webhook-id', 'evt_other'],
        ['webhook-timestamp', String(timestamp)], ['webhook-timestamp', String(timestamp + 1)],
      ];
      for (const extra of malformed) {
        assert.equal(await send(extra), 400, extra[0]);
        assert.equal(await count(), 0);
      }
      assert.equal(await send(), 200);
      assert.equal(await count(), 1);
      for (const extra of malformed) {
        assert.equal(await send(extra), 400, extra[0]);
        assert.equal(await count(), 1);
      }
      assert.equal(await send(), 200);
      assert.equal(await count(), 1);
    } finally {
      await receiver.stop();
    }
  });
}
