// The one way to write, replace or remove a saved login (src/savedlogin.js).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as savedlogin from '../src/savedlogin.js';

const POSIX = process.platform !== 'win32';

function world() {
  const configDir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-saved-')), 'cfg');
  let n = 0;
  const ctx = { configDir, now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, n++)).toISOString() };
  const at = (name) => path.join(configDir, 'surfaces', 'tool', 'alpha', name);
  const login = {
    account: 'alpha',
    kind: 'tool',
    parts: { 'token.json': at('token.json'), 'reg.json': at('reg.json') },
  };
  const ext = {
    account: 'alpha',
    kind: 'ext',
    parts: { store: path.join(configDir, 'browser-sessions', 'alpha.ext') },
  };
  return { ctx, login, ext, at };
}
const two = (who) => ({ 'token.json': 'token of ' + who, 'reg.json': 'registration of ' + who });
const mine = { owner: 'account', holds: true };
const person = { owner: 'person', holds: true };
const textOf = (p) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};
const saved = (login) => Object.values(login.parts).map(textOf);
const kept = (w, login) => savedlogin.list(w.ctx, login.account, login.kind);
// A finished folder beside the place, as a module makes it.
function folder(w, who) {
  const dir = path.join(w.ctx.configDir, 'browser-sessions', 'alpha.ext.tmp-' + process.pid);
  fs.mkdirSync(path.join(dir, 'Local', 'nested'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Local', '000003.log'), 'state of ' + who);
  fs.writeFileSync(path.join(dir, 'Local', 'nested', 'CURRENT'), who);
  fs.writeFileSync(path.join(dir, 'Local', 'LOCK'), '');
  return { store: { folder: dir } };
}
const logOf = (dir) => textOf(path.join(dir, 'Local', '000003.log'));

// Files that nobody may read, whoever runs the tests.
function denying(denied, fn) {
  const names = ['readFileSync', 'readdirSync'];
  const real = names.map((n) => fs[n]);
  names.forEach(function (n, i) {
    fs[n] = function (p, ...rest) {
      if ((String(p) + path.sep).startsWith(denied + path.sep))
        throw Object.assign(new Error('no'), { code: 'EACCES' });
      return real[i](p, ...rest);
    };
  });
  try {
    return fn();
  } finally {
    names.forEach((n, i) => (fs[n] = real[i]));
  }
}
// The nth call of fs[name] on such a path fails.
function failing(name, on, code, fn) {
  const real = fs[name];
  let hit = 0;
  fs[name] = function (...a) {
    if (on.test(String(name === 'renameSync' ? a[1] : a[0])) && ++hit) throw Object.assign(new Error(code), { code });
    return real.apply(this, a);
  };
  try {
    return fn();
  } finally {
    fs[name] = real;
    assert.ok(hit, 'the failure was met');
  }
}

test('save(): a first login is written, private; the same one again writes nothing and keeps nothing', function () {
  const w = world();
  assert.deepStrictEqual(savedlogin.save(w.ctx, w.login, two('alpha'), mine), { ok: true, wrote: true, kept: null });
  assert.deepStrictEqual(saved(w.login), Object.values(two('alpha')));
  if (POSIX) assert.strictEqual(fs.statSync(w.at('token.json')).mode & 0o777, 0o600);
  assert.deepStrictEqual(savedlogin.save(w.ctx, w.login, two('alpha'), mine), { ok: true, wrote: false, kept: null });
  assert.deepStrictEqual(kept(w, w.login), []);
});

test('save(): not the account’s, or no sign-in in it: nothing is written, and the answer says why', function () {
  for (const before of [null, 'alpha']) {
    const w = world();
    if (before) savedlogin.save(w.ctx, w.login, two(before), mine);
    const was = saved(w.login);
    const no = [
      [two('x'), { owner: null, holds: true, why: 'its e-mail is that of a and b' }, 'unclear', /its e-mail is that/],
      [two('x'), { owner: 'jar', holds: true }, 'unclear', /not clear whose/],
      [two('x'), { owner: 'person', holds: false, why: 'it is signed out' }, 'empty', /it is signed out/],
      [{ 'token.json': '', 'reg.json': ' \n' }, person, 'empty', /no sign-in/],
      [{ 'token.json': null, 'reg.json': null }, person, 'empty', /no sign-in/],
    ];
    no.forEach(function ([next, how, reason, says]) {
      const r = savedlogin.save(w.ctx, w.login, next, how);
      assert.strictEqual(r.reason, reason);
      assert.match(r.detail, says);
      assert.match(r.detail, /login saved as alpha stays/);
    });
    assert.deepStrictEqual(saved(w.login), was);
    assert.deepStrictEqual(kept(w, w.login), []);
  }
  const w = world();
  assert.throws(
    () => savedlogin.save(w.ctx, w.login, two('x'), /** @type {any} */ ({ owner: 'person' })),
    /how\.holds/,
  );
  assert.throws(() => savedlogin.save(w.ctx, w.login, { 'token.json': 'x' }, person), /a part is missing/);
});

test('save(): every login that another one takes the place of is kept for good, also by a person’s word', function () {
  const w = world();
  for (let i = 0; i < 12; i++) assert.ok(savedlogin.save(w.ctx, w.login, two('login ' + i), i % 2 ? mine : person).ok);
  assert.deepStrictEqual(
    kept(w, w.login).map((k) => textOf(path.join(k.dir, 'token.json'))),
    Array.from({ length: 11 }, (_, i) => 'token of login ' + i),
  );
  const last = savedlogin.save(w.ctx, w.login, two('again'), person);
  assert.strictEqual(textOf(path.join(String(last.kept), 'reg.json')), 'registration of login 11');
  if (POSIX) assert.strictEqual(fs.statSync(String(last.kept)).mode & 0o777, 0o700);
  // Going back and forth between two makes no more copies than there are logins.
  const n = kept(w, w.login).length;
  for (let i = 0; i < 6; i++) savedlogin.save(w.ctx, w.login, two(i % 2 ? 'again' : 'login 3'), person);
  assert.strictEqual(kept(w, w.login).length, n + 1);
});

test('save(): of a login that is renewed over and over the last few stay, and none of the others goes for it', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('a stranger'), person);
  savedlogin.save(w.ctx, w.login, two('alpha 0'), person);
  for (let i = 1; i <= 9; i++) savedlogin.save(w.ctx, w.login, two('alpha ' + i), { ...mine, same: true });
  const texts = kept(w, w.login).map((k) => textOf(path.join(k.dir, 'token.json')));
  assert.deepStrictEqual(
    texts,
    ['a stranger', 'alpha 6', 'alpha 7', 'alpha 8'].map((x) => 'token of ' + x),
  );
  // One of those, replaced as itself now, is no longer one that may go.
  savedlogin.save(w.ctx, w.login, two('alpha 6'), person);
  savedlogin.save(w.ctx, w.login, two('b'), person);
  for (let i = 1; i <= 9; i++) savedlogin.save(w.ctx, w.login, two('b ' + i), { ...mine, same: true });
  assert.ok(kept(w, w.login).some((k) => textOf(path.join(k.dir, 'token.json')) === 'token of alpha 6'));
});

