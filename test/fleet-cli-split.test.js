// Regression test for moving `cmdFleet` out of `src/cli.js` into `src/cmd/fleet.js`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import { fileURLToPath } from 'url';
import { makeCtx } from './helpers.js';
import { makeCmdFleet } from '../src/cmd/fleet.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN = path.join(__dirname, '..', 'bin', 'keyflip.js');

function runFleet(args) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'keyflip-fleet-split-'));
  try {
    const env = Object.assign({}, process.env, {
      HOME: home,
      USERPROFILE: home,
      XDG_CONFIG_HOME: path.join(home, '.config'),
      KEYFLIP_CONFIG_DIR: path.join(home, '.config', 'keyflip'),
      APPDATA: path.join(home, 'AppData', 'Roaming'),
      KEYFLIP_VCS: 'off',
      KEYFLIP_TEST_OFFLINE: '1',
      KEYFLIP_TEST_CLAUDE: 'stopped',
      KEYFLIP_APP_BUNDLE: path.join(home, 'no-such-Claude.app'),
    });
    delete env.FORCE_COLOR;
    return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env });
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
}

test('keyflip fleet matches baseline output and exit code', function () {
  const r = runFleet(['fleet']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '❌ a fleet passphrase is required: --passphrase-file <file>\n');
});

test('keyflip fleet status --json matches baseline output and exit code', function () {
  const r = runFleet(['fleet', 'status', '--json']);
  assert.equal(r.status, 1);
  assert.equal(
    r.stdout,
    '{"schemaVersion":1,"error":{"message":"a fleet passphrase is required: --passphrase-file <file>"}}\n',
  );
  assert.equal(r.stderr, '❌ a fleet passphrase is required: --passphrase-file <file>\n');
});

test('keyflip fleet bogus matches baseline output and exit code', function () {
  const r = runFleet(['fleet', 'bogus']);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, '❌ a fleet passphrase is required: --passphrase-file <file>\n');
});

test('makeCmdFleet reads getJsonMode and getStyle dynamically on each call', async function () {
  const ctx = makeCtx();
  const makeStyle = function (tag) {
    return {
      ok: function (s) {
        return tag + ':' + s;
      },
      bold: function (s) {
        return s;
      },
      dim: function (s) {
        return s;
      },
      warn: function (s) {
        return s;
      },
      bad: function (s) {
        return s;
      },
    };
  };
  let jsonMode = false;
  let style = makeStyle('A');
  const printed = [];
  const jsoned = [];
  const unused = function () {
    throw new Error('unexpected helper call');
  };
  const cmdFleet = makeCmdFleet({
    confirm: unused,
    detectTransport: unused,
    fail: unused,
    flagVal: unused,
    fleetBus: unused,
    getJsonMode: function () {
      return jsonMode;
    },
    getStyle: function () {
      return style;
    },
    jsonOut: function (obj) {
      jsoned.push(obj);
    },
    positionals: unused,
    print: function (s) {
      printed.push(s);
    },
    readSecretArg: unused,
    resolveMachine: unused,
    withLock: unused,
  });

  try {
    await cmdFleet(ctx, ['announce', 'on']);
    assert.equal(printed.length, 1);
    assert.ok(printed[0].startsWith('A:'), 'initial style getter used');
    assert.equal(jsoned.length, 0);

    jsonMode = true;
    style = makeStyle('B');
    await cmdFleet(ctx, ['announce', 'off']);
    assert.equal(jsoned.length, 1);
    assert.deepEqual(jsoned[0], { fleet: { announce: false } });
    assert.equal(printed.length, 1);

    jsonMode = false;
    await cmdFleet(ctx, ['announce', 'on']);
    assert.equal(printed.length, 2);
    assert.ok(printed[1].startsWith('B:'), 'updated style getter used');
  } finally {
    fs.rmSync(ctx.home, { recursive: true, force: true });
  }
});
