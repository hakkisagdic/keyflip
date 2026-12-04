// FAB-2262: Antigravity (agy) accounts and the Qoder slot. Fakes only: an in-memory keychain, a fake agy runner,
// a fake qodercli. The one real-process test writes through exec.js into the SUITE keychain file (setup.js) and
// is skipped when that file is not set.
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as agy from '../src/antigravity.js';
import * as agyusage from '../src/agyusage.js';
import * as tu from '../src/toolusage.js';
import * as qoder from '../src/qoder.js';

// the value agy keeps: "go-keyring-base64:" + base64(JSON)
const blob = (email, access, refresh) =>
  'go-keyring-base64:' +
  Buffer.from(
    JSON.stringify({
      token: {
        access_token: access || 'AT-' + email,
        refresh_token: refresh || 'RT-' + email,
        expiry: '2026-12-04T12:00:00Z',
      },
      auth_method: 'oauth',
      id_token_email: email,
    }),
  ).toString('base64');

function fakeKc(initial) {
  const st = { cur: initial || null, writes: 0, removes: 0, ignoreWrite: false };
  return {
    st,
    adapter: {
      read: async () => (st.cur ? { found: true, token: st.cur } : { found: false }),
      write: async (v) => {
        st.writes++;
        if (!st.ignoreWrite) st.cur = v;
        return true;
      },
      remove: async () => {
        st.removes++;
        st.cur = null;
        return true;
      },
    },
  };
}
const usageJson = (gemUsedFrac, cgLeft) =>
  JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            buckets: [
              {
                id: 'gemini-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 1 - gemUsedFrac,
                reset_time: '2026-12-08T06:41:23Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1 - gemUsedFrac,
                reset_time: '2026-12-08T06:41:23Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: '3p-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: cgLeft,
                reset_time: '2026-12-09T05:33:00Z',
              },
            ],
          },
        ],
      },
    },
  });
const okRunner = (gemUsed, cgLeft) => async (cmd, args) => ({
  code: 0,
  stdout: args.indexOf('/usage') !== -1 ? usageJson(gemUsed, cgLeft) : '{}',
  stderr: '',
});

test('agy: the go-keyring value gives the e-mail and never a token; plain JSON still works', () => {
  const d = agy.decodeBlob(blob('Ann@Example.com'));
  assert.deepStrictEqual(Object.keys(d).sort(), ['email', 'expiry', 'hasRefresh']);
  assert.strictEqual(d.email, 'ann@example.com');
  assert.strictEqual(d.hasRefresh, true);
  assert.strictEqual(agy.decodeBlob(JSON.stringify({ email: 'b@x.com' })).email, 'b@x.com');
  assert.strictEqual(agy.decodeBlob('not a token'), null);
});

test('agy capture: e-mail comes from the login; a second name for the same Google account is refused; an old "unknown" capture is read from its saved login', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com'));
  const r = await agy.capture(ctx, 'main', { keychain: kc.adapter });
  assert.strictEqual(r.email, 'a@x.com');
  await assert.rejects(agy.capture(ctx, 'again', { keychain: kc.adapter }), /already saved as "main"/);
  // a capture made before the value was decoded
  const meta = path.join(ctx.configDir, 'surfaces', 'antigravity', 'main', 'meta.json');
  const m = JSON.parse(fs.readFileSync(meta, 'utf8'));
  m.email = 'unknown';
  fs.writeFileSync(meta, JSON.stringify(m));
  assert.strictEqual(agy.listCaptures(ctx)[0].email, 'a@x.com');
});

test('agy: the live account is the one signed in (e-mail), not what active.json last said; an unsaved login is null', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com'));
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  kc.st.cur = blob('b@x.com');
  await agy.capture(ctx, 'b', { keychain: kc.adapter });
  // the owner signs in as a again inside agy; keyflip's active.json still says b
  kc.st.cur = blob('a@x.com');
  assert.strictEqual(agy.activeSlug(ctx), 'b');
  assert.strictEqual(await agy.liveSlug(ctx, { keychain: kc.adapter }), 'a');
  assert.strictEqual((await agy.status(ctx, { keychain: kc.adapter })).slug, 'a');
  kc.st.cur = blob('new@x.com');
  assert.strictEqual(await agy.liveSlug(ctx, { keychain: kc.adapter }), null);
  assert.strictEqual((await agy.status(ctx, { keychain: kc.adapter })).saved, false);
});

