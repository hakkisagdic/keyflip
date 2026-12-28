// Remote MCP answers (FAB-5767): a text is masked before it is cut or split, and a search finds only what its answer
// shows. The stdio server answers as before. Every secret here is made up and carries FAKE in its value.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { makeCtx, slow } from './helpers.js';
import * as logmod from '../src/log.js';
import * as threads from '../src/threads.js';
import * as sessionmap from '../src/sessionmap.js';
import * as writeindex from '../src/writeindex.js';
import * as _mcp from '../src/mcp.js';
import * as _mcphttp from '../src/mcphttp.js';
import * as _mcpexpose from '../src/mcpexpose.js';
import * as _mcpstale from '../src/mcpstale.js';
import { seam } from '../src/convmine.js';
import { cutText } from '../src/transcript.js';
import * as convwrites from '../src/convwrites.js';
import { MAX_ANSWER, cutShown, keyHeads, maskJson, maskRemote, maskTitle, partOf } from '../src/remotemask.js';

// The mask knows the first value by the `@` behind it, and the second one by a word far in front of it.
const LOGIN = 'https://user:FAKEkirazagaci@host.example/';
const FAR =
  'The password of the staging database, which we changed on Monday after the long migration in the office, is ';
const words = (n) => 'word '.repeat(Math.ceil(n / 5)).slice(-n); // n characters, a space at the end
const range = (from, to, step) => Array.from({ length: Math.ceil((to - from) / step) }, (_, i) => from + i * step);
const sidOf = (i) => '11111111-2222-4333-8444-5555555555' + String(i).padStart(2, '0');

function mkctx(t, extra) {
  const ctx = makeCtx(extra);
  t.after(function () {
    logmod.init(null, false);
    fs.rmSync(ctx.home, { recursive: true, force: true });
  });
  return ctx;
}

// One tools/call as the HTTP server makes it (`remote`), or as the stdio server does.
async function call(ctx, name, args, remote) {
  const msg = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: name, arguments: args } };
  const open = remote === 'open'; // a server that was started with --tool-content
  const opts = { remote: !!remote, toolContent: open, staleTracker: _mcpstale.createTracker({ disabled: true }) };
  const r = await _mcp.handleEnvelope(ctx, msg, opts);
  const result = (remote ? _mcphttp.redactResponse(r, undefined, open) : r).result;
  assert.ok(!result.isError, name + ': ' + JSON.stringify(result).slice(0, 300));
  return result.structuredContent;
}

function writeLines(ctx, sid, rows) {
  const file = path.join(ctx.home, '.claude', 'projects', '-work-proj', sid + '.jsonl');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const line = (row, i) =>
    JSON.stringify({
      type: row[0],
      sessionId: sid,
      timestamp: '2026-01-01T10:00:0' + i + '.000Z',
      cwd: '/work/proj',
      message: { role: row[0], content: row[1] },
    });
  fs.writeFileSync(file, rows.map(line).join('\n') + '\n');
}

// Chat number `i`: one question and a short answer.
function writeChat(ctx, i, text) {
  writeLines(ctx, sidOf(i), [
    ['user', text],
    ['assistant', 'ok'],
  ]);
}

const buildIndex = (ctx) => _mcp.TOOLS.find((x) => x.name === 'keyflip_conv_index').run(ctx, { confirm: true });

test('cutShown(): a cut hides no value from the mask, and changes nothing else', function () {
  const login = words(60) + LOGIN + ' tail tail';
  const mail = words(20) + 'mail owner@fakemail.example now';
  for (const text of [login, mail, FAR + 'FAKEmango2 now']) {
    for (let max = 20; max < text.length; max++) {
      const shown = maskRemote(cutShown(text, max), true);
      assert.ok(!/FAKE[km]|owner/.test(shown), max + ': ' + shown);
      assert.ok(cutShown(text, max).length <= max);
      assert.strictEqual(cutText(text, max), cutShown(text, max), 'a message that is too long is cut the same way');
    }
    assert.strictEqual(cutShown(text, text.length - 2), text.slice(0, -2), 'the whole value stays as it was written');
    assert.strictEqual(cutShown(text, text.length), text);
  }
  assert.strictEqual(cutShown('one\n two  three four', 14, true), 'one two thre');
});

test('cutShown(): only the value that the cut hides is masked, the rest stays as it was written', function () {
  // The first address stands whole before the cut, the second one is cut behind its `@`.
  const note = words(2500) + 'ayse@fakemail.example ' + words(1473) + 'bora@fakemail.example tail';
  assert.strictEqual(note.slice(3995, 4000), 'bora@');
  assert.strictEqual(cutShown(note, 4000), note.slice(0, 3996) + '…@');
  const title = 'ask ayse@fakemail.example about ' + LOGIN + ' now';
  const cut = cutShown(title, title.indexOf('FAKE') + 6);
  assert.ok(cut.startsWith('ask ayse@fakemail.example about ') && !cut.includes('FAKE'), cut);
  // What gives this value away stands behind the cut, and the words between them stay.
  const behind = 'note FAKEmango2 is the password of the box';
  assert.strictEqual(cutShown(behind, 25), 'note [REDACTED:secret] is');
  // A cut can also make a word look like a name (`pass`). That hides nothing.
  assert.strictEqual(cutShown('run FAKEbuild2 has passed now', 23), 'run FAKEbuild2 has pass');
});

