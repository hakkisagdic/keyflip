// `keyflip pools pick <source>` (src/poolspick.js, FAB-3885): exit codes, the Kiro order, the park of a spent login,
// one pool.switch per change, and a read-only MCP tool. No reader runs a program and no Keychain call is made.
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as pools from '../src/pools.js';
import * as pick from '../src/poolspick.js';
import * as ledger from '../src/ledger.js';
import * as config from '../src/config.js';
import * as ak from '../src/kiroapikey.js';
import { TOOLS } from '../src/mcp.js';
import { makeCtx } from './helpers.js';

const NOW = Date.parse('2026-12-14T10:00:00Z');
const RESET = '2027-01-01T00:00:00.000Z';

function setup(keys) {
  const ctx = makeCtx({ run: () => assert.fail('no program may be started') });
  const ks = path.join(ctx.home, 'keysmith');
  fs.mkdirSync(ks);
  fs.mkdirSync(ak.metaDir(ctx), { recursive: true });
  (keys || []).forEach(function (k) {
    const owned = k[0] !== '!';
    const account = owned ? k : k.slice(1);
    const service = owned ? ak.OWNED_PREFIX + account : 'other-program-item';
    fs.writeFileSync(ak.metaFile(ctx, account), JSON.stringify({ account, service, owned }));
  });
  const deps = { nowMs: NOW, keysmithDir: ks, keysmithConfig: path.join(ks, 'none.json') };
  const guard = (logins) => fs.writeFileSync(path.join(ks, 'credit-guard.json'), JSON.stringify({ logins }));
  const reading = (used, ageH, resetsOn) => ({
    at: NOW - (ageH || 0) * 3600e3,
    reading: { used: used, limit: 10000, resetsOn: resetsOn || RESET },
  });
  const events = (kind) => ledger.query(ctx, { kind: kind, nowMs: NOW });
  const out = {};
  // the command line, with the io of src/cli.js
  const cli = async function (args, extra) {
    Object.assign(out, { text: '', json: null, err: '', code: 0 });
    const fail = (m) => Object.assign(out, { err: m, code: 1 });
    const io = {
      print: (s) => (out.text += s),
      jsonOut: (j) => (out.json = j),
      setExitCode: (c) => (out.code = c),
      fail: fail,
      failUsage: (m) => Object.assign(out, { err: m, code: 2 }),
    };
    await pools.runCli(ctx, ['pick'].concat(args), io, Object.assign({}, deps, extra));
    return Object.assign({}, out);
  };
  const park = (key, by) => pools.parkPool(ctx, { key, until: RESET, by: by || 'script:kit', reason: 'limit' }, deps);
  return { ctx, deps, guard, reading, events, cli, park };
}

test('pick kiro: the login first, then the keys (pools.kiroOrder, else by name), exit 1 with every reason when none is left', async function () {
  const t = setup(['beta', 'alpha', 'gamma', '!foreign']);
  t.guard({ 'x#a': t.reading(5000) });
  let r = await t.cli(['kiro']);
  assert.deepStrictEqual([r.code, r.text], [0, 'kiro-cli']);
  r = await t.cli(['kiro', '--json']);
  assert.deepStrictEqual(r.json, { source: 'kiro', account: 'kiro-cli', needsKey: false });

  await t.park('kiro:kiro-cli');
  r = await t.cli(['kiro', '--json']);
  assert.deepStrictEqual(r.json, { source: 'kiro', account: 'alpha', needsKey: true });
  config.set(t.ctx, 'pools.kiroOrder', 'gamma, beta');
  assert.strictEqual((await t.cli(['kiro'])).text, 'gamma');
  await t.park('kiro:gamma');
  assert.strictEqual((await t.cli(['kiro'])).text, 'beta');
  await t.park('kiro:beta');
  assert.strictEqual((await t.cli(['kiro'])).text, 'alpha', 'a name the setting leaves out still has its turn');
  await t.park('kiro:alpha');

  r = await t.cli(['kiro']);
  assert.strictEqual(r.code, 1);
  assert.strictEqual(r.text, '');
  for (const n of ['kiro-cli', 'alpha', 'beta', 'gamma'])
    assert.match(r.err, new RegExp(n + ': parked \\(limit\\), opens 2027-01-01'));
  assert.match(r.err, /foreign: its key is in an item of another program/, 'a key no job could read is never picked');
  r = await t.cli(['kiro', '--json']);
  assert.strictEqual(r.code, 1);
  assert.deepStrictEqual([r.json.account, r.json.needsKey, r.json.reasons.length], [null, false, 5]);

  await pools.unparkPool(t.ctx, { key: 'kiro:alpha', by: 'x' }, t.deps);
  await t.park('kiro');
  assert.strictEqual((await t.cli(['kiro'])).code, 1, 'a park of the whole source covers every account');
});

