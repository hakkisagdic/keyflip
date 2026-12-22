// Tests for same-millisecond history bundle naming in src/leakscan.js.
// These OWN the git path, so KEYFLIP_VCS is cleared (the rest of the suite runs with it off).
delete process.env.KEYFLIP_VCS;

import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import cp from 'child_process';
import * as leakscan from '../src/leakscan.js';
import { run as execRun } from '../src/exec.js';
import { makeCtx } from './helpers.js';

const HAS_GIT = (function () {
  try {
    cp.execFileSync('git', ['--version']);
    return true;
  } catch {
    return false;
  }
})();

function git(cfg, args) {
  return cp.execFileSync('git', ['-C', cfg].concat(args), { encoding: 'utf8' });
}

function commitAll(cfg, msg) {
  git(cfg, ['-c', 'user.email=t@keyflip.test', '-c', 'user.name=t', 'add', '-A', '-f']);
  git(cfg, ['-c', 'user.email=t@keyflip.test', '-c', 'user.name=t', 'commit', '-q', '-m', msg]);
}

function mkrepo() {
  const ctx = makeCtx();
  git(ctx.configDir, ['init', '-q']);
  return ctx;
}

function write(ctx, rel, content) {
  const p = path.join(ctx.configDir, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, content);
  return p;
}

test('applyScrub with a frozen clock keeps two distinct history bundles intact', function (t) {
  if (!HAS_GIT) return t.skip('git not installed');
  const ctx = mkrepo();
  write(ctx, 'notes.md', 'key: FAKE-LEAKSCAN-0001\n');
  commitAll(ctx.configDir, 'first commit');

  const leaks = [{ file: 'notes.md', trackedNow: false, confidence: 'high', kinds: ['anthropic-api-key'] }];
  const fixedNow = function () {
    return '2026-01-01T00:00:00.000Z';
  };
  const runner = function (cmd, args, input, opts) {
    if (cmd === 'git' && args.indexOf('filter-repo') !== -1) {
      return { code: 0, stdout: 'ok', stderr: '' };
    }
    return execRun(cmd, args, input, opts);
  };

  const r1 = leakscan.applyScrub(ctx, leaks, { run: runner, now: fixedNow });
  assert.strictEqual(r1.ok, true, r1.reason);
  assert.ok(r1.bundle && fs.existsSync(r1.bundle), 'first bundle created');
  if (process.platform !== 'win32') assert.strictEqual(fs.statSync(r1.bundle).mode & 0o777, 0o600, 'first bundle 0600');
  const bytes1 = fs.readFileSync(r1.bundle);

  // Advance repo history so the second bundle has distinct content.
  write(ctx, 'second.txt', 'state-after-second-commit\n');
  commitAll(ctx.configDir, 'second commit');

  const r2 = leakscan.applyScrub(ctx, leaks, { run: runner, now: fixedNow });
  assert.strictEqual(r2.ok, true, r2.reason);
  assert.ok(r2.bundle && fs.existsSync(r2.bundle), 'second bundle created');
  assert.notStrictEqual(r2.bundle, r1.bundle, 'same-ms scrub must not overwrite the first bundle');
  if (process.platform !== 'win32')
    assert.strictEqual(fs.statSync(r2.bundle).mode & 0o777, 0o600, 'second bundle 0600');

  assert.strictEqual(path.basename(r1.bundle), 'keyflip-history-backup-2026-01-01T00-00-00-000Z.bundle');
  assert.strictEqual(path.basename(r2.bundle), 'keyflip-history-backup-2026-01-01T00-00-00-000Z.1.bundle');
  assert.ok(fs.readFileSync(r1.bundle).equals(bytes1), 'first bundle bytes stay intact');
  assert.strictEqual(fs.readFileSync(r2.bundle).equals(bytes1), false, 'second bundle reflects updated repo state');

  const leftovers = fs.readdirSync(path.dirname(ctx.configDir)).filter(function (f) {
    return f.endsWith('.tmp');
  });
  assert.deepStrictEqual(leftovers, [], 'no temp bundle file left behind');
});
