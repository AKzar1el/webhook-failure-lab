import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { runLab } from '../src/run.mjs';
import { startMock } from '../src/mock.mjs';

test('resource observations preserve configured query bytes and replace only resourceId', async () => {
  const secret = 'whsec_' + randomBytes(32).toString('base64');
  for (const [query, expected] of [
    ['tag=a%20b&raw=~&flag&empty=&escaped=%2f',
      'tag=a%20b&raw=~&flag&empty=&escaped=%2f&resourceId=ID'],
    ['tag=a%20b&resource%49d=old&raw=~&flag&resourceId=duplicate&escaped=%2f',
      'tag=a%20b&resourceId=ID&raw=~&flag&escaped=%2f'],
    ['?resourceId=unrelated&&resourceId=old&',
      '?resourceId=unrelated&&resourceId=ID&'],
  ]) {
    const receiver = await startMock({ secret });
    const resourceQueries = [];
    try {
      const result = await runLab({ ...receiver.config,
        observer: `${receiver.config.observer}?${query}`, outOfOrderStateTransitions: true }, {
        secret, request: async (target, init) => {
          if (init.method === 'GET') {
            const url = new URL(target);
            const id = url.searchParams.get('resourceId');
            if (id?.startsWith('wfl_resource_')) {
              resourceQueries.push(id);
              assert.deepEqual(url.searchParams.getAll('resourceId'), [id]);
              const expectedQuery = expected.replace('resourceId=ID', `resourceId=${id}`);
              assert.equal(url.search, `?${expectedQuery}`);
            } else {
              assert.equal(url.search, `?${query}`);
            }
          }
          return fetch(target, init);
        },
      });
      assert.equal(result.success, true);
      assert.equal(resourceQueries.length, 3);
      assert.equal(new Set(resourceQueries).size, 1);
    } finally {
      await receiver.stop();
    }
  }
});
