// Tests for git-backed versioning (src/vcs.js). Requires the system `git`; skips if absent.
// This file OWNS the enabled path, so it clears KEYFLIP_VCS (the rest of the suite runs
// with KEYFLIP_VCS=off, supplied by the CI job env, so it doesn't git-init temp dirs).
delete process.env.KEYFLIP_VCS;

import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import cp from 'child_process';
import * as vcs from '../src/vcs.js';
import * as secretpaths from '../src/secretpaths.js';
import * as threads from '../src/threads.js';
import * as config from '../src/config.js';
import * as log from '../src/log.js';
import * as doctor from '../src/doctor.js';
import { makeCtx } from './helpers.js';

const HAS_GIT = vcs.gitAvailable();
function tracked(cfg) {
  return cp.execFileSync('git', ['-C', cfg, 'ls-files'], { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
}
const gitIn = (dir, args) => cp.execFileSync('git', ['-C', dir].concat(args), { stdio: 'pipe' });

test('ensureRepo inits a repo + managed .gitignore; secrets are NEVER tracked', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  // Seed a metadata file (should be tracked) and a secret (must NOT be tracked).
  fs.writeFileSync(path.join(ctx.configDir, 'work.json'), '{"name":"work"}');
  fs.mkdirSync(path.join(ctx.configDir, 'creds'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'creds', 'work.cred'), '{"token":"SECRET"}');
  fs.mkdirSync(path.join(ctx.configDir, 'browser-sessions'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'browser-sessions', 'a.sql'), 'INSERT ...');
  // A third-party capture: innocent-looking basenames (auth.json, CURRENT) under surfaces/.
  fs.mkdirSync(path.join(ctx.configDir, 'surfaces', 'codex', 'work'), { recursive: true });
  fs.writeFileSync(
    path.join(ctx.configDir, 'surfaces', 'codex', 'work', 'auth.json'),
    '{"tokens":{"refresh_token":"SECRET"}}',
  );
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'codex', 'work', 'CURRENT'), 'MANIFEST-000001');
  // ...and the same credential file shape loose at the top level.
  fs.writeFileSync(path.join(ctx.configDir, 'auth.json'), '{"tokens":{"access_token":"SECRET"}}');

  assert.strictEqual(vcs.ensureRepo(ctx), true);
  assert.ok(vcs.isRepo(ctx));
  assert.ok(fs.existsSync(path.join(ctx.configDir, '.gitignore')));
  const files = tracked(ctx.configDir);
  assert.ok(files.indexOf('work.json') !== -1, 'metadata is versioned');
  assert.ok(files.indexOf('.gitignore') !== -1);
  assert.strictEqual(files.indexOf('creds/work.cred'), -1, 'a .cred secret is NEVER committed');
  assert.strictEqual(files.indexOf('browser-sessions/a.sql'), -1, 'a browser session is NEVER committed');
  assert.strictEqual(files.indexOf('surfaces/codex/work/auth.json'), -1, 'a surface capture is NEVER committed');
  assert.strictEqual(
    files.indexOf('surfaces/codex/work/CURRENT'),
    -1,
    'the whole surfaces/ dir is the secret boundary',
  );
  assert.strictEqual(files.indexOf('auth.json'), -1, 'a loose auth.json is NEVER committed');
});

// #36/#40: a schedule receipt is a fact about THIS machine's launchd/cron table. Versioned, it would
// ride along with `migrate`/`restore` to a machine where nothing is scheduled, and doctor — which
// reads the receipt as "the schedule keyflip agreed to" — would report a nightly job that isn't there.
test('schedule receipts are machine-local and never versioned', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'work.json'), '{"name":"work"}');
  fs.writeFileSync(
    path.join(ctx.configDir, 'dream-schedule.json'),
    '{"job":"dream","provider":"ollama","at":{"h":3,"m":0}}',
  );
  fs.writeFileSync(path.join(ctx.configDir, 'refresh-schedule.json'), '{"job":"refresh","kind":"launchd"}');
  fs.writeFileSync(path.join(ctx.configDir, 'refresh-daemon-schedule.json'), '{"job":"daemon","kind":"launchd"}');
  fs.writeFileSync(path.join(ctx.configDir, 'conv-index-schedule.json'), '{"job":"conv","kind":"launchd"}');
  fs.writeFileSync(path.join(ctx.configDir, 'refresh-metrics.json'), '{"version":1}');
  fs.writeFileSync(path.join(ctx.configDir, 'expired-captures.json'), '[]');
  assert.strictEqual(vcs.ensureRepo(ctx), true);
  vcs.autoCommit(ctx, 'install schedules');
  const files = tracked(ctx.configDir);
  assert.ok(files.indexOf('work.json') !== -1, 'accounts are still versioned');
  assert.strictEqual(files.indexOf('dream-schedule.json'), -1, 'the dream receipt stays local');
  assert.strictEqual(files.indexOf('refresh-schedule.json'), -1, 'the refresh receipt stays local');
  assert.strictEqual(files.indexOf('refresh-daemon-schedule.json'), -1, 'the daemon receipt stays local');
  assert.strictEqual(files.indexOf('conv-index-schedule.json'), -1, 'the conv receipt stays local');
  assert.strictEqual(files.indexOf('refresh-metrics.json'), -1, 'daemon metrics stay local');
  assert.strictEqual(files.indexOf('expired-captures.json'), -1, 'expired-captures marker stays local');
});

test('autoCommit records a change; log lists it; nothing-to-commit is a no-op', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'a.json'), '1');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(path.join(ctx.configDir, 'a.json'), '2');
  assert.strictEqual(vcs.autoCommit(ctx, 'switch work'), true);
  const hist = vcs.log(ctx, 10);
  assert.ok(hist.length >= 2);
  assert.ok(hist[0].subject.indexOf('switch work') !== -1);
  assert.strictEqual(vcs.commit(ctx, 'noop'), false); // nothing changed since
});

test('undo reverts the last change; restore returns to a past ref', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const f = path.join(ctx.configDir, 'v.json');
  fs.writeFileSync(f, 'ONE');
  vcs.ensureRepo(ctx); // commit ONE
  const first = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(f, 'TWO');
  vcs.autoCommit(ctx, 'set two'); // commit TWO
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'TWO');

  assert.strictEqual(vcs.undo(ctx).ok, true); // undo -> back to ONE
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'ONE');

  fs.writeFileSync(f, 'THREE');
  vcs.autoCommit(ctx, 'set three');
  assert.strictEqual(vcs.restore(ctx, first).ok, true); // restore original commit
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'ONE');
});