test('agy switch: the live login is saved back first, the target is written and READ BACK, nothing is removed first', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com', 'OLD-A'));
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  kc.st.cur = blob('b@x.com');
  await agy.capture(ctx, 'b', { keychain: kc.adapter });
  kc.st.cur = blob('a@x.com', 'REFRESHED-A'); // agy refreshed a's token in the keychain
  const r = await agy.switchTo(ctx, 'b', { keychain: kc.adapter });
  assert.strictEqual(r.readBack, true);
  assert.strictEqual(agy.decodeBlob(kc.st.cur).email, 'b@x.com');
  assert.strictEqual(kc.st.removes, 0);
  const saved = fs.readFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'a', 'token.json'), 'utf8');
  assert.strictEqual(Buffer.from(saved.split(':')[1], 'base64').toString().includes('REFRESHED-A'), true);
});

test('agy switch: a keychain that does not read back as the target gets the previous login put back and the call fails', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com'));
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  kc.st.cur = blob('b@x.com');
  await agy.capture(ctx, 'b', { keychain: kc.adapter });
  kc.st.cur = blob('a@x.com');
  // a write that lands as somebody else
  const real = kc.adapter.write;
  let n = 0;
  kc.adapter.write = async (v) => real(n++ === 0 ? blob('stranger@x.com') : v);
  await assert.rejects(agy.switchTo(ctx, 'b', { keychain: kc.adapter }), /did not read back/);
  assert.strictEqual(agy.decodeBlob(kc.st.cur).email, 'a@x.com');
});

test('agy keychain writer: the real security path stores the value exactly (suite keychain file only)', async (t) => {
  if (process.platform !== 'darwin' || !process.env.KEYFLIP_KEYCHAIN_FILE) return t.skip('no confined suite keychain');
  const v = blob('roundtrip@x.com');
  await agy.writeKeychainToken(v);
  const r = await agy.readKeychainToken();
  assert.strictEqual(r.found && r.token === v, true);
  await agy.writeKeychainToken(blob('second@x.com')); // -U: updates in place
  assert.strictEqual(agy.decodeBlob((await agy.readKeychainToken()).token).email, 'second@x.com');
  await agy.deleteKeychainToken();
  assert.strictEqual((await agy.readKeychainToken()).found, false);
  await assert.rejects(agy.writeKeychainToken('has a space; and "quotes"'), /will not quote/);
});

test('agy usage: the reading is written to the account that is signed in now', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com'));
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  kc.st.cur = blob('b@x.com');
  await agy.capture(ctx, 'b', { keychain: kc.adapter });
  kc.st.cur = blob('a@x.com'); // signed in as a; active.json says b
  const res = await agyusage.readUsage(ctx, { runner: okRunner(0.4, 0), keychain: kc.adapter, includeCredits: false });
  assert.strictEqual(res.status, 'ok');
  const caps = Object.fromEntries(agy.listCaptures(ctx).map((c) => [c.slug, c]));
  assert.ok(caps.a.lastUsage);
  assert.strictEqual(caps.b.lastUsage, null);
});

test('agy readAgy: reads once, then not again inside 10 minutes; an unsaved login is reported, never guessed', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com'));
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  let runs = 0;
  const runner = async (c, a) => (runs++, okRunner(0.1, 0.5)(c, a));
  const now = Date.now();
  const r1 = await tu.readAgy(ctx, { keychain: kc.adapter, agyRunner: runner, agyCredits: false, nowMs: now });
  assert.strictEqual(r1.status, 'ok');
  const r2 = await tu.readAgy(ctx, {
    keychain: kc.adapter,
    agyRunner: runner,
    agyCredits: false,
    nowMs: now + 5 * 60e3,
  });
  assert.strictEqual(r2.status, 'fresh');
  assert.strictEqual(runs, 1);
  kc.st.cur = blob('stranger@x.com');
  assert.strictEqual(
    (await tu.readAgy(ctx, { keychain: kc.adapter, agyRunner: runner, nowMs: now })).status,
    'unsaved',
  );
  kc.st.cur = null;
  assert.strictEqual(
    (await tu.readAgy(ctx, { keychain: kc.adapter, agyRunner: runner, nowMs: now })).status,
    'signed-out',
  );
});

