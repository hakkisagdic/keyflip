// fleet push: processInbox() is the single inbox gate shared by the CLI (`fleet push`) and the MCP
// `keyflip_fleet_push` tool. These tests exercise the MCP surface end-to-end on two real on-disk
// machines, including the consent gate and the encrypted-at-rest guarantee.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { makeCtx, tmpdir, assertPrivateMode } from './helpers.js';
import * as _fleet from '../src/fleet.js';
import * as _mcp from '../src/mcp.js';
import * as _profiles from '../src/profiles.js';
import * as _swarm from '../src/swarm.js';

const PASS = 'fleet-test-passphrase';

// Real clock: inbox freshness is measured against ctx.now(), and makeCtx's fixed clock would make
// every freshly queued command look stale.
function ctxFor() {
  return makeCtx({
    now: function () {
      return new Date().toISOString();
    },
  });
}
function writeProfile(ctx, name, email) {
  _profiles.write(ctx.configDir, { name: name, email: email, schemaVersion: 1 });
}
function pushTool() {
  const t = _mcp.TOOLS.find(function (x) {
    return x.name === 'keyflip_fleet_push';
  });
  assert.ok(t, 'keyflip_fleet_push must be registered');
  return t;
}
function passFile(ctx) {
  const p = path.join(ctx.home, 'fleet-pass.txt');
  fs.writeFileSync(p, PASS);
  return p;
}

test('fleet push tool publishes an encrypted status and is confirm-gated', async function () {
  const ctx = ctxFor();
  const shared = tmpdir();
  _fleet.setConfig(ctx, { dir: shared, name: 'machine-a' });
  writeProfile(ctx, 'work', 'work@example.test');
  const pf = passFile(ctx);

  await assert.rejects(function () {
    return pushTool().run(ctx, { passphrase_file: pf });
  }, /confirmation required/);

  const out = await pushTool().run(ctx, { passphrase_file: pf, confirm: true });
  assert.equal(out.published.machine, 'machine-a');
  assert.equal(out.published.accounts, 1);
  assert.equal(out.published.withSecrets, false);
  assert.equal(out.applied.length, 0);
  assert.equal(out.conflicts.length, 0);

  const files = fs.readdirSync(shared).filter(function (n) {
    return n.slice(-'.status.enc'.length) === '.status.enc';
  });
  assert.equal(files.length, 1, 'one status file per machine');
  const statusPath = path.join(shared, files[0]);
  assertPrivateMode(statusPath);
  const raw = fs.readFileSync(statusPath, 'utf8');
  assert.ok(!raw.includes('work@example.test'), 'the account e-mail must not appear in plaintext');
  assert.ok(!raw.includes('"accounts"'), 'the status JSON must not appear in plaintext');
});

test('queued switch is skipped without apply and applied with apply', async function () {
  const a = ctxFor();
  const b = ctxFor();
  const shared = tmpdir();
  _fleet.setConfig(a, { dir: shared, name: 'machine-a' });
  _fleet.setConfig(b, { dir: shared, name: 'machine-b' });
  writeProfile(a, 'work', 'work@example.test');
  writeProfile(b, 'personal', 'personal@example.test');

  const busA = _fleet.bus(a, { passphrase: PASS });
  const busB = _fleet.bus(b, { passphrase: PASS });
  _fleet.publish(a, busA, {});
  _fleet.publish(b, busB, {});
  // B is pinned on A (the invite/join or `fleet trust` step). Without this, origin auth rejects it.
  _fleet.trustKey(a, _fleet.identity(b).machineId, _fleet.publicKey(b));

  const target = _fleet.identity(a).machineId;
  const pf = passFile(a);

  _fleet.queue(b, busB, target, { type: 'switch', payload: { account: 'work' } });
  const skipped = await pushTool().run(a, { passphrase_file: pf, confirm: true });
  assert.equal(skipped.applied.length, 1);
  assert.equal(skipped.applied[0].applied, 'switch');
  assert.match(skipped.applied[0].detail, /needs consent/);
  assert.equal(_fleet.readInbox(a, busA).length, 0, 'a consumed inbox is cleared even when skipped');

  _fleet.queue(b, busB, target, { type: 'switch', payload: { account: 'work' } });
  const applied = await pushTool().run(a, { passphrase_file: pf, confirm: true, apply: true });
  assert.equal(applied.applied.length, 1);
  assert.equal(applied.applied[0].ok, true);
  assert.match(applied.applied[0].detail, /switched to work/);

  const replay = await pushTool().run(a, { passphrase_file: pf, confirm: true, apply: true });
  assert.equal(replay.applied.length, 0, 'nothing is replayed after the inbox is consumed');
});