// An older keyflip's .gitignore named fewer private folders and files: what it versioned is still in its commits.
test('undo and restore bring back neither an older .gitignore nor a private file it did not name', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  ['restore', 'restore first', 'undo'].forEach(function (how) {
    const ctx = makeCtx();
    const at = (n) => path.join(ctx.configDir, n);
    const git = (...args) => cp.execFileSync('git', ['-C', ctx.configDir].concat(args), { encoding: 'utf8' }).trim();
    const secrets = ['cloud-chats/a.json', 'app/work.json', 'deep/app/x.json', 'auth.json', 'deep/work.cred'];
    const write = (n, text) => {
      fs.mkdirSync(path.dirname(at(n)), { recursive: true });
      fs.writeFileSync(at(n), text);
    };
    write('.gitignore', 'creds/\n');
    write('v.json', 'ONE');
    secrets.forEach((n) => write(n, 'OLD'));
    git('init', '-q');
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'old keyflip');
    const first = git('rev-parse', '--short', 'HEAD');

    write('v.json', 'TWO');
    secrets.forEach((n) => write(n, 'NEW'));
    // `restore first`: the first command of the new keyflip, with the old list still in place.
    if (how !== 'restore first') {
      vcs.autoCommit(ctx, 'set two');
      assert.deepStrictEqual(tracked(ctx.configDir), ['.gitignore', 'v.json'], how);
    }

    assert.strictEqual((how === 'undo' ? vcs.undo(ctx) : vcs.restore(ctx, first)).ok, true, how);
    assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'ONE', how);
    assert.strictEqual(fs.readFileSync(at('.gitignore'), 'utf8'), vcs.GITIGNORE, how);
    secrets.forEach((n) => assert.strictEqual(fs.readFileSync(at(n), 'utf8'), 'NEW', how + ': ' + n));
    assert.deepStrictEqual(tracked(ctx.configDir), ['.gitignore', 'v.json'], how);
    write('creds/new.cred', 'NEW');
    vcs.commit(ctx, 'next');
    assert.deepStrictEqual(tracked(ctx.configDir), ['.gitignore', 'v.json'], how + ', next entry');
  });
});

test('restore to an entry that holds only the list of private files changes nothing; a wrong ref is said', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  vcs.ensureRepo(ctx);
  const first = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(path.join(ctx.configDir, 'v.json'), 'ONE');
  vcs.autoCommit(ctx, 'set one');

  assert.deepStrictEqual(vcs.restore(ctx, first), { ok: true });
  assert.strictEqual(fs.readFileSync(path.join(ctx.configDir, 'v.json'), 'utf8'), 'ONE');
  assert.strictEqual(vcs.restore(ctx, 'nothere').reason, 'bad-ref');
});

test('undo as the first command after an update writes no new text of a private file into the history', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  const git = (...args) => cp.execFileSync('git', ['-C', ctx.configDir].concat(args), { encoding: 'utf8' });
  const chat = 'cloud-chats/warp-local/example/chat.jsonl';
  fs.mkdirSync(path.dirname(at(chat)), { recursive: true });
  fs.writeFileSync(at('.gitignore'), 'creds/\n'); // as an older keyflip had it
  fs.writeFileSync(at(chat), 'OLD CHAT\n');
  fs.writeFileSync(at('ledger.jsonl'), 'first line\n');
  git('init', '-q');
  ['ONE', 'TWO'].forEach(function (label) {
    fs.writeFileSync(at('v.json'), label);
    git('add', '-A');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', label);
  });
  fs.appendFileSync(at(chat), 'NEW CHAT\n');
  fs.appendFileSync(at('ledger.jsonl'), 'second line\n');

  const u = vcs.undo(ctx);
  assert.strictEqual(u.ok, true, u.reason);
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'ONE');
  assert.strictEqual(fs.readFileSync(at(chat), 'utf8'), 'OLD CHAT\nNEW CHAT\n', 'the file itself is left alone');
  const objects = git('cat-file', '--batch-all-objects', '--batch');
  assert.match(objects, /OLD CHAT/);
  assert.match(objects, /second line/, 'the new lines of a record are in the entry');
  assert.doesNotMatch(objects, /NEW CHAT/);
});

test('a private file with a name that is not ASCII leaves the history too', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const git = (...args) => cp.execFileSync('git', ['-C', ctx.configDir].concat(args), { encoding: 'utf8' });
  const chat = 'cloud-chats/warp-local/\u00f6rnek/chat.jsonl';
  fs.mkdirSync(path.dirname(path.join(ctx.configDir, chat)), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, chat), 'CHAT\n');
  git('init', '-q');
  git('add', '-A', '-f');
  git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', 'old');
  fs.appendFileSync(path.join(ctx.configDir, chat), 'NEW\n');
  vcs.autoCommit(ctx, 'next');
  assert.doesNotMatch(git('ls-files', '-z'), /warp-local/);
  assert.doesNotMatch(git('cat-file', '--batch-all-objects', '--batch'), /NEW/);
});

test('undo and restore leave the signing key and the files of the service alone, also when versioned before', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  for (const how of ['undo', 'restore']) {
    const ctx = makeCtx();
    const at = (n) => path.join(ctx.configDir, n);
    const git = (...args) => cp.execFileSync('git', ['-C', ctx.configDir].concat(args), { encoding: 'utf8' });
    const entry = (label) => {
      git('add', '-A');
      git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-q', '-m', label);
    };
    fs.mkdirSync(at('agent/desktop'), { recursive: true });
    fs.writeFileSync(at('.gitignore'), 'creds/\n'); // as an older keyflip had it
    fs.writeFileSync(at('v.json'), 'ONE');
    fs.writeFileSync(at('agent/desktop/1.json'), 'OPEN');
    git('init', '-q');
    entry('one');
    fs.writeFileSync(at('v.json'), 'TWO');
    fs.writeFileSync(at('agent/desktop/1.json'), 'DONE');
    fs.writeFileSync(at('fleet-key.json'), 'FAKE KEY', { mode: 0o600 });
    fs.mkdirSync(at('pools'));
    fs.writeFileSync(at('pools/some-usage.json'), 'measured');
    fs.writeFileSync(at('pools/records.json'), 'typed in by a person');
    entry('the first push');
    const r = how === 'undo' ? vcs.undo(ctx) : vcs.restore(ctx, 'HEAD~1');
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'ONE', how);
    assert.strictEqual(fs.readFileSync(at('fleet-key.json'), 'utf8'), 'FAKE KEY', how);
    assert.strictEqual(fs.readFileSync(at('agent/desktop/1.json'), 'utf8'), 'DONE', how);
    fs.writeFileSync(at('v.json'), 'THREE');
    vcs.autoCommit(ctx, 'three');
    fs.mkdirSync(at('pools'), { recursive: true });
    fs.writeFileSync(at('pools/records.json'), 'typed in again');
    vcs.autoCommit(ctx, 'records');
    assert.deepStrictEqual(vcs.tracked(ctx).sort(), ['.gitignore', 'pools/records.json', 'v.json'], how);
  }
});

