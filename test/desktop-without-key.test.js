// Background switches of the desktop app on a Mac without the Keychain key (desktop.switchWithoutKeychain, FAB-4800).
// Made-up accounts and values only. A stub stands for sqlite3: a cookie file here is one line of text that says when its
// sessionKey was made. The one thing that must never happen: a login saved under another account's name.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, writeClaude } from './helpers.js';
import * as agentswitch from '../src/agentswitch.js';
import * as appauth from '../src/appauth.js';
import * as appsignin from '../src/appsignin.js';
import * as config from '../src/config.js';
import * as desktoprestart from '../src/desktoprestart.js';
import * as journal from '../src/kfagent/journal.js';
import * as lock from '../src/lock.js';
import * as profiles from '../src/profiles.js';

delete process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT;
delete process.env.KEYFLIP_SAFE_STORAGE_PW;

const DAY = 86400e3;
const NOW = Date.now();
const uuid = (c, n) => [c.repeat(8), c.repeat(4), '4' + c.repeat(3), '8' + c.repeat(3), String(n).repeat(12)].join('-');
const IDS = {
  'acct-a': { org: uuid('a', 1), account: uuid('a', 2) },
  'acct-b': { org: uuid('b', 1), account: uuid('b', 2) },
};
const AGE = { 'acct-a': 5, 'acct-b': 3 };
const madeAt = (n) => NOW - AGE[n] * DAY;
const jar = (at, rest) => 'sessionKey FAKE made=' + at + (rest || '');
const token = (n) => Buffer.from('v10 FAKE token of ' + n).toString('base64');

function sqlite(args) {
  const all = args.join(' ');
  const copy = /^(.*) \.backup "(.*)"$/.exec(all);
  if (copy) {
    fs.copyFileSync(copy[1], copy[2]);
    return { code: 0, stdout: '', stderr: '' };
  }
  const made = /made=(\d+)/.exec(fs.readFileSync(/file:(.*?)\?mode=ro/.exec(all)[1], 'utf8'));
  const us = (ms) => String((ms + 11644473600e3) * 1000);
  let out = '';
  if (/count\(\*\)/.test(all)) out = made ? '1' : '0';
  else if (made && /creation_utc/.test(all)) out = us(+made[1]) + '\t' + us(+made[1] + 28 * DAY);
  else if (made) out = 'sessionKey\t' + us(+made[1] + 28 * DAY);
  return { code: 0, stdout: out + '\n', stderr: '' };
}
function stamp(ms) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  const day = [d.getFullYear(), p(d.getMonth() + 1), p(d.getDate())].join('-');
  return day + ' ' + [p(d.getHours()), p(d.getMinutes()), p(d.getSeconds())].join(':');
}
const listLine = (n, org) =>
  '[info] [LocalSessionManager] Initialization succeeded \u2014 accountId=' +
  IDS[n].account +
  ', orgId=' +
  (org || IDS[n].org) +
  ', existingSessions=0';
const moveLine = (n) =>
  n
    ? '[info] [account] Login-state transition (loggedOut: true \u2192 false, uuid: null \u2192 ' + IDS[n].account + ')'
    : '[info] [account] Login-state transition (loggedOut: false \u2192 true, uuid: ' +
      IDS['acct-a'].account +
      ' \u2192 null)';

