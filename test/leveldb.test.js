// src/leveldb.js: what a LevelDB folder holds now, not what its files still remember.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as leveldb from '../src/leveldb.js';
import { tmpdir } from './helpers.js';
import { writeDb } from './leveldbfile.js';

// Made by LevelDB 1.23 itself (made-up content): a packed table, and a log that came after it.
const REAL = {
  '000009.ldb':
    '7CBAABMmYWNjb3VudFV1aWQBAQAFAQQiMQ0BAC0BCDoFABEBICIACsEBazABAwUzYAB0aGUgc2FtZSB3b3JkcyBhZ2FpbiBhbmQJ' +
    'CgQsIP4gAP4gAH4gABwwAQnBATEBBP7OAP7OAP7OAAnOHDECCcIBMAEN/s4A/s4A/s4ADc4AMAHPCDEBDv7PAP7PAP7PAA3PJZ4I' +
    'MgEP/s8A/s8A/s8ADc8AMiGeCDMBEP7PAP7PAP7PAA3PADMBzwg0ARH+zwD+zwD+zwANzwA0Ac8INQES/s8A/s8A/s8ADc8ANQHP' +
    'CDYBE/7PAP7PAP7PAA3PADYBzwg3ART+zwD+zwD+zwANzwA3Ac8IOAEV/s8A/s8A/s8ADc8AOAHPCDkBFv7PAP7PAP7PAA3PADkO' +
    '5AgIMgEF/s8A/s8A/s8ACc8AMgHOCDMBBv7OAP7OAP7OAAnOADMBzgg0AQf+zgD+zgD+zgAJzgA0Eh0MCDUBCP7PAP7PAP7PAAnP' +
    'ADUhnQg2AQn+zgD+zgD+zgAJzgA2Ac4INwEK/s4A/s4A/s4ACc4ANwHOCDgBC/7OAP7OAP7OAAnOADgBzgg5AQz+zgD+zgD+zgAJ' +
    'zjA5AAAAAFkMAAACAAAAAQPU6X0AFAZyZWZyZXNoVG9rZW4BAgAAAAAAACJGQUtFIgAAAAABAAAAAO/adC8OeMSEXYJasH6C0UcZ' +
    'WZYb2VZkGO1YUEXZcUjgBgAAAAAdAAAACwAPNdp3ACIDZmlsdGVyLmxldmVsZGIuQnVpbHRpbkJsb29tRmlsdGVyMoAEJgAAAAAB' +
    'AAAAACa4QXkqFAAJA2wB/wkBGADRAwAJA3MRDzjWAyUAAAAADwAAAAIAAAABss4/i6sEMOAEJAAAAAAAAAAAAAAAAAAAAAAAAAAA' +
    'AAAAAAAAAAAAAAAAAABX+4CLJHVH2w==',
  '000011.log': 'YPAIIxkAARcAAAAAAAAAAQAAAAALYWNjb3VudFV1aWQD28F3FAABGAAAAAAAAAABAAAAAQJrMwNuZXc=',
  CURRENT: 'TUFOSUZFU1QtMDAwMDEwCg==',
  'MANIFEST-000010':
    'pPJwm2EAAQEabGV2ZWxkYi5CeXRld2lzZUNvbXBhcmF0b3IFABRyZWZyZXNoVG9rZW4BAgAAAAAAAAcBCbkFE2FjY291bnRVdWlk' +
    'AQEAAAAAAAAUcmVmcmVzaFRva2VuAQIAAAAAAACjG618CAABAgsJAAMMBBY=',
};

const textIn = (dir, seen) => Object.fromEntries([...leveldb.read(dir, seen)].map(([k, v]) => [k, String(v)]));
const file = (dir, name) => path.join(dir, name);

test('leveldb.read(): a folder that LevelDB itself wrote, with a packed table and a key deleted later', function () {
  const dir = tmpdir('ldb');
  Object.entries(REAL).forEach(([n, b]) => fs.writeFileSync(file(dir, n), Buffer.from(b, 'base64')));
  const now = textIn(dir);
  assert.strictEqual(now.accountUuid, undefined);
  assert.strictEqual(now.refreshToken, '"FAKE"');
  assert.strictEqual(now.k3, 'new');
  assert.strictEqual(now.k19, 'the same words again and again, '.repeat(6) + '19');
  assert.strictEqual(Object.keys(now).length, 21);
});

