// Desktop sessions that stand at a usage limit go into the resume record when a switch reopens Claude
// (desktop.resumeAtLimit, FAB-4800). Made-up accounts, ids and transcripts only.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as config from '../src/config.js';
import * as desktoprestart from '../src/desktoprestart.js';
import { MAX_AGE_MS, stoppedAtLimit } from '../src/limitstopped.js';
import { pruneResume, readResume, writeResumeRecord } from '../src/resumerecord.js';

const NOW = Date.now();
const LIMIT = 'You\u2019ve hit your session limit \u00b7 resets 3pm'.replace('\u2019', "'");
const iso = (ms) => new Date(ms).toISOString();
const says = (text, more) =>
  Object.assign(
    {
      type: 'assistant',
      timestamp: iso(NOW - 60e3),
      message: { stop_reason: 'end_turn', content: [{ type: 'text', text: text }] },
    },
    more,
  );
const limit = (more) => says(LIMIT, Object.assign({ isApiErrorMessage: true, error: 'rate_limit' }, more));
const asks = (text) => ({ type: 'user', timestamp: iso(NOW - 50e3), message: { content: text } });

function mac(t, on) {
  const ctx = makeCtx({ platform: 'darwin', appDataDir: true, run: () => ({ code: 1, stdout: '', stderr: '' }) });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  if (on !== false) config.set(ctx, 'desktop.resumeAtLimit', true);
  let n = 0;
  const list = [];
  return {
    ctx: ctx,
    list: list,
    add: function (id, lines, more) {
      const sid = 'sess-' + ++n;
      const dir = path.join(ctx.claudeDir || path.join(ctx.home, '.claude'), 'projects', '-w');
      fs.mkdirSync(dir, { recursive: true });
      if (lines) fs.writeFileSync(path.join(dir, sid + '.jsonl'), lines.map((l) => JSON.stringify(l) + '\n').join(''));
      const s = {
        pid: process.pid,
        entrypoint: 'claude-desktop',
        status: 'idle',
        sessionId: sid,
        cwd: '/w',
        hostSessionId: id,
      };
      list.push(Object.assign(s, more));
    },
    // Only one session file can carry the pid of a live process here.
    write: function (i) {
      const dir = path.join(ctx.home, '.claude', 'sessions');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, process.pid + '.json'), JSON.stringify(list[i]));
    },
  };
}

test('only an open session whose last turn ended at the limit of the subscription is taken', function (t) {
  const m = mac(t);
  m.add('at-limit', [asks('go'), limit()]);
  m.add('at-limit-by-field', [limit({ quotaLimits: { status: 'rejected' }, message: { content: 'other words' } })]);
  m.add('works', [limit()], { status: 'busy' });
  m.add('asks', [limit()], { status: 'waiting' });
  m.add('taken-over', [limit(), asks('no, do this')]);
  m.add('interrupted', [limit(), asks('[Request interrupted by user]')]);
  m.add('done', [limit(), says('done')]);
  m.add('only-talks-about-it', [says(LIMIT)]);
  m.add('per-minute', [says('API Error: 429 too many requests, retry in 20 seconds', { isApiErrorMessage: true })]);
  m.add('left-long-ago', [limit({ timestamp: iso(NOW - MAX_AGE_MS - 1000) })]);
  m.add('no-time', [limit({ timestamp: undefined })]);
  m.add('no-transcript', null);
  m.add('scheduled', [limit()], { name: 'task' });
  m.add(undefined, [limit()]);
  const ids = stoppedAtLimit(m.ctx, { sessions: m.list, nowMs: NOW, isIgnored: (s) => s.name === 'task' });
  assert.deepStrictEqual(ids, ['at-limit', 'at-limit-by-field']);
});

test('off by default', function (t) {
  const m = mac(t, false);
  m.add('at-limit', [limit()]);
  assert.deepStrictEqual(stoppedAtLimit(m.ctx, { sessions: m.list, nowMs: NOW }), []);
});

