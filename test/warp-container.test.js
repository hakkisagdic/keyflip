// Warp's macOS file lies in another app's container, where an open() makes macOS ask the person and wait for the
// answer. No scan may open anything there; only `conv pull --app warp` does (test/nocontainer.js is the guard).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import cp from 'child_process';
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import * as conversations from '../src/conversations.js';
import * as secretpaths from '../src/secretpaths.js';
import { homeEnv, makeCtx, tmpdir } from './helpers.js';
import { SQLITE_SKIP } from './sqlite.js';
import { LINUX_DIR, WARP_DIR, chatSql, seedWarp, sql } from './warpdb.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(HERE, '..', 'bin', 'keyflip.js');
const GUARD = pathToFileURL(path.join(HERE, 'nocontainer.js')).href;

const refusals = (h) => {
  try {
    return fs.readFileSync(path.join(h, 'refused.log'), 'utf8');
  } catch {
    return '';
  }
};

// The CLI with that home. `guarded`: every open below a container is refused and written down.
function kf(h, args, opts) {
  const o = Object.assign({ guarded: true }, opts);
  const env = homeEnv(h);
  ['WARP_API_KEY', 'FACTORY_API_KEY', 'XDG_STATE_HOME', 'XDG_DATA_HOME', 'CODEX_HOME', 'NODE_OPTIONS'].forEach(
    (k) => delete env[k],
  );
  if (o.guarded) {
    env.NODE_OPTIONS = '--import=' + GUARD;
    env.KEYFLIP_TEST_CONTAINER_LOG = path.join(h, 'refused.log');
  }
  return cp.spawnSync(process.execPath, [BIN].concat(args), { env: env, encoding: 'utf8', input: o.input, cwd: h });
}

function mcpInput() {
  const calls = [
    ['keyflip_conv_list', { app: 'warp' }],
    ['keyflip_conv_status', {}],
    ['keyflip_conv_index', { confirm: true }],
    ['keyflip_conv_list', {}],
    ['keyflip_conv_search', { query: 'kök' }],
    ['keyflip_conv_context', { query: 'kök' }],
    ['keyflip_conv_show', { id: 'warp:c-half' }],
  ];
  return calls
    .map(([name, args], i) => ({
      jsonrpc: '2.0',
      id: i + 1,
      method: 'tools/call',
      params: { name: name, arguments: args },
    }))
    .map((m) => JSON.stringify(m) + '\n')
    .join('');
}

const SCANS = [
  ['conv', 'list'],
  ['conv', 'list', '--app', 'warp'],
  ['conv', 'search', 'kök'],
  ['conv', 'show', 'warp:c-half'],
  ['conv', 'context', 'kök'],
  ['conv', 'feed', '--since', '3650d'],
  ['conv', 'index', '--no-embed'],
  ['conv', 'list'],
  ['conv', 'show', 'warp:c-half'],
  ['conv', 'verify'],
  ['conv', 'status'],
  ['conv', 'pull'],
  ['conv', 'export', '--all', '--out', 'exported'],
  ['panel', '--export', 'panel.html'],
];

function scanAll(h) {
  SCANS.forEach((args) => {
    const r = kf(h, args);
    assert.ok(!r.error && r.signal === null, args.join(' '));
    assert.strictEqual(refusals(h), '', 'keyflip ' + args.join(' ') + ' opened a container');
  });
  const r = kf(h, ['mcp'], { input: mcpInput() });
  assert.strictEqual(refusals(h), '', 'an MCP tool opened a container');
  const answers = r.stdout.split('\n').filter((l) => l.startsWith('{'));
  assert.strictEqual(answers.length, 7, r.stderr);
}

