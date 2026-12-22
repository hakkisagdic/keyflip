// The rows only pools.js can read, for the provider panel (`keyflip quota --all`, FAB-5087): recorded readings (Console
// credits, hand records), keysmith's spend caps and request counts, and the compute group. With them the one command has
// every row, and what cannot be read is named.
//
// A cached panel read starts no command: Kaggle and Colab then answer from their last reading.
import * as _pools from './pools.js';
import * as _compute from './compute.js';

const LIVE_S = 15 * 60;
const COMMANDS = ['kaggle', 'colab']; // their readers run a command of the owner's
const FILES = ['recorded', 'keysmith', 'mac-gpu', 'mac-ane'];
const UNIT = { req: 'requests' };

function sourceOf(p) {
  if (p.source === 'keysmith') return 'keysmith';
  if (p.recorded && p.source !== 'console') return 'manual';
  return p.state === 'live' && p.ageSeconds !== null && p.ageSeconds <= LIVE_S ? 'live' : 'last-known';
}

function noteOf(p) {
  return [
    p.state === 'ended' ? 'ended: ' + p.reason : '',
    /^unread since /.test(p.reason || '') && p.used !== null ? p.reason : '',
    p.state !== 'ended' && p.source === 'keysmith' ? p.note : '',
    p.parked ? 'parked until ' + p.parked.until : '',
    p.allocation ? 'for: ' + p.allocation : '',
  ]
    .filter(Boolean)
    .join('; ');
}

/** One pools.js row in the panel's terms. A window or an expiry that has passed leaves no number. */
function panelFields(p, nowMs) {
  const endIso = p.resetsAt || p.expiresAt;
  const over = p.state !== 'ended' && Date.parse(endIso || '') <= nowMs;
  const f = {
    provider: p.source === 'console' ? 'api' : p.source,
    account: p.account,
    pool: p.pool,
    unit: UNIT[p.unit] || p.unit,
    used: over ? null : p.used,
    left: p.left,
    resetsAt: p.state === 'ended' ? null : endIso,
    source: sourceOf(p),
    ageSeconds: p.ageSeconds,
    note: noteOf(p),
  };
  if (over) f.reason = p.resetsAt ? 'the window reset after the last reading' : 'expired since the last reading';
  else if (p.used === null)
    f.reason = p.left === null ? p.reason : p.left + ' ' + f.unit + ' left; how much was used is not reported';
  // how busy this Mac is, or a cap that is over, is no quota running out
  if (p.used !== null && !over && (p.kind === 'load' || p.state === 'ended')) f.state = 'ok';
  return f;
}

// The request count is all there is for DeepSeek: a row per keysmith source, with no invented remainder.
function countRow(adapter, day, week, ageSeconds) {
  return {
    provider: 'deepseek',
    account: adapter,
    pool: 'requests, 7 days',
    unit: 'requests',
    used: week,
    left: null,
    source: 'keysmith',
    ageSeconds: ageSeconds,
    note: day + ' in the last 24 h; DeepSeek reports no remaining quota',
  };
}

let memo = null; // { key, atMs, value }: see read()

/**
 * -> { rows: panel row fields, countsRead: whether keysmith's usage log could be read }. deps: nowMs, live, and what
 * pools.readPools takes. poolsMemoMs: answer from the last read when it is younger, for a page that asks every few
 * seconds while keysmith's log grows large.
 */
async function read(ctx, deps) {
  deps = deps || {};
  const age = memo && memo.key === ctx.configDir ? deps.nowMs - memo.atMs : -1;
  if (deps.poolsMemoMs && age >= 0 && age < deps.poolsMemoMs) return memo.value;
  const value = await readNow(ctx, deps);
  memo = { key: ctx.configDir, atMs: deps.nowMs, value: value };
  return value;
}

async function readNow(ctx, deps) {
  const nowMs = deps.nowMs;
  const names = deps.live ? FILES.concat(COMMANDS) : FILES;
  const skip = _pools.READER_NAMES.filter((n) => names.indexOf(n) === -1);
  const snap = await _pools.readPools(ctx, {
    nowMs: nowMs,
    platform: deps.platform,
    keysmithDir: deps.keysmithDir,
    keysmithConfig: deps.keysmithConfig,
    kaggleRun: deps.kaggleRun,
    colabRun: deps.colabRun,
    fresh: !!deps.live,
    noGateway: !deps.live,
    skip: skip,
  });
  const recorded = _pools.recordedKeys(ctx);
  let pools = snap.pools.filter((p) => names.indexOf(p.source) !== -1 || recorded.indexOf(_pools.rowKey(p)) !== -1);
  if (!deps.live)
    pools = _compute.mergeColab(
      pools.concat(
        [].concat.apply(
          [],
          COMMANDS.map((n) => _pools.lastRows(ctx, n, nowMs)),
        ),
      ),
    );
  const rows = [];
  let countsRead = false;
  pools.forEach(function (p) {
    if (p.pool === _pools.GATEWAY_USE) {
      if (p.account === 'deepseek*') {
        countsRead = p.used !== null;
        (p.requests || []).forEach((r) => rows.push(countRow(r.adapter, r.day, r.week, p.ageSeconds)));
      } else if (p.used) rows.push(panelFields(p, nowMs)); // a group nobody used is no row
      return;
    }
    rows.push(panelFields(Object.assign({ recorded: recorded.indexOf(_pools.rowKey(p)) !== -1 }, p), nowMs));
  });
  _compute
    .notSetUp(ctx, pools, deps)
    .filter((n) => n.reason !== 'macOS only')
    .forEach((n) =>
      rows.push({ provider: n.source, account: 'default', pool: '-', reason: 'not set up: ' + n.reason }),
    );
  return { rows: rows, countsRead: countsRead };
}

export { read, panelFields, countRow };
