// The `soonest-reset` rotation strategy: spend the account whose weekly window resets first.
// Pure function tests over synthetic infos (no fetch, no files).
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import * as usage from '../src/usage.js';

const FRI = '2026-12-04T10:00:00Z';
const SAT = '2026-12-05T10:00:00Z';
const SUN = '2026-12-06T10:00:00Z';

function acct(name) {
  return { name: name };
}
function info(headroom, resetsAt) {
  return {
    status: typeof headroom === 'number' ? 'ok' : 'throttled',
    headroom: typeof headroom === 'number' ? headroom : null,
    usage: typeof headroom === 'number' ? { sevenDay: { pct: 100 - headroom, resetsAt: resetsAt || null } } : null,
  };
}
function pick(cands, infos) {
  const r = usage.pickByStrategy(cands, infos, 'soonest-reset');
  return r && r.name;
}

test('soonest-reset: three accounts with headroom -> the one resetting Friday', function () {
  const cands = [acct('sun'), acct('sat'), acct('fri')];
  const infos = { sun: info(80, SUN), sat: info(80, SAT), fri: info(10, FRI) };
  assert.strictEqual(pick(cands, infos), 'fri');
});

test('soonest-reset: Friday with no headroom left -> Saturday', function () {
  const cands = [acct('fri'), acct('sun'), acct('sat')];
  const infos = { fri: info(0, FRI), sun: info(80, SUN), sat: info(40, SAT) };
  assert.strictEqual(pick(cands, infos), 'sat');
});

test('soonest-reset: an account with unknown headroom comes after every known one', function () {
  const cands = [acct('unknown'), acct('sun')];
  const infos = { unknown: info(null), sun: info(30, SUN) };
  assert.strictEqual(pick(cands, infos), 'sun');
  // ... but it is still a candidate when nothing known is left (like next-available's unknown)
  assert.strictEqual(pick([acct('unknown'), acct('fri')], { unknown: info(null), fri: info(0, FRI) }), 'unknown');
});

test('soonest-reset: equal reset time -> the larger headroom wins', function () {
  const cands = [acct('small'), acct('large')];
  const infos = { small: info(20, FRI), large: info(70, FRI) };
  assert.strictEqual(pick(cands, infos), 'large');
});

test('soonest-reset: a known headroom with an unknown reset ranks after any known reset', function () {
  const cands = [acct('noreset'), acct('sun')];
  const infos = { noreset: info(90, null), sun: info(10, SUN) };
  assert.strictEqual(pick(cands, infos), 'sun');
});

test('soonest-reset: a reset from the reader fills in a missing live one; estimated ranks after live on equal time', function () {
  const cands = [acct('est'), acct('live')];
  const infos = {
    est: Object.assign(info(90, null), { reset: { resetsAt: FRI, source: 'cache', estimated: true } }),
    live: info(10, FRI),
  };
  assert.strictEqual(pick(cands, infos), 'live', 'live beats estimated on the same time, despite less headroom');
  // an estimated earlier reset still orders first
  infos.est.reset.resetsAt = '2026-12-03T10:00:00Z';
  assert.strictEqual(pick(cands, infos), 'est');
});

test('best and next-available are unchanged', function () {
  const cands = [acct('a'), acct('b'), acct('c')];
  const infos = { a: info(0, FRI), b: info(30, SAT), c: info(60, SUN) };
  assert.strictEqual(usage.pickByStrategy(cands, infos, 'best').name, 'c');
  assert.strictEqual(usage.pickByStrategy(cands, infos, 'next-available').name, 'b');
  assert.strictEqual(usage.pickByStrategy(cands, infos, 'no-such-strategy'), null);
});