test('a command from an unpinned machine is rejected', async function () {
  const a = ctxFor();
  const c = ctxFor();
  const shared = tmpdir();
  _fleet.setConfig(a, { dir: shared, name: 'machine-a' });
  _fleet.setConfig(c, { dir: shared, name: 'machine-c' });
  writeProfile(a, 'work', 'work@example.test');
  writeProfile(c, 'ci', 'ci@example.test');

  const busA = _fleet.bus(a, { passphrase: PASS });
  const busC = _fleet.bus(c, { passphrase: PASS });
  _fleet.publish(a, busA, {});
  _fleet.publish(c, busC, {}); // publishing does NOT pin
  _fleet.queue(c, busC, _fleet.identity(a).machineId, { type: 'switch', payload: { account: 'work' } });

  const out = await pushTool().run(a, { passphrase_file: passFile(a), confirm: true, apply: true });
  assert.equal(out.applied.length, 1);
  assert.equal(out.applied[0].ok, false);
  assert.match(out.applied[0].detail, /no pinned key for sender/);
  assert.equal(out.pending.length, 1, 'the stranger is reported as pending, never auto-pinned');
});

// FAB-4800: an inbox that cannot be read is not an empty one, and a write that fails takes nothing with it.

// machine-a has the account "work" and trusts machine-b, which sends it commands.
function pair() {
  const a = ctxFor();
  const b = ctxFor();
  const shared = tmpdir();
  _fleet.setConfig(a, { dir: shared, name: 'machine-a' });
  _fleet.setConfig(b, { dir: shared, name: 'machine-b' });
  writeProfile(a, 'work', 'work@example.test');
  const busA = _fleet.bus(a, { passphrase: PASS });
  const busB = _fleet.bus(b, { passphrase: PASS });
  _fleet.publish(a, busA, {});
  _fleet.publish(b, busB, {});
  _fleet.trustKey(a, busB.machineId, _fleet.publicKey(b));
  return {
    a: a,
    b: b,
    busA: busA,
    busB: busB,
    box: path.join(shared, _fleet.inboxName(busA.machineId)),
    send: (type, payload) => _fleet.queue(b, busB, busA.machineId, { type: type, payload: payload }),
    left: () => _fleet.readInbox(a, busA).map((c) => c.type),
  };
}
// Every write of an inbox stops half way, as on a full disk, while `fn` runs.
async function diskFull(fn) {
  const write = fs.writeFileSync;
  fs.writeFileSync = function (file, data, opts) {
    if (!/\.inbox\.enc/.test(String(file))) return write.apply(fs, arguments);
    write.call(fs, file, String(data).slice(0, 40), opts);
    throw Object.assign(new Error('made up: no space left'), { code: 'ENOSPC' });
  };
  try {
    return await fn();
  } finally {
    fs.writeFileSync = write;
  }
}

test('a write of the inbox that stops half way leaves the commands that were in it', async function () {
  const p = pair();
  p.send('note', { text: 'first' });
  await diskFull(function () {
    assert.throws(() => p.send('switch', { account: 'work' }), /no space left/);
  });
  assert.deepEqual(p.left(), ['note']);
});

test('an inbox that is cut off is an error for the sender and for the receiver, and stays as it is', async function () {
  const p = pair();
  p.send('note', { text: 'first' });
  const whole = fs.readFileSync(p.box, 'utf8');
  const cut = whole.slice(0, 60);
  fs.writeFileSync(p.box, cut);
  assert.throws(() => p.send('switch', { account: 'work' }), /could not be read/);
  // To every machine: none gets the command, so that a second try does not run it twice on one of them.
  assert.throws(() => _swarm.queueExec(p.b, p.busB, { command: 'true' }), /could not be read/);
  assert.deepEqual(_fleet.readInbox(p.b, p.busB), []);
  const args = { passphrase_file: passFile(p.a), confirm: true, apply: true };
  const out = await pushTool().run(p.a, args);
  assert.deepEqual(out.applied, []);
  assert.match(out.inboxError, /could not be read/);
  assert.equal(fs.readFileSync(p.box, 'utf8'), cut, 'nobody wrote over it');
  fs.writeFileSync(p.box, whole);
  const later = await pushTool().run(p.a, args);
  assert.equal(later.applied[0].detail, 'first');
  assert.equal(later.inboxError, undefined);
  assert.deepEqual(p.left(), []);
});