// The app is open and on acct-a; both accounts are saved. The app's token is newer than the saved one.
function mac(t, o) {
  o = Object.assign({ on: true }, o);
  const s = { asked: 0, told: [], quits: 0, running: true, sessions: [] };
  const ctx = makeCtx({
    platform: 'darwin',
    appDataDir: true,
    run: function (cmd, args) {
      if (/security$/.test(cmd)) s.asked++;
      return cmd === 'sqlite3' ? sqlite(args) : { code: 1, stdout: '', stderr: '' };
    },
  });
  ctx.fetch = null;
  ctx.claudeLogPath = path.join(ctx.home, 'main.log');
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  writeClaude(ctx, { oauthAccount: { emailAddress: 'b@example.test' }, userID: 'u-b' });
  if (o.on) config.set(ctx, 'desktop.switchWithoutKeychain', true);
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.mkdirSync(ctx.appDataDir, { recursive: true });
  for (const n of Object.keys(IDS)) {
    profiles.write(ctx.configDir, {
      name: n,
      email: n + '@example.test',
      userID: 'u-' + n,
      oauthAccount: { organizationUuid: IDS[n].org, accountUuid: IDS[n].account },
    });
    fs.writeFileSync(appauth.profilePath(ctx, n), JSON.stringify({ 'oauth:tokenCacheV2': token(n) }));
    fs.writeFileSync(appauth.profileCookiesPath(ctx, n), jar(madeAt(n)));
  }
  s.ctx = ctx;
  s.live = path.join(ctx.appDataDir, 'Cookies');
  s.config = path.join(ctx.appDataDir, 'config.json');
  s.log = (ms, line) => fs.appendFileSync(ctx.claudeLogPath, stamp(ms) + ' ' + line + '\n');
  s.uses = function (n, ms) {
    const cfg = JSON.parse(fs.readFileSync(s.config, 'utf8'));
    cfg['dxt:allowlistLastUpdated:' + IDS[n].org] = new Date(ms).toISOString();
    fs.writeFileSync(s.config, JSON.stringify(cfg));
  };
  fs.writeFileSync(s.config, JSON.stringify({ 'oauth:tokenCacheV2': token('acct-a renewed') }));
  fs.writeFileSync(s.live, jar(madeAt('acct-a'), ' renewed'));
  s.uses('acct-b', NOW - 2 * DAY);
  s.uses('acct-a', NOW - 3600e3);
  s.log(NOW - 2 * DAY, listLine('acct-b'));
  s.log(NOW - DAY, moveLine('acct-a'));
  s.log(NOW - 3600e3, listLine('acct-a'));
  s.token = function (what) {
    const cfg = JSON.parse(fs.readFileSync(s.config, 'utf8'));
    fs.writeFileSync(s.config, JSON.stringify(Object.assign(cfg, { 'oauth:tokenCacheV2': token(what) })));
  };
  s.saved = () =>
    Object.keys(IDS).map((n) =>
      [appauth.profilePath(ctx, n), appauth.profileCookiesPath(ctx, n)].map((f) => fs.readFileSync(f, 'utf8')),
    );
  s.appFiles = () => [s.config, s.live].map((f) => fs.readFileSync(f, 'utf8'));
  s.request = (more) =>
    desktoprestart.request(
      ctx,
      Object.assign(
        { kind: 'account', target: 'acct-b', reason: 'app quota', source: 'desktop-quota', from: 'acct-a' },
        more,
      ),
    );
  s.pass = (more) =>
    desktoprestart.processPending(
      ctx,
      Object.assign(
        {
          notify: async (_event, message) => void s.told.push(message),
          gate: false,
          ui: null,
          resume: null,
          notice: null,
          waitMs: 1,
          openWaitMs: 1,
          pollMs: 1,
          toldPolls: 2,
          toldPollMs: 1,
          signedIn: async () => true,
          isRunning: () => s.running,
          quit: async function () {
            s.quits++;
            s.running = false;
            if (o.atQuit) o.atQuit(s);
          },
          open: async function () {
            s.running = true;
            if (o.atOpen) return o.atOpen(s);
            const on = /token of acct-b/.test(Buffer.from(JSON.parse(s.appFiles()[0])['oauth:tokenCacheV2'], 'base64'))
              ? 'acct-b'
              : 'acct-a';
            s.log(Date.now(), listLine(on));
            s.uses(on, Date.now());
          },
        },
        more,
      ),
    );
  s.work = function (status) {
    const dir = path.join(ctx.home, '.claude', 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, process.pid + '.json'),
      JSON.stringify({ pid: process.pid, entrypoint: 'claude-desktop', status: status, hostSessionId: 'local_x' }),
    );
  };
  return s;
}

