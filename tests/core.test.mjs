import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { keyFromSecret, sign, verify } from '../src/standard.mjs';
import { requireLoopbackUrl } from '../src/loopback.mjs';

const secret = `whsec_${randomBytes(32).toString('base64')}`;
const sample = { secret, id: 'evt_001', timestamp: 1700000000, body: '{"x":1}' };

test('signs in Standard Webhooks v1 format', () => {
  const signature = sign(sample);
  assert.match(signature, /^v1,[A-Za-z0-9+/]+=*$/);
  assert.equal(verify({ ...sample, signature, now: sample.timestamp }), true);
});
test('multi-signature header accepts any authentic v1 entry, not just the first', () => {
  const valid = sign(sample);
  const invalid = valid.slice(0, 3) + (valid[3] === 'A' ? 'B' : 'A') + valid.slice(4);
  const check = (signature) => verify({ ...sample, signature, now: sample.timestamp });
  assert.equal(check(`${invalid} ${valid}`), true);
  assert.equal(check(`${valid} ${invalid}`), true);
  assert.equal(check(`${invalid} ${invalid}`), false);
  assert.equal(check(`v2,ignored ${invalid}`), false);
  assert.equal(check(''), false);
});
test('verification skips impossible signature lengths before converting to bytes', (t) => {
  const valid = sign(sample);
  const oversized = 'v1,' + 'A'.repeat(4096);
  const short = 'v1,short';
  const unicode = '\u00e9'.repeat(valid.length);
  const convert = t.mock.method(Buffer, 'from');
  const check = (signature) => verify({ ...sample, signature, now: sample.timestamp });
  assert.equal(check(`${oversized} ${short} ${unicode}`), false);
  assert.equal(check(`  ${oversized}\t${valid}  `), true);
  const converted = convert.mock.calls.map(({ arguments: args }) => args[0]);
  assert.equal(converted.includes(oversized), false);
  assert.equal(converted.includes(short), false);
});
test('signature lists recognize only ASCII space and horizontal tab separators', () => {
  const valid = sign(sample);
  const check = (signature) => verify({ ...sample, signature, now: sample.timestamp });
  for (const separator of [' ', '\t', ' \t ']) {
    assert.equal(check(`v2,ignored${separator}${valid}`), true);
  }
  for (const separator of ['\u00a0', '\u2003', '\u2028', '\n', '\r', '\v', '\f']) {
    assert.equal(check(`v2,ignored${separator}${valid}`), false, JSON.stringify(separator));
    assert.equal(check(`${separator}${valid}${separator}`), false, JSON.stringify(separator));
  }
});
test('tampered payload is rejected', () => {
  const signature = sign(sample);
  assert.equal(verify({ ...sample, body: '{"x":2}', signature, now: sample.timestamp }), false);
});
test('signing and verification reject ill-formed string bodies before UTF-8 replacement', () => {
  const replacement = { ...sample, body: '\ufffd' };
  const signature = sign(replacement);
  for (const body of ['\ud800', '\udc00', 'before\ud800after', '\udc00\ud800']) {
    assert.throws(() => sign({ ...sample, body }), TypeError);
    const normalizedSignature = sign({ ...sample, body: body.toWellFormed() });
    assert.equal(verify({ ...sample, body, signature: normalizedSignature, now: sample.timestamp }), false);
  }
  assert.equal(verify({ ...replacement, signature, now: sample.timestamp }), true);
});
test('signing preserves well-formed Unicode and explicit raw bytes', () => {
  for (const body of ['\ud83d\ude80 caf\u00e9', '{"x":"\\ud800"}', '\ufffd']) {
    const bytes = Buffer.from(body, 'utf8');
    const signature = sign({ ...sample, body });
    assert.equal(sign({ ...sample, body: bytes }), signature);
    assert.equal(verify({ ...sample, body: bytes, signature, now: sample.timestamp }), true);
  }
  const body = Buffer.from([0xff, 0x80]);
  const signature = sign({ ...sample, body });
  assert.equal(verify({ ...sample, body, signature, now: sample.timestamp }), true);
  assert.equal(verify({ ...sample, body: body.toString('utf8'), signature, now: sample.timestamp }), false);
});
test('stale signed timestamp is rejected', () => {
  assert.equal(verify({ ...sample, signature: sign(sample), now: sample.timestamp + 3600 }), false);
});
test('bad signature and malformed secret fail closed', () => {
  assert.equal(verify({ ...sample, signature: 'v1,forged', now: sample.timestamp }), false);
  assert.throws(() => keyFromSecret('production-secret'));
  assert.throws(() => keyFromSecret('whsec_Zm9v'));
});
test('secret key length and base64 are validated', () => {
  assert.equal(keyFromSecret(secret).length, 32);
  assert.throws(() => keyFromSecret(secret + 'nope'));
});
test('signing key decoding is bounded before allocating decoded bytes', (t) => {
  const valid = [24, 25, 63, 64].map((length) => Buffer.alloc(length, 42));
  const oversized = 'whsec_' + Buffer.alloc(4096, 42).toString('base64');
  const undersized = 'whsec_' + Buffer.alloc(21, 42).toString('base64');
  const decode = t.mock.method(Buffer, 'from');
  assert.throws(() => keyFromSecret(oversized), TypeError);
  assert.throws(() => keyFromSecret(undersized), TypeError);
  assert.equal(decode.mock.callCount(), 0);
  for (const key of valid) {
    assert.deepEqual(keyFromSecret('whsec_' + key.toString('base64')), key);
  }
  for (const length of [23, 65, 66]) {
    assert.throws(() => keyFromSecret('whsec_' + Buffer.alloc(length, 42).toString('base64')), TypeError);
  }
});
test('allows only local HTTP loopback', () => {
  assert.equal(requireLoopbackUrl('http://127.0.0.1:3123/webhook'), 'http://127.0.0.1:3123/webhook');
  for (const url of [
    'https://example.com/', 'http://example.com/',
    'http://127.0.0.2:3000/', 'file:///etc/passwd',
    'http://user:pw@localhost:3000/', 'http://localhost:8080/#fragment',
    'http://localhost:8080/#', 'http://127.0.0.1:8080/webhook?#',
    'http://127.0.0.1:0/webhook', 'http://localhost:0/webhook',
    'http://[::1]:0/webhook',
  ]) {
    assert.throws(() => requireLoopbackUrl(url));
  }
});