test('threads: a long note keeps what the owner wrote, but for the value at its cut', async function (t) {
  const ctx = mkctx(t);
  const notes = words(2500) + 'ayse@fakemail.example ' + words(1473) + 'bora@fakemail.example tail';
  threads.create(ctx, { slug: 'one', title: 'ask ayse@fakemail.example', notes: notes });
  const shown = async (remote) => (await call(ctx, 'keyflip_threads', { slug: 'one' }, remote)).thread;
  const local = await shown();
  assert.strictEqual(local.title, 'ask ayse@fakemail.example');
  assert.strictEqual(local.notes, notes.slice(0, 3996) + '…@');
  assert.ok(!/ayse|bora/.test(JSON.stringify(await shown(true))));
});

test('partOf(): the masked part that belongs to a part of the text', function () {
  const full = 'alpha FAKEkiraz beta FAKEmango gamma';
  const masked = 'alpha [REDACTED:secret] beta [REDACTED:secret] gamma';
  const part = (a, b) => partOf(full, masked, a, b);
  assert.strictEqual(part(0, full.length), masked);
  assert.strictEqual(part(full.indexOf('beta'), full.indexOf('beta') + 4), 'beta');
  assert.strictEqual(part(full.indexOf('gamma'), full.length), 'gamma');
  for (let a = 0; a < full.length; a++)
    for (let b = a + 1; b <= full.length; b++) assert.ok(masked.includes(part(a, b)), a + '-' + b);
});

test('maskTitle(): a title that was stored cut in the middle of a value', function () {
  assert.strictEqual(maskTitle('Fix the login page'), 'Fix the login page');
  assert.ok(!maskTitle(words(80) + LOGIN.slice(0, 20)).includes('FAKEk'));
  assert.ok(!maskTitle(words(80) + 'write to owner.fake@mail').includes('owner'));
  // A short one too: an index of an older version cut the title first, and a mask made it shorter then.
  for (const end of [LOGIN.slice(0, 20), 'owner.fake@mail', 'ghp_FAKE1234567890']) {
    const shown = maskTitle('old [REDACTED:secret] new ' + end);
    assert.ok(shown.startsWith('old [REDACTED:secret] new ') && !/FAKE|owner/.test(shown), shown);
    assert.strictEqual(maskTitle(shown), shown, 'a second mask changes nothing');
  }
});