test('save(): a folder goes the same way, whole', function () {
  const w = world();
  const place = w.ext.parts.store;
  assert.strictEqual(savedlogin.save(w.ctx, w.ext, folder(w, 'alpha'), mine).wrote, true);
  assert.strictEqual(logOf(place), 'state of alpha');
  assert.strictEqual(savedlogin.save(w.ctx, w.ext, folder(w, 'alpha'), mine).wrote, false);
  const r = savedlogin.save(w.ctx, w.ext, folder(w, 'beta'), person);
  assert.strictEqual(logOf(place), 'state of beta');
  assert.strictEqual(logOf(path.join(String(r.kept), 'store')), 'state of alpha');
  assert.strictEqual(textOf(path.join(String(r.kept), 'store', 'Local', 'nested', 'CURRENT')), 'alpha');
  assert.ok(!fs.existsSync(place + '.old'));
});

test('save(): whatever state the old files are in and whichever step fails, no login that was there is lost', function () {
  const states = {
    whole: () => {},
    'one part gone': (w) => fs.rmSync(w.at('reg.json')),
    'half a token': (w) => fs.writeFileSync(w.at('token.json'), 'tok'),
    'one part empty': (w) => fs.writeFileSync(w.at('reg.json'), ''),
  };
  const fails = {
    none: (_, fn) => fn(),
    'token not to be read': (w, fn) => denying(w.at('token.json'), fn),
    'registration not to be read': (w, fn) =>
      textOf(w.at('reg.json')) === null ? fn() : denying(w.at('reg.json'), fn),
    'kept copies not to be listed': (w, fn) => denying(savedlogin.keptDir(w.ctx, 'alpha', 'tool'), fn),
    'no room for a copy': (_, fn) => failing('writeFileSync', /unfinished-/, 'ENOSPC', fn),
    'the copy gets no name': (_, fn) => failing('renameSync', /kept-logins.*Z$/, 'EIO', fn),
    'no room for the new one': (_, fn) => failing('writeFileSync', /reg\.json\.tmp-/, 'ENOSPC', fn),
  };
  for (const [s, make] of Object.entries(states))
    for (const [f, run] of Object.entries(fails))
      for (const how of [person, mine, { ...mine, same: true }]) {
        const w = world();
        savedlogin.save(w.ctx, w.login, two('first'), person);
        savedlogin.save(w.ctx, w.login, two('alpha'), person); // so that there are kept copies already
        make(w);
        const had = saved(w.login).filter(Boolean);
        const r = run(w, () => savedlogin.save(w.ctx, w.login, two('new'), how));
        const what = [s, f, JSON.stringify(how)].join(', ');
        const now = saved(w.login);
        const all = now.concat(
          ...kept(w, w.login).map((k) => ['token.json', 'reg.json'].map((n) => textOf(path.join(k.dir, n)))),
        );
        had.concat(Object.values(two('first'))).forEach((t) => assert.ok(all.includes(t), what + ': ' + t));
        assert.strictEqual(r.ok, f === 'none' || (f.startsWith('registration') && s === 'one part gone'), what);
        if (r.ok) assert.deepStrictEqual(now, Object.values(two('new')), what);
        else {
          assert.deepStrictEqual(now.filter(Boolean), had, what + ': as it was');
          assert.ok(['unreadable', 'not-kept', 'not-written'].includes(r.reason), what + r.reason);
          assert.match(r.detail, /alpha stays, and the new one was not saved: /);
        }
        assert.deepStrictEqual(
          fs.readdirSync(path.dirname(w.at('x'))).filter((n) => /tmp|old/.test(n)),
          [],
          what,
        );
      }
});

