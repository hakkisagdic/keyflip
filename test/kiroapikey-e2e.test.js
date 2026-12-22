// The move of Kiro jobs from the login to an API key account, end to end through the real CLI (FAB-3885):
// `kiro apikey add` -> the login is parked -> `pools pick kiro` -> `kiro apikey exec`. The same steps run twice:
//   macOS      a real throwaway keychain file and the real `kfkc` helper, built by the CLI itself. On by default. The
//              file is made and deleted here, and src/spawnguard.js refuses every Keychain call that does not name it,
//              so the login Keychain is never reached.
//   elsewhere  a stand-in helper that keeps its items in a file; the CLI is told that it runs on macOS.
// A preload writes down every program the CLI starts, so "never on a command line" is asked of the real arguments.
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath, pathToFileURL } from 'url';
import * as kiro from '../src/kiro.js';
import * as ledger from '../src/ledger.js';
import { homeEnv, slow } from './helpers.js';

const SEC = '/usr/bin/security';
const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');
const DARWIN = process.platform === 'darwin';
const SERVICE = 'keyflip:kiro-apikey:work';

// The kit gate sandbox cannot run `security` at all. On GitHub's runner this test never skips.
function isKeychainUnreachable() {
  if (!DARWIN || process.env.GITHUB_ACTIONS === 'true') return false;
  const probe = spawnSync(SEC, ['list-keychains', '-d', 'user'], { encoding: 'utf8', timeout: 5000 * slow() });
  if (probe.error) return true;
  return probe.status === null && !String(probe.stdout || '').trim() && !String(probe.stderr || '').trim();
}

const PRELOAD = `import cp from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
if (process.env.KF_E2E_PLATFORM) Object.defineProperty(process, 'platform', { value: process.env.KF_E2E_PLATFORM });
for (const n of ['spawn', 'spawnSync', 'execFile', 'execFileSync', 'exec', 'execSync']) {
  const real = cp[n];
  cp[n] = function (cmd, args, opts) {
    const o = Array.isArray(args) ? opts : args;
    const kc = (o && o.env && o.env.KFKC_KEYCHAIN) || null;
    fs.appendFileSync(process.env.KF_E2E_SPAWNS, JSON.stringify({ cmd, args: Array.isArray(args) ? args : [], kc }) + '\\n');
    return real.apply(this, arguments);
  };
}
syncBuiltinESMExports();
`;

// The part of kfkc that this flow uses, with the items in the file that KFKC_KEYCHAIN names.
const FAKE_HELPER = `#!${process.execPath}
const fs = require('fs');
const [mode, service] = process.argv.slice(2);
const file = process.env.KFKC_KEYCHAIN;
if (!file) process.exit(5);
const items = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
const save = () => fs.writeFileSync(file, JSON.stringify(items), { mode: 0o600 });
if (mode === 'put') {
  items[service] = fs.readFileSync(0, 'utf8').replace(/\\n$/, '');
  save();
} else if (!(service in items)) {
  process.exit(mode === 'del' ? 44 : 4);
} else if (mode === 'get') {
  process.stdout.write(items[service]);
} else if (mode === 'del') {
  delete items[service];
  save();
} else process.exit(2);
`;

function walk(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(function (e) {
    const p = path.join(dir, e.name);
    return e.isDirectory() ? walk(p) : e.isFile() ? [p] : [];
  });
}

function sandbox(real) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'kf-akflow-'));
  const home = path.join(dir, 'home');
  const helperDir = path.join(dir, 'helper');
  const kc = path.join(dir, 'flow.keychain-db');
  const spawns = path.join(dir, 'spawns.jsonl');
  const preload = path.join(dir, 'preload.mjs');
  const timeoutMs = 30000 * slow(); // a kill cap only; the CLI's own limit on a read of the key is 10 s
  fs.mkdirSync(path.join(home, '.config', 'keyflip'), { recursive: true });
  fs.writeFileSync(preload, PRELOAD);
  fs.writeFileSync(spawns, '');
  if (!real) {
    // the same source next to it: the CLI takes the helper as built and starts no compiler
    fs.mkdirSync(helperDir);
    fs.writeFileSync(path.join(helperDir, 'kfkc.c'), kiro.HELPER_SOURCE);
    fs.writeFileSync(path.join(helperDir, 'kfkc'), FAKE_HELPER, { mode: 0o755 });
  }
  const env = Object.assign(homeEnv(home), {
    KEYFLIP_VCS: 'off',
    KEYFLIP_TEST_OFFLINE: '1',
    KEYFLIP_KEYCHAIN_FILE: kc,
    KEYFLIP_HELPER_DIR: helperDir,
    KF_E2E_SPAWNS: spawns,
  });
  delete env.KIRO_API_KEY;
  if (!real) env.KF_E2E_PLATFORM = 'darwin';
  const outs = [];
  const kf = function (args, input) {
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, BIN].concat(args), {
      encoding: 'utf8',
      input: input === undefined ? '' : input,
      env: env,
      timeout: timeoutMs,
    });
    outs.push(String(r.stdout || '') + '\n' + String(r.stderr || ''));
    return r;
  };
  const started = () =>
    fs
      .readFileSync(spawns, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { dir, home, kc, kf, outs, started, timeoutMs, cfg: env.KEYFLIP_CONFIG_DIR };
}

