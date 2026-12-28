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
import { readResume } from '../src/resumerecord.js';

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
