// A forgotten conversation stays forgotten wherever else it can be read from: keyflip's copies of the cloud and of
// Warp's file on the Mac, and the vendors themselves (FAB-5841).
/* global Response */
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as cloudchats from '../src/cloudchats.js';
import * as conversations from '../src/conversations.js';
import * as convindex from '../src/convindex.js';
import * as warp from '../src/warp.js';
import * as warpcopy from '../src/warpcopy.js';
import { makeCtx } from './helpers.js';
import { SQLITE_SKIP } from './sqlite.js';
import { LINUX_DIR, seedWarp, sql } from './warpdb.js';

const SKIP = { skip: SQLITE_SKIP };
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const RUNS = '/api/v1/agent/runs';
const SESSIONS = '/api/v0/sessions';

const copyOf = (ctx, app, id) => path.join(cloudchats.dirOf(ctx, app), id + '.jsonl');
const localCopy = (ctx, id) => warp.chatFile(warp.containerStores(ctx)[0].chats, id);

function writeCopy(ctx, app, id, texts, extra) {
  const file = copyOf(ctx, app, id);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const head = Object.assign({ cloudChat: 1, app: app, id: id, partial: false }, extra);
  const rows = [head].concat(texts.map((t, i) => ({ role: i % 2 ? 'assistant' : 'user', text: t, tools: [] })));
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  return file;
}

// The ids that the index and a list without the index show.
async function shown(ctx, app) {
  await convindex.build(ctx, { embed: false });
  const ids = (o) => convindex.catalog(ctx, Object.assign({ apps: [app] }, o)).conversations.map((c) => c.id);
  const both = new Set(ids({}).concat(ids({ refresh: true })));
  return [...both].sort();
}

// One pull. `runs` is what the list has, `talks` the conversation of each run; the paths asked for come back too.
async function pull(ctx, app, items, talks) {
  const asked = [];
  const fetch = async (href) => {
    const route = new URL(href).pathname;
    asked.push(route);
    if (route === RUNS) return new Response(JSON.stringify({ runs: items, page_info: {} }));
    if (route === SESSIONS) return new Response(JSON.stringify({ sessions: items, pagination: { hasMore: false } }));
    const talk = (talks || {})[route.split('/').at(-2)];
    return talk ? new Response(JSON.stringify(talk)) : new Response('', { status: 404 });
  };
  const net = { key: 'test-key-not-real', fetch: fetch, sleep: async () => {} };
  const report = await cloudchats.pull(ctx, app, net, { limit: 50, forgotten: convindex.forgottenChats(ctx) });
  return { report: report, asked: asked.filter((r) => r !== RUNS && r !== SESSIONS) };
}
const run = (id, conversation, day, prompt) => ({
  run_id: id,
  conversation_id: conversation,
  source: 'WEB_APP',
  prompt: prompt || 'istem ' + id,
  created_at: '2026-12-' + day + 'T09:00:00Z',
  updated_at: '2026-12-' + day + 'T09:30:00Z',
});
const talk = (...texts) => ({
  steps: [
    {
      id: 's',
      messages: texts.map((t, i) => ({ role: i % 2 ? 'assistant' : 'user', content: [{ type: 'text', text: t }] })),
    },
  ],
});
const forget = (ctx, id, o) => convindex.forget(ctx, id, Object.assign({ confirm: true }, o));

test('a Warp chat forgotten here stays forgotten when Warp drops it and only the cloud has it', SKIP, async () => {
  for (const when of ['dropped after', 'dropped before']) {
    const ctx = makeCtx();
    const db = seedWarp(ctx.home, LINUX_DIR);
    assert.ok((await shown(ctx, 'warp')).includes('warp:c-old'));
    const drop = () =>
      sql(db, warp.TABLES.map((t) => 'DELETE FROM ' + t + " WHERE conversation_id='c-old';").join('\n'));
    if (when === 'dropped before') {
      drop();
      assert.ok((await shown(ctx, 'warp')).includes('warp:c-old'), 'the index keeps it');
    }
    // A forget that is taken back leaves nothing of itself, under neither id.
    assert.throws(() => forget(ctx, 'warp:c-old', { toTrash: () => ({ moved: false }) }));
    assert.strictEqual(convindex.readForgotten(ctx).size, 0);
    forget(ctx, 'warp:c-old');
    if (when === 'dropped after') drop();
    writeCopy(ctx, 'warp', 'srv-old', ['birinci', 'cevap', "ikinci: it's fine"]);
    writeCopy(ctx, 'warp', 'srv-other', ['başka']);
    const ids = await shown(ctx, 'warp');
    assert.ok(ids.includes('warp:srv-other') && !ids.some((id) => /old/.test(id)), when + ': ' + ids.join());
    // And a pull does not fetch it.
    fs.rmSync(copyOf(ctx, 'warp', 'srv-old'));
    const p = await pull(ctx, 'warp', [run('r-9', 'srv-old', 24)], { 'r-9': talk('birinci') });
    assert.deepStrictEqual([p.asked, p.report.forgotten, p.report.saved], [[], 1, 0]);
    assert.ok(!fs.existsSync(copyOf(ctx, 'warp', 'srv-old')));

    convindex.forget(ctx, 'warp:c-old', { undo: true });
    assert.strictEqual(
      (await pull(ctx, 'warp', [run('r-9', 'srv-old', 24)], { 'r-9': talk('birinci') })).report.saved,
      1,
    );
    assert.ok((await shown(ctx, 'warp')).includes('warp:srv-old'));
  }
});