test('keyHeads(): how a key begins, read out of the rule that knows the whole key', function () {
  assert.deepStrictEqual(keyHeads(/new_[A-Z]{20,}[A-Z_-]*/), ['new_']);
  assert.deepStrictEqual(keyHeads(/(?:(?<!\w)|(?<=\\[nrt]))(?:a|b[0-9]{3})-[0-9a-f]{16}|old_[a-z]{2,6}-[^\s"]{8,}x/), [
    '(?:(?<!\\w)|(?<=\\\\[nrt]))(?:a|b[0-9]{3})-',
    'old_[a-z]{2,6}-',
  ]);
  assert.deepStrictEqual(keyHeads(/pin=(\S+)/), [], 'this one takes a value of any length');
});

// Every value here is FAKE… and no prefix holds an F, so one F in the answer is a letter of the value.
const PREFIXES = (
  'ghp_ gho_ ghs_ github_pat_ sk- sk-ant- sk-ant-api03- sk-proj- xoxb- xoxp- xapp- xoxe. AKIA ASIA glpat- gldt- eyJ AIza ' +
  'ya29. npm_ dop_v1_ hf_ ks_ sgp_ v1.0- rk_live_ sk_live_ sk_test_ whsec_ SG. shpat_ gsk_ xai- ntn_ secret_ ATATT hvs. ' +
  'dapi sbp_ xkeysib- re_ key- SK AC tskey- AGE-SECRET-KEY- GOCSPX- 1//0 dckr_pat_ pypi- $2b$12$ $6$ %3Dghp_ %3dsk- %3Dsk-'
)
  .split(' ')
  .concat('Bearer ', 'Basic ', 'auth=');

test('maskTitle(): the beginning of a key at the cut of a stored title, however short it is', function () {
  for (const prefix of PREFIXES) {
    for (let n = 1; n <= 11; n++) {
      const start = prefix + 'FAKE1234567'.slice(0, n);
      const shown = maskTitle(words(85) + start);
      assert.ok(!shown.includes('F'), start + ' -> ' + shown.slice(80));
      assert.ok(shown.startsWith(words(85).trimEnd()), start + ' -> ' + shown);
      for (const sign of ['…', ' …', '\n«keyflip_truncated 9 bytes»\n']) {
        const text = maskRemote('clone with ' + start + sign, true);
        assert.ok(!text.includes('F'), start + ' -> ' + text);
        // The mask of a password hash also takes the sign that touches it.
        assert.ok(text.includes(sign.trim()) || text.endsWith('[REDACTED:secret]'), start + ' -> ' + text);
      }
    }
  }
  for (const end of ['fix the task-list', 'the disk-usage', 'read all my notes', 'open tasks_list'])
    assert.strictEqual(maskTitle(words(85) + end), words(85) + end);
});

test('remote MCP tools: half a key at the end of a stored title, label or note is not shown', async function (t) {
  const ctx = mkctx(t);
  const KEY = 'ghp_' + 'FAKE'.repeat(10);
  writeChat(ctx, 1, 'zebra');
  await buildIndex(ctx);
  // An index of an older version: the title was cut at 120 characters.
  const file = path.join(ctx.configDir, 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.values(meta.sources).forEach((s) => (s.title = (words(105) + KEY).slice(0, 120)));
  fs.writeFileSync(file, JSON.stringify(meta));
  const titles = async (remote) => JSON.stringify((await call(ctx, 'keyflip_conv_list', {}, remote)).conversations);
  assert.ok((await titles()).includes('ghp_FAKE'), 'the old title is in place');
  assert.ok(!(await titles(true)).includes('ghp_'));
  // That version masked the title after the cut, so it can be a short one by now.
  Object.values(meta.sources).forEach((s) => (s.title = 'old [REDACTED:secret] new ghp_FAKE1234567890'));
  fs.writeFileSync(file, JSON.stringify(meta));
  for (const name of ['keyflip_conv_list', 'keyflip_conv_search', 'keyflip_conv_context']) {
    const args = name === 'keyflip_conv_list' ? {} : { query: 'zebra', mode: 'lexical' };
    assert.ok(JSON.stringify(await call(ctx, name, args)).includes('new ghp_FAKE1'), name + ': the title is in place');
    const away = JSON.stringify(await call(ctx, name, args, true));
    assert.ok(away.includes('old [REDACTED:secret] new ') && !away.includes('ghp_'), name + ': ' + away);
  }

  // A thread: the cuts are at 200 and 4000 characters.
  const long = { title: words(185) + KEY + ' end', notes: words(3985) + KEY + ' end' };
  const member = { kind: 'session', id: sidOf(2), label: long.title };
  const stored = () => fs.readFileSync(threads.fileFor(ctx, 'one'), 'utf8');
  threads.create(ctx, { slug: 'one', ...long, member: member });
  assert.ok(!stored().includes('ghp_') && stored().includes('[REDACTED'), 'create');
  threads.update(ctx, 'one', { title: 'one', notes: 'one' });
  threads.update(ctx, 'one', long);
  assert.ok(!stored().includes('ghp_') && stored().includes('[REDACTED'), 'update');
  threads.addMember(ctx, 'one', { kind: 'session', id: sidOf(3), label: words(180) + 'no key here, only some words' });
  assert.ok(
    stored().includes(words(180) + 'no key here, only so"'),
    'a cut that hides nothing leaves the text as it is',
  );

  // The file of an older version holds the halves.
  const old = JSON.parse(stored());
  Object.assign(old, { title: long.title.slice(0, 200), notes: long.notes.slice(0, 4000) });
  old.members[0].label = old.title;
  fs.writeFileSync(threads.fileFor(ctx, 'one'), JSON.stringify(old));
  const thread = async (remote) => JSON.stringify(await call(ctx, 'keyflip_threads', { slug: 'one' }, remote));
  assert.ok((await thread()).split('ghp_FAKE').length > 3, 'title, note and label are in place');
  assert.ok(!(await thread(true)).includes('ghp_'));
});

test('seam(): how a piece of a long turn goes on from the one before it', function () {
  const turn = 'User: ' + Array.from({ length: 700 }, (_, i) => 'w' + i).join(' ');
  const head = turn.slice(0, 220).trimEnd() + ' …\n\n';
  const first = turn.slice(0, 1400);
  assert.deepStrictEqual(seam(first, head + turn.slice(1220, 2620), 180), { body: head.length, exact: true });
  assert.deepStrictEqual(seam(first, turn.slice(1220, 2620), 180), { body: 0, exact: true });
  const changed = head + '[MASKED] ' + turn.slice(1300, 2620);
  assert.deepStrictEqual(seam(first, changed, 180), { body: head.length, exact: false });
  assert.strictEqual(seam(first, 'User: another question', 180), null);
});

test('remote MCP tools: titles, previews and labels are masked before they are cut', async function (t) {
  const ctx = mkctx(t);
  const pads = range(60, 99, 3); // the cut at 100 characters goes through the value at many places
  pads.forEach((pad, i) => writeChat(ctx, i, words(pad) + LOGIN + ' now'));
  await buildIndex(ctx);
  pads.forEach((_, i) => sessionmap.set(ctx, sidOf(i), i % 2 ? 'fakework' : 'fakehome'));

  const noLeak = (what, answer) =>
    assert.ok(!JSON.stringify(answer).includes('FAKEk'), what + ' shows part of a value');
  const titles = async function (what) {
    const all = await call(ctx, 'keyflip_conv_list', { limit: 100 }, true);
    assert.strictEqual(all.total, pads.length);
    noLeak(what + ' conv_list', all);
    assert.strictEqual((await call(ctx, 'keyflip_conv_list', { search: 'fakek' }, true)).total, 0, what);
    const query = { query: 'word', mode: 'lexical' };
    const found = await call(ctx, 'keyflip_conv_search', { ...query, limit: 100 }, true);
    assert.strictEqual(found.hits.length, pads.length);
    noLeak(what + ' conv_search', found);
    noLeak(what + ' conv_context', await call(ctx, 'keyflip_conv_context', query, true));
  };
  await titles('a new index:');

  const suggested = await call(ctx, 'keyflip_threads', { suggest: true }, true);
  assert.strictEqual(suggested.candidates[0].sessions.length, pads.length);
  noLeak('suggest', suggested);
  threads.create(ctx, { slug: 'one', title: 'one' });
  pads.forEach((_, i) => threads.addMember(ctx, 'one', { kind: 'session', id: sidOf(i) }));
  const thread = await call(ctx, 'keyflip_threads', { slug: 'one', timeline: true }, true);
  assert.strictEqual(thread.members.length, pads.length);
  assert.ok(thread.members.every((m) => m.preview.includes('word ') && m.label.includes('word ')));
  noLeak('thread', thread);
  const local = await call(ctx, 'keyflip_threads', { slug: 'one' });
  assert.ok(JSON.stringify(local.members).includes('user:FAKEk'), 'stdio shows the preview as before');

  // An index that an older version built holds the titles as they were cut then.
  const file = path.join(ctx.configDir, 'conv-index', 'meta.json');
  const meta = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.values(meta.sources).forEach(function (s) {
    const i = Number(s.id.slice(-2));
    s.title = (words(pads[i]) + LOGIN + ' now').slice(0, 100);
  });
  fs.writeFileSync(file, JSON.stringify(meta));
  assert.ok((await call(ctx, 'keyflip_conv_list', { search: 'fakek' })).total > 0, 'the old titles are in place');
  await titles('an old index:');
});

test('remote MCP tools: the pieces of a long turn are masked together', async function (t) {
  const ctx = mkctx(t);
  // A piece has 1400 characters and the next one starts 1220 after it. In the first chats the end of the first piece goes
  // through the value; in the others the second piece starts between the value and the word that names it.
  const cut = range(1340, 1384, 4).map((pad) => words(pad) + 'clone ' + LOGIN + ' now ' + words(1500));
  const far = range(1110, 1204, 8).map((pad) => words(pad) + FAR + 'FAKEmango2 and the zebra knows ' + words(1500));
  cut.concat(far).forEach((text, i) => writeChat(ctx, i, text));
  await buildIndex(ctx);
  const cases = [
    ['clone', cut.length, /user:FAKEk/],
    ['zebra', far.length, /FAKEmango2/],
  ];
  for (const [query, chats, value] of cases) {
    for (const mine of [false, true]) {
      const args = { query: query, mode: 'lexical', per_conv: 20, limit: 100, mine: mine };
      assert.match(JSON.stringify((await call(ctx, 'keyflip_conv_search', args)).hits), value, 'stdio, ' + query);
      const hits = (await call(ctx, 'keyflip_conv_search', args, true)).hits;
      assert.strictEqual(new Set(hits.map((h) => h.id)).size, chats, query + ', mine: ' + mine);
      for (const h of hits) {
        assert.ok(h.snippet.includes(query), h.snippet);
        assert.ok(!/FAKE[km]/.test(h.snippet), h.snippet);
      }
    }
    for (const expand of [0, 1]) {
      const args = { query: query, mode: 'lexical', budget: 200000, expand: expand };
      const pack = (await call(ctx, 'keyflip_conv_context', args, true)).context;
      assert.ok(pack.includes(query));
      assert.ok(!/FAKE[km]/.test(pack), query + ', expand ' + expand);
    }
  }
});

test('remote MCP tools: keyflip_conv_show masks a message before it makes a format of it', async function (t) {
  const ctx = mkctx(t);
  writeChat(ctx, 1, 'zebra notes\npassword = "FAKEkiraz agaci mango" and the rest\nthe last line');
  await buildIndex(ctx);
  for (const format of ['html', 'md', 'json']) {
    const r = await call(ctx, 'keyflip_conv_show', { id: sidOf(1), format: format }, true);
    assert.ok(r.content.includes('zebra notes') && r.content.includes('last line'), format);
    assert.ok(!/FAKEkiraz|agaci|mango/.test(r.content), format + ': ' + r.content.slice(-400));
  }
});

test('remote MCP tools: a chat asked for as JSON can be parsed, and holds no secret', async function (t) {
  const ctx = mkctx(t);
  const texts = [
    'zebra, nothing to hide',
    'zebra\npassword = "FAKEkiraz agaci mango" and "the rest"',
    'zebra `mysql -u root -p"FAKEkiraz" db` \\ "now"',
    'zebra {"password": "FAKEkiraz", "port": 5432}',
    'zebra\n{\n  "password": "FAKEkiraz"\n}\nmail owner@example.com',
  ];
  texts.forEach((text, i) => writeChat(ctx, i + 1, text));
  writeChat(ctx, 9, 'zebra password: FAKEkiraz '.repeat(2000));
  writeChat(ctx, 8, '語'.repeat(60000));
  await buildIndex(ctx);
  for (const [i, text] of texts.entries()) {
    const r = await call(ctx, 'keyflip_conv_show', { id: sidOf(i + 1), format: 'json' }, true);
    assert.ok(!/FAKEkiraz|agaci|mango|owner@/.test(r.content), text);
    const chat = JSON.parse(r.content);
    assert.equal(r.truncated, false);
    assert.equal(typeof chat.redactedSecrets, 'number');
    assert.ok(chat.conversation.id.endsWith(sidOf(i + 1)));
    assert.ok(chat.conversation.messages[0].text.includes('zebra'), text);
    assert.deepEqual(chat.conversation.counts, r.counts);
  }
  const long = await call(ctx, 'keyflip_conv_show', { id: sidOf(9), format: 'json', max_chars: 5000 }, true);
  assert.equal(long.truncated, true);
  assert.ok(long.content.length < 5100 && !long.content.includes('FAKEkiraz'));
  // One long word, as in a language that is written without spaces, is cut like any other text.
  const word = await call(ctx, 'keyflip_conv_show', { id: sidOf(8), format: 'json', max_chars: 5000 }, true);
  assert.equal(word.truncated, true);
  assert.ok(word.content.includes('語'.repeat(1000)) && word.content.length < 5100);
});

test('remote MCP tools: JSON text in an answer keeps the size limit, and a secret field stays hidden', function () {
  const answer = (sc) => _mcphttp.redactResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: sc } }).result;
  for (const field of ['env', 'headers', 'password']) {
    const sc = { [field]: { format: 'json', content: '{"note":"FAKEkiraz"}' } };
    assert.ok(!JSON.stringify(answer(sc)).includes('FAKEkiraz'), field);
  }
  const messages = Array.from({ length: 5000 }, () => ({ role: 'user', text: '"\\'.repeat(50) }));
  const small = answer({
    format: 'json',
    content: JSON.stringify({ messages: messages.slice(0, 9) }),
  }).structuredContent;
  assert.deepEqual(JSON.parse(small.content).messages, messages.slice(0, 9));
  const big = answer({ format: 'json', content: JSON.stringify({ messages: messages }) }).structuredContent;
  assert.ok(big.content.length < MAX_ANSWER + 100, String(big.content.length));
  assert.ok(big.answerTruncated);
});

