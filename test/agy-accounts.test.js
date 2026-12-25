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
import * as savedlogin from '../src/savedlogin.js';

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
  // The Keychain gives no answer, at the first look or only at the second: nobody is known to be signed in, nothing is read.
  for (const answers of [0, 1]) {
    kc.st.cur = blob('a@x.com');
    let n = 0;
    const mute = { read: async () => (n++ < answers ? kc.adapter.read() : { found: false, error: 'no answer' }) };
    const r = await tu.readAgy(ctx, { keychain: mute, agyRunner: runner, force: true, nowMs: now });
    assert.deepStrictEqual([r.slug, r.status, runs], [null, 'unknown', 1], String(answers));
  }
});

// ---- FAB-3513: no path puts a stale login in the place of a working one, or loses one ----
const savedAgy = (ctx, slug) =>
  fs.readFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', slug, 'token.json'), 'utf8');
async function agyTwo() {
  const ctx = makeCtx();
  const kc = fakeKc(blob('b@x.com'));
  await agy.capture(ctx, 'b', { keychain: kc.adapter });
  kc.st.cur = blob('a@x.com');
  await agy.capture(ctx, 'a', { keychain: kc.adapter });
  return { ctx, kc, opts: { keychain: kc.adapter } };
}

test('FAB-3513: agy switch to the account that is signed in keeps its newer login', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const old = savedAgy(ctx, 'a');
  const again = blob('a@x.com', 'AT-2', 'RT-2'); // signed in again since the capture
  kc.st.cur = again;
  const r = await agy.switchTo(ctx, 'a', opts);
  assert.deepStrictEqual([r.already, kc.st.writes], [true, 0]);
  assert.strictEqual(kc.st.cur, again);
  assert.strictEqual(savedAgy(ctx, 'a'), again, 'the saved copy is the newer one now');
  // a login that cannot be renewed does not stand in the way of a saved one that can, nor go over it
  const weak = 'go-keyring-base64:' + Buffer.from(JSON.stringify({ id_token_email: 'a@x.com' })).toString('base64');
  kc.st.cur = weak;
  assert.strictEqual((await agy.switchTo(ctx, 'a', opts)).already, false);
  assert.strictEqual(kc.st.cur, again);
  // a person's --force writes the saved copy
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'a', 'token.json'), old);
  await agy.switchTo(ctx, 'a', Object.assign({ force: true }, opts));
  assert.strictEqual(kc.st.cur, old);
});