// ---- Qoder slot ----
function fakeQoder(ctx) {
  const file = path.join(ctx.home, '.qoder-cli', 'auth.dat');
  return {
    file,
    run: (bin, args) => {
      let who = null;
      try {
        who = fs.readFileSync(file, 'utf8').trim();
      } catch {
        /* signed out */
      }
      return who
        ? { code: 0, stdout: 'Version: 1\nUsername: x\nEmail: ' + who + '\nUser Type: pro\n', stderr: '' }
        : { code: 1, stdout: '', stderr: '' };
    },
    login: (who) => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, who);
    },
  };
}

test('qoder slot: one capture command saves the signed-in account; with no authPaths it is identity-only and a switch says what is missing', () => {
  const ctx = makeCtx();
  const q = fakeQoder(ctx);
  assert.throws(() => qoder.capture(ctx, 'work', { run: q.run }), /not signed in/);
  q.login('Q1@x.com');
  const r = qoder.capture(ctx, 'work', { run: q.run });
  assert.deepStrictEqual([r.email, r.plan, r.switchable], ['q1@x.com', 'pro', false]);
  assert.throws(() => qoder.capture(ctx, 'dup', { run: q.run }), /already saved as "work"/);
  assert.throws(() => qoder.switchTo(ctx, 'work', { run: q.run }), /qoder\.authPaths/);
  assert.strictEqual(qoder.status(ctx, { run: q.run }).slug, 'work');
  assert.throws(() => qoder.capture(ctx, '../x', { run: q.run }), /invalid qoder account name/);
});

test('qoder slot: with authPaths a switch writes the login back and reads it back; a miss restores the previous files', () => {
  const ctx = makeCtx();
  const q = fakeQoder(ctx);
  const d = { run: q.run, authPaths: '.qoder-cli/auth.dat' };
  q.login('q1@x.com');
  assert.strictEqual(qoder.capture(ctx, 'one', d).switchable, true);
  q.login('q2@x.com');
  qoder.capture(ctx, 'two', d);
  const r = qoder.switchTo(ctx, 'one', d);
  assert.strictEqual(r.readBack, true);
  assert.strictEqual(fs.readFileSync(q.file, 'utf8'), 'q1@x.com');
  // a qodercli that keeps answering as someone else
  assert.throws(
    () =>
      qoder.switchTo(ctx, 'two', {
        authPaths: d.authPaths,
        run: () => ({ code: 0, stdout: 'Email: stranger@x.com\n', stderr: '' }),
      }),
    /did not read back/,
  );
  assert.strictEqual(fs.readFileSync(q.file, 'utf8'), 'q1@x.com');
  // a path outside the home folder is never followed
  assert.deepStrictEqual(qoder.authFiles(ctx, { authPaths: '../../etc/x,/etc/passwd' }), []);
});

test('agy usage: a failed read says why (timeout, exit code), and a fresh reading of the signed-in account is shown as live', async () => {
  const ctx = makeCtx();
  const kc = fakeKc(blob('a@x.com'));
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  const slow = await agyusage.readUsage(ctx, {
    runner: async () => ({ code: 1, stdout: '', stderr: '', timedOut: true }),
    keychain: kc.adapter,
  });
  assert.strictEqual(slow.status, 'unknown');
  assert.match(slow.reason, /did not answer within/);
  const bad = await agyusage.readUsage(ctx, {
    runner: async () => ({ code: 3, stdout: '', stderr: 'no such file' }),
    keychain: kc.adapter,
  });
  assert.match(bad.reason, /exited 3: no such file/);
  assert.match(
    (
      await tu.readAgy(ctx, {
        keychain: kc.adapter,
        agyRunner: async () => ({ code: 3, stdout: '', stderr: 'boom' }),
        nowMs: Date.now(),
      })
    ).reason,
    /exited 3: boom/,
  );
  await agyusage.readUsage(ctx, { runner: okRunner(0.2, 0.5), keychain: kc.adapter, includeCredits: false });
  const { buildRows } = await import('../src/quotatable.js');
  const rows = (await buildRows(ctx, { live: false })).filter((r) => r.tool === 'antigravity' && r.pool === 'gemini');
  assert.deepStrictEqual(
    rows.map((r) => [r.account, r.used, r.source]),
    [['a', 20, 'live']],
  );
});
