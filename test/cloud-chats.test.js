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
import { fileURLToPath, pathToFileURL } from 'url';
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
  assert.deepStrictEqual(r, {
    invalid: 1,
    listed: 3,
    unchanged: 0,
    saved: 2,
    partial: 1,
    unread: 0,
    kept: 0,
    empty: 0,
    failed: 0,
    more: false,
    stopped: null,
    left: 0,
  });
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
  const kinds = (body) => {
    fs.writeFileSync(path.join(dir, 'd-1.jsonl'), body);
    const found = conversations.discover(ctx, { apps: ['droid'] }).filter((x) => x.sessionId === 'd-1');
    return found.map((x) => x.kind).sort();
  };
  const head = '{"type":"session_start","id":"d-1","title":"yerel"}\n';
  const said = '{"type":"message","message":{"role":"user","content":"yerel"}}\n';
  assert.deepStrictEqual(kinds(head + said), ['droid-session']);
  // A local file without a conversation in it does not hide the whole copy.
  assert.deepStrictEqual(kinds(''), ['cloud-chat']);
  assert.deepStrictEqual(kinds(head), ['cloud-chat']);
  const injected = '{"type":"message","message":{"role":"user","visibility":"llm_only","content":"ctx"}}\n';
  assert.deepStrictEqual(kinds(head + injected), ['cloud-chat']);
  // Its first words come after a line of more than a megabyte, or are on one.
  const image = { type: 'image', source: { data: 'A'.repeat(3 << 20) } };
  const long = (role, ...blocks) =>
    JSON.stringify({ type: 'message', message: { role: role, visibility: undefined, content: blocks } }) + '\n';
  assert.deepStrictEqual(kinds(head + long('user', image) + said), ['droid-session']);
  assert.deepStrictEqual(kinds(head + long('user', image, { type: 'text', text: 'şu ekran' })), ['droid-session']);
  assert.deepStrictEqual(kinds(head + long('user', image)), ['cloud-chat']);
});

test('conv pull: a whole copy is never replaced by a partial one', async () => {
  const later = () => () => ({
    runs: [run({ run_id: 'r-1', conversation_id: 'c-1', prompt: 'kısa', updated_at: '2026-12-21T00:00:00Z' })],
    page_info: {},
  });
  const answers = [401, 403, 404, 429, 500].map((status) => () => new Response('', { status: status }));
  answers.push({ conversation_id: 'c-1', steps: [] });
  for (const answer of answers) {
    const ctx = makeCtx();
    await cloudchats.pull(ctx, 'warp', stub(warpRoutes()).net, { sinceMs: SINCE, limit: 500 });
    const file = path.join(cloudchats.dirOf(ctx, 'warp'), 'c-1.jsonl');
    const before = [fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs];
    const s = stub({ [RUNS]: later(), [RUNS + '/r-1/conversation']: answer });
    const r = await cloudchats.pull(ctx, 'warp', s.net, { sinceMs: SINCE, limit: 500 });
    assert.deepStrictEqual([r.kept, r.saved, r.partial, r.failed], [1, 0, 0, 0]);
    assert.deepStrictEqual([fs.readFileSync(file, 'utf8'), fs.statSync(file).mtimeMs], before);
    // It still counts as changed, so the next pull that gets the conversation brings it up to date.
    const again = stub(Object.assign(warpRoutes(), { [RUNS]: later() }));
    assert.strictEqual((await cloudchats.pull(ctx, 'warp', again.net, { sinceMs: SINCE, limit: 500 })).saved, 1);
    assert.ok(fs.readFileSync(file, 'utf8').includes('2026-12-21T00:00:00.000Z'));
  }

  // Factory: the second page of messages fails, or is promised and not named.
  const more = (cursor) => ({ messages: [msg('user', 'yarım', 1)], pagination: { hasMore: true, nextCursor: cursor } });
  const newer = { sessions: [session('d-1', { updatedAt: NOW - 1 })], pagination: { hasMore: false } };
  const halves = [
    (url) => (url.searchParams.get('cursor') ? new Response('', { status: 500 }) : more('p2')),
    () => more(null),
    () => more('same'),
  ];
  for (const half of halves) {
    const ctx = makeCtx();
    await cloudchats.pull(ctx, 'droid', stub(droidRoutes()).net, { sinceMs: SINCE, limit: 500 });
    const file = path.join(cloudchats.dirOf(ctx, 'droid'), 'd-1.jsonl');
    const before = fs.readFileSync(file, 'utf8');
    const s = stub({ [SESSIONS]: newer, [SESSIONS + '/d-1/messages']: half });
    assert.strictEqual((await cloudchats.pull(ctx, 'droid', s.net, { sinceMs: SINCE, limit: 500 })).kept, 1);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
  }
});