test('conv forget moves the cloud copy to the Trash and no pull brings it back', async () => {
  const lists = {
    warp: [run('r-1', 'c-1', 20), run('r-2', 'c-2', 20)],
    droid: ['c-1', 'c-2'].map((id) => ({ sessionId: id, createdAt: 1, updatedAt: 2 })),
  };
  const page = (t) => ({
    messages: [{ id: 'm', role: 'user', createdAt: 1, content: [{ type: 'text', text: t }] }],
    pagination: { hasMore: false },
  });
  const talks = {
    warp: { 'r-1': talk('gizli söz', 'tamam'), 'r-2': talk('öbürü') },
    droid: { 'c-1': page('gizli söz'), 'c-2': page('öbürü') },
  };
  for (const app of ['warp', 'droid']) {
    const ctx = makeCtx();
    assert.strictEqual((await pull(ctx, app, lists[app], talks[app])).report.saved, 2);
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-1', app + ':c-2']);
    const file = copyOf(ctx, app, 'c-1');

    const plan = convindex.forget(ctx, app + ':c-1', {});
    assert.deepStrictEqual(plan.copies, [file]);
    assert.ok(fs.existsSync(file), 'nothing moves without --confirm');
    // Without a Trash the forget is taken back, and the copy with it.
    assert.throws(() => forget(ctx, app + ':c-1', { toTrash: () => ({ moved: false }) }));
    assert.ok(fs.existsSync(file));
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-1', app + ':c-2']);

    assert.deepStrictEqual(forget(ctx, app + ':c-1').copies, [file]);
    assert.ok(!fs.existsSync(file) && fs.existsSync(copyOf(ctx, app, 'c-2')));
    const trashed = fs
      .readdirSync(ctx.home, { recursive: true })
      .map(String)
      .filter((n) => /Trash/.test(n) && /c-1\.jsonl$/.test(n));
    assert.strictEqual(process.platform === 'win32' ? 1 : trashed.length, 1);

    for (let i = 0; i < 2; i++) {
      const p = await pull(ctx, app, lists[app], talks[app]);
      assert.deepStrictEqual([p.asked, p.report.forgotten, p.report.unchanged], [[], 1, 1]);
      assert.ok(!fs.existsSync(file));
    }
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-2']);
    // A copy that came back another way goes at the next pull.
    writeCopy(ctx, app, 'c-1', ['gizli söz']);
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-2']);
    await pull(ctx, app, lists[app], talks[app]);
    assert.ok(!fs.existsSync(file));

    convindex.forget(ctx, app + ':c-1', { undo: true });
    assert.strictEqual((await pull(ctx, app, lists[app], talks[app])).report.saved, 1);
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-1', app + ':c-2']);
  }
});

test('a chat forgotten while a pull is under way is not written by it', async () => {
  const ctx = makeCtx();
  const list = [run('r-1', 'c-1', 20)];
  await pull(ctx, 'warp', list, { 'r-1': talk('bir') });
  await shown(ctx, 'warp');
  const talks = {
    get 'r-1'() {
      forget(ctx, 'warp:c-1');
      return talk('bir', 'iki');
    },
  };
  const p = await pull(ctx, 'warp', [run('r-1', 'c-1', 21)], talks);
  assert.deepStrictEqual([p.asked.length, p.report.saved, p.report.forgotten], [1, 0, 1]);
  assert.ok(!fs.existsSync(copyOf(ctx, 'warp', 'c-1')));
});

