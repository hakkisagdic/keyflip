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
import * as cloudaside from '../src/cloudaside.js';
import * as cloudchats from '../src/cloudchats.js';
import * as conversations from '../src/conversations.js';
import * as convforget from '../src/convforget.js';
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
// The texts of the copies that were put aside.
function aside(ctx) {
  const dir = path.join(ctx.configDir, 'cloud-chats', 'forgotten');
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => fs.readFileSync(path.join(e.parentPath || e.path, e.name), 'utf8'))
    .sort();
}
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

test('conv forget puts the cloud copy aside, no pull brings it back, and --undo does', async () => {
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
    const before = fs.readFileSync(file, 'utf8');
    const at = fs.statSync(file).mtimeMs;

    const plan = convindex.forget(ctx, app + ':c-1', {});
    assert.deepStrictEqual(plan.copies, [file]);
    assert.ok(fs.existsSync(file), 'nothing moves without --confirm');
    // Without a Trash the forget is taken back, and the copy with it.
    assert.throws(() => forget(ctx, app + ':c-1', { toTrash: () => ({ moved: false }) }));
    assert.ok(fs.existsSync(file));
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-1', app + ':c-2']);

    assert.deepStrictEqual(forget(ctx, app + ':c-1').copies, [file]);
    assert.ok(!fs.existsSync(file) && fs.existsSync(copyOf(ctx, app, 'c-2')));
    assert.deepStrictEqual(aside(ctx), [before]);

    for (let i = 0; i < 2; i++) {
      const p = await pull(ctx, app, lists[app], talks[app]);
      assert.deepStrictEqual([p.asked, p.report.forgotten, p.report.unchanged], [[], 1, 1]);
      assert.ok(!fs.existsSync(file));
    }
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-2']);
    // A copy that came back another way goes at the next pull, and nothing of it is thrown away.
    writeCopy(ctx, app, 'c-1', ['başka söz']);
    const other = fs.readFileSync(file, 'utf8');
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-2']);
    await pull(ctx, app, lists[app], talks[app]);
    assert.ok(!fs.existsSync(file));
    assert.deepStrictEqual(aside(ctx), [before, other].sort());
    fs.rmSync(path.join(ctx.configDir, 'cloud-chats', 'forgotten'), { recursive: true });
    writeCopy(ctx, app, 'c-1', ['x']);
    fs.writeFileSync(file, before);
    fs.utimesSync(file, new Date(at), new Date(at));
    await pull(ctx, app, lists[app], talks[app]);
    assert.deepStrictEqual(aside(ctx), [before]);

    // The vendor may have nothing of it any more: what was here is back as it was.
    assert.deepStrictEqual(convindex.forget(ctx, app + ':c-1', { undo: true }).copies, [file]);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
    assert.strictEqual(fs.statSync(file).mtimeMs, at);
    assert.deepStrictEqual(aside(ctx), []);
    assert.deepStrictEqual(await shown(ctx, app), [app + ':c-1', app + ':c-2']);
    assert.strictEqual((await pull(ctx, app, lists[app], talks[app])).report.unchanged, 2);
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

  // Undone, the prompt of the run is back until the conversation, which says it too, is here.
  assert.deepStrictEqual(convindex.forget(ctx, 'warp:r-1', { undo: true }).copies, [copyOf(ctx, 'warp', 'r-1')]);
  const both = [run('r-2', 'c-1', 22), run('r-1', 'c-1', 21)];
  assert.strictEqual((await pull(ctx, 'warp', both, talks)).report.saved, 1);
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
  // Undone, both copies are back, and the next copy reads Warp's file again although Warp wrote nothing since.
  assert.deepStrictEqual(convindex.forget(ctx, 'warp:srv-old', { undo: true }).copies.sort(), [cloud, file].sort());
  assert.ok(fs.existsSync(cloud) && fs.existsSync(file));
  fs.rmSync(cloud);
  assert.strictEqual((await copy())[0].chats, 5);
  assert.ok(fs.existsSync(file));
  assert.ok((await shown(ctx, 'warp')).includes('warp:c-old'));
});