test('remote MCP tools: a name in JSON text gives its value away as it does in any text', function () {
  const shown = function (value) {
    const sc = { format: 'json', content: JSON.stringify({ exporter: 'keyflip', redactedSecrets: 3, chat: value }) };
    const answer = _mcphttp.redactResponse({ jsonrpc: '2.0', id: 1, result: { structuredContent: sc } });
    return answer.result.structuredContent.content;
  };
  const KEY = { BEGIN: '-----BEGIN RSA ' + 'PRIVATE KEY-----', END: '-----END RSA ' + 'PRIVATE KEY-----' };
  const NAMES = ['secret_key', 'secretKey', 'signing_key', 'pass', 'auth', 'token_value', 'parola'];
  const hidden = NAMES.flatMap((name) => [
    { [name]: 'FAKEkiraz' },
    { [name]: 'FAKEkiraz agaci' },
    { [name]: ['one', 'FAKEkiraz'] },
    { name: name, value: 'FAKEkiraz' },
    { key: name, value: 'FAKEkiraz agaci' },
  ]).concat([
    { metadata: 'password:FAKEkiraz' },
    { metadata: ['password:FAKEkiraz'] },
    { pass: '<FAKEkiraz>' },
    { 'password hint': 'try FAKEkiraz2024! ok' },
    { name: 'creds_live', value: 'FAKEkiraz' },
    { text: 'here is the password\nFAKEkiraz2024!' },
    { text: '| user | password |\n|---|---|\n| ali | FAKEkiraz2024! |' },
    { lines: [KEY.BEGIN, 'FAKEkiraz', 'agaci', KEY.END] },
    { messages: [KEY.BEGIN, 'FAKEkiraz', KEY.END].map((text) => ({ role: 'user', text: text })) },
    { 'password:FAKEkiraz': 1 },
    { 'password:FAKEkiraz': { x: 'y' } },
  ]);
  for (const value of hidden) assert.ok(!shown(value).includes('FAKEkiraz'), JSON.stringify(value));
  for (const value of [{ password: 918273645 }, { pass: 918273645 }, { name: 'auth', value: 918273645 }])
    assert.ok(!shown(value).includes('918273645'), JSON.stringify(value));
  const plain = {
    id: 'claude:local:' + sidOf(1),
    cwd: '/work/proj',
    title: 'the password page',
    ts: '2026-01-01T10:00:00.000Z',
    messages: [{ role: 'user', text: 'is "auth" a word? "yes"', tools: ['Bash', 'mcp__files__read'] }],
    counts: { messages: 1, user: 1 },
    pass: '$PASS',
  };
  assert.deepEqual(JSON.parse(shown(plain)), { exporter: 'keyflip', redactedSecrets: 3, chat: plain });
  const talk = ['my key', KEY.BEGIN + '\nFAKEkiraz', KEY.END + ' and thanks'].map((text) => ({
    role: 'user',
    text: text,
  }));
  const kept = JSON.parse(shown(talk)).chat;
  assert.deepEqual(kept[0], talk[0]);
  assert.ok(kept[1].role === 'user' && kept[2].text.endsWith(' and thanks'));
  // The end of something else ends no key, and another program may write a letter of the last line as an escape.
  const split = [KEY.BEGIN + '\nx\n-----END NOTE-----', 'FAKEkiraz', KEY.END];
  const escaped = JSON.stringify([KEY.BEGIN, 'FAKEkiraz', KEY.END]).replace('-----END', '\\u002d----END');
  assert.ok(!shown(split).includes('FAKEkiraz'));
  assert.ok(!maskJson('{"lines":' + escaped + '}', 10000).text.includes('FAKEkiraz'));
  // Many first lines before many empty texts are read once, not once for each first line.
  const many = JSON.stringify({ e: KEY.END, b: Array(1400).fill(KEY.BEGIN), p: Array(100000).fill('') });
  let start = performance.now();
  maskJson(many, 10000);
  assert.ok(performance.now() - start < 1500 * slow());
  // A name of any length is read once with each value, and not all of it.
  start = performance.now();
  shown({ ['x'.repeat(50000)]: Array.from({ length: 2000 }, (_, i) => 'w' + i) });
  assert.ok(performance.now() - start < 10000 * slow());
});