test('a run that was forgotten does not come back as the conversation it became', async () => {
  const ctx = makeCtx();
  await pull(ctx, 'warp', [run('r-1', null, 20)]);
  assert.deepStrictEqual(await shown(ctx, 'warp'), ['warp:r-1']);
  forget(ctx, 'warp:r-1');
  // The run by itself is not fetched again, and neither is its conversation.
  assert.deepStrictEqual((await pull(ctx, 'warp', [run('r-1', null, 20)])).asked, []);
  const talks = { 'r-1': talk('istem r-1', 'cevap'), 'r-2': talk('istem r-1', 'cevap', 'devam') };
  const p = await pull(ctx, 'warp', [run('r-1', 'c-1', 21)], talks);
  assert.deepStrictEqual([p.asked, p.report.forgotten], [[], 1]);
  // Later the conversation goes on in another run, and the list no longer names the first one.
  assert.deepStrictEqual((await pull(ctx, 'warp', [run('r-2', 'c-1', 22)], talks)).asked, []);
  assert.deepStrictEqual(await shown(ctx, 'warp'), []);

  convindex.forget(ctx, 'warp:r-1', { undo: true });
  assert.strictEqual((await pull(ctx, 'warp', [run('r-2', 'c-1', 22)], talks)).report.saved, 1);
  assert.deepStrictEqual(await shown(ctx, 'warp'), ['warp:c-1']);
});

test('what was copied of a conversation under the ids of its runs goes with it', async () => {
  const ctx = makeCtx();
  await pull(ctx, 'warp', [run('r-old', null, 20, 'A')]);
  const both = [run('r-new', 'c-1', 21, 'B'), run('r-old', 'c-1', 20, 'A')];
  await pull(ctx, 'warp', both);
  assert.deepStrictEqual(await shown(ctx, 'warp'), ['warp:c-1', 'warp:r-old']);
  forget(ctx, 'warp:c-1');
  await pull(ctx, 'warp', both);
  assert.deepStrictEqual(fs.readdirSync(cloudchats.dirOf(ctx, 'warp')), []);
  assert.deepStrictEqual(await shown(ctx, 'warp'), []);
});

test('conv forget takes the copy of a chat in Warp on this Mac too, and its cloud copy', SKIP, async () => {
  const ctx = makeCtx();
  const db = seedWarp(ctx.home);
  const copy = () => warpcopy.pull(ctx, { forgotten: convindex.forgottenChats(ctx) });
  await copy();
  // The cloud copy holds the prompts here, so it is listed in place of the chat here.
  const cloud = writeCopy(ctx, 'warp', 'srv-old', ['birinci', 'cevap', "ikinci: it's fine"]);
  assert.ok((await shown(ctx, 'warp')).includes('warp:srv-old'));
  const file = localCopy(ctx, 'c-old');
  const before = fs.readFileSync(db);
  assert.deepStrictEqual(convindex.forget(ctx, 'warp:srv-old', {}).copies.sort(), [cloud, file].sort());
  forget(ctx, 'warp:srv-old');
  assert.ok(!fs.existsSync(cloud) && !fs.existsSync(file));
  assert.ok(fs.readFileSync(db).equals(before), "Warp's own file is never touched");

  const gone = async () => {
    const ids = await shown(ctx, 'warp');
    assert.ok(ids.includes('warp:c-full') && !ids.some((id) => /old/.test(id)), ids.join());
    assert.ok(!fs.existsSync(file));
  };
  const [row] = await copy();
  assert.deepStrictEqual([row.chats, row.error], [4, undefined]);
  await gone();
  assert.strictEqual((await copy())[0].unchanged, true);
  await gone();
  // Undone, the next copy has it again although Warp wrote nothing since.
  convindex.forget(ctx, 'warp:srv-old', { undo: true });
  assert.strictEqual((await copy())[0].chats, 5);
  assert.ok(fs.existsSync(file));
  assert.ok((await shown(ctx, 'warp')).includes('warp:c-old'));
});

test('one Droid session id in two folders: forgetting one leaves the other and the cloud copy', async () => {
  const ctx = makeCtx();
  const local = (folder, text) => {
    const dir = path.join(ctx.home, '.factory', 'sessions', folder);
    fs.mkdirSync(dir, { recursive: true });
    const said = { type: 'message', message: { role: 'user', content: text } };
    fs.writeFileSync(path.join(dir, 'd-1.jsonl'), JSON.stringify(said) + '\n');
  };
  local('-a', 'bir klasör');
  local('-b', 'öbür klasör');
  const copy = writeCopy(ctx, 'droid', 'd-1', ['buluttaki']);
  const ids = await shown(ctx, 'droid');
  assert.strictEqual(ids.length, 2, ids.join());
  forget(ctx, 'droid:d-1');
  assert.ok(fs.existsSync(copy));
  assert.strictEqual((await shown(ctx, 'droid')).length, 1);
});

test('a list of forgotten chats that cannot be read stops the pull', async () => {
  const ctx = makeCtx();
  const dir = path.join(ctx.configDir, 'conv-index');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'forgotten.json'), 'damaged');
  await assert.rejects(pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('söz') }), /forgotten\.json/);
  assert.ok(!fs.existsSync(copyOf(ctx, 'warp', 'c-1')));
});