test('conv forget takes one chat of Warp, not all that Warp gives no cloud id', SKIP, async () => {
  const ctx = makeCtx();
  seedWarp(ctx.home);
  await warpcopy.pull(ctx, { forgotten: convindex.forgottenChats(ctx) });
  const before = await shown(ctx, 'warp');
  assert.ok(before.includes('warp:c-full') && before.includes('warp:c-kid'), before.join());
  assert.deepStrictEqual(forget(ctx, 'warp:c-full').copies, [localCopy(ctx, 'c-full')]);
  assert.deepStrictEqual(
    await shown(ctx, 'warp'),
    before.filter((id) => id !== 'warp:c-full'),
  );
  assert.strictEqual(convindex.readForgotten(ctx).size, 1);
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
  // A pull cannot tell whose copy it is either.
  const p = await pull(ctx, 'droid', [{ sessionId: 'd-1', createdAt: 1, updatedAt: 2 }]);
  assert.deepStrictEqual([p.asked, p.report.forgotten], [[], 1]);
  assert.ok(fs.existsSync(copy));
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
  assert.match(kf('forget', 'warp:c-1'), /Would put keyflip's own copy aside: .*c-1\.jsonl/);
  assert.match(kf('forget', 'warp:c-1', '--confirm'), /its copy is put aside, --undo brings it back: .*c-1\.jsonl/);
  assert.match(kf('pull', '--app', 'warp', ...since), /0 copied, 0 unchanged, 1 forgotten/);
  assert.ok(!fs.existsSync(copyOf(ctx, 'warp', 'c-1')));
  assert.match(kf('forget', 'warp:c-1', '--undo'), /its copy is back: .*c-1\.jsonl/);
  assert.ok(fs.existsSync(copyOf(ctx, 'warp', 'c-1')));
});

// ---- nothing but keyflip's own copies ----

// A chat of Claude's own, which no forget of another chat may touch.
function victim(ctx) {
  const file = path.join(ctx.claudeDir, 'projects', '-p', 'abc.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const said = { type: 'user', sessionId: 'abc', message: { role: 'user', content: 'başka uygulamanın sözü' } };
  fs.writeFileSync(file, JSON.stringify(said) + '\n');
  const before = [fs.readFileSync(file, 'utf8'), fs.statSync(file).ino];
  return {
    file: file,
    same: () => assert.deepStrictEqual([fs.readFileSync(file, 'utf8'), fs.statSync(file).ino], before),
  };
}
const TRASHES = [
  undefined,
  () => ({ moved: false }),
  () => {
    throw new Error('no Trash');
  },
];

test('an id that is a path takes conv forget to no other file', SKIP, async () => {
  for (const trash of TRASHES) {
    const ctx = makeCtx();
    const other = victim(ctx);
    const up = path.relative(cloudchats.dirOf(ctx, 'warp'), other.file).replace(/\.jsonl$/, '');
    const ids = [
      up,
      './' + up,
      other.file.replace(/\.jsonl$/, ''),
      'x/../' + up,
      '..',
      'a/b',
      'a'.repeat(300),
      'x\u0000y',
    ];
    const db = seedWarp(ctx.home, LINUX_DIR);
    ids.forEach((id, i) => {
      const data = JSON.stringify({ server_conversation_token: id }).replace(/'/g, "''");
      sql(
        db,
        `INSERT INTO agent_conversations(conversation_id, conversation_data, last_modified_at) VALUES('evil-${i}','${data}','2026-12-24 13:05:10');` +
          `INSERT INTO ai_queries(exchange_id, conversation_id, start_ts, input, output_status) VALUES('x${i}','evil-${i}','2026-12-24 12:30:00','[{"Query":{"text":"söz ${i}"}}]','x');`,
      );
    });
    // The same from the first line of a Droid session.
    const dir = path.join(ctx.home, '.factory', 'sessions', '-p');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'd-evil.jsonl'),
      JSON.stringify({ type: 'session_start', id: up }) +
        '\n' +
        JSON.stringify({ type: 'message', message: { role: 'user', content: 'söz' } }) +
        '\n',
    );
    await convindex.build(ctx, { embed: false });
    const rows = () => convindex.catalog(ctx, { apps: ['warp', 'droid'] }).conversations.map((c) => c.id);
    const evil = rows().filter((id) => /^warp:evil|^droid:/.test(id));
    assert.strictEqual(evil.length, ids.length + 1, evil.join());
    for (const id of evil) {
      assert.deepStrictEqual(convindex.forget(ctx, id, {}).copies, [], id);
      if (trash) assert.throws(() => forget(ctx, id, { toTrash: trash }));
      else {
        const res = forget(ctx, id);
        // Not a word of that place: it was never thought to be a copy.
        assert.deepStrictEqual([res.copies, res.leftOnDisk], [[], undefined], id);
      }
      other.same();
      if (!trash) convindex.forget(ctx, id, { undo: true });
      other.same();
    }
    assert.deepStrictEqual(aside(ctx), []);
  }
});

test('nothing but a copy in its place is put aside, whoever asks for it', () => {
  const ctx = makeCtx();
  const other = victim(ctx);
  const copy = writeCopy(ctx, 'warp', 'c-1', ['söz']);
  const at = (...steps) => path.join(ctx.configDir, 'cloud-chats', ...steps);
  const key = '0123456789abcdef';
  const mine = [
    path.join(ctx.configDir, 'c-1.jsonl'),
    at('c-1.jsonl'),
    at('warp', 'deep', 'c-1.jsonl'),
    at('other', 'c-1.jsonl'),
    at('warp', 'failed.json'),
    at('warp', '.hidden.jsonl'),
    at('forgotten', key, 'warp', 'c-1.jsonl'),
  ];
  mine.forEach((f) => {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'söz');
  });
  fs.mkdirSync(at('warp', 'folder.jsonl'));
  for (const f of [other.file, at('warp', 'folder.jsonl'), at('warp', 'none.jsonl')].concat(mine)) {
    assert.strictEqual(cloudaside.isOwn(ctx, f), false, f);
    assert.throws(() => cloudaside.putAside(ctx, key, f), undefined, f);
  }
  mine.forEach((f) => assert.ok(fs.existsSync(f), f));
  other.same();
  for (const bad of ['', '..', '../../x', key.toUpperCase(), key + '0']) {
    assert.throws(() => cloudaside.putAside(ctx, bad, copy), /not the key/);
    assert.deepStrictEqual(cloudaside.putBack(ctx, bad), { back: [], left: [] });
  }
  assert.ok(cloudaside.isOwn(ctx, copy) && fs.existsSync(copy));
});

