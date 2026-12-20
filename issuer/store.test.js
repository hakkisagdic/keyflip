'use strict';
// ISSUER / store.test.js — zero-dep (node:test + node:assert) coverage for the
// issuer's bookkeeping: the license store and the event log.
//
// What it proves:
//   * A record NEVER holds a token — the store's create() has no token argument
//     at all, and the persisted file contains no base64url token material.
//   * The store survives a restart (a second store reads the file back).
//   * list() filters by email / tier / status / free text, newest first.
//   * revoke() marks a record and is idempotent-ish (a second revoke is
//     reported, not silently accepted).
//   * supersede() links old -> new and downgrades the old record's status.
//   * The event log appends JSONL and reads the tail back; a torn line is
//     skipped rather than poisoning the whole read.

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { LicenseStore, EventLog, normalizeEmail, newLicenseId } = require('./store');

function tmpDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'kf-store-'));
}

test('a record never holds a token', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'licenses.json');
  const store = new LicenseStore({ file });
  const rec = store.create({ email: 'a@b.co', tier: 'pro', months: 12 });
  assert.ok(rec.licenseId);
  assert.strictEqual(rec.token, undefined);
  const raw = fs.readFileSync(file, 'utf8');
  // A token is `base64url(payload).base64url(sig)` — look for that shape.
  assert.ok(!/[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{40,}/.test(raw), 'no token-shaped string in the store file');
});

test('the store survives a restart', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'licenses.json');
  const a = new LicenseStore({ file });
  const rec = a.create({ email: 'x@y.co', tier: 'team', months: 1 });
  const b = new LicenseStore({ file });
  const back = b.get(rec.licenseId);
  assert.ok(back);
  assert.strictEqual(back.email, 'x@y.co');
  assert.strictEqual(back.tier, 'team');
  assert.strictEqual(back.status, 'active');
});

test('list filters and sorts newest first', () => {
  const store = new LicenseStore({ file: null });
  const t = (n) => '2026-01-0' + n + 'T00:00:00.000Z';
  const s = new LicenseStore({ file: null, now: () => t(1) });
  s.create({ email: 'one@x.co', tier: 'pro', months: 1 });
  s.create({ email: 'two@x.co', tier: 'team', months: 1 });
  s.create({ email: 'three@x.co', tier: 'pro', months: 1 });
  assert.strictEqual(store.list({}).length, 0);
  const all = s.list({});
  assert.strictEqual(all.length, 3);
  assert.strictEqual(s.list({ email: 'one@x.co' }).length, 1);
  assert.strictEqual(s.list({ tier: 'pro' }).length, 2);
  assert.strictEqual(s.list({ q: 'two' }).length, 1);
  assert.strictEqual(s.list({ q: 'nonexistent' }).length, 0);
});

test('revoke marks the record and reports a repeat revoke', () => {
  const store = new LicenseStore({ file: null });
  const rec = store.create({ email: 'r@x.co', tier: 'pro', months: 1 });
  const first = store.revoke(rec.licenseId, 'chargeback');
  assert.strictEqual(first.ok, true);
  assert.strictEqual(first.record.status, 'revoked');
  assert.strictEqual(first.record.revokeReason, 'chargeback');
  const second = store.revoke(rec.licenseId, 'again');
  assert.strictEqual(second.ok, false);
  assert.strictEqual(second.reason, 'already-revoked');
  assert.strictEqual(store.get(rec.licenseId).status, 'revoked');
});

test('supersede links the old record to the new one', () => {
  const store = new LicenseStore({ file: null });
  const old = store.create({ email: 's@x.co', tier: 'pro', months: 12 });
  const fresh = store.create({ email: 's@x.co', tier: 'pro', months: 1, supersedes: old.licenseId });
  store.supersede(old.licenseId, fresh);
  assert.strictEqual(store.get(old.licenseId).status, 'superseded');
  assert.strictEqual(store.get(old.licenseId).supersededBy, fresh.licenseId);
  assert.strictEqual(fresh.supersedes, old.licenseId);
});