function flow(sb) {
  // a clearly made-up key, another one on every run
  const key = 'FAKE-kiro-key-' + crypto.randomBytes(12).toString('hex');
  const sha = crypto.createHash('sha256').update(key).digest('hex');
  const ok = function (args, input) {
    const r = sb.kf(args, input);
    assert.equal(r.status, 0, args.join(' ') + ' -> ' + r.status + ': ' + r.stderr + r.stdout);
    return r.stdout.trim();
  };

  assert.match(ok(['kiro', 'apikey', 'add', 'work', '--key-file', '-'], key + '\n'), /added Kiro API key/);
  assert.equal(ok(['pools', 'pick', 'kiro']), 'kiro-cli', 'the login goes first');
  const until = new Date(Date.now() + 3600 * 1000).toISOString();
  ok(['pools', 'park', 'kiro:kiro-cli', '--until', until, '--reason', 'credits used up', '--by', 'test:flow']);
  assert.equal(ok(['pools', 'pick', 'kiro']), 'work');
  const again = JSON.parse(ok(['pools', 'pick', 'kiro', '--json']));
  assert.deepEqual([again.account, again.needsKey], ['work', true]);

  // the job: it says only whether it saw the expected key, by a digest
  const seen = path.join(sb.dir, 'seen');
  const job =
    "const c=require('crypto');const k=process.env.KIRO_API_KEY||'';" +
    "require('fs').writeFileSync(process.argv[1],String(c.createHash('sha256').update(k).digest('hex')===process.argv[2]));" +
    'process.exit(7)';
  const r = sb.kf(['kiro', 'apikey', 'exec', 'work', '--', process.execPath, '-e', job, seen, sha]);
  assert.equal(r.status, 7, 'the exit code of the job comes back: ' + r.stderr);
  assert.equal(fs.readFileSync(seen, 'utf8'), 'true');

  const events = ledger.query({ configDir: sb.cfg }, { kind: 'pool.switch' });
  assert.deepEqual(
    events.map((e) => [e.tool, e.account, e.reason]),
    [['kiro', 'work', 'from=kiro-cli to=work cause=parked']],
    'exactly one switch for all the picks',
  );

  // no window could open: the key was read once, by the helper that made the item, inside the throwaway keychain
  const calls = sb.started();
  const helper = calls.filter((c) => path.basename(c.cmd) === 'kfkc');
  assert.deepEqual(
    helper.map((c) => c.args),
    [
      ['put', SERVICE, 'kiro-apikey'],
      ['get', SERVICE],
    ],
  );
  helper.forEach((c) => assert.equal(c.kc, sb.kc));
  assert.ok(!calls.some((c) => path.basename(c.cmd) === 'security' && c.args.includes(SERVICE)));
  assert.ok(!calls.some((c) => path.basename(c.cmd) === 'kiro-cli'));

  ok(['kiro', 'apikey', 'remove', 'work', '--delete-item']);
  assert.notEqual(sb.kf(['kiro', 'apikey', 'exec', 'work', '--', 'true']).status, 0);

  // the key is nowhere: not in an argument, in what the CLI printed, or in a file it wrote
  for (const c of sb.started()) assert.ok(!JSON.stringify(c).includes(key), 'on the command line of ' + c.cmd);
  sb.outs.forEach((o) => assert.ok(!o.includes(key), 'printed'));
  const files = walk(sb.home);
  assert.ok(files.length > 0);
  files.forEach((f) => assert.ok(!fs.readFileSync(f, 'utf8').includes(key), path.relative(sb.home, f)));
}

test(
  'FAB-3885: with the Kiro login parked the next job runs as the API key account (real CLI, real kfkc, throwaway keychain)',
  {
    skip: !DARWIN
      ? 'macOS-only: a real keychain file and the real kfkc helper'
      : isKeychainUnreachable() && 'macOS Keychain service not reachable in this environment (sandboxed gate)',
  },
  function () {
    const sb = sandbox(true);
    const sec = (args) => spawnSync(SEC, args, { encoding: 'utf8', timeout: sb.timeoutMs });
    try {
      const made = spawnSync(SEC, ['create-keychain', '-p', 'pw', sb.kc], { encoding: 'utf8', timeout: sb.timeoutMs });
      assert.equal(made.status, 0, 'create-keychain failed (status=' + made.status + '): ' + (made.stderr || ''));
      sec(['unlock-keychain', '-p', 'pw', sb.kc]);
      flow(sb);
      assert.equal(sec(['find-generic-password', '-s', SERVICE, sb.kc]).status, 44, 'the item is deleted again');
    } finally {
      sec(['delete-keychain', sb.kc]);
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  },
);

test(
  'FAB-3885: with the Kiro login parked the next job runs as the API key account (real CLI, stand-in helper)',
  { skip: process.platform === 'win32' && 'the stand-in helper is a script with a #! line' },
  function () {
    const sb = sandbox(false);
    try {
      flow(sb);
      assert.deepEqual(JSON.parse(fs.readFileSync(sb.kc, 'utf8')), {}, 'the item is deleted again');
    } finally {
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  },
);