test('undo and restore keep the mode of a file', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  if (process.platform === 'win32') return t.skip('no modes there');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  const mode = (n) => (fs.statSync(at(n)).mode & 0o777).toString(8);
  fs.writeFileSync(at('v.json'), 'ONE', { mode: 0o600 });
  fs.writeFileSync(at('gone.json'), 'HERE', { mode: 0o600 });
  vcs.ensureRepo(ctx);
  const first = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(at('v.json'), 'TWO');
  fs.rmSync(at('gone.json'));
  vcs.autoCommit(ctx, 'two');
  assert.strictEqual(vcs.undo(ctx).ok, true);
  assert.deepStrictEqual([mode('v.json'), mode('gone.json'), mode('.git')], ['600', '600', '700']);
  fs.writeFileSync(at('v.json'), 'THREE');
  vcs.autoCommit(ctx, 'three');
  assert.strictEqual(vcs.restore(ctx, first).ok, true);
  assert.deepStrictEqual([fs.readFileSync(at('v.json'), 'utf8'), mode('v.json')], ['ONE', '600']);
});

test('restore records a change that has no entry yet before it goes back', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const f = path.join(ctx.configDir, 'v.json');
  fs.writeFileSync(f, 'ONE');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(f, 'NOT YET RECORDED');
  assert.strictEqual(vcs.restore(ctx, 'HEAD').ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'ONE');
  assert.strictEqual(vcs.undo(ctx).ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'NOT YET RECORDED');
});

test('restore changes nothing when a change made since the last entry cannot be recorded', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  if (process.platform === 'win32' || process.getuid() === 0) return t.skip('every file can be read there');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  fs.writeFileSync(at('v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(at('v.json'), 'NOT YET RECORDED');
  fs.writeFileSync(at('closed.json'), 'x', { mode: 0o000 });
  const r = vcs.restore(ctx, 'HEAD');
  assert.strictEqual(r.reason, 'unrecorded');
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'NOT YET RECORDED');
});

test('undo takes back the change it looked at, not one that another command records meanwhile', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  if (process.platform === 'win32') return t.skip('the stand-in is a shell script');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  fs.writeFileSync(at('v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(at('v.json'), 'TWO');
  vcs.autoCommit(ctx, 'two');
  // A git that commits another change right before the first `git diff` it is asked for.
  const real = cp.execFileSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(ctx.home, 'bin');
  const done = path.join(ctx.home, 'done');
  fs.mkdirSync(bin);
  const script = `#!/bin/sh
if [ "$3" = diff ] && [ ! -e "${done}" ]; then
  : > "${done}"
  echo OTHER > "${at('other.json')}"
  "${real}" -C "${ctx.configDir}" add other.json
  "${real}" -C "${ctx.configDir}" -c user.name=t -c user.email=t@example.invalid commit -q -m other
fi
exec "${real}" "$@"
`;
  fs.writeFileSync(path.join(bin, 'git'), script, { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = bin + path.delimiter + before;
  let u;
  try {
    u = vcs.undo(ctx);
  } finally {
    process.env.PATH = before;
  }
  assert.ok(fs.existsSync(done), 'the other change was recorded in between');
  assert.strictEqual(u.ok, true, u.reason);
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'ONE');
  assert.strictEqual(fs.readFileSync(at('other.json'), 'utf8'), 'OTHER\n');
  assert.deepStrictEqual(
    vcs.log(ctx, 2).map((e) => e.subject),
    ['Revert "keyflip: two"', 'other'],
  );
  assert.strictEqual(vcs.autoCommit(ctx, 'left over'), false);
});

test('restore refuses a ref that git would read as an option', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  const files = fs.readdirSync(ctx.home);
  const r = vcs.restore(ctx, '--output=' + path.join(ctx.home, 'written'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.reason, 'bad-ref');
  assert.match(r.detail, /the history has no entry --output=/);
  assert.deepStrictEqual(fs.readdirSync(ctx.home), files, 'git wrote no file');
});

test('undo and restore work in a repository with SHA-256 object names', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const f = path.join(ctx.configDir, 'v.json');
  const made = cp.spawnSync('git', ['-C', ctx.configDir, 'init', '-q', '--object-format=sha256']);
  if (made.status !== 0) return t.skip('this git has no SHA-256 repositories');
  fs.writeFileSync(f, 'ONE');
  vcs.autoCommit(ctx, 'one');
  const first = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(f, 'TWO');
  vcs.autoCommit(ctx, 'two');
  assert.deepStrictEqual(vcs.restore(ctx, first), { ok: true });
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'ONE');
  const full = cp.execFileSync('git', ['-C', ctx.configDir, 'rev-parse', 'HEAD~1'], { encoding: 'utf8' }).trim();
  assert.strictEqual(full.length, 64);
  assert.deepStrictEqual(vcs.restore(ctx, full), { ok: true });
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'TWO');
  assert.strictEqual(vcs.undo(ctx).ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'ONE');
});

// FAB-4800: going back in the history moves no login, so the account a person chose for the desktop app stays chosen.
test('undo and restore keep the chosen account and the applied fleet commands, also when versioned before', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const setUp = function (versioned) {
    const ctx = makeCtx();
    const at = (n) => path.join(ctx.configDir, n);
    const put = (label, manual) => {
      for (const n of ['desktop-manual.json', 'fleet-applied.json']) fs.writeFileSync(at(n), manual);
      fs.writeFileSync(at('v.json'), label);
    };
    const git = (...args) => cp.execFileSync('git', ['-C', ctx.configDir].concat(args), { encoding: 'utf8' });
    put('ONE', 'first');
    vcs.ensureRepo(ctx);
    if (versioned) {
      fs.writeFileSync(at('.gitignore'), 'creds/\n'); // as the older keyflip had it
      git('add', '-A');
      git('commit', '-q', '-m', 'older');
    }
    const first = vcs.log(ctx, 1)[0].ref;
    put('TWO', 'second');
    if (versioned) {
      git('add', '-A');
      git('commit', '-q', '-m', 'older two');
    } else vcs.autoCommit(ctx, 'two');
    return { ctx, first, put, read: (n) => fs.readFileSync(at(n), 'utf8') };
  };
  const both = (s) => {
    assert.strictEqual(s.read('fleet-applied.json'), s.read('desktop-manual.json'));
    return [s.read('v.json'), s.read('desktop-manual.json')];
  };

  for (const versioned of [false, true]) {
    const a = setUp(versioned);
    const u = vcs.undo(a.ctx);
    assert.strictEqual(u.ok, true, u.detail);
    assert.deepStrictEqual(both(a), ['ONE', 'second'], 'undo, versioned: ' + versioned);
    const b = setUp(versioned);
    assert.strictEqual(vcs.restore(b.ctx, b.first).ok, true);
    assert.deepStrictEqual(both(b), ['ONE', 'second'], 'restore, versioned: ' + versioned);
  }

  // The commit that takes the file out of the history is itself undone.
  const c = setUp(true);
  c.put('THREE', 'third');
  assert.strictEqual(vcs.autoCommit(c.ctx, 'three'), true);
  assert.strictEqual(tracked(c.ctx.configDir).indexOf('desktop-manual.json'), -1);
  assert.strictEqual(tracked(c.ctx.configDir).indexOf('fleet-applied.json'), -1);
  const u = vcs.undo(c.ctx);
  assert.strictEqual(u.ok, true, u.detail);
  assert.deepStrictEqual(both(c), ['TWO', 'third']);
});

