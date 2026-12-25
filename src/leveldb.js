// @ts-check
// Read what a LevelDB folder holds now: for every key the newest value, and nothing for a key that was deleted. Files are
// read and never written, and the program that owns them should be closed (LevelDB keeps no lock that we could take).
//
// Looking for a text in the files is no answer: a log only grows, so an old value stays in it after the key was changed
// or deleted, and a table is packed. Here the files that count are taken from the manifest, and of all the entries of a
// key the one with the highest number wins, as in LevelDB itself.
// https://github.com/google/leveldb/blob/main/doc/log_format.md, table_format.md, impl.md
import fs from 'fs';
import path from 'path';

const BLOCK = 32768;
const MAGIC = Buffer.from('57fb808b247547db', 'hex');

const bad = (why) => Object.assign(new Error(why), { code: why });

// ---- small parts -----------------------------------------------------------------------------------

function reader(buf) {
  let at = 0;
  const need = function (n) {
    if (n < 0 || at + n > buf.length) throw bad('damaged');
    at += n;
    return at - n;
  };
  const varint = function () {
    let v = 0;
    for (let i = 0, f = 1; i < 10; i++, f *= 128) {
      const b = buf[need(1)];
      v += (b & 127) * f;
      if (b < 128) return v;
    }
    throw bad('damaged');
  };
  const bytes = (n) => buf.subarray(need(n), at);
  return {
    varint: varint,
    bytes: bytes,
    text: () => bytes(varint()),
    byte: () => buf[need(1)],
    left: () => buf.length - at,
  };
}

const CRC = new Int32Array(256).map(function (_, n) {
  for (let k = 0; k < 8; k++) n = n & 1 ? (n >>> 1) ^ 0x82f63b78 : n >>> 1;
  return n;
});
function crc32c(buf) {
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}
// LevelDB stores a checksum turned by 15 bits, plus a constant.
const masked = (crc) => (((crc >>> 15) | (crc << 17)) + 0xa282ead8) >>> 0;

// https://github.com/google/snappy/blob/main/format_description.txt
function unsnappy(buf) {
  const r = reader(buf);
  const out = Buffer.alloc(Math.min(r.varint(), 1 << 28));
  let at = 0;
  while (r.left()) {
    const tag = r.byte();
    const kind = tag & 3;
    let len = (tag >> 2) + 1;
    if (kind === 0) {
      if (len > 60) len = r.bytes(len - 60).readUIntLE(0, len - 60) + 1;
      if (at + len > out.length) throw bad('damaged');
      r.bytes(len).copy(out, at);
      at += len;
      continue;
    }
    let back;
    if (kind === 1) {
      len = ((tag >> 2) & 7) + 4;
      back = ((tag >> 5) << 8) | r.byte();
    } else back = r.bytes(kind === 2 ? 2 : 4).readUIntLE(0, kind === 2 ? 2 : 4);
    if (!back || back > at || at + len > out.length) throw bad('damaged');
    for (let i = 0; i < len; i++, at++) out[at] = out[at - back]; // it may run into itself
  }
  if (at !== out.length) throw bad('damaged');
  return out;
}

// ---- the files -------------------------------------------------------------------------------------

// The records of a log. A last one that is not whole was being written when the program ended: LevelDB drops it too.
function logRecords(buf) {
  const out = [];
  let parts = [];
  for (let at = 0; at < buf.length;) {
    const left = BLOCK - (at % BLOCK);
    if (left < 7) {
      at += left;
      continue;
    }
    if (at + 7 > buf.length) break;
    const len = buf.readUInt16LE(at + 4);
    const type = buf[at + 6];
    if (!type && !len) {
      // room that was made and not used
      if (buf.subarray(at, Math.min(at + left, buf.length)).some((b) => b)) throw bad('damaged');
      at += left;
      continue;
    }
    if (type < 1 || type > 4 || 7 + len > left) throw bad('damaged');
    if (at + 7 + len > buf.length) break;
    if (masked(crc32c(buf.subarray(at + 6, at + 7 + len))) !== buf.readUInt32LE(at)) throw bad('damaged');
    if (type === 1 || type === 2) parts = [];
    parts.push(buf.subarray(at + 7, at + 7 + len));
    if (type === 1 || type === 4) out.push(Buffer.concat(parts));
    at += 7 + len;
  }
  return out;
}

// add(key, number, value or null)
function readLog(buf, add) {
  logRecords(buf).forEach(function (rec) {
    if (rec.length < 12) throw bad('damaged');
    const first = Number(rec.readBigUInt64LE(0));
    const r = reader(rec.subarray(12));
    for (let i = 0; i < rec.readUInt32LE(8); i++) {
      const put = r.byte();
      if (put > 1) throw bad('damaged');
      const key = r.text();
      add(key, first + i, put ? r.text() : null);
    }
  });
}

