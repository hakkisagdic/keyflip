import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as agyusage from '../src/agyusage.js';
import * as antigravity from '../src/antigravity.js';
import { makeCtx } from './helpers.js';

const NOW_MS = Date.UTC(2026, 0, 1, 0, 0, 0);

function sampleUsagePayload() {
  return {
    conversation_id: '',
    status: 'SUCCESS',
    response: 'RAW-RESPONSE-SECRET-CHECK',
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
                remaining_fraction: 0.4,
                reset_time: '2026-01-05T00:00:00Z',
              },
              {
                id: 'gemini-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 0.85,
                reset_time: '2026-01-01T04:00:00Z',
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
                remaining_fraction: 0,
                reset_time: '2026-01-03T05:30:00Z',
              },
              {
                id: '3p-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  };
}

test('K1: parseUsageJson normalizes two groups and two windows with used, left, resetsAt', function () {
  const parsed = agyusage.parseUsageJson(JSON.stringify(sampleUsagePayload()));
  assert.strictEqual(parsed.status, 'ok');
  assert.ok(parsed.groups.gemini);
  assert.ok(parsed.groups.claude_gpt);

  assert.deepStrictEqual(parsed.groups.gemini.windows.weekly, {
    used: 60,
    left: 40,
    resetsAt: '2026-01-05T00:00:00.000Z',
    disabled: false,
  });
  assert.deepStrictEqual(parsed.groups.gemini.windows['5h'], {
    used: 15,
    left: 85,
    resetsAt: '2026-01-01T04:00:00.000Z',
    disabled: false,
  });
  assert.deepStrictEqual(parsed.groups.claude_gpt.windows.weekly, {
    used: 100,
    left: 0,
    resetsAt: '2026-01-03T05:30:00.000Z',
    disabled: false,
  });
  assert.deepStrictEqual(parsed.groups.claude_gpt.windows['5h'], {
    used: 0,
    left: 100,
    resetsAt: null,
    disabled: true,
  });
});

test('K1: corrupt or failed usage JSON returns status unknown', function () {
  assert.strictEqual(agyusage.parseUsageJson('{not-json').status, 'unknown');
  assert.strictEqual(agyusage.parseUsageJson(null).status, 'unknown');
  assert.strictEqual(agyusage.parseUsageJson({ status: 'ERROR', command: { data: { groups: [] } } }).status, 'unknown');
});

test('parseCreditsJson parses integer defensively and returns null on non-numeric input', function () {
  assert.strictEqual(
    agyusage.parseCreditsJson({ status: 'SUCCESS', command: { data: { remaining_credits: 250 } } }),
    250,
  );
  assert.strictEqual(agyusage.parseCreditsJson('120'), 120);
  assert.strictEqual(agyusage.parseCreditsJson('not-a-number'), null);
  assert.strictEqual(agyusage.parseCreditsJson({ command: { data: { remaining_credits: 'oops' } } }), null);
  assert.strictEqual(agyusage.parseCreditsJson({ command: { data: { remaining_credits: -5 } } }), null);
});

test('readUsage uses 60s timeout, parses credits, and writes normalized lastUsage to active meta.json without secrets', async function () {
  const ctx = makeCtx();
  const tok = JSON.stringify({ email: 'user@example.com', access_token: 'tok-' + 'secret-val' });
  await antigravity.capture(ctx, 'acct-a', {
    keychain: {
      read: async function () {
        return { found: true, token: tok };
      },
    },
  });

  const calls = [];
  const runner = async function (cmd, args, opts) {
    calls.push({ cmd: cmd, args: args, timeoutMs: opts && opts.timeoutMs });
    if (args.indexOf('/usage') !== -1) {
      return { code: 0, stdout: JSON.stringify(sampleUsagePayload()), stderr: '' };
    }
    if (args.indexOf('/credits') !== -1) {
      return {
        code: 0,
        stdout: JSON.stringify({ status: 'SUCCESS', command: { data: { remaining_credits: 75 } } }),
        stderr: '',
      };
    }
    return { code: 1, stdout: '', stderr: '' };
  };

  const res = await agyusage.readUsage(ctx, {
    runner: runner,
    now: function () {
      return NOW_MS;
    },
  });
  assert.strictEqual(res.status, 'ok');
  assert.strictEqual(res.credits, 75);
  assert.strictEqual(calls.length, 2);
  assert.strictEqual(calls[0].cmd, 'agy');
  assert.strictEqual(calls[0].timeoutMs, 60000);
  assert.strictEqual(calls[1].timeoutMs, 60000);

  const metaPath = path.join(ctx.configDir, 'surfaces', 'antigravity', 'acct-a', 'meta.json');
  const metaRaw = fs.readFileSync(metaPath, 'utf8');
  const meta = JSON.parse(metaRaw);
  assert.strictEqual(meta.lastUsage.credits, 75);
  assert.strictEqual(meta.lastUsage.readAt, '2026-01-01T00:00:00.000Z');
  assert.strictEqual(meta.lastUsage.groups.gemini.windows.weekly.used, 60);
  assert.doesNotMatch(metaRaw, /RAW-RESPONSE-SECRET-CHECK|secret-val/);
});

test('a reading is stored for nobody when the keychain does not say who is signed in', async function () {
  const ctx = makeCtx();
  const tok = JSON.stringify({ email: 'user@example.com', access_token: 'tok-FAKE' });
  await antigravity.capture(ctx, 'acct-a', { keychain: { read: async () => ({ found: true, token: tok }) } });
  const runner = async (cmd, args) =>
    args.includes('/usage')
      ? { code: 0, stdout: JSON.stringify(sampleUsagePayload()), stderr: '' }
      : { code: 1, stdout: '', stderr: '' };
  const lastUsage = () =>
    JSON.parse(fs.readFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'acct-a', 'meta.json'), 'utf8'))
      .lastUsage;
  const read = (answer) =>
    agyusage.readUsage(ctx, { runner: runner, now: () => NOW_MS, keychain: { read: async () => answer } });
  assert.strictEqual((await read({ found: false, error: 'no answer' })).status, 'ok');
  assert.strictEqual(lastUsage(), undefined);
  await read({ found: true, token: tok });
  assert.strictEqual(lastUsage().readAt, '2026-01-01T00:00:00.000Z');
});