// keyflip.log gets lines without an entry in the history; git refused to revert as soon as it had one more.
test('undo works with new lines in the log and the ledger, and neither undo nor restore loses a line', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  const records = ['logs/keyflip.log', 'ledger/2026-01.jsonl', '.update-check.json'];
  const all = [];
  const line = function (text) {
    all.push(text);
    records.forEach((n) => fs.appendFileSync(at(n), text + '\n'));
  };
  const change = function (label) {
    line('during ' + label);
    fs.writeFileSync(at('v.json'), label);
    if (label === 'TWO') fs.writeFileSync(at('new.json'), 'made by TWO');
    vcs.autoCommit(ctx, label);
    line('after ' + label);
  };
  const check = function (what, label) {
    assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), label, what);
    assert.strictEqual(fs.existsSync(at('new.json')), label === 'TWO', what);
    records.forEach((n) => assert.strictEqual(fs.readFileSync(at(n), 'utf8'), all.join('\n') + '\n', what + ': ' + n));
  };
  fs.mkdirSync(at('logs'));
  fs.mkdirSync(at('ledger'));
  fs.writeFileSync(at('v.json'), 'ONE');
  line('first');
  vcs.ensureRepo(ctx);
  const first = vcs.log(ctx, 1)[0].ref;
  change('TWO');
  const undo = function (what, label) {
    const u = vcs.undo(ctx);
    assert.strictEqual(u.ok, true, what + ': ' + u.reason + ' ' + u.detail);
    check(what, label);
    assert.strictEqual(vcs.autoCommit(ctx, 'left over'), false, what + ': everything is in its entry');
    line('after the ' + what);
  };
  undo('undo', 'ONE');
  undo('undo of the undo', 'TWO');
  assert.match(vcs.log(ctx, 1)[0].subject, /^Revert "Revert "keyflip: TWO""$/);
  assert.strictEqual(vcs.restore(ctx, first).ok, true);
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'ONE');
  records.forEach((n) => assert.strictEqual(fs.readFileSync(at(n), 'utf8'), all.join('\n') + '\n', 'restore: ' + n));
});

test('undo does not touch a file that was changed since the last entry, and says so', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  for (const n of ['a.json', 'v.json']) fs.writeFileSync(at(n), 'ONE');
  vcs.ensureRepo(ctx);
  for (const n of ['a.json', 'v.json']) fs.writeFileSync(at(n), 'TWO');
  vcs.autoCommit(ctx, 'two');
  const ref = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(at('v.json'), 'not in the history');
  const u = vcs.undo(ctx);
  assert.strictEqual(u.ok, false);
  assert.match(u.reason, /nothing was taken back: a file was changed since the last entry .*v\.json/);
  assert.strictEqual(vcs.log(ctx, 1)[0].ref, ref);
  assert.strictEqual(fs.readFileSync(at('a.json'), 'utf8'), 'TWO');
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'not in the history');
  assert.deepStrictEqual(
    fs.readdirSync(at('.git')).filter((n) => n.startsWith('keyflip')),
    [],
  );
});

test("undo and restore name git's lock file when it is what stops them", function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const f = path.join(ctx.configDir, 'v.json');
  fs.writeFileSync(f, 'ONE');
  vcs.ensureRepo(ctx);
  const first = vcs.log(ctx, 1)[0].ref;
  fs.writeFileSync(f, 'TWO');
  vcs.autoCommit(ctx, 'two');
  const held = path.join(ctx.configDir, '.git', 'index.lock');
  fs.writeFileSync(held, '');
  for (const r of [vcs.undo(ctx), vcs.restore(ctx, first)]) {
    assert.strictEqual(r.ok, false);
    assert.match(r.reason, /git cannot lock its index \(.*index\.lock.*delete it/);
    assert.doesNotMatch(r.reason, /a file was changed|bad-ref/);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'TWO');
  }
  // With a change that has no entry yet it is still the lock that is named, and the change stays.
  fs.writeFileSync(f, 'THREE');
  assert.match(vcs.restore(ctx, first).reason, /git cannot lock its index/);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'THREE');
  fs.writeFileSync(f, 'TWO');
  fs.rmSync(held);
  assert.strictEqual(vcs.undo(ctx).ok, true);
});

// A killed git left index.lock: every entry after it was skipped for weeks, and nothing said so.
const lockOf = (ctx, name) => path.join(ctx.configDir, '.git', name || 'index.lock');
const DAY = 24 * 3600 * 1000;
function lockFrom(ctx, ms, name) {
  fs.writeFileSync(lockOf(ctx, name), '');
  fs.utimesSync(lockOf(ctx, name), new Date(ms), new Date(ms));
}
function withLog(ctx, fn) {
  log.init(ctx.configDir);
  try {
    fn();
  } finally {
    log.init(null);
  }
  const file = path.join(ctx.configDir, 'logs', 'keyflip.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}

test('a history that cannot be written is said, and undo does not take an older change for the last one', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  for (const name of ['index.lock', 'HEAD.lock']) {
    const ctx = makeCtx();
    const f = path.join(ctx.configDir, 'v.json');
    fs.writeFileSync(f, 'ONE');
    vcs.ensureRepo(ctx);
    fs.writeFileSync(f, 'TWO');
    assert.strictEqual(vcs.autoCommit(ctx, 'two'), true);
    assert.strictEqual(vcs.missed(ctx), null);
    lockFrom(ctx, Date.now() - DAY / 12, name);
    const said = withLog(ctx, function () {
      for (const text of ['THREE', 'FOUR']) {
        fs.writeFileSync(f, text);
        assert.strictEqual(vcs.autoCommit(ctx, text), false);
      }
    });
    assert.match(vcs.missed(ctx).why, new RegExp(name + ' is there since .* delete it'));
    assert.strictEqual(said.split('stands still').length, 2, 'said once, not for every change');
    assert.match(vcs.undo(ctx).reason, /the last change is not in the history/);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'FOUR');
    // The lock is gone: the history goes on, and its next entry is known to hold more than one change.
    fs.rmSync(lockOf(ctx, name));
    fs.writeFileSync(f, 'FIVE');
    assert.strictEqual(vcs.autoCommit(ctx, 'five'), true);
    assert.strictEqual(vcs.missed(ctx), null);
    assert.match(vcs.undo(ctx).reason, /holds more than one change/);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'FIVE');
    // The one after that is an entry like any other.
    fs.writeFileSync(f, 'SIX');
    assert.strictEqual(vcs.autoCommit(ctx, 'six'), true);
    assert.strictEqual(vcs.undo(ctx).ok, true);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'FIVE');
  }
});

