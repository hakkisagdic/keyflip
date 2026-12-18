// Odometer and trip for window pools: a total that survives every quota reset, and the figure for the current window.
// Only counters are stored (pools/odometer.json); no token or account file is read. The total counts from the first
// time keyflip saw the pool (top-level "since"), not from account creation. A failure here never reaches `pools`.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';

const ODOMETER_FILE = path.join('pools', 'odometer.json');
const ROLL_GAP_MS = 10 * 60 * 1000; // a later resetsAt by more than this means the window rolled
const EARLY_RESET_UNITS = 1; // used this far below the stored trip means a manual or early reset

const file = (ctx) => path.join(ctx.configDir, ODOMETER_FILE);
const keyOf = (p) => p.source + '|' + p.account + '|' + p.pool;
const counted = (p) =>
  !!p && p.kind === 'window' && p.state === 'live' && typeof p.used === 'number' && Number.isFinite(p.used);
const isoOrNull = (s) => (typeof s === 'string' && Number.isFinite(Date.parse(s)) ? s : null);

// { doc } on success, { missing: true } when absent, { corrupt: true } when unusable.
function load(ctx) {
  let raw;
  try {
    raw = fs.readFileSync(file(ctx), 'utf8');
  } catch (e) {
    return e && e.code === 'ENOENT' ? { missing: true } : { unreadable: true };
  }
  try {
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== 'object' || !doc.pools || typeof doc.pools !== 'object' || Array.isArray(doc.pools)) {
      return { corrupt: true };
    }
    return { doc: doc };
  } catch {
    return { corrupt: true };
  }
}

function update(ctx, pools, nowMs) {
  try {
    const rows = (pools || []).filter(counted);
    if (!rows.length) return;
    const nowIso = new Date(nowMs).toISOString();
    let st = load(ctx);
    if (st.unreadable) return;
    if (st.corrupt) {
      try {
        fs.renameSync(file(ctx), file(ctx) + '.bad');
      } catch {
        return;
      }
      st = { missing: true };
    }
    const doc = st.doc || { schemaVersion: 1, since: nowIso, pools: {} };
    rows.forEach(function (p) {
      const k = keyOf(p);
      const resetsAt = isoOrNull(p.resetsAt);
      const e = doc.pools[k];
      if (!e || typeof e.tripUsed !== 'number' || typeof e.odometer !== 'number') {
        doc.pools[k] = {
          unit: p.unit,
          odometer: 0,
          tripUsed: p.used,
          tripSince: nowIso,
          resetsAt: resetsAt,
          at: nowIso,
        };
        return;
      }
      const prevReset = Date.parse(e.resetsAt || '');
      const newReset = Date.parse(resetsAt || '');
      const later = Number.isFinite(prevReset) && Number.isFinite(newReset) && newReset - prevReset > ROLL_GAP_MS;
      if (later || p.used < e.tripUsed - EARLY_RESET_UNITS) {
        e.odometer = e.odometer + e.tripUsed;
        e.tripUsed = p.used;
        e.tripSince = nowIso;
      } else {
        e.tripUsed = Math.max(e.tripUsed, p.used);
      }
      e.unit = p.unit;
      e.resetsAt = resetsAt || e.resetsAt || null;
      e.at = nowIso;
    });
    atomicWrite(file(ctx), JSON.stringify(doc, null, 2) + '\n', 0o600);
  } catch {
    /* the counter never breaks pools */
  }
}

// Read only: adds odometer, trip and tripSince to every counted row that has an entry.
function annotate(ctx, pools) {
  try {
    const st = load(ctx);
    if (!st.doc) return pools;
    (pools || []).forEach(function (p) {
      if (!counted(p)) return;
      const e = st.doc.pools[keyOf(p)];
      if (!e || typeof e.tripUsed !== 'number' || typeof e.odometer !== 'number') return;
      p.odometer = e.odometer + e.tripUsed;
      p.trip = e.tripUsed;
      p.tripSince = e.tripSince;
    });
  } catch {
    /* no annotation */
  }
  return pools;
}

export { update, annotate, ODOMETER_FILE };