test('readUsage degrades to unknown on non-zero exit or thrown runner, and keeps usage ok when credits fails', async function () {
  const ctx = makeCtx();
  const bad = await agyusage.readUsage(ctx, {
    runner: async function () {
      throw new Error('boom');
    },
  });
  assert.strictEqual(bad.status, 'unknown');

  const noCreds = await agyusage.readUsage(ctx, {
    runner: async function (_cmd, args) {
      if (args.indexOf('/usage') !== -1) return { code: 0, stdout: JSON.stringify(sampleUsagePayload()) };
      return { code: 1, stdout: 'invalid' };
    },
  });
  assert.strictEqual(noCreds.status, 'ok');
  assert.strictEqual(noCreds.credits, null);
});

test('agy reader: the credits call leaves time for the usage answer, or is not made', async () => {
  const asked = async (remaining) => {
    const calls = [];
    const runner = async (cmd, args, o) => {
      calls.push([args[1], o.timeoutMs]);
      return { code: 0, stdout: args[1] === '/usage' ? JSON.stringify(sampleUsagePayload()) : '{}', stderr: '' };
    };
    const r = await agyusage.readUsage(null, { writeMeta: false, runner, timeoutMs: 45000, remaining });
    assert.strictEqual(r.status, 'ok', r.reason);
    return calls;
  };
  assert.deepStrictEqual(await asked(() => 3000), [
    ['/usage', 2700], // the forced end of a stuck command (300 ms here) fits into the budget too
    ['/credits', 2200],
  ]);
  assert.deepStrictEqual(await asked(() => 400), [['/usage', 360]]);
});

test('FAB-3513: readUsage marks a refusal only when agy itself turned the login away', async function () {
  const refused = async (res) =>
    (await agyusage.readUsage(null, { runner: async () => res, writeMeta: false })).refused === true;
  const out = (code, stderr, more) => Object.assign({ code: code, stdout: '', stderr: stderr }, more);
  assert.strictEqual(await refused(out(1, 'You are not logged in')), true);
  assert.strictEqual(await refused(out(1, 'authentication timed out')), true);
  assert.strictEqual(await refused(out(1, 'err')), true);
  assert.strictEqual(await refused(out(0, '', { stdout: '{"status":"ERROR","error":"invalid_grant"}' })), true);
  assert.strictEqual(await refused(out(0, '', { stdout: '{"status":"ERROR","error":"try later"}' })), false);
  assert.strictEqual(await refused(out(0, '', { stdout: 'Please wait' })), false);
  assert.strictEqual(await refused(out(1, 'not logged in', { timedOut: true })), false);
  assert.strictEqual(await refused(out(1, '', { error: new Error('ENOENT') })), false);
  assert.strictEqual(await refused(out(1, 'HTTP 503 service unavailable')), false);
  assert.strictEqual(await refused(out(127, 'agy: command not found')), false);
});