test('remote MCP tools: the word search gives a hit only for words it shows, and no score', async function (t) {
  const ctx = mkctx(t);
  writeChat(ctx, 1, 'release notes and a longer text, password: FAKEkiraz');
  writeChat(ctx, 2, 'release release plan');
  await buildIndex(ctx);
  const dir = path.join(ctx.configDir, 'memory');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'one.md'), 'release notes and a longer text, password: FAKEkiraz\n');
  fs.writeFileSync(path.join(dir, 'two.md'), 'release release plan\n');

  const search = async (query, remote, limit) =>
    (await call(ctx, 'keyflip_conv_search', { query: query, mode: 'lexical', limit: limit || 10 }, remote)).hits;
  const recall = async (query, remote, limit) =>
    (await call(ctx, 'keyflip_recall', { query: query, limit: limit || 10 }, remote)).recall;
  for (const guess of ['fakekiraz', 'fakekirap']) {
    assert.strictEqual((await search(guess)).length, 1, 'stdio finds ' + guess);
    assert.strictEqual((await search(guess, true)).length, 0, 'a remote search answers ' + guess);
  }
  assert.strictEqual((await recall('fakekiraz')).length, 1);
  assert.strictEqual((await recall('fakekiraz', true)).length, 0);
  // Beside a word that is shown, a right guess changes nothing here either.
  for (const find of [search, recall]) {
    for (const limit of [1, 10]) {
      const seen = async (query) => (await find(query, true, limit)).map((h) => h.id || h.key);
      const right = await seen('release fakekiraz');
      assert.strictEqual(right.length, Math.min(limit, 2));
      assert.deepStrictEqual(right, await seen('release unknownword'));
    }
    assert.ok((await find('release')).every((h) => h.score > 0));
    assert.ok((await find('release', true)).every((h) => !('score' in h)));
  }
  const pack = { query: 'release', mode: 'lexical' };
  assert.ok((await call(ctx, 'keyflip_conv_context', pack)).sources.every((s) => s.score > 0));
  const sources = (await call(ctx, 'keyflip_conv_context', pack, true)).sources;
  assert.ok(sources.length === 2 && sources.every((s) => !('score' in s)));
  assert.ok((await search('release')).every((h) => h.chunkHash));
  assert.ok(
    (await search('release', true)).every((h) => h.chunkHash === null),
    'a hash of the unmasked text',
  );
});

