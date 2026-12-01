// Supervision of the desktop agent: `keyflip agent status` says which step a flow is on, what it is waiting
// for and the last error, and a dry-run rehearsal changes nothing under HOME. Temp HOME only.
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import * as journal from '../src/kfagent/journal.js';
import * as rehearse from '../src/kfagent/rehearse.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

test('status of an open flow waiting at the turn edge names the wait reason', function () {
  const ctx = makeCtx();
  const rec = journal.open(ctx, { target: 'beta', nowMs: 1000 });
  journal.advance(ctx, rec.id, 'turn_edge', {
    status: 'waiting',
    nextStep: 'turn_edge',
    nowMs: 2000,
    reason: 'waiting at turn edge (2 busy session(s))',
  });
  const st = rehearse.status(ctx, { now: () => 5000 });
  assert.strictEqual(st.step, 'turn_edge');
  assert.strictEqual(st.stepStatus, 'waiting');
  assert.strictEqual(st.waitReason, 'waiting at turn edge (2 busy session(s))');
  assert.strictEqual(st.lastError, null);
});

test('status of a flow whose quit failed carries the last error, and no stale wait reason', function () {
  const ctx = makeCtx();
  const rec = journal.open(ctx, { target: 'beta', nowMs: 1000 });
  journal.advance(ctx, rec.id, 'turn_edge', {
    status: 'waiting',
    nextStep: 'turn_edge',
    reason: 'waiting at turn edge',
  });
  journal.advance(ctx, rec.id, 'turn_edge', { status: 'done', nextStep: 'quit' });
  journal.advance(ctx, rec.id, 'quit', {
    status: 'failed',
    nextStep: 'quit',
    reason: 'Claude Desktop did not quit: needs Accessibility',
  });
  const st = rehearse.status(ctx, { now: () => 5000 });
  assert.strictEqual(st.waitReason, null);
  assert.strictEqual(st.lastError.step, 'quit');
  assert.match(st.lastError.reason, /needs Accessibility/);
});

test('an idle agent still reports how the last flow ended when it did not end well', function () {
  const ctx = makeCtx();
  const ok = journal.open(ctx, { target: 'alpha', nowMs: 1000 });
  journal.close(ctx, ok.id, 'completed', { nowMs: 1500 });
  assert.strictEqual(rehearse.status(ctx).lastError, null);
  const bad = journal.open(ctx, { target: 'beta', nowMs: 2000 });
  journal.close(ctx, bad.id, 'apply-failed', { nowMs: 2500, reason: 'no saved desktop login for beta' });
  const st = rehearse.status(ctx);
  assert.strictEqual(st.open, false);
  assert.strictEqual(st.lastError.result, 'apply-failed');
  assert.strictEqual(st.lastError.target, 'beta');
});

function treeHash(root) {
  const h = crypto.createHash('sha256');
  (function walk(d) {
    fs.readdirSync(d, { withFileTypes: true })
      .sort((a, b) => (a.name < b.name ? -1 : 1))
      .forEach(function (e) {
        const p = path.join(d, e.name);
        h.update(path.relative(root, p) + '\0');
        if (e.isDirectory()) walk(p);
        else if (e.isFile()) h.update(fs.readFileSync(p));
      });
  })(root);
  return h.digest('hex');
}

test('`agent status` prints step, wait reason, last error and the pending request; a dry-run rehearsal leaves HOME byte-identical', function () {
  const home = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'keyflip-agentstatus-'));
  try {
    const cfg = path.join(home, '.config', 'keyflip');
    fs.mkdirSync(cfg, { recursive: true });
    const ctx = { configDir: cfg, home: home };
    const rec = journal.open(ctx, { target: 'beta', nowMs: Date.now() - 4000 });
    journal.advance(ctx, rec.id, 'turn_edge', {
      status: 'waiting',
      nextStep: 'turn_edge',
      reason: 'waiting at turn edge (1 busy session(s))',
    });
    fs.writeFileSync(
      path.join(cfg, '.desktop-restart.json'),
      JSON.stringify({
        actions: [{ kind: 'account', target: 'beta', reason: 'manual', source: 'desktop-manual' }],
        since: 1,
        notified: false,
      }),
    );
    const env = Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: cfg,
      KEYFLIP_TEST_OFFLINE: '1',
      KEYFLIP_TEST_CLAUDE: 'stopped',
    });
    const st = spawnSync(process.execPath, [BIN, 'agent', 'status'], { encoding: 'utf8', env: env, timeout: 90000 });
    assert.strictEqual(st.status, 0, st.stderr);
    assert.match(st.stdout, /step turn_edge \(waiting\)/);
    assert.match(st.stdout, /waiting: waiting at turn edge \(1 busy session\(s\)\)/);
    assert.match(st.stdout, /pending: account beta \(desktop-manual\)/);
    const js = spawnSync(process.execPath, [BIN, 'agent', 'status', '--json'], {
      encoding: 'utf8',
      env: env,
      timeout: 90000,
    });
    const parsed = JSON.parse(js.stdout);
    assert.strictEqual(parsed.waitReason, 'waiting at turn edge (1 busy session(s))');
    assert.strictEqual(parsed.pending[0].target, 'beta');

    const before = treeHash(home);
    const dry = spawnSync(process.execPath, [BIN, 'agent', 'rehearse', '--to', 'beta', '--dry-run'], {
      encoding: 'utf8',
      env: env,
      timeout: 90000,
    });
    assert.strictEqual(dry.status, 0, dry.stderr);
    assert.strictEqual(treeHash(home), before, 'dry-run wrote something under HOME');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
