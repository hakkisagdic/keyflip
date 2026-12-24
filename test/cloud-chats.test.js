// `conv pull`: chats that ran in Warp's and Factory's cloud (FAB-5841). The answers below have the shapes of the two
// published API definitions; nothing here reaches the network.
/* global Response */
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import * as cloudchats from '../src/cloudchats.js';
import * as conversations from '../src/conversations.js';
import * as convfeed from '../src/convfeed.js';
import { makeCtx } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const KEY = 'test-key-not-real';
const SINCE = Date.parse('2026-12-01T00:00:00Z');
const NOW = Date.parse('2026-12-24T15:00:00Z');

function stub(routes) {
  const calls = [];
  const fetch = async (href, init) => {
    const url = new URL(href);
    calls.push({ url: url, init: init });
    const hit = routes[url.host + url.pathname];
    const answer = typeof hit === 'function' ? hit(url, calls) : hit;
    if (!answer) return new Response('{"detail":"secret server words"}', { status: 404 });
    if (answer instanceof Response) return answer;
    return new Response(JSON.stringify(answer), { status: 200 });
  };
  const waits = [];
  return { net: { key: KEY, fetch: fetch, sleep: async (ms) => waits.push(ms), now: NOW }, calls: calls, waits: waits };
}

const run = (o) =>
  Object.assign(
    { state: 'SUCCEEDED', created_at: '2026-12-20T09:00:00Z', updated_at: '2026-12-20T09:30:00Z', source: 'WEB_APP' },
    o,
  );
const text = (t) => [{ type: 'text', text: t }];
const RUNS = 'app.warp.dev/api/v1/agent/runs';
const SESSIONS = 'api.factory.ai/api/v0/sessions';

function warpRoutes() {
  return {
    [RUNS]: (url) =>
      url.searchParams.get('cursor')
        ? {
            runs: [
              run({ run_id: 'r-old', conversation_id: 'c-1', title: 'old', prompt: 'x' }),
              run({ run_id: 'r-kid', conversation_id: 'c-2', title: 'alt', prompt: 'y', parent_run_id: 'r-1' }),
              run({ run_id: '../../evil', title: 'path', prompt: 'z' }),
            ],
            page_info: { has_next_page: false, next_cursor: 'again' },
          }
        : {
            runs: [
              run({ run_id: 'r-1', conversation_id: 'c-1', title: 'Rapor sayfası', prompt: 'ctx + Raporu düzelt' }),
              run({
                run_id: 'r-3',
                title: 'Gece bakımı',
                source: 'SCHEDULED_AGENT',
                prompt: 'long',
                submitted_prompt: 'Bakımı yap',
                status_message: { message: 'Ortam kurulamadı' },
              }),
            ],
            page_info: { has_next_page: true, next_cursor: 'p2' },
          },
    [RUNS + '/r-1/conversation']: {
      conversation_id: 'c-1',
      steps: [
        {
          id: 's1',
          messages: [
            { role: 'system', content: text('gizli yönerge') },
            { role: 'user', content: text('Raporu düzelt'), timestamp: '2026-12-20T09:01:00Z' },
            {
              role: 'assistant',
              content: [
                { type: 'action', id: 'a', category: 'files', name: 'edit_files', input: {} },
                { type: 'text', text: 'Düzelttim, testler kaldı.' },
              ],
              timestamp: '2026-12-20T09:20:00Z',
            },
            { role: 'tool', content: [{ type: 'action_result', action_id: 'a', name: 'edit_files', output: {} }] },
          ],
          steps: [{ id: 's2', messages: [{ role: 'user', content: text('alt ajan işi') }], steps: [] }],
        },
      ],
    },
    [RUNS + '/r-kid/conversation']: {
      conversation_id: 'c-2',
      steps: [{ id: 's', messages: [{ role: 'user', content: text('çocuk') }], steps: [] }],
    },
  };
}

const session = (id, extra) =>
  Object.assign({ sessionId: id, status: 'idle', messageCount: 2, createdAt: NOW - 9e6, updatedAt: NOW - 6e6 }, extra);
const msg = (role, t, at, extra) =>
  Object.assign({ id: 'm' + at, role: role, content: text(t), createdAt: NOW - 9e6 + at, updatedAt: NOW }, extra);