test('remote MCP tools: the word search looks for no near spellings, which would tell a right guess from a wrong one', async function (t) {
  const ctx = mkctx(t);
  writeChat(ctx, 1, 'docker plan');
  writeChat(ctx, 2, 'locker plan');
  writeChat(ctx, 3, 'password: FAKEkiraz');
  await buildIndex(ctx);
  const found = async function (query, remote) {
    const args = { query: query, mode: 'lexical', limit: 100 };
    return (await call(ctx, 'keyflip_conv_search', args, remote)).hits.map((h) => Number(h.id.slice(-2))).sort();
  };
  assert.deepStrictEqual(await found('docker fakekiraz'), [1, 2, 3], 'stdio still looks for them');
  assert.deepStrictEqual(await found('docker fakekiraz', true), [1]);
  assert.deepStrictEqual(await found('docker fakekirap', true), [1]);
  assert.deepStrictEqual(await found('dockre', true), []);
});

test('remote MCP tools: a word search that did not read every match says partial, also when it is empty', async function (t) {
  const ctx = mkctx(t);
  // the number in two hex digits, so that the ids stay UUIDs
  for (let i = 0; i < 255; i++) writeChat(ctx, i.toString(16), 'note ' + i + ' password: FAKEkiraz');
  await buildIndex(ctx);
  const ask = (name, args, remote) => call(ctx, name, { query: 'fakekiraz', mode: 'lexical', ...args }, remote);

  const cut = await ask('keyflip_conv_search', { limit: 1 }, true);
  assert.deepStrictEqual([cut.count, cut.partial], [0, true]);
  assert.match(cut.note, /not every match was read/);
  const wide = await ask('keyflip_conv_search', { limit: 1, mode: 'hybrid' }, true); // reads for a page of 50
  assert.deepStrictEqual([wide.count, wide.partial], [0, true]);
  const pack = await ask('keyflip_conv_context', {}, true);
  assert.deepStrictEqual([pack.sources.length, pack.partial], [0, true]);

  const all = await ask('keyflip_conv_search', { limit: 100 }, true); // 300 may be read
  assert.ok(all.count === 0 && !('partial' in all));
  assert.ok(!('partial' in (await ask('keyflip_conv_search', { limit: 1, query: 'unknownword' }, true))));
  const page = await ask('keyflip_conv_search', { limit: 1, query: 'note' }, true);
  assert.ok(page.count === 1 && !('partial' in page), 'a full page is no partial answer');
  const local = await ask('keyflip_conv_search', { limit: 1 });
  assert.ok(local.count === 1 && !('partial' in local));
});