test('save(): a folder that cannot be moved in, or was cut on the way, leaves the old one in place', function () {
  const w = world();
  const place = w.ext.parts.store;
  savedlogin.save(w.ctx, w.ext, folder(w, 'alpha'), mine);
  const r = failing('renameSync', /alpha\.ext$/, 'EPERM', function () {
    // only the new one: the way back is a rename to the same name
    const real = fs.renameSync;
    fs.renameSync = (a, b) => (/\.old$/.test(a) ? fs.cpSync(a, b, { recursive: true }) : real(a, b));
    try {
      return savedlogin.save(w.ctx, w.ext, folder(w, 'beta'), person);
    } finally {
      fs.renameSync = real;
    }
  });
  assert.strictEqual(r.reason, 'not-written');
  assert.strictEqual(logOf(place), 'state of alpha');
  // Cut between the two renames: the next run finds it, and keeps it.
  fs.rmSync(place + '.old', { recursive: true, force: true });
  fs.renameSync(place, place + '.old');
  assert.strictEqual(
    logOf(path.join(String(savedlogin.save(w.ctx, w.ext, folder(w, 'gamma'), person).kept), 'store')),
    'state of alpha',
  );
  // Both names there, from a version that kept no copies.
  fs.cpSync(place, place + '.old', { recursive: true });
  fs.writeFileSync(path.join(place + '.old', 'Local', '000003.log'), 'state of delta');
  assert.ok(savedlogin.save(w.ctx, w.ext, folder(w, 'epsilon'), person).ok);
  assert.ok(kept(w, w.ext).some((k) => logOf(path.join(k.dir, 'store')) === 'state of delta'));
});