test('FAB-3513: agy switch writes nothing while the login in place is not saved, not readable or cannot be saved', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const stays = async (re) => {
    const cur = kc.st.cur;
    await assert.rejects(agy.switchTo(ctx, 'b', opts), re);
    assert.deepStrictEqual([kc.st.cur, kc.st.writes], [cur, 0]);
  };
  for (const cur of [blob('new@x.com'), 'not-a-login']) {
    kc.st.cur = cur;
    await stays(/nothing was changed: agy is signed in as .* not saved: `keyflip antigravity capture/);
  }
  // a refused or locked Keychain is not "signed out"
  kc.st.cur = blob('a@x.com');
  const read = kc.adapter.read;
  kc.adapter.read = async () => ({ found: false, error: 'User interaction is not allowed' });
  await stays(/could not be read/);
  kc.adapter.read = read;
  // the save fails (a folder where the file belongs)
  kc.st.cur = blob('a@x.com', 'AT-2', 'RT-2');
  const file = path.join(ctx.configDir, 'surfaces', 'antigravity', 'a', 'token.json');
  fs.rmSync(file);
  fs.mkdirSync(path.join(file, 'x'), { recursive: true });
  await stays(/could not be saved to "a" first/);
  // a damaged saved copy is no login
  fs.rmSync(file, { recursive: true });
  fs.writeFileSync(file, kc.st.cur);
  const good = savedAgy(ctx, 'b');
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'b', 'token.json'), good.slice(0, 40));
  await stays(/is damaged/);
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'b', 'token.json'), good);
  // --force: a person gives up the login that is not saved
  kc.st.cur = blob('new@x.com');
  await agy.switchTo(ctx, 'b', Object.assign({ force: true }, opts));
  assert.strictEqual(kc.st.cur, good);
});

test('FAB-3513: agy login without an e-mail is known by its refresh token', async () => {
  const ctx = makeCtx();
  const kc = fakeKc();
  const opts = { keychain: kc.adapter };
  for (const n of ['b', 'a']) {
    kc.st.cur = blob(undefined, 'AT-' + n, 'RT-' + n);
    await agy.capture(ctx, n, opts);
  }
  kc.st.cur = blob(undefined, 'AT-a2', 'RT-a'); // agy renewed the access token
  const renewed = kc.st.cur;
  assert.strictEqual((await agy.switchTo(ctx, 'a', opts)).already, true);
  await agy.switchTo(ctx, 'b', opts);
  assert.strictEqual(savedAgy(ctx, 'a'), renewed);
  assert.strictEqual(kc.st.cur, savedAgy(ctx, 'b'));
  // another login without an e-mail is still one that is not saved
  kc.st.cur = JSON.stringify({ auth_method: 'oauth' }); // and so is one without any token
  await assert.rejects(agy.switchTo(ctx, 'b', opts), /which is not saved/);
  kc.st.cur = blob(undefined, 'AT-c', 'RT-c');
  await assert.rejects(agy.switchTo(ctx, 'b', opts), /which is not saved/);
});

test('FAB-3513: agy switch says whether the previous login is really back', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const real = kc.adapter.write;
  kc.adapter.write = async () => {
    throw new Error('denied');
  };
  await assert.rejects(agy.switchTo(ctx, 'b', opts), /denied; the previous login is still in place$/);
  let n = 0;
  kc.adapter.write = async (v) => {
    if (n++) throw new Error('denied');
    return real(blob('stranger@x.com'), v);
  };
  await assert.rejects(agy.switchTo(ctx, 'b', opts), /did not read back .* could NOT be put back$/);
});

test('FAB-3513: agy capture does not write one account over the saved login of another', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const old = savedAgy(ctx, 'b');
  kc.st.cur = blob('new@x.com');
  await assert.rejects(agy.capture(ctx, 'b', opts), /"b" is already saved for b@x\.com .* choose another name/);
  assert.strictEqual(savedAgy(ctx, 'b'), old);
  kc.st.cur = blob('b@x.com', 'AT-2', 'RT-2');
  await agy.capture(ctx, 'b', opts);
  assert.strictEqual(savedAgy(ctx, 'b'), kc.st.cur);
});

const keptAgy = (ctx, slug) =>
  savedlogin.list(ctx, slug, 'antigravity').map((k) => fs.readFileSync(path.join(k.dir, 'token.json'), 'utf8'));

test('FAB-3513: agy capture costs no account its saved login, whatever became of its files', async () => {
  const noMail = (rt) => JSON.stringify({ token: { access_token: 'AT', refresh_token: rt } });
  const metas = {
    gone: (f) => fs.rmSync(f),
    half: (f) => fs.writeFileSync(f, fs.readFileSync(f, 'utf8').slice(0, 20)),
    'without an e-mail': (f) => fs.writeFileSync(f, JSON.stringify({ tool: 'antigravity', slug: 'b' })),
    denied: (f) => (fs.rmSync(f), fs.mkdirSync(f)),
  };
  for (const [how, make] of Object.entries(metas))
    for (const saved of [blob('b@x.com'), noMail('RT-b'), 'not a login that can be understood']) {
      const { ctx, kc, opts } = await agyTwo();
      const dir = path.join(ctx.configDir, 'surfaces', 'antigravity', 'b');
      fs.writeFileSync(path.join(dir, 'token.json'), saved);
      make(path.join(dir, 'meta.json'));
      kc.st.cur = blob('new@x.com');
      const what = how + ', ' + saved.slice(0, 20);
      const done = await agy.capture(ctx, 'b', opts).catch((e) => e);
      if (saved.startsWith('go-')) {
        assert.match(String(done.message), /"b" (has the login of|is already saved for) b@x\.com/, what);
        assert.strictEqual(savedAgy(ctx, 'b'), saved, what);
      } else {
        assert.strictEqual(savedAgy(ctx, 'b'), kc.st.cur, what);
        assert.deepStrictEqual(keptAgy(ctx, 'b'), [saved], what);
      }
    }
});

test('FAB-3513: an agy login that cannot be read is not written over, and --force keeps what it replaces', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const file = path.join(ctx.configDir, 'surfaces', 'antigravity', 'b', 'token.json');
  const old = savedAgy(ctx, 'b');
  kc.st.cur = blob('b@x.com', 'AT-2', 'RT-2');
  const real = fs.readFileSync;
  fs.readFileSync = function (p, ...rest) {
    if (path.resolve(String(p)) === path.resolve(file)) throw Object.assign(new Error('no'), { code: 'EACCES' });
    return real.call(fs, p, ...rest);
  };
  try {
    await assert.rejects(agy.capture(ctx, 'b', opts), /nothing was saved: .*token\.json is there and cannot be read/);
    await assert.rejects(agy.switchTo(ctx, 'a', opts), /nothing was changed: .*cannot be read \(EACCES\)/);
    assert.strictEqual(await agy.renewCopy(ctx, 'b', opts), false);
  } finally {
    fs.readFileSync = real;
  }
  assert.strictEqual(savedAgy(ctx, 'b'), old);
  // --force replaces a login in place that nobody has saved: it may be the only copy.
  const stranger = (kc.st.cur = blob('c@x.com'));
  const r = await agy.switchTo(ctx, 'a', Object.assign({ force: true }, opts));
  assert.deepStrictEqual(keptAgy(ctx, null), [stranger]);
  assert.ok(String(r.aside).startsWith(savedlogin.keptDir(ctx, null, 'antigravity')));
});

test('FAB-3513: agy switch --force loses no login: a newer one of the same account is kept, one that cannot be read stays', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const force = Object.assign({ force: true }, opts);
  const old = savedAgy(ctx, 'a');
  const again = (kc.st.cur = blob('a@x.com', 'AT-2', 'RT-2')); // signed in again since the capture
  const r = await agy.switchTo(ctx, 'a', force);
  assert.deepStrictEqual([kc.st.cur, savedAgy(ctx, 'a'), keptAgy(ctx, 'a')], [old, old, [again]]);
  assert.ok(String(r.aside).startsWith(savedlogin.keptDir(ctx, 'a', 'antigravity')));
  // One that is saved needs no copy.
  assert.strictEqual((await agy.switchTo(ctx, 'a', force)).aside, null);
  // A login without a refresh token does not go over the saved one. It is kept as well.
  const weak = 'go-keyring-base64:' + Buffer.from(JSON.stringify({ id_token_email: 'a@x.com' })).toString('base64');
  kc.st.cur = weak;
  await agy.switchTo(ctx, 'b', opts);
  assert.deepStrictEqual([savedAgy(ctx, 'a'), keptAgy(ctx, 'a').includes(weak)], [old, true]);
  kc.adapter.read = async () => ({ found: false, error: 'User interaction is not allowed' });
  const writes = kc.st.writes;
  for (const o of [opts, force])
    await assert.rejects(agy.switchTo(ctx, 'a', o), /nothing was changed: the login in place could not be read/);
  assert.strictEqual(kc.st.writes, writes);
});

test('FAB-3513: a saved agy login that another one took the place of stays, however many follow', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const all = [savedAgy(ctx, 'a')];
  for (let i = 0; i < 6; i++) {
    kc.st.cur = blob('a@x.com', 'AT-n' + i, 'RT-n' + i); // each signed in anew: none is the one before, renewed
    await agy.capture(ctx, 'a', opts);
    all.push(kc.st.cur);
  }
  assert.deepStrictEqual(keptAgy(ctx, 'a').sort(), all.slice(0, -1).sort());
});

test('FAB-3513: a reading that worked renews the saved copy, one that did not leaves it', async () => {
  const { ctx, kc } = await agyTwo();
  const old = savedAgy(ctx, 'a');
  kc.st.cur = blob('a@x.com', 'AT-2', 'RT-2');
  const deps = (runner) => ({ keychain: kc.adapter, agyRunner: runner, agyCredits: false, force: true });
  await tu.readAgy(
    ctx,
    deps(async () => ({ code: 1, stdout: '', stderr: 'not logged in' })),
  );
  assert.strictEqual(savedAgy(ctx, 'a'), old);
  assert.strictEqual((await tu.readAgy(ctx, deps(okRunner(0.1, 0.5)))).status, 'ok');
  assert.strictEqual(savedAgy(ctx, 'a'), kc.st.cur);
  // another account signed in while agy was reading: it is not this account's login
  const moved = async (c, a) => ((kc.st.cur = blob('b@x.com', 'AT-9', 'RT-9')), okRunner(0.1, 0.5)(c, a));
  const kept = savedAgy(ctx, 'a');
  await tu.readAgy(ctx, deps(moved));
  assert.strictEqual(savedAgy(ctx, 'a'), kept);
  // on macOS without consent the Keychain is not read for it
  const asked = [];
  const run = async (cmd, args) => (asked.push(args), { code: 0, stdout: blob('a@x.com', 'AT-3'), stderr: '' });
  assert.strictEqual(await agy.renewCopy(ctx, 'a', { platform: 'darwin', env: {}, run: run }), false);
  assert.deepStrictEqual(asked, []);
});

test('FAB-3513: an agy account that is removed while a reading waits for the Keychain stays removed', async () => {
  const { ctx, kc } = await agyTwo();
  const lockFile = path.join(ctx.configDir, '.lock');
  const next = (kc.st.cur = blob('a@x.com', 'AT-2', 'RT-2'));
  const waiting = (during) => ({
    keychain: Object.assign({}, kc.adapter, {
      read: async () => {
        assert.ok(!fs.existsSync(lockFile), 'the Keychain is not asked under the lock');
        during();
        return { found: true, token: next };
      },
    }),
  });
  // Another keyflip has the lock: the copy is left for the next reading, without an error.
  const old = savedAgy(ctx, 'a');
  const taken = () => fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'x' }));
  assert.strictEqual(await agy.renewCopy(ctx, 'a', waiting(taken)), false);
  assert.strictEqual(savedAgy(ctx, 'a'), old);
  fs.rmSync(lockFile);
  const removed = () => agy.removeCapture(ctx, 'a');
  assert.strictEqual(await agy.renewCopy(ctx, 'a', waiting(removed)), false);
  assert.ok(!fs.existsSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'a')));
  assert.deepStrictEqual(keptAgy(ctx, 'a'), []);
});

test('FAB-3513: removing an agy account leaves no copy of its login behind without a word', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const dir = path.join(ctx.configDir, 'surfaces', 'antigravity', 'c');
  // Put aside by `switch --force` as nobody's, and saved as c afterwards.
  const c = (kc.st.cur = blob('c@x.com'));
  const { aside } = await agy.switchTo(ctx, 'a', Object.assign({ force: true }, opts));
  assert.deepStrictEqual(keptAgy(ctx, null), [c]);
  kc.st.cur = c;
  await agy.capture(ctx, 'c', opts);
  const half = (pid) => path.join(dir, 'token.json.tmp-' + pid + '-1');
  for (const pid of [999999999, process.pid]) fs.writeFileSync(half(pid), c); // the first is no process
  const r = agy.removeCapture(ctx, 'c');
  assert.deepStrictEqual(
    r.stays.map((s) => s.path),
    [half(process.pid)],
  );
  assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(half(process.pid))]);
  assert.ok(!fs.existsSync(aside));
});

test('FAB-3513: an agy login whose removal was cut is still read, switched to and removed', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const file = path.join(ctx.configDir, 'surfaces', 'antigravity', 'b', 'token.json');
  const b = savedAgy(ctx, 'b');
  fs.renameSync(file, file + '.old');
  assert.strictEqual((await agy.switchTo(ctx, 'b', opts)).slug, 'b');
  assert.strictEqual(kc.st.cur, b);
  assert.deepStrictEqual(agy.removeCapture(ctx, 'b').stays, []);
  assert.ok(!fs.existsSync(path.dirname(file)));
});

test('FAB-3513: an agy switch that fails after it put a login aside says where that one is', async () => {
  const { ctx, kc, opts } = await agyTwo();
  const c = (kc.st.cur = blob('c@x.com'));
  const force = Object.assign({ force: true }, opts);
  const { read, write } = kc.adapter;
  const named = (re) => (e) => {
    assert.match(e.message, re);
    assert.ok(e.message.endsWith('. The login that was in place is kept in ' + e.kept), e.message);
    assert.ok(!/nothing was changed/i.test(e.message));
    assert.strictEqual(fs.readFileSync(path.join(e.kept, 'token.json'), 'utf8'), c);
    return true;
  };
  kc.adapter.write = async () => {
    throw new Error('denied');
  };
  await assert.rejects(agy.switchTo(ctx, 'a', force), named(/denied; the previous login is still in place/));
  // The look at what was written fails: the login of before is put back as well.
  kc.adapter.write = write;
  let n = 0;
  kc.adapter.read = async () => {
    if (++n === 2) throw new Error('no answer');
    return read();
  };
  await assert.rejects(agy.switchTo(ctx, 'a', force), named(/no answer; the previous login was put back/));
  assert.strictEqual(kc.st.cur, c);
  // The keychain takes it back and then says nothing: that is not the same as a login that could not be put back.
  n = 0;
  kc.adapter.read = async () => (++n === 1 ? read() : { found: false, error: 'no answer' });
  const mute = /the previous login was written back, but the keychain did not answer whether it is in place/;
  await assert.rejects(agy.switchTo(ctx, 'a', force), named(mute));
  assert.strictEqual(kc.st.cur, c);
});

test('FAB-3513: one refusal after a switch is asked about again before the login is held back', async () => {
  const slow = { code: 1, stdout: '', stderr: 'Authentication required' };
  for (const [answers, status, refused, runs] of [
    [[slow, null], 'ok', undefined, 2],
    [[slow, slow], 'unknown', true, 2],
    [[slow, { code: 1, stdout: '', stderr: '', timedOut: true }], 'unknown', undefined, 2],
    [[{ code: 1, stdout: '', stderr: '', timedOut: true }], 'unknown', undefined, 1],
  ]) {
    let n = 0;
    const runner = async (c, a) => answers[n++] || okRunner(0.1, 0.5)(c, a);
    const opts = { runner: runner, writeMeta: false, includeCredits: false, confirmRefusal: true };
    const r = await agyusage.readUsage(null, opts);
    assert.deepStrictEqual([r.status, r.refused, n], [status, refused, runs]);
  }
});

// ---- Qoder slot ----
function fakeQoder(ctx) {
  const file = path.join(ctx.home, '.qoder-cli', 'auth.dat');
  return {
    file,
    run: () => {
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