test(
  'a link among the copies takes conv forget and conv pull to no other file',
  { skip: process.platform === 'win32' },
  async () => {
    const list = [run('r-1', 'c-1', 20)];
    const talks = { 'r-1': talk('söz') };
    const links = {
      'the copy is a link': (ctx, file, other) => {
        fs.rmSync(file);
        fs.symlinkSync(other.file, file);
      },
      'the folder is a link': (ctx, file, other) => {
        fs.renameSync(other.file, path.join(path.dirname(other.file), 'c-1.jsonl'));
        fs.rmSync(path.dirname(file), { recursive: true });
        fs.symlinkSync(path.dirname(other.file), path.dirname(file));
      },
      'the place for the forgotten ones is a link': (ctx) => {
        fs.mkdirSync(path.join(ctx.home, 'elsewhere'));
        fs.symlinkSync(path.join(ctx.home, 'elsewhere'), path.join(ctx.configDir, 'cloud-chats', 'forgotten'));
      },
    };
    for (const how of Object.keys(links)) {
      const ctx = makeCtx();
      const other = victim(ctx);
      await pull(ctx, 'warp', list, talks);
      await shown(ctx, 'warp');
      const file = copyOf(ctx, 'warp', 'c-1');
      links[how](ctx, file, other);
      const tree = () =>
        ['.claude', 'elsewhere', '.config/keyflip/cloud-chats/warp']
          .map((d) => path.join(ctx.home, d))
          .filter((d) => fs.existsSync(d))
          .flatMap((d) => fs.readdirSync(d, { recursive: true }).map((n) => [path.join(d, String(n))]))
          .map(([p]) => (fs.statSync(p).isFile() ? p + '\n' + fs.readFileSync(p, 'utf8') : p))
          .sort();
      const before = tree();
      const res = forget(ctx, 'warp:c-1');
      assert.deepStrictEqual(tree(), before, how);
      assert.deepStrictEqual([res.copies, res.removed, res.leftOnDisk.map((l) => l.file)], [[], true, [file]], how);
      // It is hidden all the same, and the pull says what it could not put aside.
      assert.deepStrictEqual(
        (await shown(ctx, 'warp')).filter((id) => /c-1/.test(id)),
        [],
        how,
      );
      const p = await pull(ctx, 'warp', list, talks);
      assert.deepStrictEqual([p.asked, p.report.forgotten, p.report.notMoved.map((l) => l.file)], [[], 1, [file]], how);
      assert.deepStrictEqual(tree(), before, how);
      convindex.forget(ctx, 'warp:c-1', { undo: true });
      assert.deepStrictEqual(tree(), before, how);
    }
  },
);

