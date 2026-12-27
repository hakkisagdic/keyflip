// `conv search --mine` (FAB-5087): only what the owner typed, cut out of the chunks an index already holds.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { ownerTexts, joinPieces } from '../src/convmine.js';
import * as config from '../src/config.js';
import * as convindex from '../src/convindex.js';
import * as mcp from '../src/mcp.js';
import { makeCtx, homeEnv } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

const said = (role, text, at) => ({
  type: role,
  timestamp: '2026-01-01T10:00:' + String(at).padStart(2, '0') + '.000Z',
  cwd: '/work/proj',
  message: { role: role, content: text },
});
function transcript(ctx, rel, rows) {
  const f = path.join(ctx.home, '.claude', 'projects', '-work-proj', rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}
function seed() {
  const ctx = makeCtx();
  ctx.env = {};
  // Typed by the owner; answered with other words; a reminder and a tool result in the user's role.
  transcript(ctx, 'typed.jsonl', [
    said('user', 'Please add the zebrafish switch.\n<system-reminder>walrusnote</system-reminder>', 1),
    said('assistant', 'I will wire the pelicanvalve first.', 2),
    {
      type: 'user',
      message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'otterdump' }] },
    },
    said('user', 'This session is being continued from a previous conversation. The gannetplan was agreed.', 4),
  ]);
  // The same word, but only the agent said it.
  transcript(ctx, 'answered.jsonl', [
    said('user', 'What is next?', 1),
    said('assistant', 'The zebrafish switch, zebrafish tests and the zebrafish docs.', 2),
  ]);
  // A subagent's "user" is the agent that started it.
  transcript(ctx, 'typed/subagents/agent-a1.jsonl', [
    said('user', 'Review the zebrafish switch now.', 1),
    said('assistant', 'Done.', 2),
  ]);
  return ctx;
}
const ids = (r) => r.hits.map((h) => h.id).sort();

test('ownerTexts(): a turn split over several chunks keeps each speaker, and the copied question is not counted twice', function () {
  // Two adjoining pieces of one long turn, as the splitter cuts them: 1400 characters, the last 180 repeated.
  const turn = 'User: ' + 'mine '.repeat(300) + '\n\nAssistant: ' + 'theirs '.repeat(500);
  const head = turn.slice(0, 220).trimEnd() + ' …';
  const chunks = [];
  for (let i = 0; ; i += 1220) {
    chunks.push({ text: (i ? head + '\n\n' : '') + turn.slice(i, i + 1400) });
    if (i + 1400 >= turn.length) break;
  }
  const own = ownerTexts(chunks, 180);
  assert.ok(chunks.length > 3);
  assert.match(own[0], /^mine .*mine$/s);
  assert.match(own[1], /^(?:mine |ine |ne |e | )*mine$/, 'the rest of the question, without the copied head');
  assert.deepStrictEqual(
    own.slice(2),
    chunks.slice(2).map(() => ''),
  );
  // A later masking pass changed one copy of the overlap: the speaker is unknown, so nothing is claimed.
  const changed = chunks.map((c, i) => (i === 2 ? { text: c.text.replace(/theirs theirs/, 'theirs [MASKED]') } : c));
  assert.strictEqual(ownerTexts(changed, 180)[2], '');
  // Put back together, the pieces are the turn again; with a changed overlap the seam repeats, nothing is lost.
  assert.deepStrictEqual(
    joinPieces(chunks, 180).map((p) => p.text),
    [turn],
  );
  const seam = joinPieces(changed, 180);
  assert.strictEqual(seam.length, 1);
  assert.ok(seam[0].text.length > turn.length && seam[0].text.endsWith(turn.slice(-200)));
});

test('ownerTexts(): the blank line the splitter puts before a piece does not make a speaker label', function () {
  // `User: ` stands `k` characters behind the cut; only after a blank line of the conversation is it a label.
  for (const gap of ['x', '\n', '\n\n']) {
    for (const k of [0, 1, 2]) {
      const before = ('Assistant: ' + 'theirs '.repeat(300)).slice(0, 1220 + k - gap.length);
      const turn = before + gap + 'User: words ' + 'mine '.repeat(300);
      const head = turn.slice(0, 220).trimEnd() + ' …';
      const own = ownerTexts([{ text: turn.slice(0, 1400) }, { text: head + '\n\n' + turn.slice(1220, 2620) }], 180);
      const name = JSON.stringify(gap) + ' at ' + k;
      if (gap === '\n\n') assert.match(own[1], /^words mine /, name);
      else assert.deepStrictEqual(own, ['', ''], name);
    }
  }
});

test('ownerTexts(): several turns in one chunk; tool output, reminders and machine turns are left out', function () {
  const text = [
    'User: first <system-reminder>secret plan</system-reminder>ask',
    'Assistant: an answer\n\nwith two paragraphs',
    'User: Tool output: bytes',
    'User: Another Claude session sent a message:\nhello',
    'User: second ask\n\nwith a second paragraph',
    'Assistant: end',
  ].join('\n\n');
  assert.deepStrictEqual(ownerTexts([{ text: text }], 180), ['first ask\n\nsecond ask\n\nwith a second paragraph']);
  assert.deepStrictEqual(ownerTexts([{ text: 'no label at all' }], 180), ['']);
});