function droidRoutes() {
  return {
    [SESSIONS]: (url) =>
      url.searchParams.get('cursor') === 'n2'
        ? { sessions: [session('d-api')], pagination: { hasMore: false, nextCursor: null } }
        : url.searchParams.get('cursor') === 'n1'
          ? { sessions: [], pagination: { hasMore: true, nextCursor: 'n2' } }
          : { sessions: [session('d-1', { title: 'Ödeme' })], pagination: { hasMore: true, nextCursor: 'n1' } },
    [SESSIONS + '/d-1/messages']: {
      messages: [
        msg('assistant', 'Baktım, yarına kaldı.', 3),
        msg('user', 'context', 0, { visibility: 'llm_only' }),
        msg('user', 'Ödeme ekranına bak', 1, { userMessageSource: 'web' }),
        msg('user', 'orkestratör', 2, { sender: { kind: 'orchestrator', sessionId: 'x' } }),
      ],
      pagination: { hasMore: false, nextCursor: null },
    },
    [SESSIONS + '/d-api/messages']: {
      messages: [msg('user', 'otomatik iş', 1, { userMessageSource: 'automation' }), msg('assistant', 'tamam', 2)],
      pagination: { hasMore: false, nextCursor: null },
    },
  };
}

test('conv pull: Warp runs become conversations; a run without a transcript keeps its prompt', async () => {
  const ctx = makeCtx();
  const s = stub(warpRoutes());
  const r = await cloudchats.pull(ctx, 'warp', s.net, { sinceMs: SINCE, limit: 500 });
  assert.deepStrictEqual(r, { listed: 3, saved: 3, unchanged: 0, partial: 1, empty: 0, failed: 1, more: false });
  assert.strictEqual(s.calls[0].url.searchParams.get('updated_after'), '2026-12-01T00:00:00.000Z');
  s.calls.forEach((c) => {
    assert.strictEqual(c.init.method, 'GET');
    assert.strictEqual(c.init.redirect, 'error');
    assert.strictEqual(c.init.headers.Authorization, 'Bearer ' + KEY);
    assert.ok(!c.url.href.includes(KEY));
  });

  const rows = conversations.discover(ctx, { apps: ['warp'] }).map((src) => conversations.load(ctx, src, {}));
  const byId = new Map(rows.map((c) => [c.id, c]));
  assert.deepStrictEqual([...byId.keys()].sort(), ['warp:c-1', 'warp:c-2', 'warp:r-3']);
  const c1 = byId.get('warp:c-1');
  assert.strictEqual(c1.surface, 'cloud');
  assert.strictEqual(c1.title, 'Rapor sayfası');
  assert.strictEqual(c1.updatedAt, '2026-12-20T09:30:00.000Z');
  assert.deepStrictEqual(
    c1.messages.map((m) => [m.role, m.text, m.tools]),
    [
      ['user', 'Raporu düzelt', []],
      ['assistant', 'Düzelttim, testler kaldı.', ['edit_files']],
    ],
  );
  assert.strictEqual(byId.get('warp:c-2').parentId, 'warp:c-1');
  assert.deepStrictEqual(
    byId.get('warp:r-3').messages.map((m) => m.text),
    ['Bakımı yap', 'Ortam kurulamadı'],
  );

  const file = path.join(cloudchats.dirOf(ctx, 'warp'), 'c-1.jsonl');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(file).mode & 0o777, 0o600);
  const stored = fs.readdirSync(ctx.configDir, { recursive: true }).map((n) => path.join(ctx.configDir, String(n)));
  stored.filter((p) => fs.statSync(p).isFile()).forEach((p) => assert.ok(!fs.readFileSync(p, 'utf8').includes(KEY), p));
});

test('conv pull: a second pull asks again only for what changed or was partial', async () => {
  const ctx = makeCtx();
  await cloudchats.pull(ctx, 'warp', stub(warpRoutes()).net, { sinceMs: SINCE, limit: 500 });
  const s = stub(warpRoutes());
  const r = await cloudchats.pull(ctx, 'warp', s.net, { sinceMs: SINCE, limit: 500 });
  assert.strictEqual(r.unchanged, 2);
  assert.deepStrictEqual(
    s.calls.map((c) => c.url.pathname).filter((p) => p.endsWith('/conversation')),
    ['/api/v1/agent/runs/r-3/conversation'],
  );
  const few = await cloudchats.pull(makeCtx(), 'warp', stub(warpRoutes()).net, { sinceMs: SINCE, limit: 1 });
  assert.strictEqual(few.saved, 1);
  assert.strictEqual(few.more, true);
});