test('all the copies may lie on another disk, behind a link', { skip: process.platform === 'win32' }, async () => {
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.home, 'disk'));
  fs.symlinkSync(path.join(ctx.home, 'disk'), path.join(ctx.configDir, 'cloud-chats'));
  await pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('söz') });
  await shown(ctx, 'warp');
  const file = copyOf(ctx, 'warp', 'c-1');
  const before = fs.readFileSync(file, 'utf8');
  assert.deepStrictEqual(forget(ctx, 'warp:c-1').copies, [file]);
  assert.deepStrictEqual([fs.existsSync(file), aside(ctx)], [false, [before]]);
  assert.deepStrictEqual(convindex.forget(ctx, 'warp:c-1', { undo: true }).copies, [file]);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), before);
});

test('--undo writes over nothing: a copy that is there stays, and the older one is named', async () => {
  const ctx = makeCtx();
  await pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('eski') });
  await shown(ctx, 'warp');
  const old = fs.readFileSync(copyOf(ctx, 'warp', 'c-1'), 'utf8');
  forget(ctx, 'warp:c-1');
  const file = writeCopy(ctx, 'warp', 'c-1', ['yeni']);
  const now = fs.readFileSync(file, 'utf8');
  const root = path.join(ctx.configDir, 'cloud-chats', 'forgotten');
  const finder = path.join(root, fs.readdirSync(root)[0], 'warp', '.DS_Store');
  fs.writeFileSync(finder, 'Finder');
  const res = convindex.forget(ctx, 'warp:c-1', { undo: true });
  fs.rmSync(finder);
  assert.deepStrictEqual([res.undone, res.copies, res.leftOnDisk.length], [true, [], 1]);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), now);
  assert.deepStrictEqual(aside(ctx), [old]);
  assert.strictEqual(fs.readFileSync(res.leftOnDisk[0].file, 'utf8'), old);
});

