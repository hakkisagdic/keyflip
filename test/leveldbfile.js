// Write LevelDB folders for tests: the files that Chromium's own LevelDB would write, with made-up content.
import fs from 'fs';
import path from 'path';
import { crc32c, masked } from '../src/leveldb.js';

const BLOCK = 32768;
const varint = function (n) {
  const out = [];
  for (; n > 127; n = Math.floor(n / 128)) out.push((n % 128) | 128);
  return Buffer.from(out.concat(n));
};
const lenText = (b) => Buffer.concat([varint(b.length), b]);
const bytes = (v) => (Buffer.isBuffer(v) ? v : Buffer.from(v, 'latin1'));
const u32 = (n) => le(n, 4);
function le(n, size) {
  const b = Buffer.alloc(size);
  b.writeUIntLE(n, 0, Math.min(size, 6));
  return b;
}

// A log of these records, cut at the edges of its blocks.
export function logOf(records) {
  const out = [];
  let at = 0;
  const push = (b) => (out.push(b), (at += b.length));
  records.forEach(function (rec) {
    for (let from = 0, first = true; first || from < rec.length; first = false) {
      const left = BLOCK - (at % BLOCK);
      if (left < 7) push(Buffer.alloc(left));
      const part = rec.subarray(from, from + BLOCK - (at % BLOCK) - 7);
      from += part.length;
      const type = first ? (from === rec.length ? 1 : 2) : from === rec.length ? 4 : 3;
      const body = Buffer.concat([Buffer.from([type]), part]);
      push(Buffer.concat([u32(masked(crc32c(body))), le(part.length, 2), body]));
    }
  });
  return Buffer.concat(out);
}

// ops: [[key, value or null (deleted)]]; the first one gets the number `n`.
export function batch(n, ops) {
  return Buffer.concat(
    [le(n, 8), u32(ops.length)].concat(
      ops.map(([k, v]) =>
        Buffer.concat([
          Buffer.from([v === null ? 0 : 1]),
          lenText(bytes(k)),
          v === null ? Buffer.alloc(0) : lenText(bytes(v)),
        ]),
      ),
    ),
  );
}

function tableOf(n, ops) {
  const parts = [];
  let at = 0;
  const block = function (entries) {
    // A key is written without the beginning that it has in common with the one before it.
    let before = Buffer.alloc(0);
    const rows = entries.map(function ([k, v]) {
      let same = 0;
      while (same < k.length && same < before.length && k[same] === before[same]) same++;
      before = k;
      return Buffer.concat([varint(same), varint(k.length - same), varint(v.length), k.subarray(same), v]);
    });
    const body = Buffer.concat(rows.concat([u32(0), u32(1)]));
    const typed = Buffer.concat([body, Buffer.from([0])]);
    parts.push(typed, u32(masked(crc32c(typed))));
    const handle = Buffer.concat([varint(at), varint(body.length)]);
    at += typed.length + 4;
    return handle;
  };
  const inner = ops.map(([k, v], i) => [
    Buffer.concat([bytes(k), Buffer.from([v === null ? 0 : 1]), le(n + i, 7)]),
    v === null ? Buffer.alloc(0) : bytes(v),
  ]);
  const data = block(inner);
  const meta = block([]);
  const index = block([[Buffer.concat([bytes('zzz'), Buffer.from([1]), le(1, 7)]), data]]);
  const foot = Buffer.alloc(48);
  Buffer.concat([meta, index]).copy(foot);
  Buffer.from('57fb808b247547db', 'hex').copy(foot, 40);
  return Buffer.concat(parts.concat(foot));
}

// tables: [{ name: '000005.ldb', ops } or { name, raw: anything }], older than the log. opts.log: its name.
export function writeDb(dir, ops, tables = [], opts = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const put = (name, b) => fs.writeFileSync(path.join(dir, name), b, { mode: 0o644 });
  let n = 1;
  tables.forEach(function (t) {
    put(t.name, t.raw === undefined ? tableOf(n, t.ops) : t.raw);
    n += (t.ops || []).length;
  });
  const num = (tag, v) => Buffer.concat([varint(tag), varint(v)]);
  const edit = Buffer.concat(
    [varint(1), lenText(bytes('leveldb.BytewiseComparator')), num(2, 3), num(9, 0), num(3, 99), num(4, n)].concat(
      tables.flatMap(function (t) {
        const size = fs.statSync(path.join(dir, t.name)).size;
        const internal = (k) => lenText(Buffer.concat([bytes(k), Buffer.from([1]), le(1, 7)]));
        const head = [varint(7), varint(0), varint(parseInt(t.name, 10)), varint(size)];
        return head.concat(internal('\x00'), internal('zzz'));
      }),
    ),
  );
  put('MANIFEST-000002', logOf([edit]));
  put('CURRENT', 'MANIFEST-000002\n');
  put(opts.log || '000003.log', logOf(ops.map((op, i) => batch(n + i, [op]))));
}