test('pick kiro: a reading with nothing left parks the login once until its reset; a stale, old or missing one never does', async function () {
  const t = setup(['work']);
  t.guard({ 'x#a': t.reading(10000) });
  assert.strictEqual((await t.cli(['kiro'])).text, 'work');
  assert.strictEqual((await t.cli(['kiro'])).text, 'work');
  const evs = t.events('pool.parked');
  assert.strictEqual(evs.length, 1, 'one event for two picks');
  assert.deepStrictEqual([evs[0].tool, evs[0].account], ['kiro', 'kiro-cli']);
  assert.strictEqual(evs[0].reason, 'until=' + RESET + ' cause=reading-exhausted');
  const { parked } = await pools.readParked(t.ctx, t.deps);
  assert.strictEqual(parked['kiro:kiro-cli'].until, RESET);

  for (const [name, logins] of [
    ['stale', { 'x#a': t.reading(12000, 5) }],
    ['of a month that ended', { 'x#a': t.reading(10000, 0, '2026-12-01T00:00:00.000Z') }],
    ['without a reset date', { 'x#a': { at: NOW, reading: { used: 10000, limit: 10000 } } }],
    ['missing', {}],
    ['with something left', { 'x#a': t.reading(9999.5) }],
  ]) {
    const u = setup(['work']);
    u.guard(logins);
    assert.strictEqual((await u.cli(['kiro'])).text, 'kiro-cli', name);
    assert.strictEqual(u.events('pool.parked').length, 0, name);
  }
  const none = setup(['work']); // no credit guard file at all
  assert.strictEqual((await none.cli(['kiro'])).text, 'kiro-cli');
});

test('pick: one pool.switch when the account changes, with where from, where to and why; back again after the reset', async function () {
  const t = setup(['work']);
  t.guard({ 'x#a': t.reading(5000) });
  await t.cli(['kiro']);
  await t.cli(['kiro']);
  assert.strictEqual(t.events('pool.switch').length, 0, 'the first pick is no switch');
  await t.park('kiro:kiro-cli');
  await t.cli(['kiro']);
  await t.cli(['kiro']);
  let evs = t.events('pool.switch');
  assert.strictEqual(evs.length, 1);
  assert.deepStrictEqual([evs[0].tool, evs[0].account], ['kiro', 'work']);
  assert.strictEqual(evs[0].reason, 'from=kiro-cli to=work cause=parked');
  const last = path.join(t.ctx.configDir, pick.LAST_FILE);
  assert.deepStrictEqual(JSON.parse(fs.readFileSync(last, 'utf8')), {
    kiro: { account: 'work', at: new Date(NOW).toISOString() },
  });
  await pools.unparkPool(t.ctx, { key: 'kiro:kiro-cli', by: 'x' }, t.deps);
  assert.strictEqual((await t.cli(['kiro'])).text, 'kiro-cli');
  evs = t.events('pool.switch').map((e) => e.reason);
  assert.ok(evs.includes('from=work to=kiro-cli cause=reset'), evs.join('|'));

  const u = setup(['work']);
  u.guard({ 'x#a': u.reading(5000) });
  await u.cli(['kiro']);
  u.guard({ 'x#a': u.reading(10000) });
  await u.cli(['kiro']);
  assert.strictEqual(u.events('pool.switch')[0].reason, 'from=kiro-cli to=work cause=exhausted');
});

