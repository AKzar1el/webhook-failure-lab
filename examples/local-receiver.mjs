import { createServer } from 'node:http';
import { keyFromSecret, verify } from '../src/standard.mjs';

// Minimal development-only consumer, independent of the lab's fault mock.
// Replace this in-memory effect store with your application's committed effect
// and expose only a development observer. Never deploy this example.
export async function startExampleReceiver({ secret, deduplicate = true,
  clock = () => Math.floor(Date.now() / 1000), dedupeRetentionSeconds = Infinity }) {
  keyFromSecret(secret);
  if (dedupeRetentionSeconds !== Infinity &&
      (!Number.isSafeInteger(dedupeRetentionSeconds) || dedupeRetentionSeconds < 1)) {
    throw new TypeError('Example retention must be a positive integer');
  }
  const seen = new Map();
  const effects = [];
  const server = createServer({ requestTimeout: 5000 }, async (request, response) => {
    if (request.method === 'GET' && request.url === '/state') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ processedCount: effects.length }));
      return;
    }
    if (request.method !== 'POST' || request.url !== '/webhook') {
      response.writeHead(404).end();
      return;
    }
    try {
      // Authenticate the original bytes, not a reserialized JSON object.
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size <= 64 * 1024) chunks.push(chunk);
      }
      if (size > 64 * 1024) {
        response.writeHead(413).end();
        return;
      }
      const body = Buffer.concat(chunks);
      const singleHeader = name => {
        const values = request.headersDistinct[name];
        return values?.length === 1 ? values[0] : undefined;
      };
      const id = singleHeader('webhook-id');
      const timestamp = singleHeader('webhook-timestamp');
      const signature = singleHeader('webhook-signature');
      const now = clock();
      if (!Number.isSafeInteger(now) || now < 0 ||
          !verify({ secret, id, timestamp, body, signature, now })) {
        response.writeHead(401).end();
        return;
      }
      let event;
      try {
        event = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body));
      } catch {
        response.writeHead(400).end();
        return;
      }
      if (event?.type !== 'test.created' || typeof event.data?.id !== 'string') {
        response.writeHead(400).end();
        return;
      }

      // Authentication and validation happen before deduplication. No await
      // between the in-memory effect and its dedupe marker in this example.
      // deduplicate=false intentionally reproduces a duplicate-commit bug.
      const committedAt = seen.get(id);
      if (!deduplicate || committedAt === undefined || now - committedAt >= dedupeRetentionSeconds) {
        effects.push({ eventId: id, resourceId: event.data.id });
        seen.set(id, now);
      }
      response.writeHead(200).end();
    } catch {
      if (!response.destroyed && !response.headersSent) response.writeHead(400).end();
      else response.destroy();
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    config: { endpoint: `${base}/webhook`, observer: `${base}/state` },
    stop: () => new Promise((resolve, reject) =>
      server.close(error => error ? reject(error) : resolve())),
  };
}
