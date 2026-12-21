// @ts-check
// FAB-4806: classify a gitleaks finding over MASKED embedding input without ever carrying its value.
// The only things that leave this module: the rule id, a key name and a shape class from fixed
// lists, and a boolean. No substring, length or digest of the matched value.

const SHAPES = ['pem', 'sk-', 'ghp_', 'AKIA', 'xox', 'uuid', 'hex32', 'base64', 'other'];
const MARKER_RE = /fake|example|placeholder|dummy|changeme|your[_-]|xxxx|<[^<>\s]{1,40}>|\[redacted/i;
// A name (a quote after it may be escaped), an assignment, and where the value starts, maybe on the next line.
const ASSIGN_RE = /([A-Za-z_][A-Za-z0-9_.-]{0,63})[\\"'`\s]{0,8}(?:\|\||\?=|[:=>])+[\\"'`\s]{0,32}(?=[^\\"'`\s])/g;
const VALUE_RE = /[^\s"'`,;)}\]\\&]+/y;
// A variable name: words in one case with a separator, or camelCase. Random text of that length is not written so.
const IDENTIFIER_RE = /^(?:[A-Z0-9]+(?:[_-][A-Z0-9]+)+|[a-z0-9]+(?:[_-][a-z0-9]+)+|[A-Z]?[a-z]+(?:[A-Z][a-z]+)+)$/;
// The only names a row can hold. A name is reported as one of these, never as text taken from the line, so no part of a
// value can get out through it.
const KEY_NAMES = [
  'private_key',
  'access_key',
  'secret_key',
  'client_secret',
  'api_key',
  'api_token',
  'api_secret',
  'auth_token',
  'auth_key',
  'access_token',
  'refresh_token',
  'id_token',
  'session_token',
  'session_key',
  'session_id',
  'signing_key',
  'encryption_key',
  'public_key',
  'cache_key',
  'key_id',
  'apikey',
  'authtoken',
  'accesskey',
  'secretkey',
  'accesstoken',
  'authorization',
  'password',
  'passwd',
  'passphrase',
  'credentials',
  'credential',
  'creds',
  'bearer',
  'cookie',
  'secret',
  'token',
  'auth',
  'access',
  'api',
  'key',
];
const SUMMARY_MAX_ROWS = 5000;
const TOKEN_RE = /[A-Za-z0-9][A-Za-z0-9_+/=.-]{15,}/g;

/**
 * The credential word a name holds as whole words (`OPENAI_API_KEY` -> `api_key`, `authToken` -> `auth_token`).
 * @param {string} name - Text left of an assignment.
 * @returns {string | null} An entry of KEY_NAMES, or null.
 */
function keyNameOf(name) {
  const words =
    '_' +
    name
      .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
      .replace(/[^A-Za-z0-9]+/g, '_')
      .toLowerCase() +
    '_';
  return KEY_NAMES.find((k) => words.indexOf('_' + k + '_') !== -1) || null;
}

/**
 * The entry of KEY_NAMES to report for the text left of an assignment. A name that is itself long or token-like could be a
 * value: it gives null.
 * @param {string | null} name - Text left of an assignment.
 * @returns {string | null}
 */
