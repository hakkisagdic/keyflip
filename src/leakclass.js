// @ts-check
// FAB-4806: classify a gitleaks finding over MASKED embedding input without ever carrying its value.
// The only things that leave this module: the rule id, the key name left of the assignment, a shape class from a
// fixed list, and a boolean. No substring, length or digest of the matched value.

const SHAPES = ['pem', 'sk-', 'ghp_', 'AKIA', 'xox', 'uuid', 'hex32', 'base64', 'other'];
const MARKER_RE = /fake|example|placeholder|dummy|changeme|your[_-]|xxxx|<[^<>\s]{1,40}>|\[redacted/i;
const ASSIGN_RE = /([A-Za-z_][A-Za-z0-9_.-]{0,63})["']?[ \t]*(?::=|=>|[:=])+[ \t]*["']?([^\s"',;)}\]]+)/g;
const TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_+/=.-]{15,}/g;

function shapeOf(value) {
  if (/^sk-/.test(value)) return 'sk-';
  if (/^gh[pousr]_/.test(value) || /^github_pat_/.test(value)) return 'ghp_';
  if (/^(?:AKIA|ASIA)[0-9A-Z]{8,}/.test(value)) return 'AKIA';
  if (/^xox[a-z]-/.test(value)) return 'xox';
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)) return 'uuid';
  if (/^[0-9a-f]{32,}$/i.test(value)) return 'hex32';
  if (/^[A-Za-z0-9+/_-]{20,}={0,2}$/.test(value)) return 'base64';
  return 'other';
}

/**
 * @param {string} line - the masked text line the finding sits on (kept in memory only).
 * @param {number} startCol - gitleaks StartColumn (1-based, may be missing).
 * @param {number} endCol - gitleaks EndColumn (may be missing).
 * @param {string} ruleId - gitleaks rule id.
 * @returns {{ruleId: string, keyName: string|null, shape: string, nearMarker: boolean}} safe fields only.
 */
function classifyFinding(line, startCol, endCol, ruleId) {
  const text = typeof line === 'string' ? line : '';
  const rid = /^[a-z0-9][a-z0-9._-]{0,63}$/i.test(String(ruleId || '')) ? String(ruleId) : 'unknown';
  let from = 0;
  let to = text.length;
  if (Number.isInteger(startCol) && Number.isInteger(endCol) && startCol >= 1 && endCol >= startCol) {
    from = Math.max(0, startCol - 1);
    to = Math.min(text.length, endCol);
  }
  const region = text.slice(from, to);
  const near = text.slice(Math.max(0, from - 80), Math.min(text.length, to + 80));
  let keyName = null;
  let value = null;
  let m;
  ASSIGN_RE.lastIndex = 0;
  while ((m = ASSIGN_RE.exec(region)) !== null) {
    keyName = m[1];
    value = m[2];
  }
  if (value === null) {
    // The match region can start inside the value: look for the assignment just before it.
    ASSIGN_RE.lastIndex = 0;
    const head = text.slice(Math.max(0, from - 90), to);
    while ((m = ASSIGN_RE.exec(head)) !== null) {
      keyName = m[1];
      value = m[2];
    }
  }
  if (value === null) {
    TOKEN_RE.lastIndex = 0;
    let best = '';
    while ((m = TOKEN_RE.exec(region)) !== null) if (m[0].length > best.length) best = m[0];
    value = best || null;
  }
  let shape = value === null ? 'other' : shapeOf(value);
  if (/private-key/i.test(rid) || /-----(?:BEGIN|END) /.test(region)) shape = 'pem';
  // A key name that is itself long or token-like could be a value: drop it.
  if (keyName !== null && (keyName.length > 40 || shapeOf(keyName) !== 'other' || /[0-9]{6,}/.test(keyName))) {
    keyName = null;
  }
  return { ruleId: rid, keyName: keyName, shape: shape, nearMarker: MARKER_RE.test(near) };
}

/**
 * Find the chunk a finding line belongs to.
 * @param {Array<{id: string, start: number, end: number}>} index - sorted line ranges of one batch file.
 * @param {number} line - 1-based line.
 * @returns {number} index into `index`, or -1.
 */
function chunkAt(index, line) {
  let lo = 0;
  let hi = index.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (line < index[mid].start) hi = mid - 1;
    else if (line > index[mid].end) lo = mid + 1;
    else return mid;
  }
  return -1;
}

/**
 * A classified finding: names and shapes only, never a value.
 * @typedef {{ ruleId: string, chunkId?: string, keyName: string | null, shape: string, nearMarker: boolean }} SafeFinding
 */

/**
 * Safe, aggregated finding list: one row per distinct (rule, chunk, key, shape, marker) with a count.
 * @param {SafeFinding[]} rows - classifyFinding results plus chunkId.
 * @returns {(SafeFinding & { count: number })[]} rows sorted for stable output.
 */
function summarize(rows) {
  const map = new Map();
  for (const r of rows) {
    const k = [r.ruleId, r.chunkId, r.keyName, r.shape, r.nearMarker].join('\u0000');
    const cur = map.get(k);
    if (cur) cur.count++;
    else map.set(k, Object.assign({ count: 1 }, r));
  }
  return Array.from(map.values()).sort((a, b) =>
    (a.ruleId + a.chunkId + a.keyName).localeCompare(b.ruleId + b.chunkId + b.keyName),
  );
}

export { classifyFinding, chunkAt, summarize, shapeOf, SHAPES };
