// `keyflip kiro apikey exec <name> -- <command>` (src/kiroexec.js, FAB-3885): the key reaches the child's KIRO_API_KEY
// and nothing else. The Keychain is a fake helper in memory; the children are real but only node and the shell.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import * as ak from '../src/kiroapikey.js';
import { execWithKey, runExec } from '../src/kiroexec.js';
import { randomToken } from './fake-secret.js';
import { makeCtx, slow } from './helpers.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const HELPER = '/fake/kfkc';
const POSIX = process.platform !== 'win32';

function setup(extra) {
  const ctx = makeCtx({ platform: 'darwin' });
  const key = randomToken('ksk_', 40);
  const items = { [ak.OWNED_PREFIX + 'work']: key };
  const calls = [];
  const run = function (cmd, args, input, opts) {
    calls.push({ cmd: cmd, args: args, opts: opts });
    assert.strictEqual(cmd, HELPER, 'never `security`: it could open a window');
    if (extra && extra.late && extra.late()) return { code: 1, stdout: '', stderr: '', timedOut: true };
    const v = items[args[1]];
    return { code: v === undefined ? 4 : 0, stdout: v || '', stderr: '' };
  };
  fs.mkdirSync(ak.metaDir(ctx), { recursive: true });
  const record = (account, service, owned) =>
    fs.writeFileSync(ak.metaFile(ctx, account), JSON.stringify({ account, service, owned }));
  record('work', ak.OWNED_PREFIX + 'work', true);
  record('foreign', 'item-of-another-program', false);
  record('gone', ak.OWNED_PREFIX + 'gone', true);
  // a record somebody changed by hand: owned is written, the item is another one
  record('forged', 'kirocli:odic:token', true);
  const said = [];
  const deps = { run: run, helper: HELPER, say: (s) => said.push(s) };
  return { ctx, key, calls, deps, said };
}
const node = (code, ...args) => [process.execPath, '-e', code, ...args];
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

test('exec: the child gets exactly the key in KIRO_API_KEY, not the one of the caller, and its exit code comes back', async function () {
  const t = setup();
  const out = path.join(t.ctx.home, 'out');
  const code =
    "const c=require('crypto');require('fs').writeFileSync(process.argv[1],JSON.stringify({k:c.createHash('sha256').update(process.env.KIRO_API_KEY).digest('hex'),v:process.env.OTHER,a:process.argv.slice(2),n:Object.keys(process.env).filter((x)=>/^kiro_api_key$/i.test(x)).length}));process.exit(7)";
  const argv = node(code, out, '--json', '--', 'x');
  let spawned = null;
  const rc = await execWithKey(
    t.ctx,
    'work',
    argv,
    Object.assign(
      {
        env: { PATH: process.env.PATH, HOME: t.ctx.home, KIRO_API_KEY: 'FAKE-other-account', OTHER: 'kept' },
        spawn: function (cmd, args, o) {
          spawned = { cmd, args, o };
          return spawn(cmd, args, o);
        },
      },
      t.deps,
    ),
  );
  assert.strictEqual(rc, 7);
  const got = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.deepStrictEqual(got, { k: sha(t.key), v: 'kept', a: ['--json', '--', 'x'], n: 1 });
  assert.strictEqual(spawned.o.stdio, 'inherit');
  assert.ok(!spawned.o.shell);
  assert.ok(!JSON.stringify([spawned.cmd, spawned.args]).includes(t.key), 'never an argument');
  // one timed read, and nothing about the key in any file keyflip wrote
  assert.deepStrictEqual(
    t.calls.map((c) => c.args),
    [['get', ak.OWNED_PREFIX + 'work']],
  );
  assert.ok(t.calls[0].opts.timeoutMs > 0 && t.calls[0].opts.killGroup);
  for (const f of fs.readdirSync(t.ctx.configDir, { recursive: true })) {
    const p = path.join(t.ctx.configDir, String(f));
    if (!fs.statSync(p).isFile()) continue;
    const text = fs.readFileSync(p, 'utf8');
    assert.ok(!text.includes(t.key) && !text.includes(sha(t.key).slice(0, 12)), String(f));
  }
});

