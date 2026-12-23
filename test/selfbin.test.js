// selfbin.nodePath: a persistent job runs a STABLE node link, never a versioned directory a version
// manager may delete. Fake fs only: nothing here depends on which node this machine has.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import * as selfbin from '../src/selfbin.js';

const HOME = '/home/tester';
const FNM = HOME + '/.local/share/fnm';
const VERSIONED = FNM + '/node-versions/v24.1.0/installation/bin/node';
const ALIAS = FNM + '/aliases/default/bin/node';
const BREW = '/opt/homebrew/bin/node';
const USRLOCAL = '/usr/local/bin/node';

// Executable files that exist; every other path is missing. realpathSync maps through `links`.
function fakeFs(present, links) {
  const set = new Set(present);
  return {
    constants: fs.constants,
    accessSync: function (p) {
      if (!set.has(p)) throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
    },
    realpathSync: function (p) {
      if (links && links[p]) return links[p];
      if (!set.has(p)) throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
      return p;
    },
    openSync: function (p) {
      throw Object.assign(new Error('ENOENT: ' + p), { code: 'ENOENT' });
    },
  };
}
function np(present, extra) {
  return selfbin.nodePath(
    Object.assign({ fs: fakeFs(present), home: HOME, env: {}, platform: 'darwin', execPath: VERSIONED }, extra || {}),
  );
}

test('K5: the versioned fnm node is gone -> Homebrew node, unresolved', function () {
  assert.strictEqual(np([BREW, USRLOCAL, ALIAS]), BREW);
});

test('K5: the next existing stable link is used in order: /usr/local, then the fnm default alias', function () {
  assert.strictEqual(np([USRLOCAL, ALIAS]), USRLOCAL);
  assert.strictEqual(np([ALIAS]), ALIAS, 'the alias path itself, not where it points today');
  const custom = '/srv/fnm';
  assert.strictEqual(
    np([custom + '/aliases/default/bin/node', ALIAS], { env: { FNM_DIR: custom } }),
    custom + '/aliases/default/bin/node',
  );
});

test('K5: no stable link -> this process node, resolved', function () {
  const resolved = '/srv/node/bin/node';
  const r = selfbin.nodePath({
    fs: fakeFs([resolved], { '/srv/shim/node': resolved }),
    home: HOME,
    env: {},
    platform: 'darwin',
    execPath: '/srv/shim/node',
  });
  assert.strictEqual(r, resolved);
});

test('a per-shell FNM_DIR is never chosen', function () {
  const shell = HOME + '/.local/state/fnm_multishells/123_456';
  assert.strictEqual(np([shell + '/aliases/default/bin/node'], { env: { FNM_DIR: shell } }), VERSIONED);
});

test('windows keeps the resolved node (no POSIX links)', function () {
  assert.strictEqual(np([BREW, VERSIONED], { platform: 'win32' }), VERSIONED);
});

test('K5: selfbin.problems is empty for a job on the stable link', function () {
  const script = '/srv/keyflip/bin/keyflip.js';
  const f = fakeFs([BREW, script]);
  assert.deepStrictEqual(selfbin.problems({ exec: np([BREW]), args: [script, 'autoswitch'] }, { fs: f }), []);
  // the old, versioned program is what status reported as BROKEN
  const old = selfbin.problems({ exec: VERSIONED, args: [script, 'autoswitch'] }, { fs: f });
  assert.ok(/program does not exist/.test(old.join(' ')), old.join(' | '));
});

test('jobPath puts the stable link directory first', function () {
  assert.strictEqual(selfbin.jobPath(ALIAS).split(':')[0], FNM + '/aliases/default/bin');
  assert.strictEqual(selfbin.jobPath(BREW).split(':')[0], '/opt/homebrew/bin');
});