test('save(): an `.old` folder that is in the way is no way back, and a new folder that came in vain is not lost', function () {
  const w = world();
  const place = w.ext.parts.store;
  savedlogin.save(w.ctx, w.ext, folder(w, 'alpha'), mine);
  // From an older version, and a program has a file of it open.
  fs.cpSync(place, place + '.old', { recursive: true });
  fs.writeFileSync(path.join(place + '.old', 'Local', '000003.log'), 'state of delta');
  const next = folder(w, 'beta');
  const r = failing('rmSync', /alpha\.ext\.old$/, 'EBUSY', () => savedlogin.save(w.ctx, w.ext, next, person));
  assert.strictEqual(r.reason, 'not-written');
  assert.match(String(r.detail), /alpha\.ext\.old is in the way and cannot be removed \(EBUSY\)/);
  assert.deepStrictEqual([place, place + '.old', next.store.folder].map(logOf), [
    'state of alpha',
    'state of delta',
    'state of beta',
  ]);
  fs.rmSync(place + '.old', { recursive: true });
  // Two folders that belong together: the second one cannot get its place.
  const both = { ...w.ext, parts: { ...w.ext.parts, zwei: place + '2' } };
  const other = path.join(w.ctx.configDir, 'browser-sessions', 'zwei');
  fs.cpSync(next.store.folder, other, { recursive: true });
  const parts = { ...next, zwei: { folder: other } };
  const no = failing('renameSync', /alpha\.ext2$/, 'EIO', () => savedlogin.save(w.ctx, both, parts, person));
  assert.strictEqual(no.reason, 'not-written');
  assert.deepStrictEqual([place, next.store.folder, other].map(logOf), [
    'state of alpha',
    'state of beta',
    'state of beta',
  ]);
  assert.ok(!fs.existsSync(place + '.old') && !fs.existsSync(place + '2'));
});

test('save(): a part that the new login does not have does not come back, and a clock that goes back deletes no new copy', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('alpha'), person);
  const r = savedlogin.save(w.ctx, w.login, { 'token.json': 'token of beta', 'reg.json': null }, person);
  assert.ok(r.ok && !fs.existsSync(w.at('reg.json') + '.old'));
  assert.ok(savedlogin.save(w.ctx, w.login, { 'token.json': 'token of beta', 'reg.json': null }, person).ok);
  assert.deepStrictEqual(saved(w.login), ['token of beta', null]);
  for (let i = 0; i < 5; i++) savedlogin.save(w.ctx, w.login, two('v' + i), { ...mine, same: true });
  w.ctx.now = () => '2020-01-01T00:00:00.000Z';
  const last = savedlogin.save(w.ctx, w.login, two('v9'), { ...mine, same: true });
  assert.strictEqual(textOf(path.join(String(last.kept), 'token.json')), 'token of v4');
});