test('leveldb.read(): the newest of all entries of a key counts, from the files that count', function () {
  const dir = tmpdir('ldb');
  const long = 'x'.repeat(70000); // over the edges of three blocks
  const table = [
    {
      name: '000005.ldb',
      ops: [
        ['a', 'old'],
        ['b', 'gone'],
        ['c', 'stays'],
      ],
    },
    { name: '000006.ldb', ops: [['c', 'newer']] },
  ];
  writeDb(
    dir,
    [
      ['a', 'one'],
      ['long', long],
      ['b', null],
      ['a', 'two'],
    ],
    table,
  );
  const seen = [];
  assert.deepStrictEqual(
    textIn(dir, (k, v) => k === 'a' && seen.push(String(v))),
    { a: 'two', long: long, c: 'newer' },
  );
  assert.deepStrictEqual(seen.sort(), ['old', 'one', 'two']);
  // A table that the manifest does not name (any more) is a leftover.
  const other = tmpdir('ldb');
  writeDb(
    other,
    [['z', '1']],
    [
      {
        name: '000009.ldb',
        ops: [
          ['a', 'left over'],
          ['b', 'back again'],
        ],
      },
    ],
  );
  fs.copyFileSync(file(other, '000009.ldb'), file(dir, '000009.ldb'));
  assert.deepStrictEqual(Object.keys(textIn(dir)).sort(), ['a', 'c', 'long']);
  // Nor does a log that is in a table by now.
  const older = tmpdir('ldb');
  writeDb(older, Array(9).fill(['a', 'from an old log']), [], { log: '000001.log' });
  fs.copyFileSync(file(older, '000001.log'), file(dir, '000001.log'));
  assert.strictEqual(textIn(dir).a, 'two');
  // An empty folder, or one with the program's own lists only, holds nothing.
  const empty = tmpdir('ldb');
  assert.strictEqual(leveldb.read(empty).size, 0);
  for (const name of ['LOCK', 'LOG', 'LOG.old']) fs.writeFileSync(file(empty, name), '');
  assert.strictEqual(leveldb.read(empty).size, 0);
  // One with nothing but files that LevelDB does not make is not empty: nobody can say what it holds.
  fs.writeFileSync(file(empty, 'data.bin'), 'FAKE');
  assert.throws(
    () => leveldb.read(empty),
    (e) => e.file === 'data.bin' && e.code === 'not known',
  );
});

test('leveldb.read(): a small file that asks for much memory is refused, by block, by file and by database', function () {
  const refuses = (dir, limits, name) =>
    assert.throws(
      () => leveldb.read(dir, undefined, limits),
      (e) => e.file === name && e.code === 'too large',
      name,
    );
  // Entries that share the beginning of a long key: 100 kB in the memory, 3 kB on the disk.
  const ops = Array.from({ length: 100 }, (_, i) => ['x'.repeat(1000) + i, 'v']);
  const dir = tmpdir('ldb');
  writeDb(
    dir,
    [['a', 'b']],
    [
      { name: '000005.ldb', ops: ops },
      { name: '000006.ldb', ops: ops },
    ],
  );
  assert.ok(fs.statSync(file(dir, '000005.ldb')).size < 5000);
  assert.strictEqual(leveldb.read(dir).size, 101);
  assert.strictEqual(leveldb.read(dir, undefined, { block: 2e5, file: 2e5, store: 1e6 }).size, 101);
  refuses(dir, { block: 5e4, file: 1e9, store: 1e9 }, '000005.ldb');
  refuses(dir, { block: 1e9, file: 5e4, store: 1e9 }, '000005.ldb');
  refuses(dir, { block: 1e9, file: 1e9, store: 1.5e5 }, '000006.ldb');
  // A packed block says how large it is before anything is made for it.
  const packed = tmpdir('ldb');
  Object.entries(REAL).forEach(([n, b]) => fs.writeFileSync(file(packed, n), Buffer.from(b, 'base64')));
  refuses(packed, { block: 2000, file: 1e6, store: 1e6 }, '000009.ldb');
  // Without a word about it there is a limit too.
  const huge = tmpdir('ldb');
  const long = 'x'.repeat(1 << 20);
  writeDb(huge, [], [{ name: '000005.ldb', ops: Array.from({ length: 40 }, (_, i) => [long + i, 'v']) }]);
  assert.ok(fs.statSync(file(huge, '000005.ldb')).size < 2 << 20);
  refuses(huge, undefined, '000005.ldb');
});

test('leveldb.read(): a last record that was cut is dropped, anything else that is not whole is an error', function () {
  const make = function () {
    const dir = tmpdir('ldb');
    writeDb(
      dir,
      [
        ['a', 'one'],
        ['a', 'two'],
      ],
      [{ name: '000005.ldb', ops: [['c', 'x']] }],
    );
    return dir;
  };
  const edit = (name, fn) => {
    const dir = make();
    fs.writeFileSync(file(dir, name), fn(fs.readFileSync(file(dir, name))));
    return () => leveldb.read(dir);
  };
  const flip = (at) => (b) => ((b[at < 0 ? b.length + at : at] ^= 1), b);
  assert.strictEqual(String(edit('000003.log', (b) => b.subarray(0, -2))().get('a')), 'one');
  assert.strictEqual(String(edit('000003.log', (b) => Buffer.concat([b, Buffer.alloc(500)]))().get('a')), 'two');
  for (const [name, fn] of [
    ['000003.log', flip(12)],
    ['000003.log', flip(-1)],
    ['000003.log', () => Buffer.from('no log at all')],
    ['000005.ldb', flip(2)],
    ['000005.ldb', (b) => b.subarray(0, -5)],
    ['000005.ldb', () => Buffer.alloc(0)],
    ['MANIFEST-000002', flip(9)],
    ['CURRENT', () => Buffer.from('../MANIFEST-000002')],
  ])
    assert.throws(edit(name, fn), (e) => e.file === name && e.code === 'damaged', name);
  for (const name of ['CURRENT', 'MANIFEST-000002', '000005.ldb']) {
    const dir = make();
    fs.rmSync(file(dir, name));
    assert.throws(
      () => leveldb.read(dir),
      (e) => e.file === name,
      name,
    );
  }
});