test('undo right after the lock is gone records what was missed instead of going back past it', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  fs.writeFileSync(at('a.json'), 'ONE');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(at('a.json'), 'TWO');
  vcs.autoCommit(ctx, 'two');
  lockFrom(ctx, Date.now() - DAY / 12);
  fs.writeFileSync(at('b.json'), 'the last change');
  vcs.autoCommit(ctx, 'b');
  fs.rmSync(lockOf(ctx));
  assert.match(vcs.undo(ctx).reason, /holds more than one change/);
  assert.strictEqual(fs.readFileSync(at('a.json'), 'utf8'), 'TWO');
  assert.ok(tracked(ctx.configDir).includes('b.json'));
});

test('undo that comes first after an update does not record what the older list of private files leaves out', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  fs.writeFileSync(at('a.json'), 'ONE');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(at('.gitignore'), 'conv-index/\n');
  gitIn(ctx.configDir, ['add', '-A']);
  gitIn(ctx.configDir, ['-c', 'user.name=k', '-c', 'user.email=k@localhost', 'commit', '-q', '-m', 'keyflip: older']);
  for (const dir of ['app', 'conv-index.copy-1']) {
    fs.mkdirSync(at(dir));
    fs.writeFileSync(at(path.join(dir, 'x')), 'private');
  }
  fs.writeFileSync(at('b.json'), 'not recorded');
  ctx.bootedAt = Date.now() - 5 * DAY;
  lockFrom(ctx, Date.now() - 14 * DAY);
  assert.match(vcs.undo(ctx).reason, /holds more than one change/);
  assert.deepStrictEqual([...tracked(ctx.configDir)].sort(), ['.gitignore', 'a.json', 'b.json']);
});

test("a lock file is moved aside only when its git is surely gone; a young one is never keyflip's to take", function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const now = Date.now();
  const cases = [
    ['older than the last start', now - 15 * DAY, now - 13 * DAY, true],
    ['two weeks old, on a computer that never stopped', now - 15 * DAY, now - 20 * DAY, false],
    ['from before a start of this morning, not a day old', now - DAY / 4, now - DAY / 8, false],
    ['of this moment', now, now - DAY, false],
  ];
  for (const [what, since, bootedAt, moved] of cases) {
    const ctx = makeCtx();
    ctx.bootedAt = bootedAt;
    const f = path.join(ctx.configDir, 'v.json');
    fs.writeFileSync(f, 'ONE');
    vcs.ensureRepo(ctx);
    lockFrom(ctx, since);
    fs.writeFileSync(f, 'TWO');
    assert.strictEqual(vcs.autoCommit(ctx, 'two'), moved, what);
    assert.strictEqual(fs.existsSync(lockOf(ctx)), !moved, what);
    assert.strictEqual(fs.existsSync(lockOf(ctx, 'keyflip-dead-index.lock')), moved, what);
    assert.strictEqual(vcs.missed(ctx) === null, moved, what);
    // Its first entry holds two weeks of changes: undo must not take them all back.
    if (moved) assert.match(vcs.undo(ctx).reason, /holds more than one change/);
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'TWO');
  }
});

test('a file that git cannot take does not make the history look as if it stood still', function (t) {
  if (!HAS_GIT || process.platform === 'win32') return t.skip('needs git');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  fs.mkdirSync(path.join(ctx.configDir, 'skill'));
  gitIn(path.join(ctx.configDir, 'skill'), ['init', '-q']); // a repository without a commit
  assert.strictEqual(vcs.autoCommit(ctx, 'nothing'), false);
  assert.strictEqual(vcs.missed(ctx), null);
});

test('doctor names the lock file that was left behind and the age of the last entry', async function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  const old = new Date(Date.now() - 15 * DAY).toISOString();
  const env = Object.assign({}, process.env, { GIT_COMMITTER_DATE: old });
  const as = ['-c', 'user.name=k', '-c', 'user.email=k@localhost'];
  cp.execFileSync('git', ['-C', ctx.configDir].concat(as, 'commit', '-q', '--amend', '-m', 'old'), { env });
  const row = async () => (await doctor.diagnose(ctx)).checks.find((c) => c.name === 'config versioning');
  assert.match((await row()).detail, /on .*last entry 15 d ago/);
  ctx.bootedAt = Date.now() - 20 * DAY;
  lockFrom(ctx, Date.now() - 14 * DAY);
  const left = await row();
  assert.strictEqual(left.ok, 'warn');
  assert.match(left.detail, /stands still, last entry 15 d ago: git's lock file is there since 14 d/);
  assert.match(left.fix, /if no git runs .* rm ".*index\.lock"/);
  ctx.bootedAt = Date.now() - DAY;
  assert.match((await row()).fix, /any keyflip command that changes something moves it aside/);
  assert.ok(fs.existsSync(lockOf(ctx)), 'doctor itself moves nothing');
});

test('a command says on stderr that its change is not in the history, and still does its work', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const home = path.join(ctx.configDir, '..', 'home-said');
  const env = Object.assign({}, process.env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_TEST_CLAUDE: 'stopped',
  });
  fs.mkdirSync(home, { recursive: true });
  const bin = new URL('../bin/keyflip.js', import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1');
  const cli = (args) => cp.spawnSync(process.execPath, [bin].concat(args), { encoding: 'utf8', env });
  const set = (v) => cli(['config', 'set', 'notify.desktop', v, '--json']);
  const free = set('true');
  assert.strictEqual(free.status, 0, free.stderr);
  assert.doesNotMatch(free.stderr, /change history/);
  lockFrom(ctx, Date.now() - 1000);
  const held = set('false');
  assert.strictEqual(held.status, 0, held.stderr);
  assert.strictEqual(held.stderr.split('warning: this change is not in the change history').length, 2, held.stderr);
  JSON.parse(held.stdout);
  assert.match(cli(['history']).stdout, /newer changes are not in this list: git's lock file/);
  assert.match(cli(['versioning']).stdout, /the history stands still/);
  assert.match(JSON.parse(cli(['history', '--json']).stdout).standsStill.why, /index\.lock is there/);
});