test('conv pull: gives up after failures in a row, at a refused key and when its time is over', async () => {
  const many = Array.from({ length: 60 }, (_, i) => run({ run_id: 'r-' + i, prompt: 'p' + i }));
  const list = { runs: many, page_info: {} };
  const answering = (status) => {
    const s = stub({ [RUNS]: list });
    const inner = s.net.fetch;
    s.net.fetch = (href, init) =>
      href.includes('/conversation') ? Promise.resolve(new Response('', { status: status })) : inner(href, init);
    return s;
  };
  const down = await cloudchats.pull(makeCtx(), 'warp', answering(503).net, { limit: 500 });
  assert.strictEqual(down.stopped, 'HTTP 503');
  assert.ok(down.left > 45, String(down.left));
  assert.strictEqual(down.left + down.partial, 60);
  const refused = await cloudchats.pull(makeCtx(), 'warp', answering(401).net, { limit: 500 });
  assert.strictEqual(refused.stopped, 'HTTP 401');
  assert.ok(refused.left >= 56);
  // A conversation that is missing says nothing about the next one.
  const missing = await cloudchats.pull(makeCtx(), 'warp', answering(404).net, { limit: 500 });
  assert.deepStrictEqual([missing.stopped, missing.partial, missing.left], [null, 60, 0]);

  let now = 0;
  const slow = answering(404);
  slow.net.clock = () => (now += 60000);
  const seen = [];
  const late = await cloudchats.pull(makeCtx(), 'warp', slow.net, { limit: 500, onProgress: (d, t) => seen.push(t) });
  assert.match(late.stopped, /time for one pull is over/);
  assert.strictEqual(late.left + late.partial, 60);
  assert.ok(late.partial > 0 && seen.every((t) => t === 60));
});

test('conv pull: chats that keep failing do not keep the others from their turn', async () => {
  const ids = Array.from({ length: 12 }, (_, i) => 'd-' + i);
  const good = { messages: [msg('user', 'söz', 1)], pagination: { hasMore: false } };
  const routes = (updatedAt) => {
    const out = {
      [SESSIONS]: { sessions: ids.map((id) => session(id, { updatedAt: updatedAt })), pagination: { hasMore: false } },
    };
    ids.forEach(
      (id, i) => (out[SESSIONS + '/' + id + '/messages'] = i < 8 ? () => new Response('', { status: 403 }) : good),
    );
    return out;
  };
  const ctx = makeCtx();
  const pull = (limit, updatedAt) =>
    cloudchats.pull(ctx, 'droid', stub(routes(updatedAt || NOW - 5)).net, { sinceMs: SINCE, limit: limit });
  const first = await pull(500);
  assert.deepStrictEqual([first.stopped, first.saved], ['HTTP 403', 0]);
  let saved = 0;
  for (let i = 0; i < 2; i++) saved += (await pull(500)).saved;
  assert.strictEqual(saved, 4);

  // With a limit the ones that failed wait too, and a chat that changed is new again.
  const few = await pull(2);
  assert.deepStrictEqual([few.failed, few.unchanged, few.more], [2, 4, true]);
  const changed = await pull(500, NOW - 1);
  assert.deepStrictEqual([changed.stopped, changed.saved], ['HTTP 403', 0]);

  // The same for runs that have only their prompt.
  const runs = (n) => Array.from({ length: n }, (_, i) => run({ run_id: 'r-' + (n - i), prompt: 'p' }));
  const warpCtx = makeCtx();
  const warp = (n) =>
    cloudchats.pull(warpCtx, 'warp', stub({ [RUNS]: { runs: runs(n), page_info: {} } }).net, { limit: 2 });
  await warp(4);
  await warp(4);
  assert.deepStrictEqual(fs.readdirSync(cloudchats.dirOf(warpCtx, 'warp')).filter((f) => /^r-/.test(f)).length, 4);
});

test('conv pull: the copy made before a run had a conversation goes when the conversation comes', async () => {
  const ctx = makeCtx();
  const list = (extra) => ({
    runs: [run(Object.assign({ run_id: 'r-1', prompt: 'Raporu düzelt' }, extra))],
    page_info: {},
  });
  await cloudchats.pull(ctx, 'warp', stub({ [RUNS]: list() }).net, { limit: 5 });
  const names = () => conversations.discover(ctx, { apps: ['warp'] }).map((s) => s.sessionId);
  assert.deepStrictEqual(names(), ['r-1']);
  const later = list({ conversation_id: 'c-1', updated_at: '2026-12-21T00:00:00Z' });
  const talk = warpRoutes()[RUNS + '/r-1/conversation'];
  await cloudchats.pull(ctx, 'warp', stub({ [RUNS]: later, [RUNS + '/r-1/conversation']: talk }).net, { limit: 5 });
  assert.deepStrictEqual(names(), ['c-1']);
});

