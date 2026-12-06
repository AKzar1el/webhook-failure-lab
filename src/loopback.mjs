export function requireLoopbackUrl(raw, label = 'endpoint') {
  // Require an explicit authority before WHATWG URL normalization can repair it.
  const authority = typeof raw === 'string'
    ? /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\\s]+)(?=[/?#]|$)/i.exec(raw)?.[1]
    : undefined;
  if (!authority) throw new TypeError(`${label} must be an absolute URL`);
  let url;
  try { url = new URL(raw); } catch { throw new TypeError(`${label} must be an absolute URL`); }
  const approved = new Set(['localhost', '127.0.0.1', '[::1]']);
  // URL.hash is empty for a trailing '#', but href retains that fragment delimiter.
  if (url.protocol !== 'http:' || !approved.has(url.hostname) || url.port === '0' ||
      authority.includes('@') || url.username || url.password || url.href.includes('#')) {
    throw new TypeError(`${label} must be a plain-HTTP loopback URL without credentials or fragments`);
  }
  return url.href;
}