test('search mine: the owner’s words only, on the index as it was before this option', async function () {
  const ctx = seed();
  await convindex.build(ctx, { embed: false });
  // The same chunk rows as before; `tr` says which part a remote client does not get, and `mine` does not look at it.
  const dir = path.join(ctx.configDir, 'conv-index', 'chunks');
  const row = JSON.parse(fs.readFileSync(path.join(dir, fs.readdirSync(dir)[0]), 'utf8').split('\n')[0]);
  assert.deepStrictEqual(
    Object.keys(row).filter((k) => k !== 'tr'),
    ['n', 'role', 'ts', 'h', 'len', 'text'],
  );

  const all = await convindex.search(ctx, 'zebrafish', { mode: 'lexical' });
  assert.strictEqual(all.hits.length, 3);
  const mine = await convindex.search(ctx, 'zebrafish', { mode: 'lexical', mine: true });
  assert.deepStrictEqual(ids(mine), ['claude:local:typed']);
  assert.strictEqual(mine.hits[0].role, 'user');
  assert.match(mine.hits[0].snippet, /Please add the zebrafish switch/);
  assert.ok(!/pelicanvalve|walrusnote/.test(mine.hits[0].snippet), mine.hits[0].snippet);
  for (const word of ['pelicanvalve', 'walrusnote', 'otterdump', 'gannetplan'])
    assert.deepStrictEqual(ids(await convindex.search(ctx, word, { mode: 'lexical', mine: true })), [], word);
  assert.strictEqual((await convindex.search(ctx, 'pelicanvalve', { mode: 'lexical' })).hits.length, 1);
  // The raw layer is what machines wrote: asking for both searches the owner's words only.
  const raw = await convindex.search(ctx, 'otterdump', { mode: 'lexical', mine: true, raw: true });
  assert.deepStrictEqual(raw.hits, []);
});

test('search mine: a semantic hit shows only the owner’s words and leaves subagents out', async function () {
  const ctx = seed();
  const post = async (_url, body) => ({ model: body.model, embeddings: body.input.map(() => [1, 0, 0, 0]) });
  await convindex.build(ctx, { embed: true, post: post });
  const r = await convindex.search(ctx, 'anything', { mode: 'semantic', mine: true, post: post });
  assert.deepStrictEqual(ids(r), ['claude:local:answered', 'claude:local:typed']);
  r.hits.forEach((h) => assert.ok(!/pelicanvalve|zebrafish docs|gannetplan/.test(h.snippet), h.snippet));
});

test('search mine: a semantic search says partial when the nearest chunks held too few of the owner’s words', async function () {
  const ctx = makeCtx();
  ctx.env = {};
  // Some 380 chunks of an agent are nearer to the query than the one that the owner typed.
  const long = (k) => Array.from({ length: 12000 }, (_, i) => 'lantern' + (k * 12000 + i)).join(' ');
  transcript(ctx, 'agent.jsonl', [
    said('user', 'This session is being continued from a previous conversation.', 1),
    ...[1, 2, 3].map((k) => said('assistant', long(k), k + 1)),
  ]);
  transcript(ctx, 'typed.jsonl', [said('user', 'ask the owner about the boat', 1), said('assistant', 'ok', 2)]);
  const near = [Math.SQRT1_2, -Math.SQRT1_2, 0, 0];
  const post = async (_url, body) => ({
    model: body.model,
    embeddings: body.input.map((t) => (t.includes('lantern') ? near : [0.8, 0.6, 0, 0])),
  });
  await convindex.build(ctx, { embed: true, post: post });
  const search = (opts) =>
    convindex.search(ctx, 'lantern', Object.assign({ mode: 'semantic', mine: true, post: post }, opts));

  const cut = await search({ limit: 1, exact: true }); // reads the 250 nearest chunks
  assert.deepStrictEqual([ids(cut), cut.partial], [[], true]);
  const all = await search({ limit: 10, exact: true }); // 1000, which is all of them
  assert.deepStrictEqual([ids(all), 'partial' in all], [['claude:local:typed'], false]);
  const page = await search({ limit: 1, exact: true, mine: false });
  assert.deepStrictEqual([page.hits.length, 'partial' in page], [1, false], 'a full page is no partial answer');

  // The prefilter can hand on fewer chunks than that.
  config.set(ctx, 'conv.bitsCandidates', 1);
  for (const mode of ['semantic', 'hybrid']) {
    const few = await search({ limit: 10, mode: mode });
    assert.deepStrictEqual([few.scan, ids(few), few.partial], ['bits', [], true], mode);
  }
});

test('CLI and MCP: conv search --mine / mine: true, and what it does not combine with', async function () {
  const ctx = seed();
  const run = (...args) =>
    spawnSync(process.execPath, [BIN, 'conv'].concat(args), { encoding: 'utf8', env: homeEnv(ctx.home) });
  assert.strictEqual(run('index', '--no-embed').status, 0);
  const js = JSON.parse(run('search', 'zebrafish', '--lexical', '--mine', '--json').stdout);
  assert.deepStrictEqual([js.mine, js.mineUnread, js.hits.map((h) => h.id)], [true, 0, ['claude:local:typed']]);
  assert.match(run('search', 'pelicanvalve', '--lexical', '--mine').stdout, /Nothing you typed matched "pelicanvalve"/);
  const both = run('search', 'zebrafish', '--mine', '--raw');
  assert.notStrictEqual(both.status, 0);
  assert.match(both.stderr + both.stdout, /--mine keeps only what you typed, and --raw/);
  assert.notStrictEqual(run('context', 'zebrafish', '--mine').status, 0);

  const call = async (args) =>
    mcp.handle(ctx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'keyflip_conv_search', arguments: args },
    });
  const res = await call({ query: 'zebrafish', mode: 'lexical', mine: true });
  const body = JSON.parse(res.result.content[0].text);
  assert.deepStrictEqual([body.mine, body.hits.map((h) => h.id)], [true, ['claude:local:typed']]);
  assert.match(JSON.stringify(await call({ query: 'zebrafish', mine: true, raw: true })), /does not combine with raw/);
});