test("git is asked in English, whatever this machine's language is", function (t) {
  if (!HAS_GIT || process.platform === 'win32') return t.skip('needs git and a shell script on PATH');
  const ctx = makeCtx();
  const real = cp.execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
  const bin = path.join(ctx.configDir, '..', 'bin-lang');
  const seen = path.join(bin, 'seen');
  fs.mkdirSync(bin, { recursive: true });
  fs.writeFileSync(
    path.join(bin, 'git'),
    '#!/bin/sh\necho "${LC_ALL:-none} $*" >> "' + seen + '"\nexec "' + real + '" "$@"\n',
    {
      mode: 0o755,
    },
  );
  const before = { PATH: process.env.PATH, LC_ALL: process.env.LC_ALL };
  process.env.PATH = bin + path.delimiter + before.PATH;
  process.env.LC_ALL = 'tr_TR.UTF-8';
  try {
    fs.writeFileSync(path.join(ctx.configDir, 'v.json'), 'ONE');
    vcs.ensureRepo(ctx);
    vcs.log(ctx, 1);
  } finally {
    for (const k of Object.keys(before)) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
  const calls = fs
    .readFileSync(seen, 'utf8')
    .trim()
    .split('\n')
    .filter((l) => / -C /.test(l));
  assert.ok(calls.length > 1);
  assert.deepStrictEqual(
    calls.filter((l) => !l.startsWith('C ')),
    [],
  );
});

test("a skill's own folder named like one of keyflip's stays in the history", function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const kept = ['skills/a/runner/run.sh', 'skills/a/agent/x.md', 'skills/a/archive/y.md', 'skills/a/yarn.lock'];
  const own = [
    'runner/r.json',
    'agent/a.json',
    'archive/z.md',
    'pools/qoder-usage.json.lock',
    'needs-human.json',
    'desktop-resume.json',
    '.autoswitch-warn.json',
  ];
  kept.concat(own).forEach(function (rel) {
    fs.mkdirSync(path.dirname(path.join(ctx.configDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, rel), 'ONE');
  });
  vcs.ensureRepo(ctx);
  assert.deepStrictEqual(
    vcs.tracked(ctx).filter((n) => own.indexOf(n) !== -1),
    [],
  );
  kept.forEach((n) => assert.ok(vcs.tracked(ctx).indexOf(n) !== -1, n));
  kept.forEach((n) => fs.writeFileSync(path.join(ctx.configDir, n), 'TWO'));
  vcs.autoCommit(ctx, 'two');
  assert.strictEqual(vcs.undo(ctx).ok, true);
  kept.forEach((n) => assert.strictEqual(fs.readFileSync(path.join(ctx.configDir, n), 'utf8'), 'ONE', n));
});

test('files that an older keyflip left out of the history stay when the first command after the update is undone', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const older = vcs.GITIGNORE.replace(/^\/(?=[a-z-]+\/$)/gm, ''); // `agent/` and the like, at every depth
  assert.notStrictEqual(older, vcs.GITIGNORE);
  const setUp = function () {
    const ctx = makeCtx();
    const at = (n) => path.join(ctx.configDir, n);
    fs.mkdirSync(at('agent-skills/a/agent'), { recursive: true });
    fs.mkdirSync(at('agent-skills/a/[x] runner/runner'), { recursive: true });
    fs.writeFileSync(at('.gitignore'), older);
    fs.writeFileSync(at('agent-skills/a/agent/ş.md'), 'MINE');
    fs.writeFileSync(at('agent-skills/a/[x] runner/runner/run.sh'), 'MINE');
    fs.writeFileSync(at('v.json'), 'ONE');
    gitIn(ctx.configDir, ['init', '-q']);
    const who = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];
    const entry = function (says) {
      gitIn(ctx.configDir, ['add', '-A']);
      gitIn(ctx.configDir, who.concat(['commit', '-q', '-m', says]));
    };
    entry('keyflip: init');
    fs.writeFileSync(at('v.json'), 'TWO');
    entry('keyflip: two');
    assert.deepStrictEqual(tracked(ctx.configDir), ['.gitignore', 'v.json']);
    const stay = function () {
      assert.strictEqual(fs.readFileSync(at('agent-skills/a/agent/ş.md'), 'utf8'), 'MINE');
      assert.strictEqual(fs.readFileSync(at('agent-skills/a/[x] runner/runner/run.sh'), 'utf8'), 'MINE');
      assert.strictEqual(vcs.tracked(ctx).length, 4);
    };
    return { ctx, at, stay };
  };

  const a = setUp();
  fs.writeFileSync(a.at('v.json'), 'THREE');
  fs.writeFileSync(a.at('new.json'), 'x');
  vcs.autoCommit(a.ctx, 'three');
  assert.strictEqual(vcs.undo(a.ctx).ok, true);
  assert.strictEqual(fs.readFileSync(a.at('v.json'), 'utf8'), 'TWO');
  assert.ok(!fs.existsSync(a.at('new.json')), 'a file of the command itself is taken back');
  a.stay();

  // undo itself comes first, and once more: the entry of those files is not one to take back.
  const b = setUp();
  assert.strictEqual(vcs.undo(b.ctx).ok, true);
  vcs.autoCommit(b.ctx, 'undo');
  assert.strictEqual(fs.readFileSync(b.at('v.json'), 'utf8'), 'ONE');
  const again = vcs.undo(b.ctx);
  assert.strictEqual(again.ok, false);
  assert.match(again.reason, /left nothing that undo can take back/);
  b.stay();

  // git could not make that entry: the command makes none either, and the next one makes both.
  const c = setUp();
  fs.writeFileSync(c.at('v.json'), 'THREE');
  fs.writeFileSync(c.at('.git/HEAD.lock'), '');
  assert.strictEqual(vcs.autoCommit(c.ctx, 'three'), false);
  fs.rmSync(c.at('.git/HEAD.lock'));
  assert.strictEqual(vcs.autoCommit(c.ctx, 'four'), true);
  assert.strictEqual(vcs.undo(c.ctx).ok, true);
  assert.strictEqual(fs.readFileSync(c.at('v.json'), 'utf8'), 'TWO');
  c.stay();

  // The list on disk changed twice before that entry could be made: the oldest one says what was left out.
  const d = setUp();
  fs.writeFileSync(d.at('.git/HEAD.lock'), '');
  vcs.autoCommit(d.ctx, 'three');
  fs.writeFileSync(d.at('.gitignore'), vcs.GITIGNORE + '# another\n');
  vcs.autoCommit(d.ctx, 'three');
  assert.strictEqual(fs.readFileSync(d.at('.git/keyflip-older-ignore'), 'utf8'), older);
  fs.rmSync(d.at('.git/HEAD.lock'));
  fs.writeFileSync(d.at('v.json'), 'THREE');
  assert.strictEqual(vcs.autoCommit(d.ctx, 'three'), true);
  assert.strictEqual(vcs.undo(d.ctx).ok, true);
  d.stay();

  // What git cannot take is left out, there and in the entries after it: it kept every one from being made.
  const e = setUp();
  gitIn(e.at('agent-skills/a/agent'), ['init', '-q', 'cloned']);
  fs.writeFileSync(e.at('agent-skills/a/agent/cloned/x'), 'MINE');
  ['THREE', 'FOUR'].forEach(function (v) {
    fs.writeFileSync(e.at('v.json'), v);
    assert.strictEqual(vcs.autoCommit(e.ctx, v), true, v);
  });
  assert.match(fs.readFileSync(e.at('.git/keyflip-left-out'), 'utf8'), /cloned/);
  assert.strictEqual(vcs.undo(e.ctx).ok, true);
  assert.strictEqual(fs.readFileSync(e.at('v.json'), 'utf8'), 'THREE');
  assert.strictEqual(fs.readFileSync(e.at('agent-skills/a/agent/cloned/x'), 'utf8'), 'MINE');
  e.stay();
  fs.rmSync(e.at('agent-skills/a/agent/cloned'), { recursive: true });
  vcs.autoCommit(e.ctx, 'gone');
  assert.ok(!fs.existsSync(e.at('.git/keyflip-left-out')));
  assert.deepStrictEqual(
    fs.readdirSync(b.at('.git')).filter((n) => /^keyflip-/.test(n)),
    [],
  );
});

