// The two optional functions of chunkConversation(): `split` cuts a turn that is too long, `header` goes in front of
// every chunk. Without them the output must stay byte-identical, or every stored vector would be thrown away.
// Invented text only.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import * as convindex from '../src/convindex.js';
import { MASK_TOKEN } from '../src/profanity.js';
import { randomToken } from './fake-secret.js';

const MARKER = '[REDACTED:secret]';
const IMAGE = 'ab12'.repeat(16);
const words = (word, n) => Array.from({ length: n }, (_, i) => word + i).join(' ');
const sha = (v) => crypto.createHash('sha256').update(JSON.stringify(v)).digest('hex').slice(0, 24);
const mask = (text) => {
  const count = text.split('darn').length - 1;
  return { text: text.split('darn').join(MASK_TOKEN), count: count, modelCount: count > 1 ? 1 : 0 };
};
const longTurn = () => [
  { role: 'user', text: 'How does the lighthouse lamp turn? ' + words('query', 40), ts: '2026-01-02T00:00:00Z' },
  { role: 'assistant', text: words('gear', 700), ts: '2026-01-02T00:01:00Z' },
];

const CORPUS = {
  whole: () => ({
    messages: [
      { role: 'assistant', text: 'a transcript can start with an answer' },
      { role: 'user', text: 'first question', ts: '2026-01-01T00:00:00Z' },
      { role: 'assistant', text: 'first answer' },
      { role: 'user', text: 'x'.repeat(2094) }, // 'User: ' + 2094 = 2100: the longest turn that stays whole
      { role: 'user', text: '' },
      { role: 'system', text: 'a line without a label' },
    ],
  }),
  long: () => ({
    messages: longTurn().concat(
      { role: 'user', text: 'y'.repeat(2095) }, // one character more: cut
      { role: 'user', text: '\u{1F6A2}'.repeat(1500) }, // every cut can fall into the middle of a pair
    ),
  }),
  machine: () => ({
    messages: [
      { role: 'user', text: 'why did the build stop?' },
      { role: 'assistant', text: 'Exit code: 1\n' + 'stack line\n'.repeat(900), machine: true },
      { role: 'assistant', text: 'key ' + randomToken('ghp_', 36) + ' was in the output' },
    ],
  }),
  masked: () => ({
    messages: [{ role: 'user', text: 'darn short' }].concat(longTurn(), {
      role: 'assistant',
      text: words('darn', 300) + ' ' + randomToken('ghp_', 36),
    }),
  }),
  images: () => ({
    messages: [
      {
        role: 'user',
        text: 'look at [image: png 10x10 #' + IMAGE.slice(0, 16) + ']',
        images: [{ hash: IMAGE, mediaType: 'image/png', bytes: 12, width: 10, height: 10 }],
      },
    ].concat(longTurn()),
  }),
};

// Taken from the code as it was before the two functions existed (branch point acb2501).
const TODAY = {
  whole: '12f3a44e93e93608564885f1',
  long: 'b3f6a4069485caaf5ee9ce9b',
  machine: '41d9214ae054ee2b9b6d6e80',
  masked: '693a2d5c01604cad49ef50d6',
  images: 'a664d609123522ab83cee349',
};

// `tr`, the parts that a remote client does not get, came later (FAB-5767).
const digest = (rows) =>
  sha([rows.map((r) => ({ ...r, tr: undefined })), rows.maskedChunks, rows.modelMaskedChunks, rows.secretsMasked]);

for (const name of Object.keys(CORPUS)) {
  test('without split and header the chunks are byte-identical to before: ' + name, function () {
    const conv = CORPUS[name]();
    assert.strictEqual(digest(convindex.chunkConversation(conv, { mask: mask })), TODAY[name]);
    const maskOf = new Map(conv.messages.map((m) => [m, mask]));
    assert.strictEqual(digest(convindex.chunkConversation(conv, { maskOf: maskOf })), TODAY[name]);
    const unset = { mask: mask, split: undefined, header: null };
    assert.strictEqual(digest(convindex.chunkConversation(conv, unset)), TODAY[name]);
  });
}