test('a pull beside --undo leaves no copy that nobody puts back', async () => {
  const start = async () => {
    const ctx = makeCtx();
    await pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('söz') });
    await shown(ctx, 'warp');
    const file = copyOf(ctx, 'warp', 'c-1');
    const text = fs.readFileSync(file, 'utf8');
    forget(ctx, 'warp:c-1');
    assert.ok(!fs.existsSync(file));
    return { ctx, file, text };
  };
  const one = (file) => ({ id: 'c-1', file: file });

  // The pull is there after the copy came back and before the entry is gone.
  const a = await start();
  const lock = convindex.metaLockPath(a.ctx);
  fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now(), updatedAt: Date.now(), token: 'x' }));
  let left = null;
  const sleepSync = () => {
    if (left) return;
    assert.ok(fs.existsSync(a.file), 'the copy is back');
    fs.rmSync(lock);
    left = convindex.forgottenChats(a.ctx).leaveOut('warp', [one(a.file)]);
    assert.ok(!fs.existsSync(a.file), 'and aside again');
  };
  const res = convindex.forget(a.ctx, 'warp:c-1', { undo: true, sleepSync: sleepSync });
  assert.deepStrictEqual(left, { notMoved: [] });
  assert.deepStrictEqual([res.copies, res.leftOnDisk], [[a.file], undefined]);
  assert.deepStrictEqual([fs.readFileSync(a.file, 'utf8'), aside(a.ctx)], [a.text, []]);

  // The pull has read the entry, and it is gone before the pull gets to the copy.
  const b = await start();
  const gone = convindex.forgottenChats(b.ctx).leaveOut('warp', [
    {
      id: 'c-1',
      get file() {
        convindex.forget(b.ctx, 'warp:c-1', { undo: true });
        delete this.file;
        this.file = b.file;
        return b.file;
      },
    },
  ]);
  assert.strictEqual(gone, null, 'not forgotten any more');
  assert.deepStrictEqual([fs.readFileSync(b.file, 'utf8'), aside(b.ctx)], [b.text, []]);
});

test('a chat of two forgets stays forgotten when one of them is undone while a pull is at it', async () => {
  const ctx = makeCtx();
  writeCopy(ctx, 'warp', 'r-1', ['A']);
  writeCopy(ctx, 'warp', 'c-1', ['A', 'a']);
  await shown(ctx, 'warp');
  forget(ctx, 'warp:r-1');
  forget(ctx, 'warp:c-1');
  let undone = false;
  const file = writeCopy(ctx, 'warp', 'r-1', ['A']);
  const gone = convindex.forgottenChats(ctx).leaveOut('warp', [
    {
      id: 'r-1',
      get file() {
        if (!undone) convindex.forget(ctx, 'warp:r-1', { undo: true });
        undone = true;
        return file;
      },
    },
    { id: 'c-1', file: copyOf(ctx, 'warp', 'c-1') },
  ]);
  assert.deepStrictEqual(gone, { notMoved: [] });
  assert.ok(!fs.existsSync(file));
});

test('a copy that waits for the lock too long stays, and is said', async () => {
  const ctx = makeCtx();
  await pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('söz') });
  await shown(ctx, 'warp');
  forget(ctx, 'warp:c-1');
  const file = writeCopy(ctx, 'warp', 'c-1', ['söz']);
  const core = { dirOf: convindex.dirOf, withMetaLock: () => ({ acquired: false }) };
  const gone = convforget.forgottenChats(ctx, core).leaveOut('warp', [{ id: 'c-1', file: file }]);
  assert.deepStrictEqual(
    gone.notMoved.map((l) => [l.file, /meta\.lock/.test(l.reason)]),
    [[file, true]],
  );
  assert.ok(fs.existsSync(file));
});