test('a kept copy counts only when it reads back as the login that is there', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('alpha'), person);
  // A disk that takes a part of it and says nothing.
  const real = fs.writeFileSync;
  fs.writeFileSync = (p, data, ...rest) =>
    real(p, /unfinished-/.test(String(p)) ? String(data).slice(0, 3) : data, ...rest);
  let r;
  try {
    r = savedlogin.save(w.ctx, w.login, two('beta'), person);
  } finally {
    fs.writeFileSync = real;
  }
  assert.strictEqual(r.reason, 'not-kept');
  assert.deepStrictEqual(saved(w.login), Object.values(two('alpha')));
  // One that was damaged since is no copy to rely on: the login is copied again.
  const first = savedlogin.save(w.ctx, w.login, two('beta'), person).kept;
  fs.writeFileSync(path.join(String(first), 'token.json'), 'to');
  savedlogin.save(w.ctx, w.login, two('alpha'), person);
  const again = savedlogin.save(w.ctx, w.login, two('beta'), person).kept;
  assert.notStrictEqual(again, first);
  assert.strictEqual(textOf(path.join(String(again), 'token.json')), 'token of alpha');
});

test('saveAll(): logins that belong together are written all, or none', function () {
  const w = world();
  const other = {
    account: 'beta',
    kind: 'tool',
    parts: { 'token.json': path.join(w.ctx.configDir, 'surfaces', 'tool', 'beta', 'token.json') },
  };
  const items = (who, how) => [
    { login: w.login, next: two(who), how: how },
    { login: other, next: { 'token.json': 'beta ' + who }, how: person },
  ];
  assert.deepStrictEqual(savedlogin.saveAll(w.ctx, items('1', person)).saved, [
    { wrote: true, kept: null },
    { wrote: true, kept: null },
  ]);
  const all = () => saved(w.login).concat(saved(other));
  const was = all();
  const no = [
    denying(other.parts['token.json'], () => savedlogin.saveAll(w.ctx, items('2', person))),
    savedlogin.saveAll(w.ctx, items('2', { owner: null, holds: true })),
    savedlogin.saveAll(
      w.ctx,
      items('2', person)
        .reverse()
        .concat({ login: other, next: { 'token.json': '' }, how: person }),
    ),
    failing('renameSync', /beta.token\.json$/, 'EIO', () =>
      failing('writeFileSync', /beta.token\.json$/, 'EIO', () => savedlogin.saveAll(w.ctx, items('2', person))),
    ),
  ];
  assert.deepStrictEqual(
    no.map((r) => r.reason),
    ['unreadable', 'unclear', 'empty', 'not-written'],
  );
  assert.match(String(no[0].detail), /^the tool login saved as beta stays/);
  assert.deepStrictEqual(all(), was);
  // It is named that could not be written, not the last one.
  const first = failing('renameSync', /alpha.token\.json$/, 'EIO', () =>
    failing('writeFileSync', /alpha.token\.json$/, 'EIO', () => savedlogin.saveAll(w.ctx, items('2', person))),
  );
  assert.match(
    String(first.detail),
    /saved as alpha stays, .*could not be put back\. What was there is in .*kept-logins/,
  );
  // The same when its new file cannot even be prepared: the disk is full before anything is moved.
  const before = all();
  const full = failing('writeFileSync', /alpha.*token\.json.+/, 'ENOSPC', () =>
    savedlogin.saveAll(w.ctx, items('3', person)),
  );
  assert.match(String(full.detail), /saved as alpha stays, .*ENOSPC/);
  assert.deepStrictEqual(all(), before);
});

test('keep(): a login that is about to be written over in a program is copied, or the answer is no', function () {
  const w = world();
  const r = savedlogin.keep(w.ctx, null, 'app', { 'app.json': 'tokens', cookies: Buffer.from('cookies') });
  assert.ok(r.ok && String(r.kept).includes(path.join('kept-logins', '.unknown', 'app')));
  assert.strictEqual(textOf(path.join(String(r.kept), 'cookies')), 'cookies');
  assert.strictEqual(savedlogin.keep(w.ctx, null, 'app', { 'app.json': 'tokens', cookies: 'cookies' }).kept, r.kept);
  assert.deepStrictEqual(savedlogin.keep(w.ctx, null, 'app', { 'app.json': '', cookies: null }), {
    ok: true,
    kept: null,
  });
  const no = failing('writeFileSync', /unfinished-/, 'ENOSPC', () =>
    savedlogin.keep(w.ctx, null, 'app', { cookies: 'x' }),
  );
  assert.deepStrictEqual([no.ok, no.reason], [false, 'not-kept']);
  const root = path.join(w.ctx.configDir, savedlogin.ROOT);
  fs.rmSync(root, { recursive: true });
  fs.writeFileSync(root, 'a file in the way');
  assert.strictEqual(savedlogin.keep(w.ctx, null, 'app', { cookies: 'x' }).reason, 'not-kept');
  savedlogin.save(w.ctx, w.login, two('1'), person);
  assert.strictEqual(savedlogin.save(w.ctx, w.login, two('2'), person).reason, 'not-kept');
});