test('keyflip_conv_search: raw with an account fills the page from that account', async function (t) {
  const ctx = mkctx(t);
  // More better matches of another account than the 50 that each layer hands on.
  for (let i = 0; i < 55; i++) {
    writeChat(ctx, i.toString(16), 'zebra zebra zebra number ' + i);
    sessionmap.set(ctx, sidOf(i.toString(16)), 'fakework');
  }
  writeChat(ctx, 'ff', 'zebra ' + words(600));
  sessionmap.set(ctx, sidOf('ff'), 'fakehome');
  await buildIndex(ctx);
  const args = { query: 'zebra', mode: 'lexical', raw: true, account: 'fakehome', limit: 10 };
  for (const remote of [false, 'open']) {
    const r = await call(ctx, 'keyflip_conv_search', args, remote);
    assert.deepStrictEqual(
      r.hits.map((h) => h.id.slice(-36)),
      [sidOf('ff')],
      'remote: ' + remote,
    );
    assert.ok(!('partial' in r));
  }
});

test('remote MCP tools: a search in the action log says partial when older entries were not read', async function (t) {
  const ctx = mkctx(t);
  const file = path.join(ctx.configDir, 'logs', 'keyflip.log');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const write = (n) =>
    fs.writeFileSync(
      file,
      range(0, n, 1)
        .map((i) => '2026-01-01T00:00:00.000Z entry ' + i + '\n')
        .join(''),
    );
  const ask = (remote) => call(ctx, 'keyflip_audit_log', { grep: 'nowhere' }, remote);
  write(12000); // more than the 256 KB that are read
  const cut = await ask(true);
  assert.deepStrictEqual([cut.entries.length, cut.partial, cut.truncated], [0, true, true]);
  assert.ok(!('partial' in (await ask())));
  write(10);
  assert.ok(!('partial' in (await ask(true))));
});