test('--undo takes nothing from behind a link', { skip: process.platform === 'win32' }, async () => {
  const links = {
    'the copy is a link': (dir, other) => {
      fs.rmSync(path.join(dir, 'c-1.jsonl'));
      fs.symlinkSync(other.file, path.join(dir, 'c-1.jsonl'));
      return path.join(dir, 'c-1.jsonl');
    },
    'its folder is a link': (dir, other) => {
      fs.rmSync(dir, { recursive: true });
      fs.symlinkSync(path.dirname(other.file), dir);
      return dir;
    },
    'the folder of the forget is a link': (dir, other) => {
      const moved = path.join(path.dirname(other.file), 'moved');
      fs.renameSync(path.dirname(dir), moved);
      fs.symlinkSync(moved, path.dirname(dir));
      return dir;
    },
  };
  for (const how of Object.keys(links)) {
    const ctx = makeCtx();
    const other = victim(ctx);
    fs.copyFileSync(other.file, path.join(path.dirname(other.file), 'c-9.jsonl'));
    await pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('söz') });
    await shown(ctx, 'warp');
    forget(ctx, 'warp:c-1');
    const root = path.join(ctx.configDir, 'cloud-chats', 'forgotten');
    const [key] = fs.readdirSync(root);
    const named = links[how](path.join(root, key, 'warp'), other);
    const tree = () => fs.readdirSync(path.dirname(other.file), { recursive: true }).sort();
    const before = tree();
    const res = convindex.forget(ctx, 'warp:c-1', { undo: true });
    assert.deepStrictEqual([res.copies, res.leftOnDisk.map((l) => l.file)], [[], [named]], how);
    assert.deepStrictEqual([tree(), fs.readdirSync(cloudchats.dirOf(ctx, 'warp'))], [before, []], how);
    other.same();
  }
});

// ---- the small ones ----

test('what Finder writes into the folders of the forgotten ones does not disturb --undo', async () => {
  const ctx = makeCtx();
  await pull(ctx, 'warp', [run('r-1', 'c-1', 20)], { 'r-1': talk('söz') });
  await shown(ctx, 'warp');
  forget(ctx, 'warp:c-1');
  const root = path.join(ctx.configDir, 'cloud-chats', 'forgotten');
  const [key] = fs.readdirSync(root);
  [root, path.join(root, key), path.join(root, key, 'warp')].forEach((dir) =>
    fs.writeFileSync(path.join(dir, '.DS_Store'), 'Finder'),
  );
  const res = convindex.forget(ctx, 'warp:c-1', { undo: true });
  assert.deepStrictEqual([res.copies, res.leftOnDisk], [[copyOf(ctx, 'warp', 'c-1')], undefined]);
  assert.ok(!fs.existsSync(root));
});

test('the copy of a chat whose id is longer than the ones of today goes with it', async () => {
  for (const app of ['warp', 'droid']) {
    const ctx = makeCtx();
    const id = 'a'.repeat(128);
    const file = writeCopy(ctx, app, id, ['uzun kimlik']);
    const other = writeCopy(ctx, app, 'a'.repeat(127) + 'b', ['öbürü']);
    await shown(ctx, app);
    const row = conversations.discover(ctx, { apps: [app] }).find((s) => s.path === file);
    assert.ok(row, 'the index has it');
    const res = forget(ctx, convindex.catalog(ctx, { apps: [app] }).conversations.find((c) => c.path === file).id);
    assert.deepStrictEqual([res.copies, fs.existsSync(file), fs.existsSync(other)], [[file], false, true], app);
    assert.strictEqual(aside(ctx).length, 1);
  }
});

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
  // One run has one status, however often it changed meanwhile.
  for (const [i, words] of ['Adım 1', 'Adım 2', 'Adım 3'].entries()) {
    const now = { status_message: { message: words }, updated_at: '2026-12-21T1' + i + ':00:00Z' };
    await pull(ctx, 'warp', [Object.assign(second, now)]);
  }
  assert.deepStrictEqual(
    cloudchats.parse(fs.readFileSync(copyOf(ctx, 'warp', 'c-1'), 'utf8')).messages.map((m) => m.text),
    ['A', 'Yarıda kaldı', 'B', 'Adım 3'],
  );
  // A list that has no status now leaves the last one in place.
  const silent = Object.assign({}, second, { updated_at: '2026-12-21T20:00:00Z' });
  delete silent.status_message;
  await pull(ctx, 'warp', [silent]);
  assert.deepStrictEqual(
    cloudchats.parse(fs.readFileSync(copyOf(ctx, 'warp', 'c-1'), 'utf8')).messages.map((m) => m.text),
    ['A', 'Yarıda kaldı', 'B', 'Adım 3'],
  );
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