test('remove(): by a person the login goes, and what may be the only copy of another stays and is named', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('a stranger'), person);
  savedlogin.save(w.ctx, w.login, two('alpha 0'), person);
  savedlogin.save(w.ctx, w.login, two('alpha 1'), { ...mine, same: true });
  const r = savedlogin.remove(w.ctx, w.login, { person: true });
  assert.deepStrictEqual(saved(w.login), [null, null]);
  assert.strictEqual(r.stays.length, 1);
  assert.strictEqual(textOf(path.join(r.stays[0].path, 'token.json')), 'token of a stranger');
  assert.strictEqual(kept(w, w.login).length, 1);
  // Without a person's word it is moved, not deleted; and not at all when it cannot be read.
  savedlogin.save(w.ctx, w.login, two('alpha 2'), person);
  const no = denying(w.at('token.json'), () => savedlogin.remove(w.ctx, w.login, { person: false }));
  assert.strictEqual(no.reason, 'unreadable');
  assert.strictEqual(textOf(w.at('token.json')), 'token of alpha 2');
  const dir = path.dirname(w.at('x'));
  fs.writeFileSync(path.join(dir, 'meta.json'), '{}');
  const moved = savedlogin.remove(w.ctx, [w.login], { person: false, folder: dir });
  assert.ok(!fs.existsSync(dir));
  assert.strictEqual(textOf(path.join(String(moved.kept), 'token.json')), 'token of alpha 2');
  assert.deepStrictEqual(saved(w.login), [null, null]);
});

test('remove(): of several logins all go, or none', function () {
  const w = world();
  const other = {
    account: 'beta',
    kind: 'tool',
    parts: { 'token.json': path.join(w.ctx.configDir, 'b', 'token.json') },
  };
  savedlogin.save(w.ctx, w.login, two('alpha'), person);
  savedlogin.save(w.ctx, other, { 'token.json': 'token of beta' }, person);
  const all = () => saved(w.login).concat(saved(other));
  const was = all();
  for (const how of [{ person: true }, { person: false }])
    for (const [name, on] of /** @type {[string, RegExp][]} */ ([
      ['renameSync', /b.token\.json\.old$/],
      ['rmSync', /alpha.token\.json\.old$/],
    ])) {
      // The first time that name is removed is the look for a left over one: nothing is there then.
      const r = failing(name, on, 'EPERM', () => savedlogin.remove(w.ctx, [w.login, other], how));
      assert.deepStrictEqual([r.ok, all()], [false, was], name);
      assert.match(String(r.detail), /could not be removed \(EPERM\)/);
    }
  // One is gone already when the next cannot be deleted: the answer names it.
  const real = fs.rmSync;
  fs.rmSync = function (p, o) {
    if (/b.token\.json\.old$/.test(String(p)) && fs.existsSync(p))
      throw Object.assign(new Error('x'), { code: 'EPERM' });
    return real(p, o);
  };
  let r;
  try {
    r = savedlogin.remove(w.ctx, [w.login, other], { person: true });
  } finally {
    fs.rmSync = real;
  }
  assert.strictEqual(r.reason, 'not-removed');
  assert.match(String(r.detail), /EPERM at .*; removed: .*alpha.token\.json, .*alpha.reg\.json/);
  assert.deepStrictEqual(all(), [null, null, 'token of beta']);
});

