// FAB-4764 (house rule), FAB-4791: Group A helper ONLY (tests of keyflip's own secret
// detection/redaction/scrubbing). Generates random secret-shaped values at run time via Node's
// CSPRNG — no character-range alphabets, no split fixed literals, no base64 of fixed literals.
// Group B tests must NOT import this file; they use whole FAKE/EXAMPLE literals directly.
import crypto from 'crypto';

const MARKER_RE = /FAKE|EXAMPLE/i;

function assertPositiveInt(n, name) {
  if (!Number.isInteger(n) || n <= 0) {
    throw new RangeError(name + ' must be a positive integer');
  }
}

export function randomBase64Url(n) {
  assertPositiveInt(n, 'n');
  for (;;) {
    let out = '';
    while (out.length < n) {
      out += crypto.randomBytes(Math.ceil((n * 3) / 4) + 3).toString('base64url');
    }
    const cand = out.slice(0, n);
    if (!MARKER_RE.test(cand)) return cand;
  }
}

export function randomAlnum(n) {
  assertPositiveInt(n, 'n');
  for (;;) {
    let out = '';
    while (out.length < n) {
      out += crypto.randomBytes(Math.max(n, 16)).toString('base64url').replace(/[-_]/g, '');
    }
    const cand = out.slice(0, n);
    if (!MARKER_RE.test(cand)) return cand;
  }
}

export function randomUpperDigits(n) {
  assertPositiveInt(n, 'n');
  for (;;) {
    let out = '';
    for (let i = 0; i < n; i++) {
      out += crypto.randomInt(0, 36).toString(36).toUpperCase();
    }
    if (!MARKER_RE.test(out)) return out;
  }
}

export function randomToken(prefix, n) {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new TypeError('prefix must be a non-empty string');
  }
  if (MARKER_RE.test(prefix)) return prefix + randomAlnum(n);
  for (;;) {
    const cand = prefix + randomAlnum(n);
    if (!MARKER_RE.test(cand)) return cand;
  }
}

export function randomAwsKey() {
  for (;;) {
    const cand = 'AKIA' + randomUpperDigits(16);
    if (!MARKER_RE.test(cand)) return cand;
  }
}

export function randomJwt() {
  for (;;) {
    const cand = `eyJ${randomBase64Url(20)}.eyJ${randomBase64Url(24)}.${randomBase64Url(43)}`;
    if (!MARKER_RE.test(cand)) return cand;
  }
}

export function randomOpaque(n) {
  assertPositiveInt(n, 'n');
  if (n < 3) {
    throw new RangeError('n must be at least 3 for mixed-class opaque tokens');
  }
  for (;;) {
    const s = randomAlnum(n);
    if (/[0-9]/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s) && !MARKER_RE.test(s)) {
      return s;
    }
  }
}
