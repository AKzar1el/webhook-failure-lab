import { createHmac, timingSafeEqual } from 'node:crypto';

// Only HMAC v1 for Standard Webhooks. Never use a real production signing key.
export function keyFromSecret(secret) {
  if (typeof secret !== 'string' || !secret.startsWith('whsec_')) {
    throw new TypeError('Secret must use the Standard Webhooks whsec_ base64 format');
  }
  const encoded = secret.slice(6);
  // Canonical base64 for 24-64 bytes occupies 32-88 characters. Bound decoding
  // before allocating a buffer; the decoded length and round trip still matter.
  if (encoded.length < 32 || encoded.length > 88) {
    throw new TypeError('Signing key must contain 24-64 base64-encoded bytes');
  }
  const key = Buffer.from(encoded, 'base64');
  if (key.length < 24 || key.length > 64 || key.toString('base64') !== encoded) {
    throw new TypeError('Signing key must contain 24-64 base64-encoded bytes');
  }
  return key;
}

export function sign({ secret, id, timestamp, body }) {
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]+$/.test(id) || !Number.isSafeInteger(timestamp) ||
      timestamp < 0 || (typeof body !== 'string' && !Buffer.isBuffer(body))) {
    throw new TypeError('Invalid signed webhook metadata or raw body');
  }
  // Node's UTF-8 encoder replaces unpaired surrogates, making distinct string
  // bodies authenticate as the same bytes. Buffers intentionally remain byte-exact.
  if (typeof body === 'string' && !body.isWellFormed()) {
    throw new TypeError('Signed string body must contain well-formed Unicode');
  }
  const digest = createHmac('sha256', keyFromSecret(secret))
    .update(`${id}.${timestamp}.`, 'utf8')
    .update(body)
    .digest('base64');
  return `v1,${digest}`;
}

export function verify({ secret, id, timestamp, body, signature, now = Math.floor(Date.now() / 1000), tolerance = 300 }) {
  // Reject invalid freshness inputs before arithmetic can coerce them or yield NaN.
  // Positive Infinity is reserved for the explicit freshness-disabled test fixtures.
  if (!Number.isFinite(now) || typeof tolerance !== 'number' ||
      Number.isNaN(tolerance) || tolerance < 0) {
    return false;
  }
  // The timestamp is part of the signed header text. Numeric normalization would
  // accept altered wire values (e.g. leading zeros or a decimal suffix).
  if ((typeof timestamp !== 'number' && typeof timestamp !== 'string') ||
      (typeof timestamp === 'string' && !/^(0|[1-9][0-9]*)$/.test(timestamp)) ||
      !Number.isSafeInteger(Number(timestamp)) ||
      Math.abs(now - Number(timestamp)) > tolerance || typeof signature !== 'string') {
    return false;
  }
  let expected;
  try {
    expected = sign({ secret, id, timestamp: Number(timestamp), body });
  } catch {
    return false;
  }
  const trusted = Buffer.from(expected, 'utf8');
  // A Standard Webhooks header can carry multiple space-separated v1 signatures
  // during signing-key rotation. Only HTTP space and horizontal tab delimit
  // candidates; Unicode whitespace must not turn a malformed token into a match.
  // Scan lazily and skip impossible lengths before allocating bytes.
  for (const [candidate] of signature.matchAll(/[^ \t]+/g)) {
    if (candidate.length !== expected.length) continue;
    const actual = Buffer.from(candidate, 'utf8');
    if (actual.length === trusted.length && timingSafeEqual(actual, trusted)) return true;
  }
  return false;
}