test('conv pull: Factory sessions, in the order they were written, without what a person did not type', async () => {
  const ctx = makeCtx();
  const s = stub(droidRoutes());
  const r = await cloudchats.pull(ctx, 'droid', s.net, { sinceMs: SINCE, limit: 500 });
  assert.strictEqual(r.saved, 2);
  assert.strictEqual(s.calls[0].url.searchParams.get('updatedAfter'), String(SINCE));
  assert.strictEqual(s.calls[0].url.searchParams.get('updatedBefore'), String(NOW));
  const src = conversations.discover(ctx, { apps: ['droid'] }).find((x) => x.sessionId === 'd-1');
  assert.deepStrictEqual(
    conversations.load(ctx, src, {}).messages.map((m) => [m.role, m.text]),
    [
      ['user', 'Ödeme ekranına bak'],
      ['assistant', 'Baktım, yarına kaldı.'],
    ],
  );
});

test('conv feed leaves out the cloud chats that a program started', async () => {
  const ctx = makeCtx();
  await cloudchats.pull(ctx, 'warp', stub(warpRoutes()).net, { sinceMs: SINCE, limit: 500 });
  await cloudchats.pull(ctx, 'droid', stub(droidRoutes()).net, { sinceMs: SINCE, limit: 500 });
  const rows = [];
  const r = convfeed.feed(ctx, { apps: ['warp', 'droid'], sinceMs: SINCE, limit: 100 }, (x) => rows.push(x));
  assert.deepStrictEqual(rows.map((x) => x.id).sort(), ['droid:d-1', 'warp:c-1']);
  assert.strictEqual(r.scripted, 2);
});

test('a cloud copy steps back when this machine has the same Droid session', async () => {
  const ctx = makeCtx();
  await cloudchats.pull(ctx, 'droid', stub(droidRoutes()).net, { sinceMs: SINCE, limit: 500 });
  const dir = path.join(ctx.home, '.factory', 'sessions', '-p');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'd-1.jsonl'), '{"type":"session_start","id":"d-1","title":"yerel"}\n');
  const found = conversations.discover(ctx, { apps: ['droid'] }).filter((x) => x.sessionId === 'd-1');
  assert.deepStrictEqual(
    found.map((x) => x.kind),
    ['droid-session'],
  );
});

test('conv pull: waits on 429, stops at a refused key, and quotes neither the key nor the answer', async () => {
  let n = 0;
  const busy = stub({
    [RUNS]: () =>
      n++ ? { runs: [], page_info: {} } : new Response('', { status: 429, headers: { 'retry-after': '7' } }),
  });
  const r = await cloudchats.pull(makeCtx(), 'warp', busy.net, { sinceMs: SINCE, limit: 5 });
  assert.strictEqual(r.listed, 0);
  assert.deepStrictEqual(busy.waits, [7000]);

  const refused = stub({ [SESSIONS]: () => new Response('bad ' + KEY, { status: 403 }) });
  await assert.rejects(cloudchats.pull(makeCtx(), 'droid', refused.net, { sinceMs: SINCE, limit: 5 }), (e) => {
    assert.strictEqual(e.status, 403);
    assert.strictEqual(e.message, 'HTTP 403');
    return true;
  });
  assert.strictEqual(refused.calls.length, 1);
  const odd = stub({ [RUNS]: { nope: 1 } });
  await assert.rejects(cloudchats.pull(makeCtx(), 'warp', odd.net, { limit: 5 }), /unexpected answer/);
});

test('conv pull without a key says which one is missing and sends nothing', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-pull-'));
  const env = Object.assign({}, process.env, { HOME: h, USERPROFILE: h, KEYFLIP_CONFIG_DIR: path.join(h, 'cfg') });
  delete env.WARP_API_KEY;
  delete env.FACTORY_API_KEY;
  const r = cp.spawnSync(process.execPath, [BIN, 'conv', 'pull'], { env: env, encoding: 'utf8' });
  assert.strictEqual(r.status, 1, r.stderr);
  assert.match(r.stdout, /warp: skipped, no key: set WARP_API_KEY/);
  assert.match(r.stdout, /droid: skipped, no key: set FACTORY_API_KEY/);
  const wrong = cp.spawnSync(process.execPath, [BIN, 'conv', 'pull', '--app', 'cursor'], {
    env: env,
    encoding: 'utf8',
  });
  assert.notStrictEqual(wrong.status, 0);
  assert.match(wrong.stdout + wrong.stderr, /no cloud chats for 'cursor'/);
});