// What makes it uncertain which account the app is on.
const DOUBTS = {
  'a sign-in that is not saved': (s) => fs.writeFileSync(s.live, jar(NOW - 1000)),
  'one sign-in saved for two accounts': (s) =>
    fs.writeFileSync(appauth.profileCookiesPath(s.ctx, 'acct-b'), jar(madeAt('acct-a'))),
  'a log that says nothing': (s) => fs.writeFileSync(s.ctx.claudeLogPath, ''),
  'a log without the organization': (s) => s.log(NOW - 1000, moveLine('acct-a')),
  'another account in the log': (s) => s.log(NOW - 1000, listLine('acct-b')),
  'another account, and the cookies are not written yet': (s) => s.log(NOW - 1000, moveLine('acct-b')),
  'signed out in the log': (s) => s.log(NOW - 1000, moveLine(null)),
  'another organization of the same account in the log': (s) => s.log(NOW - 1000, listLine('acct-a', uuid('c', 1))),
  'another account of the same organization in the log': (s) =>
    s.log(NOW - 1000, listLine('acct-b', IDS['acct-a'].org)),
  'another organization in the log and in the list': function (s) {
    s.log(NOW - 1000, listLine('acct-a', uuid('c', 1)));
    IDS.other = { org: uuid('c', 1) };
    s.uses('other', NOW - 1000);
    delete IDS.other;
  },
  'another organization in the app\u2019s list': (s) => s.uses('acct-b', NOW - 1000),
  'no list of organizations': (s) => fs.writeFileSync(s.config, JSON.stringify({ 'oauth:tokenCacheV2': token('x') })),
  'a list whose dates cannot be read': (s) =>
    fs.writeFileSync(
      s.config,
      JSON.stringify({ 'oauth:tokenCacheV2': token('x'), ['dxt:allowlistLastUpdated:' + IDS['acct-a'].org]: 'soon' }),
    ),
  'a list that is damaged': (s) => fs.writeFileSync(s.config, fs.readFileSync(s.config, 'utf8').slice(0, -20)),
  // The clock was set back: what the log says last has an older time than the sign-in.
  'a last line that is older than the sign-in': (s) =>
    s.log(madeAt('acct-a') - 3600e3, listLine('acct-a', uuid('c', 1))),
  'the same account in the log, but only before the sign-in': (s) =>
    s.log(madeAt('acct-a') - 3600e3, listLine('acct-a')),
  'the token of another saved account beside the cookies': function (s) {
    const cfg = JSON.parse(fs.readFileSync(s.config, 'utf8'));
    fs.writeFileSync(s.config, JSON.stringify(Object.assign(cfg, { 'oauth:tokenCacheV2': token('acct-b') })));
  },
  // A person signed in to the other account; the app went on with the cookies it had, beside a token nobody saved.
  'a sign-in to another account that the cookies know nothing of': function (s) {
    s.log(NOW - 600e3, moveLine('acct-b'));
    s.log(NOW - 590e3, listLine('acct-b'));
    s.token('acct-b by hand');
    s.log(NOW - 300e3, listLine('acct-a'));
  },
  'two organizations with the same date': (s) => s.uses('acct-b', NOW - 3600e3),
  'a saved account without an id': (s) =>
    profiles.write(s.ctx.configDir, { name: 'acct-a', email: 'a@example.test', userID: 'u-a', oauthAccount: {} }),
};

test('the account is named only when the sign-in, the log and the list of organizations agree', function (t) {
  assert.deepStrictEqual(appsignin.certainAccount(mac(t).ctx), { account: 'acct-a' });
  for (const [what, make] of Object.entries(DOUBTS)) {
    const s = mac(t);
    make(s);
    const r = appsignin.certainAccount(s.ctx);
    assert.strictEqual(r.account, undefined, what);
    assert.ok(r.why && !/acct-|FAKE|[0-9a-f]{8}-/.test(r.why), what + ': ' + r.why);
  }
});

test('another account in the log before the last switch or sign-in is no doubt, one after it is', async function (t) {
  const named = (s) => appsignin.certainAccount(s.ctx).account;
  const byHand = function (s, ms) {
    s.log(ms, moveLine('acct-b'));
    s.log(ms, listLine('acct-b'));
    s.token('acct-b by hand');
    s.log(ms + 5000, listLine('acct-a'));
  };
  const s = mac(t);
  byHand(s, NOW - 600e3);
  assert.strictEqual(named(s), undefined);
  s.log(NOW - 100e3, moveLine('acct-a'));
  s.log(NOW - 100e3, listLine('acct-a'));
  assert.strictEqual(named(s), 'acct-a', 'the person signed in to it again');

  const same = mac(t);
  byHand(same, NOW - 600e3);
  same.token('acct-a');
  assert.strictEqual(named(same), 'acct-a', 'the token is the saved one of the same account');

  for (const back of [0, 3600e3]) {
    const p = mac(t);
    byHand(p, NOW - 600e3);
    assert.strictEqual(appauth.applyFromProfile(p.ctx, 'acct-a').ok, true);
    p.log(NOW - 60e3, listLine('acct-a'));
    p.token('acct-a renewed again');
    p.uses('acct-a', NOW);
    assert.strictEqual(named(p), 'acct-a', 'keyflip put it there after that');
    const log = fs.readFileSync(p.ctx.claudeLogPath, 'utf8');
    p.log(NOW - back, listLine('acct-b')); // after a switch its first list is enough
    p.log(NOW - back, listLine('acct-a'));
    assert.strictEqual(named(p), undefined, 'a list of another account after the switch, ' + back);
    fs.writeFileSync(p.ctx.claudeLogPath, log);
    byHand(p, NOW - back); // also with a clock that was set back
    assert.strictEqual(named(p), undefined, 'a sign-in after the switch, ' + back);
  }
});