function reportedName(name) {
  if (name === null || name.length > 40) return null;
  const shape = shapeOf(name);
  return shape === 'other' || (shape === 'base64' && IDENTIFIER_RE.test(name)) ? keyNameOf(name) : null;
}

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
 * @param {string} line - the masked text line, or lines, the finding sits on (kept in memory only).
 * @param {number} startCol - 1-based column where the finding starts (may be missing).
 * @param {number} endCol - 1-based column of its last character (may be missing).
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
  // The finding's own assignment. A rule's match starts at the value or at the name; then that name is meant. When it
  // starts inside a value, the last name before it is, and else the first one after it. Names are looked for in values
  // too: in `https://host/p?api_key=...` the value of `https` holds the pair that counts. When the match starts where a
  // value does, that assignment is it, whatever `=` or `:` the value holds, unless a key name starts there (`log: api_key=`).
  const headFrom = Math.max(0, from - 90);
  const head = text.slice(headFrom, to);
  let best = null;
  ASSIGN_RE.lastIndex = 0;
  while ((m = ASSIGN_RE.exec(head)) !== null) {
    const cur = { name: m[1], at: headFrom + m.index, value: ASSIGN_RE.lastIndex };
    const valueAt = headFrom + cur.value;
    if (valueAt > from) {
      const atValue = best !== null && headFrom + best.value === from;
      if (!best || (cur.at === from && (!atValue || reportedName(cur.name) !== null))) best = cur;
      break;
    }
    VALUE_RE.lastIndex = cur.value;
    const v = VALUE_RE.exec(head);
    if (v && headFrom + cur.value + v[0].length > from) best = cur;
  }
  if (best) {
    keyName = best.name;
    VALUE_RE.lastIndex = best.value;
    m = VALUE_RE.exec(head);
    value = m ? m[0] : null;
  }
  if (value === null) {
    TOKEN_RE.lastIndex = 0;
    let longest = '';
    while ((m = TOKEN_RE.exec(region)) !== null) if (m[0].length > longest.length) longest = m[0];
    value = longest || null;
  }
  let shape = value === null ? 'other' : shapeOf(value);
  if (/private-key/i.test(rid) || /-----(?:BEGIN|END) /.test(region)) shape = 'pem';
  return { ruleId: rid, keyName: reportedName(keyName), shape: shape, nearMarker: MARKER_RE.test(near) };
}

/**
 * The lines of a gitleaks finding and its columns in them, for classifyFinding. gitleaks counts columns in bytes, and from
 * the newline before the line on every line but the first.
 * @param {string[]} lines - all lines of the scanned text.
 * @param {{StartLine?: number, EndLine?: number, StartColumn?: number, EndColumn?: number}} f - a gitleaks finding.
 * @returns {{text: string, startCol: number, endCol: number}} in memory only, never part of a result.
 */
function findingRegion(lines, f) {
  const first = Number(f.StartLine);
  const last = Math.max(first, Number(f.EndLine) || first);
  const column = (lineNo, col) =>
    Buffer.from(lines[lineNo - 1] || '', 'utf8')
      .subarray(0, Math.max(0, lineNo > 1 ? col - 1 : col))
      .toString('utf8').length;
  const before = lines.slice(first - 1, last - 1).reduce((n, l) => n + l.length + 1, 0);
  const startCol = column(first, Number(f.StartColumn) - 1) + 1;
  const endCol = before + column(last, Number(f.EndColumn));
  return { text: lines.slice(first - 1, last).join('\n'), startCol: startCol, endCol: endCol };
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
 * An aggregated finding list that stays small however long the run is: one row per distinct (rule, chunk, key, shape,
 * marker) with a count, at most `max` rows. Findings past that are only counted, in `dropped`.
 * @param {number} [max] - Most rows to keep.
 * @returns {{ add: (r: SafeFinding) => void, rows: () => (SafeFinding & { count: number })[], dropped: () => number }}
 */
function createSummary(max) {
  const limit = max && max > 0 ? max : SUMMARY_MAX_ROWS;
  const map = new Map();
  let dropped = 0;
  return {
    add: function (r) {
      const k = [r.ruleId, r.chunkId, r.keyName, r.shape, r.nearMarker].join('\u0000');
      const cur = map.get(k);
      if (cur) cur.count++;
      else if (map.size < limit) map.set(k, Object.assign({ count: 1 }, r));
      else dropped++;
    },
    rows: function () {
      const by = (x, y) => (x < y ? -1 : x > y ? 1 : 0);
      return Array.from(map.values()).sort(
        (a, b) =>
          by(a.ruleId, b.ruleId) ||
          by(a.chunkId || '', b.chunkId || '') ||
          by(a.keyName || '', b.keyName || '') ||
          b.count - a.count ||
          by(a.shape, b.shape) ||
          by(a.nearMarker, b.nearMarker),
      );
    },
    dropped: () => dropped,
  };
}

export { classifyFinding, findingRegion, chunkAt, createSummary, shapeOf, SHAPES, KEY_NAMES };
