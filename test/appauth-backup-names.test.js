import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as appauth from '../src/appauth.js';
import { tmpdir } from './helpers.js';

function setup() {
  const home = tmpdir();
  const appDataDir = path.join(home, 'Library', 'Application Support', 'Claude');
  fs.mkdirSync(appDataDir, { recursive: true });
  const cfg = path.join(appDataDir, 'config.json');
  fs.writeFileSync(
    cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCache': 'FAKE-TOKEN-A-V1',
      'oauth:tokenCacheV2': 'FAKE-TOKEN-A-V2',
      keep: 'me',
    }),
  );
  const cookies = path.join(appDataDir, 'Cookies');
  fs.writeFileSync(cookies, 'sessionKey FAKE-COOKIES-A'); // stands in for the SQLite session DB
  const ctx = {
    home: home,
    platform: 'darwin',
    appDataDir: appDataDir,
    configDir: path.join(home, '.config', 'keyflip'),
    now: function () {
      return '2026-01-01T00:00:00.000Z';
    },
  };
  return { ctx: ctx, cfg: cfg, cookies: cookies };
}

test('same-millisecond applyFromProfile and signOutApp backups do not overwrite each other', function () {
  const s = setup();
  appauth.snapshotToProfile(s.ctx, 'A');
  fs.writeFileSync(
    s.cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCache': 'FAKE-TOKEN-B-V1',
      'oauth:tokenCacheV2': 'FAKE-TOKEN-B-V2',
      keep: 'me',
    }),
  );
  fs.writeFileSync(s.cookies, 'sessionKey FAKE-COOKIES-B');
  appauth.snapshotToProfile(s.ctx, 'B');

  const liveFirst = JSON.stringify({
    locale: 'en-US',
    'oauth:tokenCacheV2': 'FAKE-TOKEN-LIVE-1',
    marker: 'apply-first',
  });
  fs.writeFileSync(s.cfg, liveFirst);
  assert.strictEqual(appauth.applyFromProfile(s.ctx, 'A').ok, true);

  const liveSecond = JSON.stringify({
    locale: 'en-US',
    'oauth:tokenCacheV2': 'FAKE-TOKEN-LIVE-2',
    marker: 'apply-second',
  });
  fs.writeFileSync(s.cfg, liveSecond);
  assert.strictEqual(appauth.applyFromProfile(s.ctx, 'B').ok, true);

  const bdir = path.join(s.ctx.configDir, 'backups');
  const applyConfigs = fs
    .readdirSync(bdir)
    .filter(function (n) {
      return n.indexOf('config-2026-01-01T00-00-00-000Z') === 0 && n.endsWith('.json');
    })
    .sort();
  assert.strictEqual(applyConfigs.length, 2, 'two distinct config backups from applyFromProfile');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(bdir, 'config-2026-01-01T00-00-00-000Z.json'), 'utf8')).marker,
    'apply-first',
    'first applyFromProfile backup content stays intact',
  );
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(bdir, 'config-2026-01-01T00-00-00-000Z.1.json'), 'utf8')).marker,
    'apply-second',
  );

  const s2 = setup();
  fs.writeFileSync(
    s2.cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCacheV2': 'FAKE-TOKEN-OUT-1',
      marker: 'signout-first',
    }),
  );
  fs.writeFileSync(s2.cookies, 'sessionKey FAKE-COOKIES-OUT-1');
  assert.strictEqual(appauth.signOutApp(s2.ctx).ok, true);

  fs.writeFileSync(
    s2.cfg,
    JSON.stringify({
      locale: 'en-US',
      'oauth:tokenCacheV2': 'FAKE-TOKEN-OUT-2',
      marker: 'signout-second',
    }),
  );
  fs.writeFileSync(s2.cookies, 'sessionKey FAKE-COOKIES-OUT-2');
  assert.strictEqual(appauth.signOutApp(s2.ctx).ok, true);

  const bdir2 = path.join(s2.ctx.configDir, 'backups');
  const outConfigs = fs.readdirSync(bdir2).filter(function (n) {
    return n.indexOf('config-2026-01-01T00-00-00-000Z') === 0 && n.endsWith('.json');
  });
  const outCookies = fs.readdirSync(bdir2).filter(function (n) {
    return n.indexOf('cookies-2026-01-01T00-00-00-000Z') === 0;
  });
  assert.strictEqual(outConfigs.length, 2, 'two distinct config backups from signOutApp');
  assert.strictEqual(outCookies.length, 2, 'two distinct cookies backups from signOutApp');
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(bdir2, 'config-2026-01-01T00-00-00-000Z.json'), 'utf8')).marker,
    'signout-first',
  );
  assert.strictEqual(
    JSON.parse(fs.readFileSync(path.join(bdir2, 'config-2026-01-01T00-00-00-000Z.1.json'), 'utf8')).marker,
    'signout-second',
  );
  assert.strictEqual(
    fs.readFileSync(path.join(bdir2, 'cookies-2026-01-01T00-00-00-000Z'), 'utf8'),
    'sessionKey FAKE-COOKIES-OUT-1',
  );
  assert.strictEqual(
    fs.readFileSync(path.join(bdir2, 'cookies-2026-01-01T00-00-00-000Z.1'), 'utf8'),
    'sessionKey FAKE-COOKIES-OUT-2',
  );
});

test('pruneConfigBackups sees and orders config-<ts>.n.json suffixes numerically', function () {
  const s = setup();
  const bdir = path.join(s.ctx.configDir, 'backups');
  fs.mkdirSync(bdir, { recursive: true });
  const ts = '2026-01-01T00-00-00-000Z';
  fs.writeFileSync(path.join(bdir, 'config-' + ts + '.json'), '{"seq":0}');
  fs.writeFileSync(path.join(bdir, 'cookies-' + ts), 'seq-0');
  for (let i = 1; i <= 10; i++) {
    fs.writeFileSync(path.join(bdir, 'config-' + ts + '.' + i + '.json'), JSON.stringify({ seq: i }));
    fs.writeFileSync(path.join(bdir, 'cookies-' + ts + '.' + i), 'seq-' + i);
  }

  appauth.pruneConfigBackups(s.ctx, 5);

  const remainingConfigs = fs
    .readdirSync(bdir)
    .filter(function (n) {
      return n.indexOf('config-') === 0;
    })
    .sort();
  assert.deepStrictEqual(
    remainingConfigs,
    [
      'config-' + ts + '.10.json',
      'config-' + ts + '.6.json',
      'config-' + ts + '.7.json',
      'config-' + ts + '.8.json',
      'config-' + ts + '.9.json',
    ],
    'unsuffixed and .1..5 are pruned, .6..10 remain',
  );

  const remainingCookies = fs
    .readdirSync(bdir)
    .filter(function (n) {
      return n.indexOf('cookies-') === 0;
    })
    .sort();
  assert.deepStrictEqual(
    remainingCookies,
    [
      'cookies-' + ts + '.10',
      'cookies-' + ts + '.6',
      'cookies-' + ts + '.7',
      'cookies-' + ts + '.8',
      'cookies-' + ts + '.9',
    ],
    'unsuffixed and .1..5 cookies backups are pruned, .6..10 remain',
  );
});