function tableBlock(file, at, size) {
  if (at + size + 5 > file.length) throw bad('damaged');
  const packed = file[at + size];
  const body = file.subarray(at, at + size);
  if (masked(crc32c(file.subarray(at, at + size + 1))) !== file.readUInt32LE(at + size + 1)) throw bad('damaged');
  if (packed > 1) throw bad('packed in a way that is not known');
  const block = packed ? unsnappy(body) : body;
  if (block.length < 4) throw bad('damaged');
  const end = block.length - 4 - 4 * block.readUInt32LE(block.length - 4);
  if (end < 0) throw bad('damaged');
  const r = reader(block.subarray(0, end));
  const out = [];
  let key = Buffer.alloc(0);
  while (r.left()) {
    const [shared, more, len] = [r.varint(), r.varint(), r.varint()];
    if (shared > key.length) throw bad('damaged');
    key = Buffer.concat([key.subarray(0, shared), r.bytes(more)]);
    out.push([key, r.bytes(len)]);
  }
  return out;
}

function readTable(buf, add) {
  if (buf.length < 48 || !buf.subarray(-8).equals(MAGIC)) throw bad('damaged');
  const foot = reader(buf.subarray(-48));
  foot.varint();
  foot.varint();
  tableBlock(buf, foot.varint(), foot.varint()).forEach(function ([, handle]) {
    const h = reader(handle);
    tableBlock(buf, h.varint(), h.varint()).forEach(function ([k, value]) {
      if (k.length < 8) throw bad('damaged');
      const n = Number(k.readBigUInt64LE(k.length - 8) >> 8n);
      add(k.subarray(0, -8), n, k[k.length - 8] ? value : null);
    });
  });
}

// Which files count: { tables: Set of numbers, log: the first log that is not in a table yet }.
function readManifest(buf) {
  const tables = new Set();
  let log = 0;
  let before = 0;
  logRecords(buf).forEach(function (rec) {
    const r = reader(rec);
    while (r.left()) {
      const tag = r.varint();
      if (tag === 1) r.text();
      else if (tag === 2) log = r.varint();
      else if (tag === 9) before = r.varint();
      else if (tag === 3 || tag === 4) r.varint();
      else if (tag === 5) {
        r.varint();
        r.text();
      } else if (tag === 6) {
        r.varint();
        tables.delete(r.varint());
      } else if (tag === 7) {
        r.varint();
        tables.add(r.varint());
        r.varint();
        r.text();
        r.text();
      } else throw bad('damaged');
    }
  });
  return { tables: tables, counts: (n) => n >= log || (!!before && n === before) };
}

/**
 * What the database in `dir` holds now. Throws when a file that counts cannot be read or understood: then nobody can say
 * what it holds. The error's `file` is that file's name.
 * @param {string} dir
 * @param {(key: string, value: Buffer) => void} [seen]  called for every value that is still in the files, old ones too
 * @returns {Map<string, Buffer>} the keys as latin1 text
 */
function read(dir, seen) {
  const newest = new Map();
  const add = function (key, n, value) {
    const k = key.toString('latin1');
    if (seen && value) seen(k, value);
    const was = newest.get(k);
    if (!was || n >= was.n) newest.set(k, { n: n, value: value });
  };
  const inFile = function (name, fn) {
    try {
      return fn(fs.readFileSync(path.join(dir, name)));
    } catch (e) {
      throw Object.assign(bad(e.code || 'damaged'), { file: name });
    }
  };
  const names = fs.readdirSync(dir);
  // The program makes these first: a folder without them holds nothing yet.
  if (!names.some((n) => /\.(?:log|ldb|sst)$|^(?:CURRENT|MANIFEST-\d+)$/.test(n))) return new Map();
  const manifest = inFile('CURRENT', (b) => String(b).trim());
  if (!/^MANIFEST-\d+$/.test(manifest)) throw Object.assign(bad('damaged'), { file: 'CURRENT' });
  const { tables, counts } = inFile(manifest, readManifest);
  const numbered = (re) => names.filter((n) => re.test(n)).map((n) => ({ name: n, n: parseInt(n, 10) }));
  const there = numbered(/^\d+\.(?:ldb|sst)$/);
  tables.forEach(function (n) {
    const t = there.find((x) => x.n === n);
    if (!t) throw Object.assign(bad('missing'), { file: String(n).padStart(6, '0') + '.ldb' });
    inFile(t.name, (b) => readTable(b, add));
  });
  numbered(/^\d+\.log$/)
    .filter((x) => counts(x.n))
    .sort((a, b) => a.n - b.n)
    .forEach((x) => inFile(x.name, (b) => readLog(b, add)));
  const out = new Map();
  newest.forEach((e, k) => e.value && out.set(k, e.value));
  return out;
}

export { read, crc32c, masked };
