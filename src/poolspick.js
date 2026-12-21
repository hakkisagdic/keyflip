// `keyflip pools pick <source>`: which account of a source takes the next job (FAB-3885). The kit asks before it
// starts a coder: exit 0 = this account, exit 1 = none can (one message with every reason), exit 2 = not a source
// keyflip knows, or no answer could be given (the caller then goes on as if it had not asked).
//
// Kiro has two kinds of account: the login kiro-cli keeps (`kiro:kiro-cli`) and every key keyflip keeps itself
// (`kiro:<name>`, see `keyflip kiro apikey`). The login goes first, then the keys in the order of `pools.kiroOrder`.
// Nothing here opens the Keychain or a key: a key account is known by its record alone.
import fs from 'fs';
import path from 'path';
import * as _pools from './pools.js';
import * as _config from './config.js';
import * as _kiroapikey from './kiroapikey.js';
import * as _ledger from './ledger.js';
import * as _lock from './lock.js';
import { atomicWrite } from './fsutil.js';

const LAST_FILE = path.join('pools', 'pick-last.json'); // account name and time per source, for the ledger
const BY = 'keyflip:pools-pick';
const LOGIN = 'kiro-cli';

function usageError(msg) {
  const e = /** @type {any} */ (new Error(msg));
  e.code = 'USAGE';
  return e;
}

// ---- the accounts ----------------------------------------------------------------------------------------