test('list(): a copy that says nothing about itself counts as one that may be the only one; an unfinished one is none', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('alpha 0'), person);
  savedlogin.save(w.ctx, w.login, two('alpha 1'), { ...mine, same: true });
  fs.writeFileSync(path.join(kept(w, w.login)[0].dir, savedlogin.NOTE), '{"ren');
  const base = savedlogin.keptDir(w.ctx, 'alpha', 'tool');
  fs.mkdirSync(path.join(base, '.unfinished-999999999-ab'));
  for (let i = 2; i < 9; i++) savedlogin.save(w.ctx, w.login, two('alpha ' + i), { ...mine, same: true });
  assert.ok(!fs.existsSync(path.join(base, '.unfinished-999999999-ab')));
  assert.strictEqual(kept(w, w.login).length, 1 + savedlogin.KEEP_RENEWED);
  assert.strictEqual(savedlogin.remove(w.ctx, w.login, { person: true }).stays.length, 1);
});

const put = function (p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  return p;
};

test('remove(): the half copies of a run that died go with the login; those of a running process stay and are named', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('alpha'), person);
  const halves = (pid) => [
    put(path.join(savedlogin.keptDir(w.ctx, 'alpha', 'tool'), '.unfinished-' + pid + '-ab', 'token.json'), 'half'),
    put(path.join(savedlogin.keptDir(w.ctx, null, 'tool'), '.unfinished-' + pid + '-ab', 'token.json'), 'half'),
    put(w.at('token.json.tmp-' + pid + '-1'), 'half'),
  ];
  const dead = halves(999999999); // no process has this number
  const alive = halves(process.pid);
  put(w.at('meta.json'), '{}');
  const dir = path.dirname(w.at('x'));
  const r = savedlogin.remove(w.ctx, w.login, { person: true, folder: dir });
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(dead.map(textOf), [null, null, null]);
  assert.deepStrictEqual(alive.map(textOf), ['half', 'half', 'half']);
  const named = [path.dirname(alive[0]), path.dirname(alive[1]), alive[2]];
  assert.deepStrictEqual(r.stays.map((s) => s.path).sort(), named.sort());
  r.stays.forEach((s) => assert.match(s.why, /still running/));
  assert.deepStrictEqual(fs.readdirSync(dir), [path.basename(alive[2])], 'all the rest of the folder goes');
});

test('remove(): a copy of nobody’s that is this very login goes too, any other one is named; no empty folder is left', function () {
  const w = world();
  for (const who of ['alpha 0', 'alpha 1']) savedlogin.keep(w.ctx, null, 'tool', two(who));
  savedlogin.save(w.ctx, w.login, two('alpha 0'), person);
  savedlogin.save(w.ctx, w.login, two('alpha 1'), { ...mine, same: true });
  assert.deepStrictEqual(savedlogin.remove(w.ctx, w.login, { person: true }).stays, []);
  assert.deepStrictEqual(fs.readdirSync(path.join(w.ctx.configDir, savedlogin.ROOT)), []);

  savedlogin.keep(w.ctx, null, 'tool', two('a stranger'));
  savedlogin.save(w.ctx, w.login, two('alpha 2'), person);
  const { stays } = savedlogin.remove(w.ctx, w.login, { person: true });
  assert.strictEqual(stays.length, 1);
  assert.strictEqual(stays[0].path, savedlogin.keptDir(w.ctx, null, 'tool'));
  assert.match(stays[0].why, /^1 tool login\(s\).*do not say whose/);
  assert.strictEqual(savedlogin.list(w.ctx, null, 'tool').length, 1);
});

