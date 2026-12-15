// FAB-4764 (house rule), FAB-4791: a fake secret that must look real to the code under test is made here at run time, at random,
// so no secret-shaped literal sits in the tree. Fixtures that need no real shape carry FAKE or EXAMPLE in the value instead.
import crypto from 'crypto';

export const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
export const UPPER_DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';

export function chars(n, set) {
  const pool = set || ALNUM;
  const bytes = crypto.randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += pool[bytes[i] % pool.length];
  return out;
}

// prefix + n random characters, e.g. fake('ghp_', 36)
export function fake(prefix, n, set) {
  return prefix + chars(n, set);
}

function b64url(text) {
  return Buffer.from(text).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

// a three-part token (header.payload.signature) with a random subject and signature
export function jwt() {
  return [b64url(JSON.stringify({ alg: 'HS256' })), b64url(JSON.stringify({ sub: chars(10, '0123456789') })), chars(43, ALNUM + '-_')].join('.');
}