test('exec: a foreign, forged, missing or unknown key is refused before anything starts', async function () {
  const t = setup();
  const d = Object.assign({ spawn: () => assert.fail('nothing may start') }, t.deps);
  const says = async (name, re) =>
    assert.rejects(
      () => execWithKey(t.ctx, name, ['true'], d),
      (e) => re.test(e.message) && !e.message.includes(t.key),
    );
  await says('foreign', /item of another program.*apikey add foreign --key-file -/);
  await says('forged', /item of another program/);
  await says('nobody', /no such Kiro API key account/);
  await says('../work', /invalid account name/);
  assert.deepStrictEqual(t.calls, [], 'no Keychain call for any of them');
  await says('gone', /not in the Keychain/);
  await assert.rejects(() => execWithKey(t.ctx, 'work', [], d), /usage/);
  // without the helper the key is not read another way
  const noHelper = Object.assign({}, d, { helper: null });
  noHelper.run = (cmd) => (assert.notStrictEqual(path.basename(cmd), 'security'), { code: 1, stdout: '', stderr: '' });
  const before = process.env.KEYFLIP_HELPER_DIR;
  process.env.KEYFLIP_HELPER_DIR = path.join(t.ctx.home, 'h');
  try {
    await assert.rejects(() => execWithKey(t.ctx, 'work', ['true'], noHelper), /helper \(kfkc\) could not be built/);
  } finally {
    if (before === undefined) delete process.env.KEYFLIP_HELPER_DIR;
    else process.env.KEYFLIP_HELPER_DIR = before;
  }
});

test('exec: reads of the key stand in line, and after one without an answer no other starts for five minutes', async function () {
  let late = true;
  const t = setup({ late: () => late });
  await assert.rejects(() => ak.readOwnedKey(t.ctx, 'work', t.deps), /no answer within 10 seconds/);
  late = false;
  await assert.rejects(() => ak.readOwnedKey(t.ctx, 'work', t.deps), /not read again for five minutes/);
  assert.strictEqual(t.calls.length, 1, 'the second read never started');
  const later = Object.assign({ nowMs: Date.now() + 5 * 60 * 1000 + 5000 }, t.deps);
  assert.strictEqual(await ak.readOwnedKey(t.ctx, 'work', later), t.key);
  // an answer lifts the stop, and many at once all get their turn
  const all = await Promise.all([1, 2, 3, 4].map(() => ak.readOwnedKey(t.ctx, 'work', t.deps)));
  assert.deepStrictEqual(all, [t.key, t.key, t.key, t.key]);
});

test(
  'exec: a command that is not there is 127, one ended by a signal 128 + its number',
  { skip: !POSIX },
  async function () {
    const t = setup();
    assert.strictEqual(await execWithKey(t.ctx, 'work', [path.join(t.ctx.home, 'no-such')], t.deps), 127);
    assert.match(t.said.join(), /could not start .*ENOENT/);
    assert.ok(!t.said.join().includes(t.key));
    assert.strictEqual(
      await execWithKey(t.ctx, 'work', ['/bin/sh', '-c', 'kill -KILL $$'], t.deps),
      128 + os.constants.signals.SIGKILL,
    );
  },
);

test('exec: TERM and INT reach the command, and its own exit code comes back', { skip: !POSIX }, async function () {
  const t = setup();
  // keyflip's side in a process of its own, so that a real signal can be sent to it
  const main = [
    "import { execWithKey } from './src/kiroexec.js';",
    'const [ctx, code] = process.argv.slice(1);',
    "const run = () => ({ code: 0, stdout: 'FAKE-key', stderr: '' });",
    "process.exitCode = await execWithKey(JSON.parse(ctx), 'work', [process.execPath, '-e', code], { run, helper: '/fake/kfkc' });",
  ].join('\n');
  // it ends by itself after a while: a signal that is not passed on fails this test instead of hanging it
  const child =
    "process.on('SIGTERM',()=>process.exit(41));process.on('SIGINT',()=>process.exit(42));setTimeout(()=>process.exit(43),8000);console.log('ready')";
  for (const [sig, want] of [
    ['SIGTERM', 41],
    ['SIGINT', 42],
  ]) {
    const ctx = JSON.stringify({ configDir: t.ctx.configDir, home: t.ctx.home, platform: 'darwin' });
    const p = spawn(process.execPath, ['--input-type=module', '-e', main, ctx, child], {
      cwd: ROOT,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const limit = setTimeout(() => p.kill('SIGKILL'), 20000 * slow());
    p.stdout.on('data', (d) => /ready/.test(String(d)) && p.kill(sig));
    const code = await new Promise((done) => p.on('close', done));
    clearTimeout(limit);
    assert.strictEqual(code, want, sig);
  }
});

test('exec: the command line needs one name and `--`; what follows belongs to the command', async function () {
  const t = setup();
  const before = process.exitCode;
  const io = { fail: (m) => (io.err = m), deps: Object.assign({}, t.deps) };
  for (const args of [[], ['work'], ['work', 'true'], ['work', '--'], ['--', 'true'], ['a', 'b', '--', 'true']]) {
    io.err = null;
    await runExec(t.ctx, args, io);
    assert.match(io.err || '', /usage: keyflip kiro apikey exec/, args.join(' '));
  }
  assert.deepStrictEqual(t.calls, []);
  io.err = null;
  await runExec(t.ctx, ['work', '--', ...node('process.exit(3)')], io);
  assert.deepStrictEqual([io.err, process.exitCode], [null, 3]);
  process.exitCode = before;
});
