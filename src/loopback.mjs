export function requireLoopbackUrl(raw, label = 'endpoint') {
  // Reject literal characters that WHATWG URL parsing can silently remove or rewrite.
  if (typeof raw !== 'string' || /[\x00-\x20\x7f\\]/.test(raw)) {
    throw new TypeError(`${label} must be an absolute URL without literal spaces, control characters or backslashes`);
  }
  // JSON escapes can introduce lone surrogates even in valid UTF-8 input.
  // URL would silently replace them with U+FFFD, changing the requested target.
  if (!raw.isWellFormed()) {
    throw new TypeError(`${label} must contain well-formed Unicode`);
  }
  // Require an explicit authority before WHATWG URL normalization can repair it.
  const match = /^[a-z][a-z0-9+.-]*:\/\/([^/?#\\\s]+)(?=[/?#]|$)(\/[^?#]*)?/i.exec(raw);
  const authority = match?.[1];
  if (!authority) throw new TypeError(`${label} must be an absolute URL`);
  // Check the literal host before URL parsing can turn aliases into approved hosts.
  if (!/^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i.test(authority)) {
    throw new TypeError(`${label} must be a plain-HTTP loopback URL with a literal approved host and optional numeric port`);
  }
  // WHATWG URLs collapse literal and percent-encoded dot segments before sending.
  if (/(?:^|\/)(?:\.|%2e){1,2}(?=\/|$)/i.test(match[2] ?? '')) {
    throw new TypeError(`${label} must not contain URL path dot segments`);
  }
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