test('a log that does not reach back to the last known sign-in is no proof, whatever it still says', async function (t) {
  const named = (s) => appsignin.certainAccount(s.ctx).account;
  const lines = (s) => fs.readFileSync(s.ctx.claudeLogPath, 'utf8').split('\n').filter(Boolean);
  const keep = (s, from) => fs.writeFileSync(s.ctx.claudeLogPath, lines(s).slice(from).join('\n') + '\n');

  // keyflip put acct-a there; a person used acct-b since; the log was cut, so that acct-b is not in it any more.
  const cut = mac(t);
  assert.strictEqual(appauth.applyFromProfile(cut.ctx, 'acct-a').ok, true);
  cut.log(NOW - 1800e3, listLine('acct-b'));
  cut.token('acct-b by hand');
  cut.log(NOW - 60e3, listLine('acct-a'));
  keep(cut, -1);
  assert.strictEqual(named(cut), undefined);
  cut.token('acct-a');
  assert.strictEqual(named(cut), 'acct-a', 'the token is the saved one');

  // No switch by this keyflip yet: a list of another account counts, and so does a log without a sign-in.
  const old = mac(t);
  fs.writeFileSync(old.ctx.claudeLogPath, '');
  old.log(NOW - 1800e3, listLine('acct-b'));
  old.log(NOW - 60e3, listLine('acct-a'));
  assert.strictEqual(named(old), undefined);
  keep(old, -1);
  assert.strictEqual(named(old), undefined);
  old.log(NOW - 50e3, moveLine('acct-a'));
  old.log(NOW - 40e3, listLine('acct-a'));
  assert.strictEqual(named(old), 'acct-a', 'signed in to it by hand');

  // A long log is read back to the switch.
  const long = mac(t);
  assert.strictEqual(appauth.applyFromProfile(long.ctx, 'acct-a').ok, true);
  long.token('acct-a renewed again');
  fs.appendFileSync(long.ctx.claudeLogPath, (stamp(NOW - 1800e3) + ' [info] ' + 'x'.repeat(1000) + '\n').repeat(3000));
  long.log(NOW - 60e3, listLine('acct-a'));
  assert.strictEqual(named(long), 'acct-a');
  // Nor is the last line about an account lost when the app has written 3 MB about other things since.
  fs.appendFileSync(long.ctx.claudeLogPath, (stamp(NOW - 30e3) + ' [info] ' + 'x'.repeat(1000) + '\n').repeat(3000));
  assert.strictEqual(named(long), 'acct-a');
});

test('off by default: the app is left alone and the Keychain is not asked', async function (t) {
  const s = mac(t, { on: false });
  const before = [s.saved(), s.appFiles()];
  s.request();
  const r = await s.pass();
  assert.strictEqual(s.quits, 0, JSON.stringify(r));
  assert.deepStrictEqual([s.saved(), s.appFiles()], before);
  assert.strictEqual(s.asked, 0);
  assert.strictEqual(desktoprestart.canCheckDesktop(s.ctx), false);
  assert.strictEqual(desktoprestart.desktopAccountNow(s.ctx), null);
});

test('on and certain: saved to its own account, switched and checked, without one question to the Keychain', async function (t) {
  const s = mac(t);
  assert.strictEqual(desktoprestart.desktopAccountNow(s.ctx), 'acct-a');
  s.request();
  const r = await s.pass();
  assert.strictEqual(r.state, 'restarted', JSON.stringify(r));
  assert.strictEqual(s.quits, 1);
  assert.strictEqual(s.asked, 0, 'neither the read nor the write needs the key');
  const [a, b] = s.saved();
  assert.deepStrictEqual(a, [
    JSON.stringify({ 'oauth:tokenCacheV2': token('acct-a renewed') }, null, 2),
    jar(madeAt('acct-a'), ' renewed'),
  ]);
  assert.deepStrictEqual(b, [JSON.stringify({ 'oauth:tokenCacheV2': token('acct-b') }), jar(madeAt('acct-b'))]);
  assert.strictEqual(s.appFiles()[1], jar(madeAt('acct-b')));
  assert.strictEqual(desktoprestart.readDesktopAccountCache(s.ctx).account, 'acct-b');
});

