// FAB-2698: an agy reading must never give agy a controlling terminal (its failed silent login would otherwise
// open a browser OAuth on the owner's screen). Only a fake `agy` on PATH runs here, never the real binary.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as agyusage from '../src/agyusage.js';
import * as provusage from '../src/provusage.js';
import { makeCtx, psSkipReason, slow } from './helpers.js';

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
  try {
    return !/^\d+ \(.*\) Z /s.test(fs.readFileSync('/proc/' + pid + '/stat', 'utf8'));
  } catch {
    return true;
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

// `keyflip usage --providers`, `quota --live`, the TUI and keyflip_provider_usage read through provusage. They handed
// their own runner over, so agy ran in keyflip's session and none of what agyusage keeps from it held.
test('agy reading: provusage starts agy the way agyusage does', { skip: psSkipReason() }, async function () {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-agyprov-'));
  const dir = fakeAgy(
    [
      '[ "$(ps -o pgid= -p $$ | tr -d " ")" = "$$" ] && own=own-group || own=shared-group',
      'if read line; then rd=data; else rd=eof; fi',
      'open https://example.invalid/sign-in 2>/dev/null && page=opened || page=refused',
      'echo "$own $rd $page" >> "$FAKE_AGY_OUT"',
      "cat <<'EOF2'",
      JSON.stringify(USAGE),
      'EOF2',
    ].join('\n'),
  );
  // stands in for the system's `open`: no page can open from here
  fs.writeFileSync(path.join(dir, 'open'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  const ctx = makeCtx();
  fs.mkdirSync(path.join(ctx.home, '.gemini', 'antigravity-cli'), { recursive: true });
  const seen = async function (name, read) {
    const out = path.join(work, name);
    process.env.FAKE_AGY_OUT = out;
    try {
      const res = await withPath(dir, read);
      assert.strictEqual(res.status, 'ok', name);
    } finally {
      delete process.env.FAKE_AGY_OUT;
    }
    return Array.from(new Set(fs.readFileSync(out, 'utf8').trim().split('\n')));
  };
  const direct = await seen('agyusage', () => agyusage.readUsage(null, OPTS));
  assert.match(direct.join(), /^own-group eof \w+$/);
  assert.deepStrictEqual(await seen('readOne', () => provusage.readOne(ctx, 'antigravity', {})), direct);
  const all = async () => (await provusage.readAll(ctx, {})).filter((p) => p.id === 'antigravity')[0];
  assert.deepStrictEqual(await seen('readAll', all), direct);
});
