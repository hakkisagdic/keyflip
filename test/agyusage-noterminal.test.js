// FAB-2698: an agy reading must never give agy a controlling terminal (its failed silent login would otherwise
// open a browser OAuth on the owner's screen). Only a fake `agy` on PATH runs here, never the real binary.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import * as agyusage from '../src/agyusage.js';
import * as provusage from '../src/provusage.js';
import { fileBackendWithoutKeychain, homeEnv, makeCtx, psSkipReason, slow } from './helpers.js';

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'keyflip.js');

const USAGE = {
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            {
              id: 'g-5h',
              name: 'Five Hour Limit Remaining',
              window: '5h',
              remaining_fraction: 0.5,
              reset_time: '2026-01-01T04:00:00Z',
            },
          ],
        },
      ],
    },
  },
};

function fakeAgy(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-fakeagy-'));
  fs.writeFileSync(path.join(dir, 'agy'), '#!/bin/sh\n' + body + '\n', { mode: 0o755 });
  return dir;
}

// Offline test mode starts no agy at all (FAB-4915); here the fake one is first on PATH, so the mode is off meanwhile.
async function withPath(dir, fn) {
  const saved = process.env.PATH;
  const offline = process.env.KEYFLIP_TEST_OFFLINE;
  process.env.PATH = dir + path.delimiter + saved;
  delete process.env.KEYFLIP_TEST_OFFLINE;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved;
    if (offline !== undefined) process.env.KEYFLIP_TEST_OFFLINE = offline;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch (e) {
    return e.code === 'EPERM';
  }
  // A container whose first process reaps nothing keeps a killed process as a zombie: it is gone, only its row is left.
  // A row that cannot be read any more was removed after the signal above: gone too. macOS has no such rows at all.
  try {
    return !/^\d+ \(.*\) Z /s.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'));
  } catch {
    return !fs.existsSync('/proc/self/stat');
  }
}

async function waitForFile(filePath, maxMs) {
  const deadline = Date.now() + maxMs;
  while (!fs.existsSync(filePath)) {
    if (Date.now() >= deadline) assert.fail('pids.txt was never written');
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const OPTS = { writeMeta: false, includeCredits: false };

test('agy reading: normal path still parses the usage JSON', async function () {
  const dir = fakeAgy("cat <<'EOF2'\n" + JSON.stringify(USAGE) + '\nEOF2');
  const res = await withPath(dir, () => agyusage.readUsage(null, OPTS));
  assert.strictEqual(res.status, 'ok');
  assert.strictEqual(res.groups.gemini.windows['5h'].left, 50);
});

// An agy whose silent login fails: 1.5.26 and later start `open <sign-in page>` without a terminal too. noneOpened()
// checks that it ran, that no page was opened and that the folder with the refusing `open` is gone.
function openingAgy() {
  const seen = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-opened-')), 'opened.txt');
  const where = seen + '.dir';
  const dir = fakeAgy(
    'for o in open xdg-open; do "$o" https://example.invalid/sign-in; done\n' +
      'dirname "$(command -v open)" > "' +
      where +
      '"\necho "Authentication required" >&2\nexit 1',
  );
  for (const name of ['open', 'xdg-open'])
    fs.writeFileSync(path.join(dir, name), '#!/bin/sh\necho "$1" >> "' + seen + '"\n', { mode: 0o755 });
  const noneOpened = function () {
    assert.strictEqual(fs.existsSync(seen), false, 'no page was opened');
    assert.strictEqual(fs.existsSync(fs.readFileSync(where, 'utf8').trim()), false, 'the temp folder is gone');
  };
  return { dir, noneOpened };
}
// A machine whose only other AI tool is agy.
function agyCtx() {
  const ctx = makeCtx();
  const dir = path.join(ctx.configDir, 'surfaces', 'antigravity');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'active.json'), '{"activeSlug":"a"}');
  return ctx;
}

test('FAB-3513: agy reading: a failed silent login opens no sign-in page', async function () {
  const agy = openingAgy();
  const res = await withPath(agy.dir, () => agyusage.readUsage(null, OPTS));
  assert.deepStrictEqual([res.status, res.refused], ['unknown', true]);
  agy.noneOpened();
});

test('FAB-3513: nor does the reading of all providers, the one behind the live quota and the MCP tool', async function () {
  const agy = openingAgy();
  const res = await withPath(agy.dir, () => provusage.readOne(agyCtx(), 'antigravity', {}));
  assert.deepStrictEqual([res.present, res.status], [true, 'unknown']);
  agy.noneOpened();
});

test('FAB-3513: nor does `keyflip usage --providers`', async function () {
  const agy = openingAgy();
  const ctx = agyCtx();
  fileBackendWithoutKeychain(ctx.home);
  const env = Object.assign(homeEnv(ctx.home), {
    PATH: agy.dir + path.delimiter + process.env.PATH,
    KEYFLIP_VCS: 'off',
    KEYFLIP_TEST_OFFLINE: 'no-network', // any value but 1 lets the fake agy start; nothing else goes out with it
    NODE_TEST_CONTEXT: 'child-v8', // and src/spawnguard.js stays armed
  });
  for (const k of ['OPENROUTER_API_KEY', 'CURSOR_API_KEY', 'GITHUB_COPILOT_TOKEN', 'CODEX_HOME']) delete env[k];
  const r = spawnSync(process.execPath, [BIN, 'usage', '--providers', '--json'], { encoding: 'utf8', env: env });
  assert.strictEqual(r.status, 0, r.stderr);
  const row = JSON.parse(r.stdout).providerUsage.find((p) => p.id === 'antigravity');
  assert.strictEqual(row.status, 'unknown');
  agy.noneOpened();
});