test('on and not certain: Claude is not closed, nothing is saved under any name, and the message says why', async function (t) {
  for (const [what, make] of Object.entries(DOUBTS)) {
    const s = mac(t);
    make(s);
    const before = [s.saved(), s.appFiles()];
    s.request();
    const r = await s.pass();
    assert.strictEqual(s.quits, 0, what + ': ' + JSON.stringify(r));
    assert.deepStrictEqual([s.saved(), s.appFiles()], before, what);
    assert.match(s.told.join('\n'), /could not tell for certain which account the desktop app is on/, what);
    assert.strictEqual(s.told.length, 1, what);
    assert.strictEqual(s.asked, 0, what);
  }
});

test('the app writes another sign-in while it closes: it is not saved to the account before, and Claude comes back', async function (t) {
  const s = mac(t, {
    atQuit: (own) => fs.writeFileSync(own.live, jar(NOW - 5000)),
    atOpen: () => undefined,
  });
  const before = s.saved();
  s.request();
  const r = await s.pass();
  assert.strictEqual(s.quits, 1, JSON.stringify(r));
  assert.deepStrictEqual(s.saved(), before, 'no saved login was touched');
  assert.strictEqual(s.appFiles()[1], jar(NOW - 5000), 'the app keeps the sign-in it has');
  assert.strictEqual(s.running, true);
  assert.match(s.told.join('\n'), /could not tell for certain/);
});

test('a working session is never cut: one line, and the switch comes when it is done', async function (t) {
  const s = mac(t);
  s.request({ exhausted: true }); // even for a spent account, whose grace is short otherwise
  for (const status of ['busy', 'waiting']) {
    s.work(status);
    for (const min of [0, 5, 60, 24 * 60]) {
      const r = await s.pass({ nowMs: NOW + min * 60e3, turnWaitSeconds: 1, exhaustedGraceMinutes: 0 });
      assert.strictEqual(r.state, 'deferred', status + ' ' + min + ': ' + JSON.stringify(r));
    }
  }
  assert.strictEqual(s.quits, 0);
  assert.deepStrictEqual(s.told, ['Claude Desktop goes to acct-b when its 1 working session(s) are done.']);
  s.work('idle');
  const usageFor = quota({ 'acct-a': 100, 'acct-b': 1 }); // asked again after such a wait
  const r = await s.pass({ nowMs: NOW + 25 * 3600e3, usageFor });
  assert.strictEqual(r.state, 'restarted', JSON.stringify(r));
  assert.strictEqual(s.quits, 1);
});

test('a chat or an agent-mode task that wrote a moment ago counts as work too', async function (t) {
  const s = mac(t);
  const dir = path.join(s.ctx.appDataDir, 'local-agent-mode-sessions', 'x');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'audit.jsonl'), '{}\n');
  s.request();
  assert.strictEqual((await s.pass()).state, 'deferred');
  assert.strictEqual(s.quits, 0);
});

test('the log does not name the new account after the start: said as unverified, never as done', async function (t) {
  const s = mac(t, { atOpen: () => undefined });
  s.request();
  const r = await s.pass();
  assert.strictEqual(s.quits, 1);
  assert.notStrictEqual(r.state, 'restarted', JSON.stringify(r));
  assert.match(s.told.join('\n'), /could not be verified/);
  assert.strictEqual(desktoprestart.readDesktopAccountCache(s.ctx).unknown, true);
  assert.strictEqual(journal.listOpen(s.ctx).length, 0);
});