test('requires explicit loopback URL authority without ambiguous normalization', () => {
  for (const url of [
    'http:localhost:3123/webhook', 'http:///localhost:3123/webhook',
    'http://@localhost:3123/webhook', 'http://:@localhost:3123/webhook',
    'http://local\thost:3123/webhook', 'http://localhost:3123\\webhook',
  ]) {
    assert.throws(() => requireLoopbackUrl(url), TypeError, url);
  }
  assert.equal(requireLoopbackUrl('HTTP://localhost:3123/path@name?q=a%20b'),
    'http://localhost:3123/path@name?q=a%20b');
});

test('loopback URL validation never coerces caller-supplied objects', () => {
  let coerced = false;
  const endpoint = { toString() { coerced = true; return 'http://localhost:3123/webhook'; } };
  assert.throws(() => requireLoopbackUrl(endpoint), TypeError);
  assert.equal(coerced, false);
});

test('loopback URL validation requires a literal approved host and explicit port syntax', () => {
  for (const authority of [
    '127.1:3123', '2130706433:3123', '0x7f000001:3123', '0177.0.0.1:3123',
    '%6cocalhost:3123', '127%2e0%2e0%2e1:3123',
    '[0:0:0:0:0:0:0:1]:3123', 'localhost:',
  ]) {
    assert.throws(() => requireLoopbackUrl(`http://${authority}/webhook`), TypeError, authority);
  }
  for (const [raw, expected] of [
    ['http://LOCALHOST:3123/webhook', 'http://localhost:3123/webhook'],
    ['http://127.0.0.1/webhook', 'http://127.0.0.1/webhook'],
    ['http://[::1]:3123/webhook', 'http://[::1]:3123/webhook'],
  ]) {
    assert.equal(requireLoopbackUrl(raw), expected);
  }
});

test('loopback URL validation rejects ambiguous literal path and query characters', () => {
  for (const url of [
    'http://localhost:3123/web\nhook',
    'http://localhost:3123/web\thook',
    'http://localhost:3123/web\rhook',
    'http://localhost:3123/webhook\u0000',
    'http://localhost:3123/webhook ',
    'http://localhost:3123/path\\webhook',
    'http://localhost:3123/webhook?q=a\tb',
  ]) {
    assert.throws(() => requireLoopbackUrl(url), TypeError, JSON.stringify(url));
  }
  const encoded = 'http://localhost:3123/path%5Cname?q=a%20b%09c';
  assert.equal(requireLoopbackUrl(encoded), encoded);
});

test('loopback URL validation rejects dot segments that rewrite the target path', () => {
  for (const path of [
    '/wrong/../webhook', '/./webhook', '/%2e/webhook',
    '/%2E%2e/state', '/wrong/.%2E/webhook', '/wrong/%2e./webhook', '/wrong/..',
  ]) {
    assert.throws(() => requireLoopbackUrl(`http://localhost:3123${path}`), TypeError, path);
  }
  for (const path of ['/v1.2/webhook', '/%2ehidden/webhook', '/a%2Fb', '/webhook?q=../state']) {
    const url = `http://localhost:3123${path}`;
    assert.equal(requireLoopbackUrl(url), url);
  }
});

test('loopback URL validation rejects unpaired surrogates without rejecting Unicode', () => {
  const base = 'http://127.0.0.1:3123';
  for (const suffix of ['/web\ud800hook', '/state?q=\udc00', '/\udc00\ud800']) {
    assert.throws(() => requireLoopbackUrl(base + suffix), /well-formed Unicode/);
  }
  assert.equal(requireLoopbackUrl(base + '/\ud83d\ude80?q=caf\u00e9'),
    base + '/%F0%9F%9A%80?q=caf%C3%A9');
  assert.equal(requireLoopbackUrl(base + '/%EF%BF%BD'), base + '/%EF%BF%BD');
});