test('FAB-3513: a runner that stands in for the start of agy gets what keeps agy from opening something', async function () {
  const got = [];
  const runner = async function (cmd, args, opts) {
    const first = opts.env.PATH.split(path.delimiter)[0];
    got.push({ cmd, detached: opts.detached, first, there: fs.existsSync(path.join(first, 'open')) });
    return { code: 0, stdout: JSON.stringify(USAGE), stderr: '' };
  };
  assert.strictEqual((await provusage.readOne(agyCtx(), 'antigravity', { runner: runner })).status, 'ok');
  assert.ok(got.length > 0);
  if (process.platform === 'win32') return; // no refusing `open` there
  got.forEach(function (g) {
    assert.deepStrictEqual([g.cmd, g.detached, g.there], ['agy', true, true]);
    assert.strictEqual(fs.existsSync(g.first), false, 'gone afterwards');
  });
});

test(
  'a reading of another command line tool opens no sign-in page either',
  { skip: process.platform === 'win32' && 'no refusing `open` there' },
  async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-fakegemini-'));
    const mark = path.join(dir, 'opened');
    const ran = path.join(dir, 'ran');
    fs.writeFileSync(path.join(dir, 'open'), '#!/bin/sh\necho "$1" > "' + mark + '"\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(dir, 'gemini'),
      '#!/bin/sh\nif read line; then rd=data; else rd=eof; fi\necho $rd > "' +
        ran +
        '"\nopen https://sign-in.example\nexit 1\n',
      { mode: 0o755 },
    );
    const ctx = agyCtx();
    fs.mkdirSync(path.join(ctx.home, '.gemini'), { recursive: true });
    const res = await withPath(dir, () => provusage.readOne(ctx, 'gemini', {}));
    assert.strictEqual(res.status, 'unknown');
    assert.strictEqual(fs.readFileSync(ran, 'utf8').trim(), 'eof', 'the tool was started, without an input');
    assert.strictEqual(fs.existsSync(mark), false);
  },
);

test(
  'a command line tool that is out of time is ended with what it started, while its `open` still refuses',
  { skip: process.platform === 'win32' && 'no process groups there' },
  async function () {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-slowgemini-'));
    const pids = path.join(dir, 'pids');
    fs.writeFileSync(path.join(dir, 'gemini'), '#!/bin/sh\nsleep 300 &\necho "$$ $!" > "' + pids + '"\nwait\n', {
      mode: 0o755,
    });
    const ctx = agyCtx();
    fs.mkdirSync(path.join(ctx.home, '.gemini'), { recursive: true });
    const res = await withPath(dir, () => provusage.readOne(ctx, 'gemini', {}));
    assert.strictEqual(res.status, 'unknown');
    const ids = fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number);
    assert.strictEqual(ids.length, 2);
    for (let i = 0; i < 100 && ids.some(alive); i++) await new Promise((done) => setTimeout(done, 50));
    assert.deepStrictEqual(ids.filter(alive), []);
  },
);

// The fake agy reads its own tty column with `ps`; where ps cannot run (kit gate sandbox) the column is empty and the
// check would assert on nothing, so the test is skipped there with the reason.
test(
  'agy reading: the child has no controlling terminal and a closed stdin',
  { skip: psSkipReason() },
  async function () {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-agyout-')), 'seen.txt');
    const dir = fakeAgy(
      [
        'tty=$(ps -o tty= -p $$ | tr -d " ")',
        'if (: </dev/tty) 2>/dev/null; then dev=opened; else dev=refused; fi',
        'if read line; then rd=data; else rd=eof; fi',
        'echo "$tty $dev $rd" > "$FAKE_AGY_OUT"',
        "cat <<'EOF2'",
        JSON.stringify(USAGE),
        'EOF2',
      ].join('\n'),
    );
    process.env.FAKE_AGY_OUT = out;
    try {
      const res = await withPath(dir, () => agyusage.readUsage(null, OPTS));
      assert.strictEqual(res.status, 'ok');
    } finally {
      delete process.env.FAKE_AGY_OUT;
    }
    const seen = fs.readFileSync(out, 'utf8').trim().split(' ');
    assert.ok(seen[0] === '??' || seen[0] === '?' || seen[0] === '', 'tty column is ' + seen[0]);
    assert.strictEqual(seen[1], 'refused');
    assert.strictEqual(seen[2], 'eof');
  },
);

test('agy reading: on timeout the whole process group is gone, the result is unknown', async function () {
  const pids = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-agypid-')), 'pids.txt');
  // TERM is ignored by the script and its grandchild, so only the escalation to KILL can end them
  const dir = fakeAgy(
    [
      "trap '' TERM",
      'sleep 300 &',
      'echo "$$ $!" > "$FAKE_AGY_PIDS.tmp" && mv "$FAKE_AGY_PIDS.tmp" "$FAKE_AGY_PIDS"',
      'wait',
    ].join('\n'),
  );
  process.env.FAKE_AGY_PIDS = pids;
  let res;
  try {
    res = await withPath(dir, () => agyusage.readUsage(null, Object.assign({ timeoutMs: 6000 * slow() }, OPTS)));
  } finally {
    delete process.env.FAKE_AGY_PIDS;
  }
  assert.strictEqual(res.status, 'unknown');
  assert.match(res.reason, /did not answer within/);
  await waitForFile(pids, 10_000 * slow());
  const ids = fs.readFileSync(pids, 'utf8').trim().split(' ').map(Number);
  assert.strictEqual(ids.length, 2);
  ids.forEach(function (pid) {
    assert.strictEqual(alive(pid), false, 'pid ' + pid + ' is still alive');
  });
});