test('remove(): the kept copies are listed before the login goes, and what fails after it is named', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('alpha 0'), person);
  savedlogin.save(w.ctx, w.login, two('alpha 1'), { ...mine, same: true });
  const no = denying(savedlogin.keptDir(w.ctx, 'alpha', 'tool'), () =>
    savedlogin.remove(w.ctx, w.login, { person: true }),
  );
  assert.deepStrictEqual([no.ok, no.reason], [false, 'unreadable']);
  assert.deepStrictEqual(saved(w.login), Object.values(two('alpha 1')), 'not removed, as it says');

  const copy = kept(w, w.login)[0].dir;
  const dir = path.dirname(w.at('x'));
  const r = failing('rmSync', /(?:kept-logins.*Z|tool.alpha)$/, 'EACCES', () =>
    savedlogin.remove(w.ctx, w.login, { person: true, folder: dir }),
  );
  assert.strictEqual(r.ok, true);
  assert.deepStrictEqual(saved(w.login), [null, null]);
  const why = 'could not be removed (EACCES)';
  assert.deepStrictEqual(r.stays, [
    { path: copy, why: why },
    { path: dir, why: why },
  ]);
});

test('placeNow(): the login of a removal that was cut is found under its `.old` name, and the next removal ends it', function () {
  const w = world();
  savedlogin.save(w.ctx, w.login, two('alpha'), person);
  const p = w.at('token.json');
  assert.strictEqual(savedlogin.placeNow(p), p);
  fs.renameSync(p, p + '.old');
  assert.strictEqual(savedlogin.placeNow(p), p + '.old');
  assert.strictEqual(savedlogin.placeNow(w.at('none.json')), w.at('none.json'));
  assert.ok(savedlogin.remove(w.ctx, w.login, { person: true }).ok);
  assert.deepStrictEqual(fs.readdirSync(path.dirname(p)), []);
});

test('renew(): a reading writes under the lock, and only over the login it knew', function () {
  const w = world();
  const lockFile = path.join(w.ctx.configDir, '.lock');
  const write = function () {
    assert.ok(fs.existsSync(lockFile), 'the lock is held');
    return savedlogin.save(w.ctx, w.login, two('alpha 1'), { ...mine, same: true }).wrote;
  };
  assert.strictEqual(savedlogin.markOf(w.login), null);
  assert.strictEqual(savedlogin.renew(w.ctx, w.login, null, write), null, 'there was none');

  savedlogin.save(w.ctx, w.login, two('alpha 0'), person);
  const was = savedlogin.markOf(w.login);
  assert.ok(was && !was.includes('token of'), 'the mark does not hold the login');
  // Another keyflip has the lock.
  put(lockFile, JSON.stringify({ pid: process.pid, at: Date.now(), token: 'x' }));
  assert.strictEqual(savedlogin.renew(w.ctx, w.login, was, write), null);
  assert.deepStrictEqual(saved(w.login), Object.values(two('alpha 0')));
  fs.rmSync(lockFile);

  assert.strictEqual(savedlogin.renew(w.ctx, w.login, was, write), true);
  assert.ok(!fs.existsSync(lockFile), 'and let go');
  assert.strictEqual(savedlogin.renew(w.ctx, w.login, was, write), null, 'another one is there now');
  const now = savedlogin.markOf(w.login);
  savedlogin.remove(w.ctx, w.login, { person: true });
  assert.strictEqual(savedlogin.renew(w.ctx, w.login, now, write), null, 'it was removed');
  assert.deepStrictEqual(saved(w.login), [null, null]);
});

test('tellKept(): names the copy, and no more says that nothing was changed', function () {
  const e = Object.assign(new Error('not switched, nothing was changed: x. Nothing was changed.'), { code: 'X' });
  assert.strictEqual(savedlogin.tellKept(e, null), e);
  assert.match(e.message, /nothing was changed: x/);
  const told = savedlogin.tellKept(e, '/made-up/copy');
  assert.deepStrictEqual([told === e, told.code, told.kept], [true, 'X', '/made-up/copy']);
  assert.strictEqual(
    told.message,
    'not switched, the login in place was not changed: x. The login in place was not changed. ' +
      'The login that was in place is kept in /made-up/copy',
  );
});