test('a private file that could not be taken out of the history is taken out by the next command', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  const key = path.join(ctx.configDir, 'fleet-key.json');
  // Staged, and changed again since: git asks for -f then. The list of private files is already the one of today.
  fs.writeFileSync(key, 'STAGED');
  gitIn(ctx.configDir, ['add', '-f', 'fleet-key.json']);
  fs.writeFileSync(key, 'KEY');
  vcs.autoCommit(ctx, 'next');
  assert.ok(vcs.tracked(ctx).indexOf('fleet-key.json') === -1);
  assert.strictEqual(fs.readFileSync(key, 'utf8'), 'KEY');
});

test('undo brings back a deleted script so that it can be run', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  if (process.platform === 'win32') return t.skip('no modes there');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  fs.writeFileSync(at('run.sh'), 'x', { mode: 0o755 });
  fs.writeFileSync(at('v.json'), 'x', { mode: 0o600 });
  vcs.ensureRepo(ctx);
  fs.rmSync(at('run.sh'));
  fs.rmSync(at('v.json'));
  vcs.autoCommit(ctx, 'gone');
  assert.strictEqual(vcs.undo(ctx).ok, true);
  assert.strictEqual(fs.statSync(at('run.sh')).mode & 0o777, 0o700);
  assert.strictEqual(fs.statSync(at('v.json')).mode & 0o777, 0o600);
});

test('restore names what it could not record, and a change inside a cloned skill does not stop it', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const at = (n) => path.join(ctx.configDir, n);
  const skill = at('cloned');
  fs.mkdirSync(skill);
  fs.writeFileSync(path.join(skill, 'a.md'), 'ONE');
  gitIn(skill, ['init', '-q']);
  gitIn(skill, ['add', '-A']);
  gitIn(skill, ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'a']);
  fs.writeFileSync(at('v.json'), 'ONE');
  vcs.ensureRepo(ctx);
  fs.writeFileSync(path.join(skill, 'a.md'), 'MINE');
  fs.writeFileSync(at('v.json'), 'TWO');
  assert.deepStrictEqual(vcs.restore(ctx, 'HEAD'), { ok: true });
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'ONE');
  assert.strictEqual(fs.readFileSync(path.join(skill, 'a.md'), 'utf8'), 'MINE');
  // A repository without a commit: git takes nothing of it.
  fs.mkdirSync(at('empty'));
  gitIn(at('empty'), ['init', '-q']);
  fs.writeFileSync(at('empty/b.md'), 'x');
  fs.writeFileSync(at('v.json'), 'THREE');
  const r = vcs.restore(ctx, 'HEAD');
  assert.strictEqual(r.reason, 'unrecorded');
  assert.match(r.detail, /empty\//);
  assert.strictEqual(fs.readFileSync(at('v.json'), 'utf8'), 'THREE');
});

test('disable writes a .noversion marker; isEnabled then false', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  assert.strictEqual(vcs.isEnabled(ctx), true);
  vcs.disable(ctx);
  assert.strictEqual(vcs.isEnabled(ctx), false);
  assert.strictEqual(vcs.commit(ctx, 'x'), false); // disabled -> no-op
});

test('KEYFLIP_VCS=off forces versioning off regardless', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  process.env.KEYFLIP_VCS = 'off';
  try {
    assert.strictEqual(vcs.isEnabled(ctx), false);
  } finally {
    delete process.env.KEYFLIP_VCS;
  }
});

// SECURITY (review P0 #1/#2, #16): the managed .gitignore is the ONLY thing keeping secrets
// out of keyflip's git. Prove EVERY secret-bearing path is untracked — not just .cred/.sql.
test('every secret-bearing path is git-ignored (app oauth cache, cookies, tokens, registry, pre-sync)', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  const seed = function (rel, body) {
    const p = path.join(ctx.configDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, body);
  };
  seed('keep.json', '{"ok":1}'); // non-secret metadata -> tracked
  seed('app/work.json', '{"oauth:tokenCacheV2":"BLOB"}'); // desktop OAuth token cache
  seed('app/work.cookies', 'SQLITE-sessionKey'); // claude.ai sessionKey cookie DB
  seed('pre-sync-backups/pre-sync-1.json', '{"accessToken":"T"}'); // raw OAuth tokens
  seed('mcp-registry.json', '{"srv":{"env":{"API_KEY":"sk"}}}'); // MCP env can hold keys
  seed('.credentials.json', 'SECRET');
  seed('a.token', 'SECRET');
  seed('a.key', 'SECRET');
  seed('a.pem', 'SECRET');
  // B1/B2 archive store = gzipped CHAT HISTORY. It is neither a secret file nor metadata, but it
  // holds everything a user ever pasted into a session, so it must not enter the versioned repo that
  // `keyflip migrate`/`backup` carries between machines. Archiving 200+ sessions used to commit ~1 GB
  // of transcripts into git.
  seed('archive/-Users-x-proj/deadbeef.jsonl.gz', 'not-really-gzip-but-bytes');
  assert.strictEqual(vcs.ensureRepo(ctx), true);
  const files = tracked(ctx.configDir);
  assert.ok(files.indexOf('keep.json') !== -1, 'non-secret metadata is versioned');
  [
    'app/work.json',
    'app/work.cookies',
    'pre-sync-backups/pre-sync-1.json',
    'mcp-registry.json',
    '.credentials.json',
    'a.token',
    'a.key',
    'a.pem',
    'archive/-Users-x-proj/deadbeef.jsonl.gz',
  ].forEach(function (rel) {
    assert.strictEqual(files.indexOf(rel), -1, rel + ' must NEVER be committed');
  });
});

test('backups/ is in the shared secret set: gitignore lines, secret files, and a file in it is untracked', function (t) {
  assert.strictEqual(secretpaths.gitignoreLines().filter((l) => l === 'backups/').length, 1);
  const stamp = '2026-01-01T00-00-00-000Z';
  const copies = ['cookies-' + stamp, 'cookies-' + stamp + '.1', 'config-' + stamp + '.json'];
  copies.push('config-' + stamp + '.1.json');
  copies.forEach((n) => assert.strictEqual(secretpaths.isSecretFile(n), true, n));
  assert.strictEqual(secretpaths.isSecretFile('backups/anything.json'), true);
  ['config.json', 'cookies-policy.md', 'config-2026-01-01.json', 'threads/backups.json'].forEach((n) =>
    assert.strictEqual(secretpaths.isSecretFile(n), false, n),
  );
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.configDir, 'backups'));
  fs.writeFileSync(path.join(ctx.configDir, 'keep.json'), '{"ok":1}');
  fs.writeFileSync(path.join(ctx.configDir, 'backups', copies[0]), 'FAKE');
  assert.strictEqual(vcs.ensureRepo(ctx), true);
  const files = tracked(ctx.configDir);
  assert.ok(files.includes('keep.json') && !files.some((f) => f.startsWith('backups/')), files.join());
});