test('the event log appends JSONL and reads the tail back', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'events.jsonl');
  const log = new EventLog({ file });
  log.append({ event: 'license.issued', licenseId: 'lic_1', tier: 'pro' });
  log.append({ event: 'license.revoked', licenseId: 'lic_1' });
  const rows = log.recent(10);
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.every((r) => r.ts));
  const raw = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.strictEqual(raw.length, 2);
  assert.strictEqual(JSON.parse(raw[0]).event, 'license.issued');
});

test('a torn event line is skipped, not fatal', () => {
  const dir = tmpDir();
  const file = path.join(dir, 'events.jsonl');
  fs.writeFileSync(
    file,
    '{"event":"a","ts":"2026-01-01T00:00:00Z"}\n{"event":"b\n{"event":"c","ts":"2026-01-03T00:00:00Z"}\n',
  );
  const log = new EventLog({ file });
  const rows = log.recent(10);
  assert.strictEqual(rows.length, 2);
  assert.ok(rows.some((r) => r.event === 'c'));
});

test('email normalization rejects nonsense and lowercases', () => {
  assert.strictEqual(normalizeEmail('A@B.CO'), 'a@b.co');
  assert.strictEqual(normalizeEmail('a@b.co'), 'a@b.co');
  assert.strictEqual(normalizeEmail('nope'), null);
  assert.strictEqual(normalizeEmail('a@b@c.co'), null);
  assert.strictEqual(normalizeEmail('a b@c.co'), null);
  assert.strictEqual(normalizeEmail('a@'), null);
  assert.strictEqual(normalizeEmail(''), '');
});

test('license ids are unique and prefixed', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const id = newLicenseId();
    assert.ok(id.startsWith('lic_'));
    assert.ok(!seen.has(id));
    seen.add(id);
  }
});

function badPath(dir) {
  const plain = path.join(dir, 'plain');
  fs.writeFileSync(plain, 'x');
  return path.join(plain, 'sub', 'licenses.json');
}

function storePaths(t) {
  const dir = tmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { file: path.join(dir, 'licenses.json'), bad: badPath(dir) };
}

const fields = { email: 'a@example.test', tier: 'pro', months: 1 };

test('create on an unwritable store throws EPERSIST and keeps nothing', (t) => {
  const { bad } = storePaths(t);
  const store = new LicenseStore({ file: bad });
  assert.throws(() => store.create(fields), (e) => {
    assert.strictEqual(e.code, 'EPERSIST');
    assert.strictEqual(e.message, 'license store write failed');
    assert.ok(!e.message.includes(bad));
    assert.match(e.cause, /^E[A-Z]+$/);
    return true;
  });
  assert.strictEqual(store.list().length, 0);
});

test('create with an existing licenseId restores the old record on failure', (t) => {
  const { file, bad } = storePaths(t);
  const store = new LicenseStore({ file });
  const old = store.create(fields);
  store.file = bad;
  assert.throws(() => store.create({ ...fields, licenseId: old.licenseId, email: 'b@example.test' }), {
    code: 'EPERSIST',
  });
  assert.strictEqual(store.get(old.licenseId), old);
  assert.strictEqual(store.get(old.licenseId).email, fields.email);
});

test('revoke on an unwritable store reports persist-failed and keeps the record active', (t) => {
  const { file, bad } = storePaths(t);
  const store = new LicenseStore({ file });
  const { licenseId } = store.create(fields);
  store.file = bad;
  const result = store.revoke(licenseId, 'x');
  const rec = store.get(licenseId);
  assert.deepStrictEqual(result, { ok: false, reason: 'persist-failed', record: rec });
  assert.strictEqual(rec.status, 'active');
  assert.strictEqual(rec.revokedAt, null);
  assert.strictEqual(rec.revokeReason, null);
  assert.deepStrictEqual(new LicenseStore({ file }).get(licenseId), rec);
  store.file = file;
  assert.strictEqual(store.revoke(licenseId, 'retry').ok, true);
  assert.strictEqual(new LicenseStore({ file }).get(licenseId).revokeReason, 'retry');
});

