import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runLab } from '../src/run.mjs';
import { startMock } from '../src/mock.mjs';

test('unused delivery bodies are cancelled without changing status or header evidence', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  const receiver = await startMock({ secret });
  try {
    for (const cancelFails of [false, true]) {
      const deliveries = [];
      const cancelled = [];
      const result = await runLab({ ...receiver.config, rejectWrongHttpMethodRetry: true,
        retryAfterRateLimit: true }, { secret, request: async (url, init) => {
        const response = await fetch(url, init);
        if (init.method === 'GET') return response;
        await response.arrayBuffer();
        const delivery = { method: init.method, status: response.status };
        deliveries.push(delivery);
        return new Response(new ReadableStream({ cancel() {
          cancelled.push(delivery);
          if (cancelFails) throw new Error('synthetic cancellation failure');
        } }), { status: response.status, headers: response.headers });
      } });
      assert.equal(result.success, true);
      assert.equal(deliveries.length, 10);
      assert.deepEqual(cancelled, deliveries);
      assert.equal(result.scenarios.find(({ scenario }) => scenario === 'wrong_http_method_retry').allowPost, true);
      assert.equal(result.scenarios.find(({ scenario }) => scenario === 'retry_after_rate_limit').retryAfterZero, true);
    }
  } finally {
    await receiver.stop();
  }
});