test('a copy of a private folder under another name is not versioned, and one that was is let go of', function (t) {
  const copies = ['conv-index.kopya-20261223/c.jsonl', 'app-old/me.json', 'archive.bak/chat.gz', 'images 2/a.png'];
  const kept = ['agent-skills/a/x.md', 'apps/a.json', 'skills/a/app.old/x.md'];
  copies.slice(0, 2).forEach((n) => assert.strictEqual(secretpaths.isSecretFile(n), true, n));
  kept.forEach((n) => assert.strictEqual(secretpaths.isSecretFile(n), false, n));
  ['/home/me/app-projects/keyflip/config.json', '../cache.d/config.json'].forEach((n) =>
    assert.strictEqual(secretpaths.isSecretFile(n), false, n + ": only at the top of keyflip's own folder"),
  );
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  copies.concat(kept).forEach(function (rel) {
    fs.mkdirSync(path.dirname(path.join(ctx.configDir, rel)), { recursive: true });
    fs.writeFileSync(path.join(ctx.configDir, rel), 'FAKE');
  });
  // an older keyflip has them in its history already
  gitIn(ctx.configDir, ['init', '-q']);
  gitIn(ctx.configDir, ['add', '-A']);
  gitIn(ctx.configDir, ['-c', 'user.email=t@keyflip.test', '-c', 'user.name=t', 'commit', '-q', '-m', 'older']);
  assert.strictEqual(vcs.ensureRepo(ctx), true);
  const files = tracked(ctx.configDir).filter((f) => f !== '.gitignore');
  assert.deepStrictEqual(files.sort(), kept.slice().sort());
  copies.forEach((rel) => assert.ok(fs.existsSync(path.join(ctx.configDir, rel)), rel + ' itself stays where it is'));
});

test('isSecretFile compares a normalized path without case, and any folder of an absolute one', function () {
  [
    './backups/settings.json',
    'foo/../backups/settings.json',
    'Backups/settings.json',
    '.\\Surfaces\\codex\\CURRENT',
    '/path/to/backups/settings.json',
    '/path/to/Surfaces/codex/work/CURRENT',
    'C:\\Users\\me\\keyflip\\backups\\settings.json',
    '../keyflip/backups/settings.json',
  ].forEach((n) => assert.strictEqual(secretpaths.isSecretFile(n), true, n));
  [
    'config.json',
    './threads/backups.json',
    'threads/app/x.json',
    'backups/../config.json',
    '/path/to/keyflip/config.json',
  ].forEach((n) => assert.strictEqual(secretpaths.isSecretFile(n), false, n));
});

// SECURITY (review P0 #1): a repo initialised by an OLDER keyflip has a STALE .gitignore.
// ensureRepo must refresh it AND untrack anything it now excludes (e.g. a leaked app/ blob).
test('ensureRepo refreshes a stale .gitignore and purges now-ignored files from the index', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'keep.json'), '{"ok":1}');
  // Simulate an old repo whose .gitignore did NOT know about app/, and that already committed it.
  fs.writeFileSync(path.join(ctx.configDir, '.gitignore'), 'creds/\n');
  fs.mkdirSync(path.join(ctx.configDir, 'app'), { recursive: true });
  fs.writeFileSync(path.join(ctx.configDir, 'app', 'work.cookies'), 'sessionKey');
  cp.execFileSync('git', ['-C', ctx.configDir, 'init', '-q']);
  cp.execFileSync('git', ['-C', ctx.configDir, 'add', '-A']);
  cp.execFileSync('git', [
    '-C',
    ctx.configDir,
    '-c',
    'user.email=t@t',
    '-c',
    'user.name=t',
    'commit',
    '-q',
    '-m',
    'legacy',
  ]);
  assert.ok(tracked(ctx.configDir).indexOf('app/work.cookies') !== -1, 'precondition: leaked into the old repo');
  // Now a current keyflip runs ensureRepo -> must refresh + purge.
  vcs.ensureRepo(ctx);
  assert.strictEqual(
    tracked(ctx.configDir).indexOf('app/work.cookies'),
    -1,
    'the leaked secret is untracked after refresh',
  );
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'app', 'work.cookies')), 'the working file itself is NOT deleted');
});

// SECURITY (#35): a thread is a NAME plus POINTERS — that is versioned metadata and must survive
// `migrate` between machines. Its OPTIONAL mirror (`threads.mirror`) is the merged conversation text,
// i.e. everything ever pasted into those sessions, and it must never enter the git repo. The whole
// difference between the two dirs is one line of .gitignore, so both halves are asserted here, on a
// real repo, with real files — plus the remote check the mirror consults before it writes anything.
test('threads/ is versioned, thread-mirror/ never is, and a configured remote blocks the mirror', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = makeCtx();
  fs.writeFileSync(path.join(ctx.configDir, 'keep.json'), '{"ok":1}');
  threads.create(ctx, { slug: 'design', title: 'Threads design' });
  threads.addMember(ctx, 'design', { kind: 'session', id: 'aaaaaaaa-1111-4111-8111-111111111111' });
  config.set(ctx, 'threads.mirror', true);
  const m = threads.mirror(ctx, threads.read(ctx, 'design'));
  assert.strictEqual(m.ok, true, 'a local-only repo may mirror');

  assert.strictEqual(vcs.ensureRepo(ctx), true);
  vcs.autoCommit(ctx, 'thread work');
  const files = tracked(ctx.configDir);
  assert.ok(files.indexOf('threads/design.json') !== -1, 'the pointer file is versioned — that is the feature');
  assert.strictEqual(files.indexOf('thread-mirror/design.md'), -1, 'the conversation text is NEVER committed');
  assert.ok(fs.existsSync(path.join(ctx.configDir, 'thread-mirror', 'design.md')), 'the mirror itself stays on disk');

  // The gate is git's own answer, not a cached flag: add a remote and the next mirror refuses.
  assert.strictEqual(vcs.hasRemote(ctx), false, 'no remote until one is added');
  cp.execFileSync('git', [
    '-C',
    ctx.configDir,
    'remote',
    'add',
    'origin',
    path.join(ctx.configDir, '..', 'elsewhere.git'),
  ]);
  assert.strictEqual(vcs.hasRemote(ctx), true, 'hasRemote reads live state');
  const refused = threads.mirror(ctx, threads.read(ctx, 'design'));
  assert.strictEqual(refused.ok, false, 'the mirror refuses once the repo could leave this machine');
  assert.strictEqual(refused.reason, 'remote-configured');
  assert.ok(
    fs.existsSync(path.join(ctx.configDir, 'thread-mirror', 'design.md')),
    'refusing does not delete what is already there',
  );
  assert.strictEqual(
    tracked(ctx.configDir).indexOf('thread-mirror/design.md'),
    -1,
    'and it is still ignored after the remote appears',
  );
});