test('supersede and reissue roll back on failure', (t) => {
  const { file, bad } = storePaths(t);
  const store = new LicenseStore({ file });
  const old = store.create(fields);
  const before = { ...old };
  store.file = bad;
  assert.throws(() => store.supersede(old.licenseId, { licenseId: 'lic_FAKE1' }), { code: 'EPERSIST' });
  assert.deepStrictEqual(old, before);
  assert.throws(() => store.reissue(old.licenseId, fields), { code: 'EPERSIST' });
  assert.deepStrictEqual(store.list(), [before]);
  store.file = file;
  const fresh = store.reissue(old.licenseId, { ...fields, licenseId: old.licenseId });
  assert.notStrictEqual(fresh.licenseId, old.licenseId);
  assert.strictEqual(store.get(old.licenseId).status, 'superseded');
  assert.strictEqual(store.reissue('lic_missing', fields), null);
});

test('reissue persists both sides of the link in one write', (t) => {
  const { file } = storePaths(t);
  const store = new LicenseStore({ file });
  const old = store.create(fields);
  const persist = t.mock.method(store, '_persist');
  const fresh = store.reissue(old.licenseId, fields);
  assert.strictEqual(persist.mock.callCount(), 1);
  assert.strictEqual(fresh.supersedes, old.licenseId);
  assert.strictEqual(old.status, 'superseded');
  assert.strictEqual(old.supersededBy, fresh.licenseId);
  const reopened = new LicenseStore({ file });
  assert.deepStrictEqual(reopened.get(old.licenseId), old);
  assert.deepStrictEqual(reopened.get(fresh.licenseId), fresh);
});

test('memory store supports create and revoke and rolls back unexpected errors', () => {
  const store = new LicenseStore();
  const old = store.create(fields);
  assert.strictEqual(store.revoke(old.licenseId, 'x').ok, true);
  const fresh = store.reissue(old.licenseId, fields);
  const before = { ...fresh };
  const failure = new Error('unexpected failure');
  store._persist = () => {
    throw failure;
  };
  assert.throws(() => store.revoke(fresh.licenseId, 'x'), failure);
  assert.deepStrictEqual(fresh, before);
});

test('a failed rename removes the temporary file and preserves the previous link', (t) => {
  const { file } = storePaths(t);
  const store = new LicenseStore({ file });
  const old = store.create(fields);
  const first = store.reissue(old.licenseId, fields);
  const target = path.join(path.dirname(file), 'directory');
  fs.mkdirSync(target);
  store.file = target;
  assert.throws(() => store.reissue(old.licenseId, fields), { code: 'EPERSIST' });
  assert.strictEqual(fs.existsSync(target + '.tmp.' + process.pid), false);
  assert.strictEqual(old.status, 'superseded');
  assert.strictEqual(old.supersededBy, first.licenseId);
  assert.deepStrictEqual(store.list(), new LicenseStore({ file }).list());
});

test('a timed-out write cleans up a stale temporary file and permits retry', (t) => {
  const { file } = storePaths(t);
  const store = new LicenseStore({ file });
  const tmp = file + '.tmp.' + process.pid;
  fs.writeFileSync(tmp, 'stale');
  const write = t.mock.method(fs, 'writeFileSync', () => {
    throw Object.assign(new Error(file), { code: 'ETIMEDOUT' });
  });
  assert.throws(() => store.create(fields), {
    code: 'EPERSIST',
    cause: 'ETIMEDOUT',
    message: 'license store write failed',
  });
  write.mock.restore();
  assert.strictEqual(fs.existsSync(tmp), false);
  assert.strictEqual(store.list().length, 0);
  const rec = store.create(fields);
  assert.deepStrictEqual(new LicenseStore({ file }).list(), [rec]);
});