function putFile(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

test('no scan opens a file below Library/Group Containers or Library/Containers', () => {
  const h = tmpdir();
  putFile(path.join(h, WARP_DIR, 'warp.sqlite'), 'SQLite format 3\0' + 'x'.repeat(5000));
  putFile(path.join(h, WARP_DIR, 'warp.sqlite-wal'), 'x'.repeat(100));
  putFile(path.join(h, WARP_DIR.replace('-Stable', '-Preview'), 'warp.sqlite'), 'x'.repeat(100));
  putFile(path.join(h, 'Library', 'Containers', 'com.example.app', 'Data', 'chat.jsonl'), '{}\n');
  scanAll(h);

  // The guard itself works: the one command that may open the file meets it, and says in one sentence what to do.
  const r = kf(h, ['conv', 'pull', '--app', 'warp']);
  assert.match(refusals(h), /Group Containers/);
  assert.strictEqual(r.status, 1);
  assert.match(r.stdout, /macOS did not let keyflip read .*run `keyflip conv pull --app warp` again.*Full Disk Access/);
});

test('no scan opens the container after a pull either, and the scans read the copy', { skip: SQLITE_SKIP }, () => {
  const h = tmpdir();
  seedWarp(h);
  const pulled = kf(h, ['conv', 'pull', '--app', 'warp', '--json'], { guarded: false });
  assert.strictEqual(pulled.status, 0, 'a copy without a cloud key is a success: ' + pulled.stdout + pulled.stderr);
  assert.strictEqual(JSON.parse(pulled.stdout).local[0].chats, 5);
  scanAll(h);
  const ids = JSON.parse(kf(h, ['conv', 'list', '--app', 'warp', '--json']).stdout).conversations.map((c) => c.id);
  assert.deepStrictEqual(ids.sort(), ['warp:c-bad', 'warp:c-full', 'warp:c-half', 'warp:c-kid', 'warp:c-old']);
  assert.match(kf(h, ['conv', 'show', 'c-half']).stdout, /kök okunamadı/);
  assert.match(kf(h, ['conv', 'feed', '--app', 'warp', '--since', '3650d']).stdout, /birinci/);
  assert.strictEqual(refusals(h), '');
});

test('a link into a container is not followed', { skip: process.platform === 'win32' }, () => {
  const h = tmpdir();
  putFile(path.join(h, WARP_DIR, 'warp.sqlite'), 'x'.repeat(100));
  fs.mkdirSync(path.join(h, path.dirname(LINUX_DIR)), { recursive: true });
  fs.symlinkSync(path.join(h, WARP_DIR), path.join(h, LINUX_DIR));
  kf(h, ['conv', 'list', '--app', 'warp']);
  assert.strictEqual(refusals(h), '');
});

test('conv status: one line when Warp was never copied or is newer than the copy', { skip: SQLITE_SKIP }, () => {
  const h = tmpdir();
  const line = () => {
    const out = kf(h, ['conv', 'status']).stdout.split('\n');
    return out.filter((l) => /Warp/.test(l));
  };
  assert.deepStrictEqual(line(), []);

  const db = seedWarp(h);
  const RUN = '`keyflip conv pull --app warp`';
  const never = line();
  assert.strictEqual(never.length, 1);
  assert.ok(never[0].includes('not copied yet') && never[0].includes(RUN), never[0]);
  // No error: the scan has no Warp chats, and that is all.
  const before = kf(h, ['conv', 'index', '--no-embed', '--json']);
  assert.strictEqual(before.status, 0, before.stderr);
  assert.deepStrictEqual(JSON.parse(before.stdout).errors, []);
  assert.strictEqual(line().length, 1, 'the same line once there is an index');

  const pulled = kf(h, ['conv', 'pull', '--app', 'warp'], { guarded: false });
  assert.strictEqual(pulled.status, 0);
  assert.match(pulled.stdout, /5 chats copied, 2 of them in part only\n.*left out because they could not be read: 1\n/);
  assert.deepStrictEqual(line(), []);

  const later = new Date(Date.now() + 60000);
  fs.utimesSync(db, later, later);
  const newer = line();
  assert.strictEqual(newer.length, 1);
  assert.ok(newer[0].includes('newer') && newer[0].includes(RUN), newer[0]);
  assert.strictEqual(JSON.parse(kf(h, ['conv', 'status', '--json']).stdout).localCopies[0].state, 'behind');
  assert.strictEqual(refusals(h), '');
});

test('conv pull without --app warp leaves the container alone', { skip: SQLITE_SKIP }, () => {
  const h = tmpdir();
  seedWarp(h);
  const all = kf(h, ['conv', 'pull']);
  assert.match(all.stdout, /warp: skipped, no key/);
  kf(h, ['conv', 'pull', '--app', 'droid']);
  assert.strictEqual(refusals(h), '');
});

test('where the file is in no container it is read in place, as before', { skip: SQLITE_SKIP }, () => {
  const h = tmpdir();
  const db = seedWarp(h, LINUX_DIR);
  const ctx = makeCtx({ home: h });
  const srcs = conversations.discover(ctx, { apps: ['warp'] });
  assert.strictEqual(srcs.length, 5);
  assert.ok(srcs.every((s) => s.path === db));
  sql(db, chatSql('c-new', 'yeni'));
  assert.strictEqual(conversations.discover(ctx, { apps: ['warp'] }).length, 6);
  assert.ok(!/Warp/.test(kf(h, ['conv', 'status']).stdout));
});

test('the copies are neither versioned nor backed up', () => {
  assert.ok(secretpaths.SECRET_DIRS.includes('cloud-chats'));
});