function kiroOrder(ctx) {
  try {
    return String(_config.get(ctx, 'pools.kiroOrder') || '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}

// -> [{ account, needsKey, unusable }]: unusable says why a job could not be started with it, or null.
function kiroAccounts(ctx) {
  const order = kiroOrder(ctx);
  const rank = (name) => (order.indexOf(name) === -1 ? order.length : order.indexOf(name));
  const keys = _kiroapikey
    .references(ctx)
    .filter((r) => r.account !== LOGIN) // that name is the login's
    .sort((a, b) => rank(a.account) - rank(b.account) || (a.account < b.account ? -1 : 1))
    .map((r) => ({ account: r.account, needsKey: true, unusable: _kiroapikey.notReadable(r) }));
  return [{ account: LOGIN, needsKey: false, unusable: null }].concat(keys);
}

// One row per key account for `keyflip pools`. Its credits are not known here: reading them needs the key.
function kiroKeyRows(ctx, nowMs) {
  return kiroAccounts(ctx)
    .filter((a) => a.needsKey)
    .map((a) =>
      _pools.makePool(
        {
          source: 'kiro',
          account: a.account,
          pool: 'monthly',
          kind: 'balance',
          unit: 'credits',
          state: 'unknown',
          reason: a.unusable || 'an API key account: its credits are not read, for that would open the key',
        },
        nowMs,
      ),
    );
}

// The rows `keyflip pools` has for this source, without starting the readers of the others.
async function rowsOf(ctx, source, deps) {
  const skip = _pools.KNOWN_POOL_SOURCES.concat(['recorded']).filter((n) => n !== source && n !== 'recorded');
  const snap = await _pools.readPools(ctx, Object.assign({}, deps, { skip: skip }));
  return snap.pools.filter((p) => p.source === source);
}

function accountsOf(rows) {
  // a "reader" row stands for a source that gave no account; "kiro*" is a sum over gateway accounts, not one of them
  const named = rows.filter((r) => r.pool !== 'reader' && !/\*$/.test(r.account));
  const names = (named.length ? named : rows).map((r) => r.account);
  return (names.length ? names : ['default'])
    .filter((n, i, all) => all.indexOf(n) === i)
    .map((n) => ({ account: n, needsKey: false, unusable: null }));
}

// ---- the choice ------------------------------------------------------------------------------------------

// The login's own reading says that nothing is left until its reset. A stale or missing reading says nothing.
function spentLogin(rows, nowMs) {
  return (
    rows.filter(
      (r) =>
        r.account === LOGIN &&
        r.state === 'live' &&
        typeof r.left === 'number' &&
        r.left <= 0 &&
        Date.parse(r.resetsAt || '') > nowMs,
    )[0] || null
  );
}

function blockOf(ctx, source, a, deps) {
  if (a.unusable) return { reason: a.unusable, opensAt: null };
  let res;
  try {
    res = _pools.checkUsable(ctx, source + ':' + a.account, deps);
  } catch (e) {
    if (e && e.code === 'USAGE') return { reason: 'its name cannot be used as a pool key', opensAt: null };
    throw e;
  }
  return res.usable ? null : { reason: res.reason, opensAt: res.opensAt };
}

/**
 * -> { source, account, needsKey, skipped: [{ account, reason, opensAt }] }; account null: none can take a job.
 * opts.readOnly (MCP): writes no park, no last pick and no ledger line of its own; a spent login is only passed over.
 * Throws an error with code USAGE for a source keyflip does not know.
 */
async function pick(ctx, source, deps, opts) {
  deps = deps || {};
  const readOnly = !!(opts && opts.readOnly);
  if (typeof source !== 'string' || !source || source.indexOf(':') !== -1)
    throw usageError('usage: keyflip pools pick <source> [--json]');
  _pools.checkUsable(ctx, source, deps); // an unknown source ends here
  const held = readOnly
    ? null
    : await (deps.acquireLock || _lock.acquire)(ctx.configDir, { resource: 'pools-pick', timeoutMs: 15 * 1000 });
  try {
    const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
    const rows = await rowsOf(ctx, source, deps);
    const spent = source === 'kiro' ? spentLogin(rows, nowMs) : null;
    const spentText = spent ? 'its credits are used up (reading of ' + spent.asOf + ')' : '';
    if (spent && !readOnly)
      await _pools.parkPool(
        ctx,
        { key: 'kiro:' + LOGIN, until: spent.resetsAt, reason: spentText, by: BY, _cause: 'reading-exhausted' },
        deps,
      );
    const accounts = source === 'kiro' ? kiroAccounts(ctx) : accountsOf(rows);
    const skipped = [];
    let hit = null;
    for (const a of accounts) {
      const b =
        spent && readOnly && a.account === LOGIN
          ? { reason: spentText, opensAt: spent.resetsAt }
          : blockOf(ctx, source, a, deps);
      if (!b) {
        hit = a;
        break;
      }
      skipped.push(Object.assign({ account: a.account }, b));
    }
    if (hit && !readOnly) await noteSwitch(ctx, source, hit.account, accounts, skipped, nowMs, deps);
    return { source: source, account: hit ? hit.account : null, needsKey: !!(hit && hit.needsKey), skipped: skipped };
  } finally {
    if (held) held.release();
  }
}

function readLastPicks(ctx) {
  try {
    const j = JSON.parse(fs.readFileSync(path.join(ctx.configDir, LAST_FILE), 'utf8'));
    return j && typeof j === 'object' && !Array.isArray(j) ? j : {};
  } catch {
    return {};
  }
}

// Why the pick moved away from `old`: parked by somebody, exhausted (its reading or a full window), gone, or, when the
// new one stands before it in the order, that one is open again (reset).
async function causeOf(ctx, source, old, account, accounts, skipped, deps) {
  const at = (n) => accounts.findIndex((a) => a.account === n);
  if (at(old) === -1) return 'removed';
  if (at(account) < at(old)) return 'reset';
  if (!skipped.some((s) => s.account === old)) return 'manual';
  const found = _pools.parkedHit((await _pools.readParked(ctx, deps)).parked, source, old, null);
  return found && found.entry.by !== BY ? 'parked' : 'exhausted';
}

// One pool.switch event when this pick is another account than the last one. The first pick of a source is no switch.
async function noteSwitch(ctx, source, account, accounts, skipped, nowMs, deps) {
  const last = readLastPicks(ctx);
  const old = Object.hasOwn(last, source) && last[source] ? String(last[source].account || '') : '';
  if (old === account) return;
  last[source] = { account: account, at: new Date(nowMs).toISOString() };
  const file = path.join(ctx.configDir, LAST_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  atomicWrite(file, JSON.stringify(last, null, 2) + '\n', 0o600);
  if (!old) return;
  const cause = await causeOf(ctx, source, old, account, accounts, skipped, deps);
  _ledger.append(
    ctx,
    {
      kind: 'pool.switch',
      tool: source,
      account: account,
      result: 'switched',
      reason: 'from=' + old + ' to=' + account + ' cause=' + cause,
    },
    { nowMs: nowMs },
  );
}

function noneText(res) {
  return (
    'no ' +
    res.source +
    ' account can take a job now: ' +
    res.skipped.map((s) => s.account + ': ' + s.reason).join('; ')
  );
}

// ---- cli and MCP ----------------------------------------------------------------------------------------

async function runPick(ctx, args, io, deps) {
  const pos = args.filter((a) => a !== '--json');
  try {
    if (pos.length !== 1 || pos[0][0] === '-') throw usageError('usage: keyflip pools pick <source> [--json]');
    const res = await pick(ctx, pos[0], deps);
    const json = io.JSON_MODE || args.length !== pos.length;
    if (res.account === null) {
      if (!json) return io.fail(noneText(res)); // exit 1
      io.setExitCode(1);
    }
    if (json)
      return io.jsonOut(
        Object.assign(
          { source: res.source, account: res.account, needsKey: res.needsKey },
          res.account === null ? { reasons: res.skipped } : {},
        ),
      );
    return io.print(res.account);
  } catch (e) {
    // Never exit 1 here: 1 says "every account is parked", and the caller would skip the coder for a mere fault.
    return io.failUsage(e && e.message ? e.message : String(e));
  }
}

const mcpTools = [
  {
    name: 'keyflip_pools_pick',
    title: 'The account that can take the next job',
    description:
      'For one quota source (kiro, agy, claude, codex, ...): the first account that is not parked and has no full window. Returns { source, account, needsKey }; account is null when none can take a job, and `reasons` then says why for each. For kiro the kiro-cli login goes first, then the API key accounts in the order of the setting pools.kiroOrder; needsKey: true means the job runs through `keyflip kiro apikey exec <account> -- <command>` (a shell command; no MCP tool hands out a key). Read-only: it parks nothing and records no switch. Never opens a Kiro key.',
    inputSchema: {
      type: 'object',
      properties: { source: { type: 'string', description: 'Pool source, e.g. "kiro".' } },
      required: ['source'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    run: async function (ctx, args) {
      const res = await pick(ctx, args && args.source, {}, { readOnly: true });
      const out = { source: res.source, account: res.account, needsKey: res.needsKey };
      return res.account === null ? Object.assign(out, { reasons: res.skipped, text: noneText(res) }) : out;
    },
  },
];

export { LAST_FILE, kiroAccounts, kiroKeyRows, pick, runPick, mcpTools };