test('convwrites.search(): for a remote client neither the work nor `partial` tells that a masked text matched', function (t) {
  const ctx = mkctx(t);
  const write = (i) => ({
    type: 'tool_use',
    id: 'w' + i,
    name: 'Write',
    input: { file_path: '/work/proj/n' + i + '.md', content: 'note ' + i + ', ask boss@fakemail.example\n' },
  });
  writeLines(ctx, sidOf(1), [
    ['user', 'write the notes'],
    ['assistant', range(0, 6, 1).map(write)],
  ]);
  writeindex.build(ctx, { writes: true });
  const run = function (query, max) {
    let masked = 0;
    const maskText = function (s) {
      masked += s.length;
      return maskRemote(s, true);
    };
    const r = convwrites.search(ctx, query, { maskText: maskText, _maxMasked: max });
    return { total: r.total, partial: !!r.partial, masked: masked };
  };
  assert.strictEqual(convwrites.search(ctx, 'boss@f').total, 6, 'the text itself holds it');
  for (const max of [undefined, 100]) {
    const right = run('boss@f', max);
    assert.strictEqual(right.total, 0);
    assert.strictEqual(right.partial, max === 100, 'max ' + max);
    assert.ok(right.masked > 0);
    for (const wrong of ['boss@x', 'nowhere']) assert.deepStrictEqual(run(wrong, max), right, wrong + ', max ' + max);
  }
  assert.strictEqual(run('note').total, 6);
  // A budget that is used up by the last text left nothing out.
  assert.strictEqual(run('nowhere', run('nowhere').masked).partial, false);
});

test('remote MCP tools: keyflip_conv_writes searches and shows the masked text', async function (t) {
  const ctx = mkctx(t);
  const target = '/work/owner@fakemail.example/proj/notes.md';
  // The excerpt of 400 characters around `zebra` starts behind the word that names the value.
  const content = FAR + 'FAKEmango2 ' + words(120) + 'zebra ' + words(300) + '\nask boss@fakemail.example\n';
  writeLines(ctx, sidOf(1), [
    ['user', 'write the notes'],
    ['assistant', [{ type: 'tool_use', id: 'w1', name: 'Write', input: { file_path: target, content: content } }]],
  ]);
  writeindex.build(ctx, { writes: true });
  const total = async (args, remote) => (await call(ctx, 'keyflip_conv_writes', args, remote)).total;

  const hit = (await call(ctx, 'keyflip_conv_writes', { action: 'search', query: 'zebra' }, 'open')).hits[0];
  assert.match(hit.excerpt, /zebra/);
  assert.ok(!hit.excerpt.includes('FAKEm'), hit.excerpt);
  const local = (await call(ctx, 'keyflip_conv_writes', { action: 'search', query: 'zebra' })).hits[0];
  assert.match(local.excerpt, /FAKEmango2/);
  for (const guess of ['fakemango', 'boss@']) {
    assert.strictEqual(await total({ action: 'search', query: guess }), 1, 'stdio finds ' + guess);
    assert.strictEqual(await total({ action: 'search', query: guess }, 'open'), 0, 'a remote search answers ' + guess);
  }
  for (const args of [{ action: 'paths' }, { action: 'search', query: 'zebra' }]) {
    assert.strictEqual(await total({ ...args, path: 'proj/notes' }, 'open'), 1);
    assert.strictEqual(await total({ ...args, path: 'owner@' }), 1);
    assert.strictEqual(
      await total({ ...args, path: 'owner@' }, 'open'),
      0,
      args.action + ' by a path it does not show',
    );
  }
});

test('remote MCP tools: keyflip_cowork masks a first message with its line breaks', async function (t) {
  const ctx = mkctx(t, { appDataDir: true });
  const store = path.join(ctx.appDataDir, 'local-agent-mode-sessions', sidOf(1), sidOf(2));
  fs.mkdirSync(store, { recursive: true });
  const put = (id, title, first) =>
    fs.writeFileSync(
      path.join(store, id + '.json'),
      JSON.stringify({ sessionId: id, title: title, initialMessage: first }),
    );
  put('local_1', 'Untitled', 'password: FAKEkiraz agaci mango\nrelease it');
  put('local_2', (words(80) + LOGIN).slice(0, 100), 'hello');
  const count = async (search, remote) => (await call(ctx, 'keyflip_cowork', { search: search }, remote)).cowork.length;
  assert.strictEqual(await count('release', true), 1, 'the next line is no part of the value');
  assert.strictEqual(await count('agaci'), 1);
  assert.strictEqual(await count('agaci', true), 0);
  assert.strictEqual(await count('user:fakek'), 1);
  assert.strictEqual(await count('user:fakek', true), 0, 'a title that is stored cut');
});

test('remote MCP tools: a tool that runs git where the caller says is not exposed', function () {
  for (const spec of ['readonly', 'all'])
    assert.ok(!_mcpexpose.resolve(_mcp.TOOLS, spec).names.has('keyflip_policy_check'), spec);
  assert.ok(_mcpexpose.resolve(_mcp.TOOLS, 'readonly').names.has('keyflip_policy_list'));
});