test('conv pull: a copy made early stays while the later one does not say all of it', async () => {
  const at = (day) => '2026-12-' + day + 'T00:00:00Z';
  const talk = warpRoutes()[RUNS + '/r-1/conversation'];
  const pull = (ctx, runs, answer) =>
    cloudchats.pull(
      ctx,
      'warp',
      stub({ [RUNS]: { runs: runs.map(run), page_info: {} }, [RUNS + '/r-1/conversation']: answer }).net,
      { limit: 9 },
    );
  const said = (ctx) =>
    conversations
      .discover(ctx, { apps: ['warp'] })
      .flatMap((s) => conversations.load(ctx, s, {}).messages.map((m) => m.text))
      .sort();

  // The prompt of the first run is in no other copy.
  let ctx = makeCtx();
  await pull(ctx, [{ run_id: 'r-old', prompt: 'A' }]);
  const both = ['r-new', 'r-old'].map((id) => ({
    run_id: id,
    conversation_id: 'c-1',
    prompt: id === 'r-new' ? 'B' : 'A',
  }));
  await pull(ctx, both);
  assert.deepStrictEqual(said(ctx), ['A', 'B']);

  // The whole conversation came under the run's id, and under its own id only an error.
  ctx = makeCtx();
  await pull(ctx, [{ run_id: 'r-1', prompt: 'Raporu düzelt' }], talk);
  const whole = said(ctx);
  assert.ok(whole.includes('Düzelttim, testler kaldı.'));
  const named = [{ run_id: 'r-1', conversation_id: 'c-1', prompt: 'Raporu düzelt', updated_at: at(21) }];
  const r = await pull(ctx, named, () => new Response('', { status: 503 }));
  assert.deepStrictEqual([r.kept, r.partial], [1, 0]);
  assert.deepStrictEqual(said(ctx), whole);
  assert.strictEqual((await pull(ctx, named, talk)).saved, 1);
  assert.deepStrictEqual(fs.readdirSync(cloudchats.dirOf(ctx, 'warp')), ['c-1.jsonl']);

  // A conversation goes on in a new run while no transcript comes: the first prompt stays.
  ctx = makeCtx();
  await pull(ctx, [{ run_id: 'r-1', conversation_id: 'c-1', prompt: 'A' }]);
  await pull(ctx, [{ run_id: 'r-2', conversation_id: 'c-1', prompt: 'B', updated_at: at(22) }]);
  await pull(ctx, [{ run_id: 'r-2', conversation_id: 'c-1', prompt: 'B', updated_at: at(22) }]);
  assert.deepStrictEqual(said(ctx), ['A', 'B']);
});

test('conv pull: an answer that says less than the copy takes nothing out of it', async () => {
  const say = (role, t) => ({ role: role, content: text(t) });
  const talk = (...messages) => ({ steps: [{ id: 's', messages: messages }] });
  const four = [say('user', 'A bir'), say('assistant', 'a1'), say('user', 'B iki'), say('assistant', 'b1')];
  const toolOnly = { role: 'assistant', content: [{ type: 'action', name: 'grep' }] };
  // [what the first pull gets, what the second one gets, the words of the copy after it]
  const cases = [
    [null, talk(say('user', 'B iki'), say('assistant', 'b1')), ['istem r-1', 'B iki', 'b1']],
    [talk(...four), talk(say('user', 'C üç')), ['A bir', 'a1', 'B iki', 'b1', 'C üç']],
    [talk(...four), talk(toolOnly), ['A bir', 'a1', 'B iki', 'b1']],
    [talk(...four), talk(four[2], four[3], say('user', 'C üç')), ['A bir', 'a1', 'B iki', 'b1', 'C üç']],
    [talk(...four), talk(four[0], four[1], say('user', 'yeni'), four[3]), ['A bir', 'a1', 'B iki', 'yeni', 'b1']],
    [talk(...four), talk(...four, say('user', 'C üç')), ['A bir', 'a1', 'B iki', 'b1', 'C üç']],
    // Letters inside another word are not the same words.
    [talk(say('user', 'ok')), talk(say('user', 'Tokyo notu')), ['ok', 'Tokyo notu']],
  ];
  for (const [first, second, words] of cases) {
    const ctx = makeCtx();
    const pull = (n, answer) =>
      cloudchats.pull(
        ctx,
        'warp',
        stub({
          [RUNS]: {
            runs: [
              run({
                run_id: 'r-' + n,
                conversation_id: 'c-1',
                prompt: 'istem r-' + n,
                updated_at: '2026-12-2' + n + 'T00:00:00Z',
              }),
            ],
            page_info: {},
          },
          [RUNS + '/r-' + n + '/conversation']: answer,
        }).net,
        { limit: 5 },
      );
    await pull(1, first);
    assert.strictEqual((await pull(2, second)).saved, 1);
    const [src] = conversations.discover(ctx, { apps: ['warp'] });
    assert.deepStrictEqual(
      conversations
        .load(ctx, src, {})
        .messages.map((m) => m.text)
        .filter(Boolean),
      words,
    );
    assert.strictEqual((await pull(2, second)).unchanged, 1);
  }
});