test('split gets only the turns that are too long, and every later piece keeps the copy of its question', function () {
  const conv = { messages: [{ role: 'user', text: 'short' }].concat(longTurn()) };
  const seen = [];
  const split = (text) => {
    seen.push(text);
    return [text.slice(0, 900), text.slice(900, 2000), text.slice(2000)];
  };
  const rows = convindex.chunkConversation(conv, { split: split });
  assert.strictEqual(seen.length, 1, 'the short turn never reaches split');
  assert.strictEqual(rows.length, 4);
  assert.strictEqual(rows[0].text, 'User: short');
  assert.strictEqual(rows[1].text, seen[0].slice(0, 900), 'the first piece holds the question itself');
  const today = convindex.chunkConversation(conv);
  const copy = today[2].text.split('\n\n')[0];
  assert.match(copy, /^User: How does the lighthouse lamp turn\?.* …$/);
  assert.strictEqual(rows[2].text, copy + '\n\n' + seen[0].slice(900, 2000));
  assert.strictEqual(rows[3].text, copy + '\n\n' + seen[0].slice(2000));
  rows.forEach((r, i) => assert.strictEqual(r.n, i));
});

test('split sees text whose secrets are masked already', function () {
  const secret = randomToken('ghp_', 36);
  let seen = '';
  const conv = { messages: longTurn().concat({ role: 'assistant', text: 'use ' + secret }) };
  convindex.chunkConversation(conv, { split: (text) => [(seen = text)] });
  assert.ok(seen.includes(MARKER));
  assert.ok(!seen.includes(secret));
});

test('the header stands in front of every chunk, and hash and length describe the text with it', function () {
  const conv = Object.assign({ title: 'Lamp repair' }, CORPUS.masked());
  const plain = convindex.chunkConversation(conv, { mask: mask });
  const rows = convindex.chunkConversation(conv, { mask: mask, header: (c) => 'harbour · ' + c.title });
  assert.strictEqual(rows.length, plain.length);
  rows.forEach((r, i) => {
    assert.strictEqual(r.text, 'harbour · Lamp repair\n\n' + plain[i].text);
    assert.notStrictEqual(r.h, plain[i].h);
    assert.strictEqual(r.len, plain[i].len + 3);
  });
  assert.strictEqual(rows.maskedChunks, plain.maskedChunks);
  assert.strictEqual(rows.secretsMasked, plain.secretsMasked);
});

test('an empty header changes nothing', function () {
  const conv = CORPUS.long();
  const plain = digest(convindex.chunkConversation(conv));
  for (const empty of ['', '  \n', null, undefined]) {
    assert.strictEqual(digest(convindex.chunkConversation(conv, { header: () => empty })), plain);
  }
});

test('no secret and no masked word enters through the header', function () {
  const secret = randomToken('ghp_', 36);
  const conv = Object.assign({ title: 'darn token ' + secret }, CORPUS.long());
  const header = (c) => c.title;
  const maskOf = new Map(conv.messages.map((m) => [m, mask]));
  for (const masks of [{ mask: mask }, { maskOf: maskOf }]) {
    const rows = convindex.chunkConversation(conv, Object.assign({ header: header }, masks));
    assert.strictEqual(rows.secretsMasked, 1);
    rows.forEach((r) => {
      assert.ok(r.text.startsWith(MASK_TOKEN + ' token ' + MARKER + '\n\n'));
      assert.ok(!r.text.includes(secret));
    });
  }
  const bare = convindex.chunkConversation(conv, { header: header });
  bare.forEach((r) => assert.ok(!r.text.includes(secret), 'secrets are masked without any mask option'));
});

test('an image named only in the header is not attached to every chunk', function () {
  const conv = CORPUS.images();
  const plain = convindex.chunkConversation(conv);
  const rows = convindex.chunkConversation(conv, { header: () => conv.messages[0].text });
  assert.deepStrictEqual(
    rows.map((r) => r.images),
    plain.map((r) => r.images),
  );
  assert.ok(plain.some((r) => r.images) && plain.some((r) => !r.images));
});