test('after a switch they are in the record, with the new account; after one that failed they are not', async function (t) {
  // the journaled flow (the app's own quota) and the restart that follows the CLI
  for (const source of ['desktop-quota', undefined]) {
    for (const ok of [true, false]) {
      const m = mac(t);
      m.add('at-limit', [limit()]);
      m.write(0);
      let running = true;
      desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch', source: source });
      const r = await desktoprestart.processPending(m.ctx, {
        notify: async () => {},
        gate: false,
        ui: null,
        resume: null,
        notice: null,
        waitMs: 1,
        openWaitMs: 1,
        pollMs: 1,
        turnWaitSeconds: 0,
        detector: { check: () => ({ busy: false, reason: 'idle' }) },
        desktopAccount: source ? undefined : () => 'acct-a',
        isRunning: () => running,
        quit: async () => void (running = false),
        open: async () => void (running = true),
        kinds: { account: async () => (ok ? { ok: true } : { ok: false, reason: 'disk full' }) },
        signedIn: async () => true,
      });
      const what = JSON.stringify([source, ok, r]);
      const rec = readResume(m.ctx).record;
      if (ok) {
        assert.strictEqual(r.state, 'restarted', what);
        assert.deepStrictEqual([rec.sessions, rec.to], [['at-limit'], 'acct-b'], what);
      } else assert.strictEqual(rec, null, what);
    }
  }
});

test('nobody can say whether the app kept the sign-in: the restart that follows the CLI writes no list', async function (t) {
  for (const [kept, want] of [
    [true, ['at-limit']],
    [null, null],
    [false, null],
  ]) {
    const m = mac(t);
    m.add('at-limit', [limit()]);
    m.write(0);
    let running = true;
    desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-b', reason: 'autoswitch' });
    await desktoprestart.processPending(m.ctx, {
      notify: async () => {},
      gate: false,
      ui: null,
      resume: null,
      notice: null,
      waitMs: 1,
      openWaitMs: 1,
      pollMs: 1,
      turnWaitSeconds: 0,
      detector: { check: () => ({ busy: false, reason: 'idle' }) },
      desktopAccount: () => 'acct-a',
      isRunning: () => running,
      quit: async () => void (running = false),
      open: async () => void (running = true),
      kinds: { account: async () => ({ ok: true }) },
      signedIn: async () => kept,
    });
    const rec = readResume(m.ctx).record;
    assert.deepStrictEqual(rec && rec.sessions, want, String(kept));
  }
});

test('a session that its person took over after the switch is not in the list any more', function (t) {
  const after = (o) => Object.assign({}, o, { timestamp: iso(Date.now() + 1000) });
  const took = {
    'a prompt': [after(asks('something else'))],
    'an interrupt': [after(asks('[Request interrupted by user]'))],
    'an answer that ended': [after(asks('go on')), after(says('done'))],
  };
  const did = {
    nothing: [],
    'what the switch itself left': [
      Object.assign(asks('[Request interrupted by user]'), { timestamp: iso(Date.now()) }),
    ],
    'a line of the program': [
      after(says('No response requested.', { message: { model: '<synthetic>', stop_reason: 'end_turn' } })),
    ],
    'a line that ends no turn': [after(says('working', { message: { stop_reason: 'tool_use', content: [] } }))],
  };
  // told by the live process, or by the app's own record once that is gone
  for (const from of ['process', 'app']) {
    for (const [lines, waits] of [
      [took, false],
      [did, true],
    ])
      for (const [what, more] of Object.entries(lines)) {
        const m = mac(t);
        m.add('local_one', [limit()].concat(what.startsWith('what the switch') ? more : []));
        if (from === 'process') m.write(0);
        else {
          const dir = path.join(m.ctx.appDataDir, 'claude-code-sessions', 'acc', 'org');
          fs.mkdirSync(dir, { recursive: true });
          fs.writeFileSync(path.join(dir, 'local_one.json'), JSON.stringify({ cliSessionId: 'sess-1', cwd: '/w' }));
        }
        writeResumeRecord(m.ctx, { sessions: ['local_one', 'local_unknown'], from: 'acct-a', to: 'acct-b' });
        const file = path.join(m.ctx.claudeDir, 'projects', '-w', 'sess-1.jsonl');
        if (!what.startsWith('what the switch')) more.forEach((l) => fs.appendFileSync(file, JSON.stringify(l) + '\n'));
        const want = waits ? ['local_one', 'local_unknown'] : ['local_unknown'];
        const msg = from + ': ' + what;
        assert.deepStrictEqual(desktoprestart.resumePending(m.ctx, {}).sessions, want, msg);
        // An ack of the other one leaves nothing that would come back.
        const left = desktoprestart.resumePending(m.ctx, { ack: ['local_unknown'] }).sessions;
        assert.deepStrictEqual(left, waits ? ['local_one'] : [], msg);
        assert.deepStrictEqual((readResume(m.ctx).record || { sessions: [] }).sessions, left, msg);
      }
  }
});

