// FAB-4764 (house rule), FAB-4791: Group A helper ONLY (tests of keyflip's own secret
// detection/redaction/scrubbing). Generates random secret-shaped values at run time via Node's
// CSPRNG — no character-range alphabets, no split fixed literals, no base64 of fixed literals.
// Group B tests must NOT import this file; they use whole FAKE/EXAMPLE literals directly.
import crypto from 'crypto';

function assertPositiveInt(n, name) {
  if (!Number.isInteger(n) || n <= 0) {
    throw new RangeError(name + ' must be a positive integer');
  }
}

export function randomBase64Url(n) {
  assertPositiveInt(n, 'n');
  let out = '';
  while (out.length < n) {
    out += crypto
      .randomBytes(Math.ceil((n * 3) / 4) + 3)
      .toString('base64url');
  }
  return out.slice(0, n);
}

export function randomAlnum(n) {
  assertPositiveInt(n, 'n');
  let out = '';
  while (out.length < n) {
    out += crypto
      .randomBytes(Math.max(n, 16))
      .toString('base64url')
      .replace(/[-_]/g, '');
  }
  return out.slice(0, n);
}

export function randomUpperDigits(n) {
  assertPositiveInt(n, 'n');
  let out = '';
  for (let i = 0; i < n; i++) {
    out += crypto.randomInt(0, 36).toString(36).toUpperCase();
  }
  return out;
}

export function randomToken(prefix, n) {
  if (typeof prefix !== 'string' || prefix.length === 0) {
    throw new TypeError('prefix must be a non-empty string');
  }
  return prefix + randomAlnum(n);
}

export function randomAwsKey() {
  return 'AKIA' + randomUpperDigits(16);
}

export function randomJwt() {
  return `eyJ${randomBase64Url(20)}.eyJ${randomBase64Url(24)}.${randomBase64Url(43)}`;
}

export function randomOpaque(n) {
  assertPositiveInt(n, 'n');
  if (n < 3) {
    throw new RangeError('n must be at least 3 for mixed-class opaque tokens');
  }
  for (;;) {
    const s = randomAlnum(n);
    if (/[0-9]/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s)) {
      return s;
    }
  }
}