test('the commands: conv forget names the copies, conv pull counts what it leaves out', () => {
  const ctx = makeCtx();
  const preload = path.join(ctx.home, 'stub.mjs');
  // No request leaves: `fetch` of the command answers from here.
  fs.writeFileSync(
    preload,
    `const list = ${JSON.stringify({ runs: [run('r-1', 'c-1', 20)], page_info: {} })};
    const talk = ${JSON.stringify(talk('gizli söz', 'tamam'))};
    globalThis.fetch = async (href) => new Response(JSON.stringify(/conversation$/.test(href) ? talk : list));`,
  );
  const env = Object.assign({}, process.env, {
    HOME: ctx.home,
    USERPROFILE: ctx.home,
    XDG_DATA_HOME: path.join(ctx.home, '.local', 'share'),
    KEYFLIP_CONFIG_DIR: ctx.configDir,
    KEYFLIP_TEST_CLAUDE: 'stopped',
    WARP_API_KEY: 'test-key-not-real',
  });
  delete env.FACTORY_API_KEY;
  const kf = (...args) => {
    const r = cp.spawnSync(process.execPath, ['--import', preload, BIN, 'conv', ...args], {
      env: env,
      encoding: 'utf8',
    });
    assert.strictEqual(r.status, 0, r.stdout + r.stderr);
    return r.stdout;
  };
  const since = ['--since', '2026-12-01'];
  assert.match(kf('pull', '--app', 'warp', ...since), /1 copied/);
  kf('index', '--no-embed');
  assert.match(kf('forget', 'warp:c-1'), /Would move keyflip's own copy to the Trash: .*c-1\.jsonl/);
  assert.match(kf('forget', 'warp:c-1', '--confirm'), /its copy went to the Trash: .*c-1\.jsonl/);
  assert.match(kf('pull', '--app', 'warp', ...since), /0 copied, 0 unchanged, 1 forgotten/);
  assert.ok(!fs.existsSync(copyOf(ctx, 'warp', 'c-1')));
});

// ---- the two small ones ----

test('a copy with a damaged line is said although the chat did not change, and the index keeps its words', async () => {
  const ctx = makeCtx();
  const list = [run('r-1', 'c-1', 20), run('r-2', 'c-2', 20)];
  const talks = { 'r-1': talk('bir', 'cevap', 'iki'), 'r-2': talk('öbürü') };
  await pull(ctx, 'warp', list, talks);
  await shown(ctx, 'warp');
  const file = copyOf(ctx, 'warp', 'c-1');
  const at = fs.statSync(file).mtime;
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"text":"cevap"', '"text":"cev'));
  fs.utimesSync(file, at, at);
  const p = await pull(ctx, 'warp', list, talks);
  assert.deepStrictEqual([p.report.unchanged, p.report.failed, p.report.damaged], [1, 1, [file]]);

  const report = await convindex.build(ctx, { embed: false });
  assert.deepStrictEqual(
    report.errors.map((e) => [e.path, /unreadable copy/.test(e.error)]),
    [[file, true]],
  );
  assert.strictEqual((await convindex.search(ctx, 'cevap', { mode: 'lexical' })).hits.length, 1, 'still found');
  const src = conversations.discover(ctx, { apps: ['warp'] }).find((s) => s.sessionId === 'c-1');
  assert.throws(() => conversations.load(ctx, src, {}), /unreadable copy/);
});

test('a run without a conversation keeps the title and the closing words of the run before it', async () => {
  const ctx = makeCtx();
  const first = Object.assign(run('r-1', 'c-1', 20, 'A'), {
    title: 'Başlık',
    status_message: { message: 'Yarıda kaldı' },
  });
  await pull(ctx, 'warp', [first]);
  const second = Object.assign(run('r-2', 'c-1', 21, 'B'), { status_message: { message: 'Bitti' } });
  await pull(ctx, 'warp', [second]);
  await pull(ctx, 'warp', [second]);
  const got = cloudchats.parse(fs.readFileSync(copyOf(ctx, 'warp', 'c-1'), 'utf8'));
  assert.deepStrictEqual(
    got.messages.map((m) => m.text),
    ['A', 'Yarıda kaldı', 'B', 'Bitti'],
  );
  assert.deepStrictEqual([got.head.title, got.head.createdAt], ['Başlık', '2026-12-20T09:00:00.000Z']);
  // The conversation itself has no status in it.
  await pull(ctx, 'warp', [Object.assign(second, { updated_at: '2026-12-22T00:00:00Z' })], {
    'r-2': talk('A', 'a', 'B'),
  });
  const whole = cloudchats.parse(fs.readFileSync(copyOf(ctx, 'warp', 'c-1'), 'utf8'));
  assert.deepStrictEqual(
    whole.messages.map((m) => m.text),
    ['A', 'a', 'B'],
  );
  assert.strictEqual(whole.head.title, 'Başlık');
});
