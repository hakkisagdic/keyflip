// What a pool row says about itself besides its figures (FAB-4848): what the owner set the pool aside for, and, when it
// cannot be read, why. Also the rows of Console API accounts keyflip knows of but has no pool reading for, so an account
// that is missing from the Console reader's list is named instead of silently absent. Local files only.
import * as _apicredits from './apicredits.js';
import * as _config from './config.js';

const NO_READING_STATES = ['unknown', 'auth-error'];

/** pools.notes entries ("<source>[:<account>[:<pool>]]=<text>") as { key: text }; an entry without a key or text is skipped. */
function noteMap(ctx) {
  let list = [];
  try {
    list = _config.get(ctx, 'pools.notes');
  } catch {
    list = [];
  }
  const out = Object.create(null);
  (Array.isArray(list) ? list : []).forEach(function (entry) {
    const eq = String(entry).indexOf('=');
    const key = eq > 0 ? entry.slice(0, eq).trim() : '';
    const text = eq > 0 ? entry.slice(eq + 1).trim() : '';
    if (key && text) out[key] = text;
  });
  return out;
}

/** Puts the allocation on every row it names: the pool's own note wins over its account's, that over its source's. */
function annotateAllocation(ctx, pools, clean) {
  const notes = noteMap(ctx);
  pools.forEach(function (p) {
    const account = p.source + ':' + p.account;
    const text = notes[account + ':' + p.pool] || notes[account] || notes[p.source];
    if (text) p.allocation = clean ? clean(text) : text;
  });
}

function ageText(s) {
  if (typeof s !== 'number') return 'at an unknown time';
  if (s < 5400) return Math.round(s / 60) + ' min ago';
  if (s < 2 * 86400) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' days ago';
}

/** No row without a current reading leaves the table without a reason. A reader's own reason always stays. */
function explainUnread(pools) {
  pools.forEach(function (p) {
    if (p.reason) return;
    if (NO_READING_STATES.indexOf(p.state) !== -1)
      p.reason = 'the ' + p.source + ' reader gave no figure and no reason';
    else if (p.state === 'stale') p.reason = 'last read ' + ageText(p.ageSeconds) + ', nothing newer since';
  });
}

/**
 * Row fields for every `keyflip api` account that no recorded reading covers (records: pools/records.json). A balance
 * entered with `keyflip api set` is that account's reading; without one the row says what would give it one.
 */
function apiAccountRows(ctx, records) {
  const covered = Object.create(null);
  records.forEach(function (r) {
    if (r && (r.source === 'console' || r.source === 'api')) covered[r.account] = true;
  });
  const accounts = _apicredits.readConfig(ctx).accounts || [];
  return accounts
    .filter((a) => a && a.id && !covered[a.id])
    .map(function (a) {
      const row = { source: 'api', account: a.id, pool: 'credits', kind: 'balance', unit: 'usd' };
      const m = {};
      if (!_apicredits.manualStatus(a, m)) {
        row.state = 'unknown';
        row.reason =
          "not in the Console reader's account list, and no balance was entered by hand (keyflip pools record --console, or keyflip api set " +
          a.id +
          ' --balance <usd>)';
        return row;
      }
      return Object.assign(row, {
        used: typeof m.used === 'number' ? m.used : 0, // no known grant: nothing was spent as of that reading
        left: m.remaining,
        resetsAt: _apicredits.cycleBounds(a, Date.parse(m.lastEntryISO)).resetsISO, // the cycle the reading belongs to
        asOf: m.lastEntryISO,
        staleAfterS: 86400,
        note: 'entered by hand',
      });
    });
}

export { noteMap, annotateAllocation, explainUnread, apiAccountRows };
