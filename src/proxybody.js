// What the proxy does to a request or response BODY before anything reads or rewrites it: undo the
// transfer compression, and keep the headers true to the bytes that are really sent. The guard
// (proxyguard.js), the translator (proxytranslate.js) and the answer cache (proxycache.js) all need the
// same two steps, so they live here once.
import zlib from 'zlib';

const MAX_DECODED = 64 * 1024 * 1024; // a small body must not unpack into gigabytes

const DECODERS = {
  gzip: zlib.gunzipSync,
  'x-gzip': zlib.gunzipSync,
  deflate: zlib.inflateSync,
  br: zlib.brotliDecompressSync,
};
// Only in Node >= 22.15; on an older Node a zstd body stays unreadable and the caller decides.
if (typeof (/** @type {any} */ (zlib).zstdDecompressSync) === 'function') {
  DECODERS.zstd = /** @type {any} */ (zlib).zstdDecompressSync;
}

function headerOf(headers, name) {
  const key = Object.keys(headers || {}).find(function (k) {
    return k.toLowerCase() === name;
  });
  if (!key) return null;
  const v = headers[key];
  return Array.isArray(v) ? v[0] : v;
}

// A copy of `headers` without the named ones (lower-case names), whatever their case.
function without(headers, names) {
  const out = {};
  Object.keys(headers || {}).forEach(function (k) {
    if (names.indexOf(k.toLowerCase()) === -1) out[k] = headers[k];
  });
  return out;
}

// decode(headers, body) -> { body, headers } in plain form, or { error } when the encoding is unknown or
// the bytes do not match it. The error names the encoding only, never a byte of the body.
function decode(headers, body) {
  const enc = String(headerOf(headers, 'content-encoding') || '')
    .trim()
    .toLowerCase();
  if (!enc || enc === 'identity') return { body: body, headers: headers };
  const steps = enc
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .reverse();
  let out = body;
  try {
    for (let i = 0; i < steps.length; i++) {
      if (!Object.hasOwn(DECODERS, steps[i])) return { error: 'unsupported content-encoding' };
      out = DECODERS[steps[i]](out, { maxOutputLength: MAX_DECODED });
    }
  } catch {
    return { error: 'the body does not match its content-encoding' };
  }
  return { body: out, headers: without(headers, ['content-encoding']) };
}

// A body as text, or null when it is not text (a NUL byte, or bytes that are not UTF-8).
function textOf(body) {
  if (body.indexOf(0) !== -1) return null;
  const s = body.toString('utf8');
  return Buffer.from(s, 'utf8').equals(body) ? s : null;
}

// Parsed JSON object or array, or null.
function jsonOf(body) {
  if (!body || !body.length) return null;
  try {
    const j = JSON.parse(body.toString('utf8'));
    return j && typeof j === 'object' ? j : null;
  } catch {
    return null;
  }
}

// The headers for a body of this exact length. The proxy always has the whole body in hand, so a client's
// chunked upload leaves with a plain length, and a rewritten body never keeps the old one.
function framed(headers, body) {
  const out = without(headers, ['content-length', 'transfer-encoding']);
  if (body && body.length) out['content-length'] = String(body.length);
  return out;
}

export { decode, textOf, jsonOf, headerOf, without, framed, MAX_DECODED };