test('an inbox that cannot be read right after the answer: a yes is not lost, a no holds', async function () {
  for (const yes of [true, false]) {
    const p = pair();
    p.send('switch', { account: 'work' });
    const read = fs.readFileSync;
    let cut = false;
    fs.readFileSync = function (file) {
      const got = read.apply(fs, arguments);
      if (!cut || String(file) !== p.box) return got;
      cut = false; // only once: the machine that writes it is done by the next look
      return got.slice(0, 60);
    };
    let out;
    try {
      out = await _fleet.processInbox(p.a, p.busA, {
        consent: async function () {
          cut = true;
          return { allowSwitch: yes, allowSave: yes };
        },
      });
    } finally {
      fs.readFileSync = read;
    }
    assert.equal(out.results.length, 1);
    assert.equal(out.results[0].ok, false);
    if (yes) {
      assert.match(out.results[0].detail, /could not be read after the answer/);
      assert.match(out.inboxError, /could not be read/);
      assert.deepEqual(p.left(), ['switch']);
      const next = await _fleet.processInbox(p.a, p.busA, { allowSwitch: true });
      assert.match(next.results[0].detail, /switched to work/);
    } else {
      assert.match(out.results[0].detail, /needs consent/);
      assert.equal(out.inboxError, null);
    }
    assert.deepEqual(p.left(), []);
  }
});

test('a command left in the inbox is told, also when the inbox can be read again at the end', async function () {
  const p = pair();
  p.send('switch', { account: 'work' });
  p.send('note', { text: 'made up' });
  const read = fs.readFileSync;
  let cut = false;
  fs.readFileSync = function (file) {
    const got = read.apply(fs, arguments);
    if (!cut || String(file) !== p.box) return got;
    cut = false;
    return got.slice(0, 60);
  };
  let out;
  try {
    out = await _fleet.processInbox(p.a, p.busA, {
      consent: async function () {
        cut = true;
        return { allowSwitch: true };
      },
    });
  } finally {
    fs.readFileSync = read;
  }
  assert.deepEqual(p.left(), ['switch']);
  assert.match(out.results[0].detail, /could not be read after the answer/);
  assert.match(out.inboxError, /could not be read/);
});

test('an inbox that cannot be deleted is told: a command the person refused is still in it', async function () {
  const p = pair();
  p.send('switch', { account: 'work' });
  const rm = fs.rmSync;
  fs.rmSync = function (file) {
    if (String(file) !== p.box) return rm.apply(fs, arguments);
    throw Object.assign(new Error('made up: not permitted'), { code: 'EPERM' });
  };
  let out;
  try {
    out = await _fleet.processInbox(p.a, p.busA, { consent: async () => ({ allowSwitch: false }) });
  } finally {
    fs.rmSync = rm;
  }
  assert.match(out.results[0].detail, /needs consent/);
  assert.match(out.inboxError, /could not be written \(EPERM\)/);
  assert.deepEqual(p.left(), ['switch']);
});

test('an inbox that cannot be written does not hide what was carried out', async function () {
  const p = pair();
  p.send('switch', { account: 'work' });
  p.send('exec', { command: 'true', args: [] });
  const args = { passphrase_file: passFile(p.a), confirm: true, apply: true };
  const out = await diskFull(() => pushTool().run(p.a, args));
  assert.deepEqual(
    out.applied.map((r) => [r.applied, r.ok]),
    [
      ['switch', true],
      ['exec', false],
    ],
  );
  assert.match(out.inboxError, /could not be written \(ENOSPC\)/);
  assert.deepEqual(p.left(), ['switch', 'exec']);
  const next = await pushTool().run(p.a, args);
  assert.match(next.applied[0].detail, /already applied/);
  assert.deepEqual(p.left(), ['exec']);
});