test('the restart that follows the CLI keeps to the same rules', async function (t) {
  const s = mac(t);
  s.work('busy');
  const ask = () =>
    desktoprestart.request(s.ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch', exhausted: true });
  const deps = (min) => ({ nowMs: NOW + min * 60e3, exhaustedGraceMinutes: 0, desktopAccount: () => 'acct-a' });
  ask();
  for (const min of [0, 10]) await s.pass(deps(min));
  assert.strictEqual(s.quits, 0);
  const doubt = mac(t);
  DOUBTS['another account in the log'](doubt);
  const before = doubt.saved();
  desktoprestart.request(doubt.ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch' });
  await doubt.pass(deps(0));
  assert.strictEqual(doubt.quits, 0);
  assert.deepStrictEqual(doubt.saved(), before);
});

test('a switch that a person makes still asks for the key', function (t) {
  const s = mac(t);
  assert.strictEqual(desktoprestart.canCheckDesktop(s.ctx, { allowKeychainPrompt: true }), true);
  s.log(NOW - 1000, listLine('acct-b'));
  assert.strictEqual(desktoprestart.canCheckDesktop(s.ctx), false);
});

// The computer went down while Claude was closed for the switch: the new login is there, the journal does not know it.
test('a switch cut off right after the new login was put in place is finished, and said to be done', async function (t) {
  for (const how of ['both files', 'the cookies only', 'opened by the person since']) {
    const s = mac(t);
    s.request();
    const id = journal.open(s.ctx, { target: 'acct-b', trigger: 'app quota' }).id;
    for (const [step, next] of [
      ['prepare', 'notice'],
      ['notice', 'turn_edge'],
      ['turn_edge', 'quit'],
      ['quit', 'swap'],
    ])
      journal.advance(s.ctx, id, step, { nextStep: next, previous: 'acct-a' });
    const before = s.saved();
    assert.strictEqual(appauth.applyFromProfile(s.ctx, 'acct-b').ok, true);
    s.running = how === 'opened by the person since'; // and it has not logged anything yet
    if (how === 'the cookies only') {
      s.token('acct-a renewed');
      fs.writeFileSync(path.join(s.ctx.configDir, 'app', '.unfinished-switch'), String(Date.now()));
    }
    const r = await s.pass();
    assert.strictEqual(r.state, 'restarted', how + ': ' + JSON.stringify(r));
    assert.doesNotMatch(s.told.join('\n'), /not switched/, how);
    assert.deepStrictEqual(s.saved(), before, how);
    const cfg = JSON.parse(s.appFiles()[0]);
    assert.strictEqual(cfg['oauth:tokenCacheV2'], token('acct-b'), how);
    assert.strictEqual(s.appFiles()[1], jar(madeAt('acct-b')), how);
    assert.strictEqual(desktoprestart.readDesktopAccountCache(s.ctx).account, 'acct-b', how);
  }
});

test('the same for the restart that follows the CLI', async function (t) {
  for (const running of [false, true]) {
    const s = mac(t);
    desktoprestart.request(s.ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch' });
    assert.strictEqual(appauth.applyFromProfile(s.ctx, 'acct-b').ok, true);
    s.running = running;
    const r = await s.pass();
    assert.match(r.state, /^(applied|restarted)$/, JSON.stringify(r));
    assert.doesNotMatch(s.told.join('\n'), /not switched|could not/);
    assert.strictEqual(s.appFiles()[1], jar(madeAt('acct-b')));
    assert.strictEqual(desktoprestart.readPending(s.ctx), null);
  }
});

test('another switch that comes in while the new account is being checked: one answer, and nobody is told two things', async function (t) {
  const unknown = { atOpen: () => undefined }; // the app does not say yet which account it uses
  const closing = (s) => s.told.filter((m) => /verified|wrong account|rolled back|failed/.test(m));

  // It is still at work: this one says nothing and looks again later.
  const busy = mac(t, unknown);
  busy.request();
  let held = null;
  const other = { signedIn: async () => ((held = await lock.acquire(busy.ctx.configDir, { timeoutMs: 0 })), true) };
  const wait = await busy.pass(other);
  assert.strictEqual(wait.state, 'deferred', JSON.stringify(wait));
  assert.deepStrictEqual(closing(busy), []);
  held.release();
  busy.log(Date.now(), listLine('acct-b'));
  busy.uses('acct-b', Date.now());
  const done = await busy.pass();
  assert.strictEqual(done.state, 'restarted', JSON.stringify(done));
  assert.deepStrictEqual(closing(busy), []);

  // It is done: what the app shows now is its work.
  for (const target of ['acct-a', 'acct-b']) {
    const s = mac(t, unknown);
    s.request();
    const r = await s.pass({
      signedIn: async function () {
        assert.strictEqual(appauth.applyFromProfile(s.ctx, target).ok, true);
        if (target === 'acct-a') s.log(Date.now(), listLine('acct-a'));
        if (target === 'acct-a') s.uses('acct-a', Date.now());
        return true;
      },
    });
    assert.strictEqual(s.quits, 1, target + ' stays: ' + JSON.stringify(r));
    assert.deepStrictEqual(closing(s), [], target);
    assert.strictEqual(journal.listOpen(s.ctx).length, 0);
    assert.match(journal.listAll(s.ctx).pop().reason, /another switch/);
  }

  // The look itself met the closing app: that is no refused sign-in.
  const s = mac(t, unknown);
  s.request();
  const r = await s.pass({ signedIn: async () => !appauth.applyFromProfile(s.ctx, 'acct-a').ok });
  assert.notStrictEqual(r.state, 'sign-in-needed', JSON.stringify(r));
  assert.ok(!s.told.some((m) => /Sign in once/.test(m)), s.told.join('\n'));
});

test('a switch that another keyflip finished while this one looked keeps that answer', async function (t) {
  for (const result of ['completed', 'stopped']) {
    const s = mac(t);
    s.request();
    let end = 0;
    const r = await s.pass({
      detect: async function (ctx) {
        const flow = journal.listOpen(ctx)[0];
        if (!flow || flow.step !== 'verify') return { org: null, profile: 'acct-a', source: 'live', fallback: false };
        journal.close(ctx, flow.id, result, { reason: 'told by the other one' });
        end++;
        return null;
      },
    });
    assert.strictEqual(end, 1);
    assert.strictEqual(r.state, result === 'completed' ? 'restarted' : 'apply-failed', JSON.stringify(r));
    assert.strictEqual(journal.listAll(s.ctx).pop().result, result);
    assert.ok(!s.told.some((m) => /verified/.test(m)), s.told.join('\n'));
  }
});

// How much of each account is used, as the usage endpoint says it now. null: it cannot be read.
const quota = (used) => async (_ctx, names) =>
  Object.fromEntries(
    names.map((n) => [
      n,
      used[n] === null ? { status: 'error' } : { status: 'ok', headroom: 100 - used[n], usage: {} },
    ]),
  );
const HOURS = 3 * 3600e3;

test('a switch that waited for hours asks for the quota again before Claude is closed', async function (t) {
  const cases = [
    { now: { 'acct-a': 2, 'acct-b': 97 }, goes: false, says: /acct-b is 97% used/ },
    { now: { 'acct-a': 100, 'acct-b': 97 }, goes: false, says: /acct-b is 97% used/ },
    { now: { 'acct-a': 2, 'acct-b': 1 }, goes: false, says: /acct-a has room again \(2% used\)/ },
    { now: { 'acct-a': 100, 'acct-b': 40 }, goes: true },
  ];
  const asks = {
    service: (s) => s.request({ exhausted: true }),
    // keyflip's own agent asks through its MCP tool; the request waits in the same place.
    agent: async function (s) {
      config.set(s.ctx, 'mcp.accountSwitch', 'agent');
      const r = await agentswitch.call(s.ctx, { name: 'acct-b', surface: 'app' }, { from: 'acct-a', spent: true });
      assert.strictEqual(r.ok, true, r.line);
    },
  };
  for (const [who, ask] of Object.entries(asks))
    for (const c of cases) {
      const s = mac(t);
      const what = who + ' ' + JSON.stringify(c.now);
      s.work('busy');
      await ask(s);
      const usageFor = quota({ 'acct-a': 100, 'acct-b': 1 });
      assert.strictEqual((await s.pass({ usageFor })).state, 'deferred', what);
      s.work('idle');
      const r = await s.pass({ usageFor: quota(c.now), nowMs: Date.now() + HOURS });
      assert.strictEqual(s.quits, c.goes ? 1 : 0, what + ': ' + JSON.stringify(r));
      assert.strictEqual(r.state, c.goes ? 'restarted' : 'none', what);
      assert.strictEqual(desktoprestart.readPending(s.ctx), null, what);
      assert.strictEqual(journal.listOpen(s.ctx).length, 0, what);
      if (c.goes) continue;
      assert.match(s.told.pop(), c.says, what);
      // It is no failed switch: the next one, when it is needed, need not wait for hours.
      s.request({ exhausted: true });
      const next = await s.pass({ usageFor: quota({ 'acct-a': 100, 'acct-b': 1 }), nowMs: Date.now() + HOURS });
      assert.strictEqual(next.state, 'restarted', what + ': ' + JSON.stringify(next));
    }
});

test('while the quota cannot be read, a switch that waited for hours goes on waiting', async function (t) {
  for (const now of [
    { 'acct-a': 100, 'acct-b': null },
    { 'acct-a': null, 'acct-b': 1 },
  ]) {
    const s = mac(t);
    s.request();
    const later = Date.now() + HOURS;
    const r = await s.pass({ usageFor: quota(now), nowMs: later });
    assert.strictEqual(r.state, 'deferred', JSON.stringify(r));
    assert.match(r.reason, /quota/);
    assert.strictEqual(s.quits, 0);
    const then = await s.pass({ usageFor: quota({ 'acct-a': 100, 'acct-b': 1 }), nowMs: later + 60e3 });
    assert.strictEqual(then.state, 'restarted', JSON.stringify(then));
  }
});

test('the same question for a closed app, for the restart that follows the CLI, and not for a person', async function (t) {
  const full = { usageFor: quota({ 'acct-a': 2, 'acct-b': 97 }), nowMs: Date.now() + HOURS };
  for (const running of [true, false])
    for (const more of [{}, { reason: 'autoswitch', source: undefined }]) {
      const what = running + ' ' + JSON.stringify(more);
      const s = mac(t);
      const was = s.appFiles();
      s.request(more);
      s.running = running;
      const r = await s.pass(full);
      assert.strictEqual(r.state, 'none', what + ': ' + JSON.stringify(r));
      assert.strictEqual(s.quits, 0, what);
      assert.deepStrictEqual(s.appFiles(), was, what);
      assert.strictEqual(desktoprestart.readPending(s.ctx), null, what);
    }
  for (const running of [true, false]) {
    const s = mac(t);
    s.running = running;
    s.request({ reason: 'manual', source: 'desktop-manual' });
    assert.strictEqual((await s.pass(full)).state, running ? 'restarted' : 'applied');
  }
  const s = mac(t);
  s.work('busy');
  s.request();
  await s.pass();
  s.request({ reason: 'manual', source: 'desktop-manual' }); // now a person wants it too
  s.work('idle');
  assert.strictEqual((await s.pass(full)).state, 'restarted');
});

test('what the new measure decides, by the reason of the request', async function (t) {
  const ask = async function (more, used, ms) {
    const s = mac(t);
    s.request(more);
    const r = await s.pass({ usageFor: quota(used), nowMs: Date.now() + ms });
    return [r.state, (r.reason || '').replace(/waiting.*/, 'waits')];
  };
  const follow = { reason: 'autoswitch', source: undefined };
  const early = { reason: 'autoswitch-early', source: undefined };
  const blind = { reason: 'app quota; usage unreadable, last resort' };
  const low = { 'acct-a': 10, 'acct-b': 20 };
  assert.deepStrictEqual(await ask(follow, low, HOURS), ['none', 'acct-b is fuller now (20% used) than acct-a']);
  assert.deepStrictEqual(await ask(follow, { 'acct-a': 20, 'acct-b': 10 }, HOURS), ['restarted', '']);
  assert.deepStrictEqual(await ask(early, low, HOURS), ['restarted', '']);
  assert.deepStrictEqual(await ask(blind, { 'acct-a': 100, 'acct-b': null }, HOURS), ['restarted', '']);
  assert.deepStrictEqual(await ask({}, low, 60e3), ['restarted', ''], 'a young request is not measured');
  assert.deepStrictEqual((await ask({}, low, -HOURS))[0], 'none', 'nor is a clock that was set back a young one');
});

test('when nobody asks for the switch any more and the quota cannot be read, it ends', async function (t) {
  const s = mac(t);
  s.work('busy');
  s.request();
  const usageFor = quota({ 'acct-a': null, 'acct-b': null });
  await s.pass({ usageFor });
  s.work('idle');
  const r = await s.pass({ usageFor, nowMs: Date.now() + 13 * 3600e3 }); // desktop.pendingMaxHours is 12
  assert.strictEqual(r.state, 'none', JSON.stringify(r));
  assert.strictEqual(s.quits, 0);
  assert.strictEqual(journal.listOpen(s.ctx).length, 0);
});