test('a second switch keeps only what still waits', async function (t) {
  for (const source of ['desktop-quota', undefined]) {
    const m = mac(t);
    m.add('was-at-limit', [limit()]);
    m.write(0);
    writeResumeRecord(m.ctx, { sessions: ['was-at-limit', 'elsewhere'], from: 'acct-a', to: 'acct-b' });
    const done = Object.assign(says('done'), { timestamp: iso(Date.now() + 1000) });
    fs.appendFileSync(path.join(m.ctx.claudeDir, 'projects', '-w', 'sess-1.jsonl'), JSON.stringify(done) + '\n');
    let running = true;
    desktoprestart.request(m.ctx, { kind: 'account', target: 'acct-c', reason: 'autoswitch', source: source });
    const r = await desktoprestart.processPending(m.ctx, {
      notify: async () => {},
      gate: false,
      ui: null,
      resume: null,
      notice: null,
      waitMs: 1,
      openWaitMs: 1,
      pollMs: 1,
      turnWaitSeconds: 0,
      detector: { check: () => ({ busy: false, reason: 'idle' }) },
      desktopAccount: source ? undefined : () => 'acct-b',
      isRunning: () => running,
      quit: async function () {
        running = false; // its process goes, and its session file with it
        fs.rmSync(path.join(m.ctx.home, '.claude', 'sessions'), { recursive: true });
      },
      open: async () => void (running = true),
      kinds: { account: async () => ({ ok: true }) },
      signedIn: async () => true,
    });
    assert.strictEqual(r.state, 'restarted', JSON.stringify(r));
    assert.deepStrictEqual(readResume(m.ctx).record.sessions, ['elsewhere'], String(source));
  }
  // one that is cut again waits again
  const m = mac(t);
  m.add('one', [limit(), Object.assign(asks('go on'), { timestamp: iso(Date.now() + 1000) })]);
  m.write(0);
  writeResumeRecord(m.ctx, { sessions: ['one', 'two'], to: 'acct-b' });
  writeResumeRecord(m.ctx, { sessions: ['one'], to: 'acct-c' });
  assert.deepStrictEqual(readResume(m.ctx).record.sessions, ['one', 'two']);
  pruneResume(m.ctx);
  assert.deepStrictEqual(readResume(m.ctx).record.sessions, ['two'], 'its prompt is newer than the record');
});

test('Claude opened by hand between two closes: a session that went on meanwhile is not in the list', async function (t) {
  for (const wentOn of [true, false]) {
    const m = mac(t);
    m.add('at-limit', [limit()]);
    m.write(0);
    let running = true;
    let closes = 0;
    desktoprestart.request(m.ctx, {
      kind: 'account',
      target: 'acct-b',
      reason: 'autoswitch',
      source: 'desktop-quota',
    });
    const deps = {
      notify: async () => {},
      gate: false,
      ui: null,
      resume: null,
      notice: null,
      waitMs: 1,
      openWaitMs: 1,
      pollMs: 1,
      turnWaitSeconds: 0,
      detector: { check: () => ({ busy: false, reason: 'idle' }) },
      isRunning: () => running,
      quit: async function () {
        running = false;
        if (++closes === 1) throw new Error('made-up crash'); // Claude is closed, and keyflip is cut off right there
      },
      open: async () => void (running = true),
      kinds: { account: async () => ({ ok: true }) },
      signedIn: async () => true,
    };
    await assert.rejects(desktoprestart.processPending(m.ctx, deps), /made-up crash/);
    running = true; // its person opens Claude
    if (wentOn) {
      const done = Object.assign(says('done'), { timestamp: iso(Date.now() + 1000) });
      fs.appendFileSync(path.join(m.ctx.claudeDir, 'projects', '-w', 'sess-1.jsonl'), JSON.stringify(done) + '\n');
    }
    const r = await desktoprestart.processPending(m.ctx, deps);
    assert.deepStrictEqual([r.state, closes], ['restarted', 2], JSON.stringify(r));
    assert.deepStrictEqual((readResume(m.ctx).record || { sessions: [] }).sessions, wentOn ? [] : ['at-limit']);
  }
});