test('conv pull: those that got nothing take turns, and an empty chat waits too', async () => {
  const ids = ['d-0', 'd-1', 'd-2', 'd-3'];
  const refused = () => new Response('', { status: 403 });
  const empty = { messages: [], pagination: { hasMore: false } };
  const good = { messages: [msg('user', 'söz', 1)], pagination: { hasMore: false } };
  for (const nothing of [refused, empty]) {
    const ctx = makeCtx();
    const pull = (last) => {
      const routes = { [SESSIONS]: { sessions: ids.map((id) => session(id)), pagination: { hasMore: false } } };
      ids.forEach((id) => (routes[SESSIONS + '/' + id + '/messages'] = id === 'd-3' ? last : nothing));
      return cloudchats.pull(ctx, 'droid', stub(routes).net, { limit: 2 });
    };
    await pull(refused);
    await pull(refused); // each was asked once
    await pull(good);
    assert.strictEqual((await pull(good)).saved, 1);
  }
});

test('conv pull ends with an error code when a chat could not be read', () => {
  const h = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-pull-code-'));
  const preload = path.join(h, 'stub.mjs');
  // No request leaves: `fetch` of the command answers from here.
  fs.writeFileSync(
    preload,
    `const lists = {
      '/api/v1/agent/runs': { runs: [{ run_id: 'r-1', prompt: 'p', source: 'WEB_APP', updated_at: '2026-12-20T09:30:00Z' }], page_info: {} },
      '/api/v0/sessions': { sessions: [{ sessionId: 'd-1', updatedAt: 1 }], pagination: { hasMore: false } },
    };
    globalThis.fetch = async (href) => {
      const list = lists[new URL(href).pathname];
      return new Response(JSON.stringify(list || {}), { status: list ? 200 : Number(process.env.STUB_STATUS) });
    };`,
  );
  const pull = (app, status) => {
    const env = Object.assign({}, process.env, {
      HOME: h,
      USERPROFILE: h,
      KEYFLIP_CONFIG_DIR: fs.mkdtempSync(path.join(h, 'cfg-')),
      WARP_API_KEY: KEY,
      FACTORY_API_KEY: KEY,
      STUB_STATUS: String(status),
    });
    const args = ['--import', pathToFileURL(preload).href, BIN, 'conv', 'pull', '--app', app, '--json'];
    const r = cp.spawnSync(process.execPath, args, { env: env, encoding: 'utf8' });
    return [r.status, JSON.parse(r.stdout).pull[app]];
  };
  const [droidCode, droid] = pull('droid', 403);
  assert.deepStrictEqual([droidCode, droid.failed], [1, 1]);
  // The prompt was kept, but the conversation could not be read.
  const [warpCode, warp] = pull('warp', 403);
  assert.deepStrictEqual([warpCode, warp.partial, warp.unread], [1, 1, 1]);
  // A run that has no conversation is no error.
  assert.deepStrictEqual(pull('warp', 404)[0], 0);
});

test('conv pull: an empty item in an answer is counted and passed over', async () => {
  const warp = warpRoutes();
  const runs = warp[RUNS];
  warp[RUNS] = (url) => {
    const a = runs(url);
    return Object.assign(a, { runs: [null].concat(a.runs) });
  };
  const w = await cloudchats.pull(makeCtx(), 'warp', stub(warp).net, { sinceMs: SINCE, limit: 500 });
  assert.deepStrictEqual([w.saved, w.partial, w.invalid, w.failed], [2, 1, 3, 0]);
  const droid = droidRoutes();
  droid[SESSIONS] = { sessions: [null, session('d-1'), { sessionId: null }], pagination: { hasMore: false } };
  droid[SESSIONS + '/d-1/messages'].messages.unshift(null);
  const d = await cloudchats.pull(makeCtx(), 'droid', stub(droid).net, { sinceMs: SINCE, limit: 500 });
  assert.deepStrictEqual([d.saved, d.invalid, d.failed], [1, 2, 0]);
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