test('pick <other source>: the first account that is not parked, exit 1 when all are, exit 2 for an unknown source or a fault', async function () {
  const t = setup();
  const row = (account, f) =>
    pools.makePool(
      Object.assign({ source: 'agy', account, pool: 'gemini', used: 10, asOf: new Date(NOW).toISOString() }, f),
      NOW,
    );
  let started = [];
  const readers = {
    agy: async () => (started.push('agy'), [row('one'), row('one', { pool: 'claude_gpt' }), row('two')]),
    claude: async () => (started.push('claude'), []),
    kaggle: async () => (started.push('kaggle'), []),
  };
  const x = { readers: readers, fresh: true };
  assert.deepStrictEqual((await t.cli(['agy', '--json'], x)).json, { source: 'agy', account: 'one', needsKey: false });
  assert.deepStrictEqual(started, ['agy'], 'the readers of the other sources are not started');
  await t.park('agy:one:some/model');
  assert.strictEqual((await t.cli(['agy'], x)).text, 'one', 'a park of one model does not stop the account');
  await t.park('agy:one');
  assert.strictEqual((await t.cli(['agy'], x)).text, 'two');
  assert.strictEqual(t.events('pool.switch').length, 1, 'the switch is recorded for every source');
  await t.park('agy:two');
  let r = await t.cli(['agy'], x);
  assert.strictEqual(r.code, 1);
  assert.match(r.err, /one: parked .*; two: parked /);

  for (const args of [['nosuchsource'], [], ['agy:one'], ['agy', 'kiro'], ['--fresh', 'agy']]) {
    r = await t.cli(args, x);
    assert.deepStrictEqual([r.code, r.text], [2, ''], args.join(' '));
  }
  // a fault is not "all parked": the caller must not skip the coder for it
  r = await t.cli(['agy'], Object.assign({}, x, { acquireLock: () => Promise.reject(new Error('busy')) }));
  assert.strictEqual(r.code, 2);
  // a source without any account: its own name, unless it is parked as a whole
  const u = setup();
  const empty = { readers: { agy: async () => [] }, fresh: true };
  assert.deepStrictEqual([(await u.cli(['agy'], empty)).code, (await u.cli(['agy'], empty)).text], [0, 'default']);
  await u.park('agy');
  assert.strictEqual((await u.cli(['agy'], empty)).code, 1);
});

test('pools: one Kiro row per account without opening a key, and the park keys take both kinds', async function () {
  const t = setup(['work', '!foreign']);
  t.guard({ 'x#new': t.reading(100), 'x#old': t.reading(9000, 1) });
  await t.park('kiro:work');
  const skip = pools.KNOWN_POOL_SOURCES.concat(['recorded']).filter((n) => n !== 'kiro');
  const snap = await pools.readPools(t.ctx, Object.assign({ skip }, t.deps));
  const by = Object.fromEntries(snap.pools.map((p) => [p.account, p]));
  assert.deepStrictEqual(Object.keys(by).sort(), ['foreign', 'kiro-cli', 'kiro-cli-2', 'work']);
  assert.strictEqual(by['kiro-cli'].used, 100, 'the newest reading is the login in place');
  assert.strictEqual(by.work.state, 'parked');
  assert.deepStrictEqual([by.foreign.state, by.foreign.left], ['unknown', null]);
  // `pools usable kiro`: with one account parked another one still takes the job
  assert.strictEqual(pools.checkUsable(t.ctx, 'kiro', t.deps).usable, true);
  await t.park('kiro:kiro-cli');
  assert.strictEqual(pools.checkUsable(t.ctx, 'kiro', t.deps).usable, false);
  await pools.unparkPool(t.ctx, { key: 'kiro:work', by: 'x' }, t.deps);
  assert.strictEqual(pools.checkUsable(t.ctx, 'kiro', t.deps).usable, true);
});

test('MCP keyflip_pools_pick is read-only: it passes over a spent login but writes no park, pick or event', async function () {
  const tool = TOOLS.find((x) => x.name === 'keyflip_pools_pick');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  const t = setup(['work']);
  t.guard({ 'x#a': t.reading(10000) });
  const r = await pick.pick(t.ctx, 'kiro', t.deps, { readOnly: true });
  assert.deepStrictEqual([r.account, r.needsKey], ['work', true]);
  assert.match(r.skipped[0].reason, /credits are used up/);
  for (const f of [pick.LAST_FILE, pools.PARKED_FILE, 'ledger'])
    assert.ok(!fs.existsSync(path.join(t.ctx.configDir, f)), f);
  // through the tool itself: the answer holds the account and needsKey only
  assert.deepStrictEqual(await tool.run(t.ctx, { source: 'kiro' }), {
    source: 'kiro',
    account: 'kiro-cli',
    needsKey: false,
  });
  await assert.rejects(tool.run(t.ctx, { source: 'nosuchsource' }), /unknown pool source/);
  assert.ok(!TOOLS.some((x) => /exec/.test(x.name) && /kiro/.test(x.name)), 'no MCP tool hands out a key');
});
