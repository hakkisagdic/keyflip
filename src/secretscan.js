// @ts-check
// Secret SCANNER / REDACTOR — the "never carry a secret" net that every outbound
// or versioned surface runs text through (router prompts, checkpoints, rules,
// project context, brain/Gemini payloads, agent config carry, ctx sync, codexbar).
//
// Two complementary strategies:
//   1. SHAPE  — SECRET_PATTERNS match known token formats (sk-ant-…, AKIA…, JWTs,
//      PEM private-key blocks, …) anywhere in free text.
//   2. KEY    — isCredentialKey() flags a config KEY name (password/token/secret/…)
//      so its value is dropped even when the value itself has no tell-tale shape.
//      isEnvRefOrEmpty() spares placeholders (`${FOO}`, "", <your-key>) from redaction.
//
// Redaction always errs BROAD: a false-positive redaction is harmless, a missed
// secret is a leak. Paths to secret FILES live in secretpaths.js — different concern.

/**
 * @typedef {{ label: string, re: RegExp, validate?: (match: string) => boolean, proseSkip?: boolean, spans?: (text: string) => { start: number, end: number }[] }} SecretPattern
 */

/**
 * @typedef {{ text: string, count: number }} RedactResult
 */

/**
 * @typedef {{ text: string, count: number, byLabel: Record<string, number> }} MaskSecretsResult
 */

const REDACTED = '«keyflip_redacted»';
const SECRET_MARKER = '[REDACTED:secret]';
/** @type {number} */
const PATTERN_VERSION = 7; // Bump whenever SECRET_PATTERNS changes.

/**
 * Build a case-insensitive regex fragment using character classes so callers that compile
 * `new RegExp(p.re.source, 'g')` without `p.re.flags` stay case-insensitive.
 * @param {string} word - ASCII letters to expand.
 * @returns {string}
 */
function ci(word) {
  return String(word).replace(/[A-Za-z]/g, function (c) {
    return '[' + c.toUpperCase() + c.toLowerCase() + ']';
  });
}

/**
 * Compute Shannon entropy (bits per character) of a string.
 * @param {string | null | undefined} s
 * @returns {number}
 */
function shannonEntropy(s) {
  const str = String(s == null ? '' : s);
  const len = str.length;
  if (!len) return 0;
  /** @type {Record<string, number>} */
  const freq = Object.create(null);
  for (let i = 0; i < len; i++) {
    const ch = str.charAt(i);
    freq[ch] = (freq[ch] || 0) + 1;
  }
  let h = 0;
  for (const ch of Object.keys(freq)) {
    const p = freq[ch] / len;
    h -= p * Math.log2(p);
  }
  return h;
}

const CURL_HEADER_NAMES = [
  ci('authorization'),
  ci('proxy') + '-' + ci('authorization'),
  ci('x') + '-' + ci('api') + '-' + ci('key'),
  ci('api') + '-' + ci('key'),
  ci('x') + '-' + ci('auth') + '-' + ci('token'),
  ci('x') + '-' + ci('access') + '-' + ci('token'),
  ci('x') + '-' + ci('secret') + '-' + ci('key'),
  ci('x') + '-' + ci('api') + '-' + ci('token'),
].join('|');
const CURL_AUTH_SCHEMES = [ci('bearer'), ci('basic'), ci('token'), ci('apikey'), ci('digest')].join('|');
const CURL_HDR_PREFIX = '(?:^|[\\s;|&(])(?:-H[ \\t]{1,8}|--header(?:=|[ \\t]{1,8}))';
const CURL_HDR_VAL_GUARD =
  '(?!(?:(?:' + CURL_AUTH_SCHEMES + ')[ \\t]{1,8})?(?:[$<[«]|' + ci('your') + '[-_]|' + ci('changeme') + '))';
const CURL_AUTH_HEADER_RE = new RegExp(
  '(?<=' +
    CURL_HDR_PREFIX +
    '"(?:' +
    CURL_HEADER_NAMES +
    ')[ \\t]{0,4}:[ \\t]{0,8})' +
    CURL_HDR_VAL_GUARD +
    '[^ \\t"\\r\\n][^"\\r\\n]*' +
    '|' +
    '(?<=' +
    CURL_HDR_PREFIX +
    "'(?:" +
    CURL_HEADER_NAMES +
    ')[ \\t]{0,4}:[ \\t]{0,8})' +
    CURL_HDR_VAL_GUARD +
    "[^ \\t'\\r\\n][^'\\r\\n]*",
);

const GENERIC_KEY_PARTS = [
  ci('api') + '[_-]?' + ci('key'),
  ci('access') + '[_-]?' + ci('key'),
  ci('client') + '[_-]?' + ci('secret'),
  ci('private') + '[_-]?' + ci('key'),
  ci('signing') + '[_-]?' + ci('key'),
  ci('secret'),
  ci('token'),
  ci('pass') + '(?:' + ci('word') + '|' + ci('wd') + '|' + ci('phrase') + ')',
  ci('auth'),
  ci('credential'),
].join('|');
const SAFE_KEY_SUFFIX = [
  ci('url'),
  ci('uri'),
  ci('type'),
  ci('name'),
  ci('path'),
  ci('file'),
  ci('dir'),
  ci('id'),
  ci('mode'),
  ci('scheme'),
  ci('method'),
  ci('provider'),
  ci('count'),
  ci('limit'),
  ci('budget'),
  ci('usage'),
  ci('label'),
  ci('prefix'),
  ci('suffix'),
  ci('format'),
  ci('length'),
  ci('size'),
  ci('status'),
  ci('state'),
  ci('error'),
  ci('message'),
  ci('reason'),
  ci('env'),
  ci('var'),
].join('|');
const GENERIC_API_KEY_RE = new RegExp(
  '(?<=(?:^|[^A-Za-z0-9_])["\']?[A-Za-z0-9_.-]{0,32}(?:' +
    GENERIC_KEY_PARTS +
    ')[A-Za-z0-9_.-]{0,16}(?<!(?:_|-|[a-z])(?:' +
    SAFE_KEY_SUFFIX +
    '))["\']?[ \\t]{0,8}(?:=>|:=|(?<![=!<>])=(?!=)|(?<!:):(?!:))[ \\t]{0,8}["\']?)' +
    '(?!' +
    ci('process') +
    '\\.' +
    ci('env') +
    '\\.|' +
    ci('your') +
    '[-_]|' +
    ci('changeme') +
    '|' +
    ci('xxx') +
    '+|' +
    ci('https') +
    '?://)' +
    '[A-Za-z0-9_.~+/-]{16,}={0,2}(?![A-Za-z0-9_.~+/-])',
);

// ---- PEM fragments (FAB-4806) -------------------------------------------------------------------
// A private key can be cut by a chunk boundary, so one chunk holds only the BEGIN header plus the first body lines, and
// another only the last body lines plus the END line. The body then appears in the forms transcripts and tool output
// give it: real newlines, escaped newlines (\n, \r\n, \r, and nested JSON escapes of them), lines flattened to spaces,
// indented, quoted (`> `), diff (`+`, `-`, ` `), commented (`#`, `//`, ` * `), numbered (`  2\t`, `2:`, `2|`, `  2→`),
// grep output (`file:2:`) and string-concatenated lines. Everything here is a single linear walk: find the header lines,
// then walk over body pieces within PEM_WINDOW characters; nothing rescans text it already walked.
const NEVER_MATCHES = /(?!)/;
const PEM_WINDOW = 32768;
const PEM_HEADER_RE = /-----(BEGIN|END) (?:[A-Z0-9]+ ){0,4}PRIVATE KEY-----/g;
// A line ends at a newline, real or escaped, or where one quoted string is joined to the next (`"a" + "b"`, `"a", "b"`).
const PEM_QUOTE = '\\\\{0,8}["\'`]';
const PEM_JOIN = PEM_QUOTE + '[ \\t]{0,16}[,+.][ \\t]{0,16}(?=' + PEM_QUOTE + ')';
const PEM_ESC_NL = '(?:\\\\{1,8}r)?\\\\{1,8}n|\\\\{1,8}r'; // \n, \r\n, or \r alone
const PEM_SEP = PEM_ESC_NL + '|\\r?\\n|\\r|' + PEM_JOIN;
const PEM_JOIN_BACK_RE = /\\{0,8}["'`][ \t]{0,16}[,+.][ \t]{0,16}(\\{0,8}["'`])$/;
// One base64 character; some JSON writers escape the slash.
const PEM_B64 = '(?:[A-Za-z0-9+/]|\\\\{1,8}/)';
// What can stand before a body line, read left to right without going back (see pemPrefixEnd): comment, quote and diff
// marks with spaces, an opening quote, then `file:` and a line number, then marks again, then an opening quote.
const PEM_MARKS_RE = /(?:[#*>|+ \t\u2192-]|\/\/|\\{1,8}t)*/y;
// `file:` looks like a setting (`path:`) or an object key (`"next":`), so it counts only before a line number, when the
// header's own line has it too, or before a run that looks like body (pemHoldsBody; an object key needs 40 characters) or
// a header field.
const PEM_FILE_RE = /[^\s:"'`\\,{}[\]]{1,200}:/y;
// `grep -A` and `-B` write `file-12-` or `file-`; a body line holds no dash, a word or a date can (`release-12-notes`), so
// this counts only next to a header line of the same file, or before a run that looks like body.
const PEM_DASHED_RE = /([^\s:"'`\\,{}[\]]{1,200})-\d{1,6}-/y;
const PEM_FILE_DASH_RE = /([^\s:"'`\\,{}[\]]{1,200})-/y;
// The same before a header field, whose own dash is no part of the file name.
const PEM_FIELD_DASH_RE = /([^\s:"'`\\,{}[\]]{1,200}?)-(?=(?:Proc-Type|DEK-Info):)/iy;
const PEM_NAME_RE = /[^\s:]{1,200}:/y;
const PEM_LINE_NO_RE = /\d{1,6} {0,8}(?:[:|\t→-]|\\{1,8}t)/y;
const PEM_OPEN_RE = new RegExp(PEM_QUOTE, 'y');
const PEM_SUFFIX = '((?:' + PEM_QUOTE + ')?(?:[ \\t]*[+,;])?[ \\t]*\\\\{0,8})$';
// These are matched from the end of the prefix.
const PEM_LINE_RE = new RegExp('(' + PEM_B64 + '+={0,2})' + PEM_SUFFIX, 'y');
// A whole body on one line, its newlines turned into spaces.
const PEM_SPACED_RE = new RegExp('((?:' + PEM_B64 + '{16,}[ \\t]+)+' + PEM_B64 + '+={0,2})' + PEM_SUFFIX, 'y');
const PEM_DECOR_RE = /={0,2}[ \t>|+"'`,;\\#*-]*$/y; // `==` alone: padding that did not fit on the line before
// Body runs at the start of a line that goes on with other text.
const PEM_LEAD_RE = new RegExp(
  PEM_B64 + '{40,}={0,2}(?:[ \\t]+' + PEM_B64 + '{40,}={0,2})*(?:[ \\t]+' + PEM_B64 + '{1,76}={1,2})?',
  'y',
);
// The short last body line when other text follows it directly: ended by its own padding, by a closing mark, or with
// a digit, `+`, `/` or an inner capital in it, which an ordinary word does not have.
const PEM_MIXED = '(?=[A-Za-z]*(?:[0-9+/]|[a-z][A-Z]))' + PEM_B64 + '{4,76}';
const PEM_LAST_RE = new RegExp(
  '(?:' +
    PEM_B64 +
    '{1,76}={1,2}|' +
    PEM_B64 +
    '{1,76}(?=' +
    PEM_QUOTE +
    '|[<)\\]}])|' +
    PEM_MIXED +
    '(?![A-Za-z0-9_.:+/-]))',
  'y',
);
// The same at the other end: a short first body line right after an opening mark, or a mixed word after a space.
const PEM_FIRST_RE = new RegExp(
  '(?:[>(\\[{"\'`](' + PEM_B64 + '{1,76}={0,2})|[ \\t](' + PEM_MIXED + '={0,2}))' + PEM_SUFFIX,
);
const PEM_OBJECT_KEY_RE = new RegExp(PEM_QUOTE + '[ \\t]{0,16}:', 'y'); // `name": `, never a body piece
const PEM_KEYED_RE = new RegExp(PEM_QUOTE + '[ \\t]{0,16}:'); // the same anywhere before a body piece
const PEM_MIXED_WORD_RE = /[0-9+/=]|[a-z][A-Z]/;
// Three body lines in a row on one line, with other text around them.
const PEM_SPACED_RUN_RE = new RegExp(
  '(?<![A-Za-z0-9+/])(?:' + PEM_B64 + '{56,76}={0,2}[ \\t]+){2}' + PEM_B64 + '{56,76}(?![A-Za-z0-9+/])',
);
// The body run a line starts with, and the one it ends with.
const PEM_FIRST_RUN_RE = new RegExp('(' + PEM_B64 + '+)={0,2}(?![A-Za-z0-9+/=])', 'y');
const PEM_FINAL_RUN_RE = new RegExp('(?:(?<![A-Za-z0-9+/\\\\])|(?<=\\\\t))(' + PEM_B64 + '+)={0,2}' + PEM_SUFFIX);
const PEM_HEAD_LINE_RE = /(?:Proc-Type|DEK-Info):/iy;
const PEM_LONG_RE = new RegExp(PEM_B64 + '{16,40}', 'y');
const PEM_RUN_RE = new RegExp(PEM_B64 + '+={0,2}', 'g');

/**
 * Split text[from..to) into line segments at real or escaped newlines.
 * @param {string} win - The text window.
 * @returns {{ start: number, end: number }[]} Segment bounds relative to the window.
 */
function pemSegments(win) {
  const segs = [];
  const re = new RegExp(PEM_SEP, 'g');
  let pos = 0;
  let m;
  while ((m = re.exec(win)) !== null) {
    segs.push({ start: pos, end: m.index });
    pos = m.index + m[0].length;
  }
  segs.push({ start: pos, end: win.length });
  return segs;
}

// Characters in a base64 run, an escaped slash counted as one.
const pemRunLength = (run) => run.replace(/\\+\//g, '/').length;
// A run of `n` characters is a body line of 56 to 76 characters when some of the `marks` characters next to it (a diff
// `+`, or base64 of the line itself) may or may not belong to it.
const isBodyLineLength = (n, marks) => n <= 76 && n + (marks || 0) >= 56;

/**
 * Match a sticky regex at one position.
 * @param {RegExp} re - A regex with the `y` flag.
 * @param {string} s - Text.
 * @param {number} at - Position.
 * @returns {RegExpExecArray | null}
 */
function matchAt(re, s, at) {
  re.lastIndex = at;
  return re.exec(s);
}

/**
 * Where the body can start on a line: after marks, `file:`, a line number, marks and an opening quote. One pass, no
 * backtracking, so a line of any length made of marks costs linear time.
 * @param {string} s - The segment text.
 * @param {{ file: string, keyed?: boolean }} [seen] - The file name `grep` writes before the lines around this one (a new
 *   one is written into it); `keyed`: the key's lines are the values of an object, one each.
 * @returns {number}
 */
function pemPrefixEnd(s, seen) {
  const skip = (re, at) => {
    const m = matchAt(re, s, at);
    return m ? at + m[0].length : at;
  };
  const open = (at) => skip(PEM_OPEN_RE, skip(PEM_MARKS_RE, at));
  const first = skip(PEM_MARKS_RE, 0);
  const own = skip(PEM_OPEN_RE, first);
  const bodyAt = (at) => {
    const run = matchAt(PEM_LONG_RE, s, at);
    return (run !== null && pemHoldsBody(run[0], 16)) || matchAt(PEM_HEAD_LINE_RE, s, at) !== null;
  };
  if (seen && seen.file && s.startsWith(seen.file, own)) {
    const at = own + seen.file.length;
    if (s[at] === ':' || s[at] === '-') return open(skip(PEM_LINE_NO_RE, at + 1));
  }
  // A file name can hold `-12-` itself, so the first form that is followed by body counts, not the first that matches.
  for (const re of [PEM_DASHED_RE, PEM_FIELD_DASH_RE, PEM_FILE_DASH_RE]) {
    const dashed = matchAt(re, s, own);
    const at = dashed ? open(own + dashed[0].length) : 0;
    if (!dashed || !bodyAt(at)) continue;
    if (seen) seen.file = dashed[1];
    return at;
  }
  const numbered = skip(PEM_LINE_NO_RE, own);
  if (numbered > own) return open(numbered);
  const file = skip(PEM_FILE_RE, own);
  if (file > own) {
    const line = skip(PEM_LINE_NO_RE, file);
    if (line > file) {
      if (seen) seen.file = s.slice(own, file - 1);
      return open(line);
    }
  }
  const named = skip(PEM_NAME_RE, first);
  if (named > first) {
    const at = open(skip(PEM_LINE_NO_RE, named));
    const run = matchAt(PEM_LONG_RE, s, at);
    const field = seen && seen.keyed && PEM_KEYED_RE.test(s.slice(0, at));
    if (field || (run && pemHoldsBody(run[0], file > own ? 16 : 40)) || matchAt(PEM_HEAD_LINE_RE, s, at)) {
      if (seen && file > own) seen.file = s.slice(own, file - 1);
      return at;
    }
  }
  return own;
}

/**
 * The file name in the `grep` prefix of a header's own line (`file:`, `file:12:`, `file-12-`, `file-`).
 * @param {string} s - The text between the start of the line and the header.
 * @returns {string} The name, or '' when other text stands there.
 */
function pemLineFile(s) {
  const end = (re, at) => {
    const m = matchAt(re, s, at);
    return m ? at + m[0].length : at;
  };
  const from = end(PEM_OPEN_RE, end(PEM_MARKS_RE, 0));
  const dashed = matchAt(PEM_DASHED_RE, s, from);
  if (dashed && matchAt(PEM_DECOR_RE, s, from + dashed[0].length)) return dashed[1];
  for (const re of [PEM_FILE_RE, PEM_FILE_DASH_RE]) {
    const file = end(re, from);
    if (file > from && matchAt(PEM_DECOR_RE, s, end(PEM_LINE_NO_RE, file))) return s.slice(from, file - 1);
  }
  return '';
}

/**
 * `+` and `/` are diff and comment marks, and base64 characters too: how many of them stand right before a run.
 * @param {string} s - The segment text.
 * @param {number} from - Where the run starts.
 * @returns {number}
 */
function pemEatenMarks(s, from) {
  let i = from;
  while (i > 0 && (s[i - 1] === '+' || s[i - 1] === '/')) i--;
  return from - i;
}

/**
 * Classify one segment: a base64 body piece (the length of its first run, where the piece starts and ends in the
 * segment, and how many of its runs are 56 to 76 characters long), a decoration-only or empty line, or something else
 * (null).
 * @param {string} s - The segment text.
 * @param {{ file: string, keyed?: boolean }} [seen] - See pemPrefixEnd.
 * @returns {{ piece: boolean, len?: number, trim?: number, end?: number, full?: number } | null}
 */
function pemClassify(s, seen) {
  const at = pemPrefixEnd(s, seen);
  if (matchAt(PEM_DECOR_RE, s, at)) return { piece: false };
  const m = matchAt(PEM_LINE_RE, s, at) || matchAt(PEM_SPACED_RE, s, at);
  if (!m) return null;
  let trim = 0;
  while (trim < s.length && (s[trim] === ' ' || s[trim] === '\t')) trim++;
  const tokens = m[1].split(/[ \t]+/);
  const end = s.length - m[2].length;
  const lens = tokens.map(pemRunLength);
  const marks = pemEatenMarks(s, at);
  const full = lens.filter((n, i) => isBodyLineLength(n, i === 0 ? marks : 0)).length;
  return { piece: true, len: lens[0] + marks, trim: trim, end: end, full: full };
}

/**
 * Where the body runs at the end of a line start, when other text stands before them on that line. The last run may be
 * short (a key's last line); the ones before it need 40 characters, or 16 and a digit, `+`, `/`, `=` or inner capital, so
 * ordinary words never count. A shorter one counts where the text starts: there a chunk boundary can have cut a full line.
 * @param {string} t - Text.
 * @param {number} lo - Start of the line.
 * @param {number} end - Exclusive end of the line.
 * @returns {number} The start index, or -1 when the line does not end in body runs.
 */
function pemTrailStart(t, lo, end) {
  const isBody = (c, next) =>
    (c >= 65 && c <= 90) || // A-Z
    (c >= 97 && c <= 122) || // a-z
    (c >= 47 && c <= 57) || // / 0-9
    c === 43 || // +
    c === 61 || // =
    (c === 92 && (next === 47 || next === 92)); // an escaped slash
  const textEnd = pemTrimEnd(t, lo, end);
  let found = -1;
  let full = false; // a run of 40 characters was seen
  let i = end;
  for (;;) {
    while (i > lo && (t.charCodeAt(i - 1) === 32 || t.charCodeAt(i - 1) === 9)) i--;
    let j = i;
    while (j > lo && isBody(t.charCodeAt(j - 1), t.charCodeAt(j))) j--;
    const last = i === textEnd;
    const least = last || (j === 0 && found >= 0) ? 4 : 16;
    const run = t.slice(j, i);
    // The rest of a full line at the start of the text: before full lines, or when it looks like body itself.
    const cut = j === 0 && ((full && i - j >= 8) || pemHoldsBody(run, 8));
    if (i - j >= 40) full = true;
    if (i - j >= 40 || cut || (i - j >= least && i - j <= 76 && PEM_MIXED_WORD_RE.test(run))) found = j;
    else if (i === j || !last) return found;
    if (j === lo) return found;
    const before = t.charCodeAt(j - 1);
    if (before !== 32 && before !== 9) return found;
    i = j;
  }
}

/**
 * `end` without the spaces and tabs before it.
 * @param {string} t - Text.
 * @param {number} lo - Lowest index.
 * @param {number} end - Exclusive end.
 * @returns {number}
 */
function pemTrimEnd(t, lo, end) {
  while (end > lo && (t.charCodeAt(end - 1) === 32 || t.charCodeAt(end - 1) === 9)) end--;
  return end;
}

/**
 * True when a text holds a run that looks like key body and not like a word, a path, a ticket number or a hex hash: 40
 * characters in both cases, or `least` of them with a digit or an inner `+` as well, or padded base64 of a whole length.
 * A `/` proves nothing: names in both cases joined by it (`Cursor/Gemini/Codex`) are a path.
 * @param {string} s - What the walk took for body lines.
 * @param {number} least - Shortest run that counts.
 * @returns {boolean}
 */
function pemHoldsBody(s, least) {
  return (s.match(PEM_RUN_RE) || []).some((r) => {
    const both = /[a-z]/.test(r) && /[A-Z]/.test(r);
    const mixed = both && /[0-9]|\+[A-Za-z0-9]/.test(r);
    if (r.length >= 40) return mixed || (both && r.split('/').length < 4);
    const kinds = [/[a-z]/, /[A-Z]/, /[0-9+/]/].filter((re) => re.test(r)).length;
    return r.length >= least && (mixed || (kinds > 1 && r.endsWith('=') && r.length % 4 === 0));
  });
}

// The first line of a text starts inside a field or its name, not with the object itself.
const pemCutField = (s) => !/^[ \t]*[{[]/.test(s);

const PEM_ESC_SEP_RE = new RegExp(PEM_ESC_NL + '|' + PEM_JOIN, 'y');

/**
 * First line separator (real or escaped newline, or two joined strings) at or after `pos` and before `limit`.
 * @param {string} t - Text.
 * @param {number} pos - Start index.
 * @param {number} limit - Exclusive end index.
 * @returns {{ idx: number, len: number } | null}
 */
function pemNextSep(t, pos, limit) {
  const re = PEM_ESC_SEP_RE;
  for (let i = pos; i < limit; i++) {
    const c = t.charCodeAt(i);
    if (c === 10) return { idx: i, len: 1 };
    if (c === 13) return { idx: i, len: t.charCodeAt(i + 1) === 10 ? 2 : 1 };
    if (c === 92 || c === 34 || c === 39 || c === 96) {
      re.lastIndex = i;
      const m = re.exec(t);
      if (m) return { idx: i, len: m[0].length };
    }
  }
  return null;
}

/**
 * Walk backward from `end` (exclusive) to the previous line separator, not below `lo`.
 * @param {string} t - Text.
 * @param {number} end - Exclusive end of the current segment.
 * @param {number} lo - Lowest index to look at.
 * @returns {{ start: number, prevEnd: number }} Where the segment starts and where the segment before it ends (-1: none).
 */
function pemPrevSep(t, end, lo) {
  for (let i = end - 1; i >= lo; i--) {
    const c = t.charCodeAt(i);
    let j = -1; // last index of the content before the separator
    if (c === 10) {
      j = i - 1;
      if (j >= lo && t.charCodeAt(j) === 13) j--;
    } else if (c === 13) {
      j = i - 1;
    } else if ((c === 110 || c === 114) && i > lo && t.charCodeAt(i - 1) === 92) {
      // an escaped \n, \r\n or \r
      j = i - 1;
      let k = 0;
      while (j >= lo && t.charCodeAt(j) === 92 && k < 8) {
        j--;
        k++;
      }
      if (c === 110 && j > lo && t.charCodeAt(j) === 114 && t.charCodeAt(j - 1) === 92) {
        j--;
        k = 0;
        while (j >= lo && t.charCodeAt(j) === 92 && k < 8) {
          j--;
          k++;
        }
      }
    } else if (c === 34 || c === 39 || c === 96) {
      const from = Math.max(lo, i - 56);
      const m = PEM_JOIN_BACK_RE.exec(t.slice(from, i + 1));
      if (!m) continue;
      return { start: i + 1 - m[1].length, prevEnd: from + m.index };
    } else {
      continue;
    }
    return { start: i + 1, prevEnd: j + 1 };
  }
  return { start: lo, prevEnd: -1 };
}

/**
 * Find private-key fragments: `BEGIN` -> the header plus the body that follows it; `END` -> the body that precedes an END
 * line plus the END line; `BLOCK` -> a complete BEGIN..END block. Linear in the text length: the headers are found once,
 * and a walk never goes past the neighbouring header, so no character is walked twice.
 * @param {string} text - Input text.
 * @param {'BEGIN' | 'END' | 'BLOCK'} edge - Which fragment kind to find.
 * @returns {{ start: number, end: number }[]} Sorted, non-overlapping spans.
 */
function pemSpans(text, edge) {
  if (text.indexOf('PRIVATE KEY-----') === -1) return [];
  const hre = new RegExp(PEM_HEADER_RE.source, 'g');
  /** @type {{ start: number, end: number, begin: boolean }[]} */
  const heads = [];
  let h;
  while ((h = hre.exec(text)) !== null) {
    heads.push({ start: h.index, end: h.index + h[0].length, begin: h[1] === 'BEGIN' });
  }
  return pemWalk(text, heads, edge);
}

/**
 * The walk behind pemSpans, from header lines found already.
 * @param {string} text - Input text.
 * @param {{ start: number, end: number, begin: boolean, weak?: boolean }[]} heads - Header lines in text order; `weak`: only
 *   dashes are left of the header, so a piece next to it needs more than that to be taken for body.
 * @param {'BEGIN' | 'END' | 'BLOCK'} edge - Which fragment kind to find.
 * @returns {{ start: number, end: number }[]}
 */
function pemWalk(text, heads, edge) {
  const spans = [];
  if (edge === 'BLOCK') {
    let begin = -1;
    for (const x of heads) {
      if (x.begin) {
        if (begin < 0) begin = x.start;
      } else if (begin >= 0) {
        spans.push({ start: begin, end: x.end });
        begin = -1;
      }
    }
    return spans;
  }
  for (let k = 0; k < heads.length; k++) {
    const x = heads[k];
    if (x.begin !== (edge === 'BEGIN')) continue;
    let start = x.start;
    let end = x.end;
    let big = false; // a full body line was seen
    let short = false; // a short line next to the header was seen
    const from = Math.max(k > 0 ? heads[k - 1].end : 0, x.start - 300);
    const line = pemPrevSep(text, x.start, from);
    const ahead = text.slice(line.start, x.start);
    const seen = { file: pemLineFile(ahead), keyed: false };
    if (edge === 'BEGIN') {
      const limit = Math.min(x.end + PEM_WINDOW, k + 1 < heads.length ? heads[k + 1].start : text.length, text.length);
      let pos = x.end;
      for (;;) {
        const sep = pemNextSep(text, pos, limit);
        const segEnd = sep ? sep.idx : limit;
        const s = text.slice(pos, segEnd);
        const at = pemPrefixEnd(s, seen);
        if (!big && !short && (pemHoldsBody(s.slice(at), 40) || matchAt(PEM_HEAD_LINE_RE, s, at)))
          seen.keyed = PEM_KEYED_RE.test(s.slice(0, at));
        if (!big && matchAt(PEM_HEAD_LINE_RE, s, at)) {
          end = segEnd;
        } else {
          const c = pemClassify(s, seen);
          if (!c) {
            const last = big || !(short || x.weak);
            const lead = matchAt(PEM_LEAD_RE, s, at) || (last ? matchAt(PEM_LAST_RE, s, at) : null);
            if (lead && !matchAt(PEM_OBJECT_KEY_RE, s, at + lead[0].length)) end = pos + at + lead[0].length;
            break;
          }
          if (c.piece) {
            const small = (c.len || 0) < 16;
            // One short line right after the header is a cut body line, and full lines can follow it. A second one is text.
            if (small && !big && (short || (x.weak && segEnd < text.length))) break;
            end = pos + (c.end || 0);
            if (small && big) break; // a short last line closes the key
            if (small) short = true;
            else big = true;
          }
        }
        if (!sep) break;
        pos = sep.idx + sep.len;
      }
    } else {
      const lo = Math.max(k > 0 ? heads[k - 1].end : 0, x.start - PEM_WINDOW);
      let segEnd = x.start;
      let keyed = false; // the line below is the value of an object key
      if (line.prevEnd > lo && PEM_KEYED_RE.test(ahead)) {
        // The END line is a field's value; so are the key's lines when one of the two fields above it holds a full line.
        let at = line.prevEnd;
        for (let i = 0; i < 2 && at > lo && !seen.keyed; i++) {
          const field = pemPrevSep(text, at, lo);
          const s = text.slice(field.start, at);
          const body = pemPrefixEnd(s);
          const full = PEM_KEYED_RE.test(s.slice(0, body)) && pemHoldsBody(s.slice(body), 40);
          seen.keyed = full || (field.prevEnd < 0 && pemHoldsBody(s, pemCutField(s) ? 8 : 40));
          at = field.prevEnd;
        }
      }
      let sure = false; // the last word follows a masked body directly: it is the key's last line
      let least = 8; // for pemHoldsBody: a whole line counts sooner than the last word of a sentence
      for (;;) {
        const seg = pemPrevSep(text, segEnd, lo);
        const s = text.slice(seg.start, segEnd);
        const c = pemClassify(s, seen);
        if (!c) {
          const at = keyed ? -1 : pemTrailStart(text, seg.start, segEnd);
          if (keyed) {
            // The first field, after other text or without the start of its name.
            const back = Math.max(seg.start, segEnd - 160);
            const m = PEM_FINAL_RUN_RE.exec(text.slice(back, segEnd));
            if (m && pemHoldsBody(m[1], seg.prevEnd < 0 && pemCutField(s) ? 8 : 40)) start = back + m.index;
          } else if (at >= 0) {
            if (start === x.start) least = 16;
            sure = text
              .slice(Math.max(seg.start, at - 80), at)
              .trimEnd()
              .endsWith(SECRET_MARKER);
            start = at;
          } else if (start < x.start || !x.weak) {
            const back = Math.max(seg.start, segEnd - 160);
            const m = PEM_FIRST_RE.exec(text.slice(back, segEnd));
            if (m) start = back + m.index + 1;
          }
          break;
        }
        if (c.piece) {
          const at = pemPrefixEnd(s, seen);
          const own = PEM_KEYED_RE.test(s.slice(0, at));
          if (keyed && !own && seg.prevEnd >= 0) break; // above a key and its value stand other fields
          keyed = own;
          const small = (c.len || 0) < 16;
          // One short line right before the header is the key's last line. Another one is text, unless a boundary or a
          // shortened array can have cut a full line there: at the start of the text, or a quoted entry above full lines.
          const top = small && (big || short);
          if (top && seg.prevEnd >= 0 && !(big && !own && matchAt(PEM_OPEN_RE, s, c.trim || 0))) break;
          start = seg.start + (own ? at : c.trim || 0);
          if (top) break;
          if (small) short = true;
          else big = true;
        }
        if (seg.prevEnd < 0) break;
        segEnd = seg.prevEnd;
      }
      if (x.weak && !sure && !pemHoldsBody(text.slice(start, x.start), least)) start = x.start;
    }
    spans.push({ start: start, end: end });
  }
  return spans;
}

const PEM_KINDS = ['', 'RSA ', 'EC ', 'DSA ', 'OPENSSH ', 'ENCRYPTED ', 'ANY '];
const PEM_BEGIN_LINES = PEM_KINDS.map((k) => '-----BEGIN ' + k + 'PRIVATE KEY-----');
const PEM_END_LINES = PEM_KINDS.map((k) => '-----END ' + k + 'PRIVATE KEY-----');
const PEM_CUT_MAX = Math.max(...PEM_BEGIN_LINES.map((l) => l.length)) - 1;

// The longest start of the text that is the rest of a BEGIN line, and the longest end of the text that is the start of an
// END line. Compared with the header lines themselves: a dash of the line's own decoration (a removed diff line, a list
// item, `12-`) stands right before the header's dashes, and a greedy pattern would take it for a part of the header.
// Dashes alone (5 or fewer) count only when no longer run of dashes holds them, but for one decoration dash.
function pemCutStart(text) {
  for (let n = Math.min(PEM_CUT_MAX, text.length); n > 0; n--) {
    if (text[n - 1] !== '-') continue;
    const s = text.slice(0, n);
    if (PEM_BEGIN_LINES.some((l) => l.endsWith(s))) return n <= 5 && text[n] === '-' ? '' : s;
  }
  return '';
}
function pemCutEnd(text) {
  for (let at = Math.max(0, text.length - PEM_CUT_MAX); at < text.length; at++) {
    if (text[at] !== '-') continue;
    const s = text.slice(at);
    if (PEM_END_LINES.some((l) => l.startsWith(s)))
      return s.length <= 5 && text[at - 1] === '-' && text[at - 2] === '-' ? '' : s;
  }
  return '';
}

/**
 * Key body next to a header line that a chunk boundary cut in two: the text starts with the rest of a BEGIN line, or ends
 * with the start of an END line.
 * @param {string} text - Input text (one chunk).
 * @returns {{ start: number, end: number }[]}
 */
function pemCutSpans(text) {
  const spans = [];
  const a = pemCutStart(text);
  if (a) {
    const sp = pemWalk(text, [{ start: 0, end: a.length, begin: true, weak: a.length <= 5 }], 'BEGIN')[0];
    if (sp && sp.end > a.length) spans.push(sp);
  }
  const b = pemCutEnd(text);
  if (b) {
    // Of dashes alone nobody can say how many are the line's own (`13-`, `file-13-`): every split is tried, and the one
    // that finds the most body counts.
    const weak = b.length <= 5;
    let start = text.length;
    for (let n = weak ? 1 : b.length; n <= b.length; n++) {
      const at = text.length - n;
      const sp = pemWalk(text, [{ start: at, end: text.length, begin: false, weak: weak }], 'END')[0];
      if (sp && sp.start < at) start = Math.min(start, sp.start);
    }
    if (spans.length) start = Math.max(start, spans[0].end);
    if (start < text.length) spans.push({ start: start, end: text.length });
  }
  return spans;
}

// A line of a settings file whose value is masked, whole or from some character on: `key: [REDACTED:secret]`.
const PEM_MASKED_SETTING_RE = new RegExp(
  '^(?:[#*>|+ \\t-]|//)*[^\\s:]{1,200}:[ \\t]*(?:' +
    PEM_QUOTE +
    ')?' +
    PEM_B64 +
    '*A' +
    PEM_B64 +
    '*={0,2}' +
    PEM_SUFFIX,
);

/**
 * Read a line that holds a mask marker as hasBase64BodyRun needs it. The mask can be the body itself, or an API key in
 * the file name that `grep` writes before it: then the body is still readable behind the marker.
 * @param {string} seg - The line.
 * @param {{ file: string }} seen - See pemPrefixEnd.
 * @returns {{ whole: boolean, real: boolean, lines: number, leads: boolean }} `whole`: nothing but a body piece and what
 *   stands before it; `real`: a part of the body is readable; `lines`: how many body lines it counts for; `leads`: the
 *   body starts with a marker.
 */
function pemMaskedLine(seg, seen) {
  // Read with a letter in the marker's place, and as a field of an object when it is written so (`"key": "`).
  const parts = seg.split(SECRET_MARKER);
  const line = parts.join('A');
  const field = { file: seen.file, keyed: true };
  const at = pemPrefixEnd(line, field);
  let mark = -1; // the first marker's letter at or after the place where the body starts
  for (let i = 0, pos = 0; i < parts.length - 1 && mark < at; i++) {
    pos += parts[i].length;
    mark = pos++;
  }
  const c = pemClassify(line, field);
  const full = (c && c.full) || 0;
  return {
    whole: c !== null || PEM_MASKED_SETTING_RE.test(line),
    // A mask can also take the file name, the line number and the start of the body with it.
    real: (mark < at && full > 0) || pemHoldsBody(parts[parts.length - 1], 16),
    lines: Math.max(1, mark < at ? full : 0),
    leads: mark === at,
  };
}

/**
 * True when the text holds a run of 3 or more consecutive base64 body lines of 56 to 76 characters, in any of the
 * separator forms above: the middle of a key whose BEGIN and END are both in other chunks.
 * @param {string | null | undefined} text - Input text.
 * @returns {boolean}
 */
function hasBase64BodyRun(text) {
  const s = String(text == null ? '' : text);
  if (s.length < 56 * 3 && !s.includes(SECRET_MARKER)) return false;
  if (PEM_SPACED_RUN_RE.test(s)) return true;
  let run = 0;
  let real = false; // the run holds a line that is not masked
  const seen = { file: '' };
  for (const sg of pemSegments(s)) {
    const seg = s.slice(sg.start, sg.end);
    // A body line can be masked already, as the value of a word at the end of the line before it (`...key` and `> `). It
    // counts, or the lines around it would pass as two short runs.
    if (seg.includes(SECRET_MARKER)) {
      const m = pemMaskedLine(seg, seen);
      if (real && run >= 2 && m.leads) return true;
      if (m.whole || seg.endsWith(SECRET_MARKER)) {
        run = m.whole ? run + m.lines : 1;
        real = m.whole && (real || m.real);
        if (real && run >= 3) return true;
        continue;
      }
    }
    const c = pemClassify(seg, seen);
    if (c && !c.piece) continue; // an empty or decoration-only segment does not break the run
    if (run === 0) real = false;
    if (c && c.full) {
      real = true;
      run += c.full;
      if (run >= 3) return true;
      continue;
    }
    // Other text on this line: it can still end the run with its first word, and start a new one with its last.
    if (c) {
      run = 0;
      continue;
    }
    const at = pemPrefixEnd(seg, seen);
    const head = matchAt(PEM_FIRST_RUN_RE, seg, at);
    if (head && real && run >= 2 && isBodyLineLength(pemRunLength(head[1]), pemEatenMarks(seg, at))) return true;
    const tail = PEM_FINAL_RUN_RE.exec(seg.slice(-160));
    const marks = tail ? tail[1].length - tail[1].replace(/^[+/]+/, '').length : 0;
    run = tail && isBodyLineLength(pemRunLength(tail[1]) - marks, marks) ? 1 : 0;
    real = run > 0;
  }
  return false;
}

/**
 * The global form of a pattern's regex. Keeps the `i` flag: dropping it would leave upper-case names (SECRET=) unmasked.
 * @param {RegExp} re - The pattern's regex.
 * @returns {RegExp}
 */
function globalRe(re) {
  return new RegExp(re.source, re.ignoreCase ? 'gi' : 'g');
}

/**
 * All matches of one pattern in a text, as spans. The one place that knows how a pattern (regex or span finder) matches.
 * @param {SecretPattern} p - The pattern.
 * @param {string} s - The text.
 * @returns {{ start: number, end: number }[]} Spans in text order.
 */
function patternSpans(p, s) {
  if (p.spans) return p.spans(s);
  const out = [];
  const re = globalRe(p.re);
  let m;
  while ((m = re.exec(s)) !== null) {
    if (m[0] === '') {
      re.lastIndex++;
      continue;
    }
    if (!p.validate || p.validate(m[0])) out.push({ start: m.index, end: m.index + m[0].length });
  }
  return out;
}

// The two rules below have a regex that is right but tries every start of a run again to its end, so 100 KB of `eyJeyJ...`
// or `;--user=;--user=...` took seconds (FAB-4806). Their span finders return the same matches in one pass: when a run
// fails, every later start in it fails for the same reason, so the search goes on after the run.
const JWT_RE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const JWT_HEAD_RE = /[A-Za-z0-9_-]+/y;
const JWT_REST_RE = /\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/y;

/**
 * The matches of JWT_RE, in linear time.
 * @param {string} s - The text.
 * @returns {{ start: number, end: number }[]}
 */
function jwtSpans(s) {
  const out = [];
  let at = s.indexOf('eyJ');
  while (at >= 0) {
    const head = matchAt(JWT_HEAD_RE, s, at);
    const headEnd = at + (head ? head[0].length : 3);
    const rest = headEnd - at >= 11 ? matchAt(JWT_REST_RE, s, headEnd) : null;
    const end = rest ? headEnd + rest[0].length : headEnd;
    if (rest) out.push({ start: at, end: end });
    at = s.indexOf('eyJ', end);
  }
  return out;
}

const CURL_USER_START = '(?<=(?:^|[\\s;|&(])(?:-u[ \\t]{1,8}|--user(?:=|[ \\t]{1,8}))[\'"]?)(?![$<[«])';
const CURL_USER_RE = new RegExp(CURL_USER_START + '[^\\s\'":]+:[^\\s\'"]+');
const CURL_USER_NAME_RE = /[^\s'":]+/y;
const CURL_USER_PASS_RE = /:[^\s'"]+/y;

/**
 * True when `user:pass` after `-u` or `--user` is a credential and not a URL, a port pair, a path or a placeholder.
 * @param {string} match - The matched text.
 * @returns {boolean}
 */
function isCurlUser(match) {
  if (/^https?:\/\//i.test(match)) return false;
  const idx = match.indexOf(':');
  if (idx <= 0 || idx === match.length - 1) return false;
  const user = match.slice(0, idx);
  const pass = match.slice(idx + 1);
  if (/^\d+$/.test(user) && /^\d+$/.test(pass)) return false;
  if (user.includes('/')) return false;
  if (pass.includes('$')) return false;
  if (isEnvRefOrEmpty(pass) || isEnvRefOrEmpty(match)) return false;
  return true;
}

/**
 * The matches of CURL_USER_RE that isCurlUser accepts, in linear time.
 * @param {string} s - The text.
 * @returns {{ start: number, end: number }[]}
 */
function curlUserSpans(s) {
  const out = [];
  if (!s.includes('-u')) return out;
  const re = new RegExp(CURL_USER_START + '[^\\s\'":]', 'g');
  let m;
  while ((m = re.exec(s)) !== null) {
    const name = matchAt(CURL_USER_NAME_RE, s, m.index);
    const nameEnd = m.index + (name ? name[0].length : 1);
    const pass = matchAt(CURL_USER_PASS_RE, s, nameEnd);
    const end = pass ? nameEnd + pass[0].length : nameEnd;
    if (pass && isCurlUser(s.slice(m.index, end))) out.push({ start: m.index, end: end });
    re.lastIndex = end;
  }
  return out;
}

// Known secret SHAPES. Each entry is { label, re }, consumed as new RegExp(re.source, 'g'); with `spans`, that finder is
// used instead of the regex.
// `label` exists so a REPORT can name the KIND of secret without ever quoting its value.
/** @type {SecretPattern[]} */
const SECRET_PATTERNS = [
  {
    // BEGIN through the first END after it; linear (a lazy regex rescans to the end of the text for every unmatched BEGIN).
    label: 'private-key-block',
    re: NEVER_MATCHES,
    spans: function (text) {
      return pemSpans(text, 'BLOCK');
    },
  }, // PEM private key block
  {
    // FAB-4806: a block split by a chunk boundary. (a) a BEGIN header without its END: the header plus the base64 body
    // that follows it. Found by the linear walk in pemSpans(), not by a regex, so no input can make it quadratic.
    label: 'private-key-header',
    re: NEVER_MATCHES,
    spans: function (text) {
      return pemSpans(text, 'BEGIN');
    },
  },
  {
    // (b) the tail: base64 body lines that end in an END line whose BEGIN is in another chunk.
    label: 'private-key-tail',
    re: NEVER_MATCHES,
    spans: function (text) {
      return pemSpans(text, 'END');
    },
  },
  // A token rule takes every token character that follows its shape (`[A-Za-z0-9_-]*`): a rest left behind is a piece of the
  // secret, and the marker before it keeps generic-api-key from seeing it. Where a rule needs a boundary before the token, the
  // letter of an escaped newline, return or tab in JSON (`\nhf_...`) is one too.
  { label: 'anthropic-api-key', re: /sk-ant-[A-Za-z0-9_-]{16,}/ }, // Anthropic API key (incl. sk-ant-api03-…, admin)
  {
    label: 'openai-style-key',
    re: /(?:(?<![A-Za-z0-9])|(?<=\\[nrt]))sk-(?:proj|svcacct|admin|live|test)-[A-Za-z0-9_-]{20,}|sk-(?:proj|live|test)?-?[A-Za-z0-9]{20,}[A-Za-z0-9_-]*/,
  }, // OpenAI / Stripe-ish sk- keys
  { label: 'stripe-restricted-key', re: /rk_(?:live|test)_[A-Za-z0-9]{16,}[A-Za-z0-9_-]*/ }, // Stripe restricted key
  { label: 'aws-access-key-id', re: /AKIA[0-9A-Z]{16}[A-Za-z0-9_-]*/ }, // AWS access key id
  { label: 'aws-temp-access-key-id', re: /ASIA[0-9A-Z]{16}[A-Za-z0-9_-]*/ }, // AWS temp access key id
  { label: 'github-token', re: /gh[pousr]_[A-Za-z0-9]{30,}[A-Za-z0-9_-]*/ }, // GitHub token (ghp_/gho_/ghu_/ghs_/ghr_)
  { label: 'github-fine-grained-pat', re: /github_pat_[A-Za-z0-9_]{40,}[A-Za-z0-9_-]*/ }, // GitHub fine-grained PAT
  { label: 'gitlab-pat', re: /glpat-[A-Za-z0-9_-]{18,}/ }, // GitLab PAT
  { label: 'google-api-key', re: /AIza[0-9A-Za-z_-]{35}[A-Za-z0-9_-]*/ }, // Google API key
  { label: 'google-oauth-token', re: /ya29\.[0-9A-Za-z_-]{20,}/ }, // Google OAuth access token
  { label: 'slack-token', re: /xox[baprs]-[0-9A-Za-z-]{10,}[A-Za-z0-9_-]*/ }, // Slack token
  { label: 'npm-token', re: /npm_[A-Za-z0-9]{36}[A-Za-z0-9_-]*/ }, // npm token
  { label: 'digitalocean-token', re: /dop_v1_[a-f0-9]{64}[A-Za-z0-9_-]*/ }, // DigitalOcean token
  { label: 'huggingface-access-token', re: /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))hf_[A-Za-z0-9]{30,}[A-Za-z0-9_-]*/ }, // Hugging Face access token
  { label: 'keysmith-api-key', re: /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))ks_[A-Za-z0-9_-]{20,}/ }, // keysmith API key
  { label: 'sourcegraph-access-token', re: /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))sgp_[A-Za-z0-9_-]{20,}/ }, // Sourcegraph token (prefix required)
  {
    label: 'cloudflare-origin-ca-key',
    re: /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))v1\.0-[0-9a-fA-F]{24,}-[0-9a-fA-F]{100,}[A-Za-z0-9_-]*/,
  }, // Cloudflare Origin CA key
  { label: 'jwt', re: JWT_RE, spans: jwtSpans }, // JWT (header.payload.sig)
  {
    label: 'curl-auth-user',
    re: CURL_USER_RE,
    validate: isCurlUser,
    spans: curlUserSpans,
  }, // curl -u / --user credentials
  {
    label: 'curl-auth-header',
    re: CURL_AUTH_HEADER_RE,
    validate: function (match) {
      const trimmed = match.trim();
      const val = trimmed.replace(/^(?:Bearer|Basic|Token|ApiKey|Digest)\s+/i, '').trim();
      if (val.length < 6) return false;
      if (isEnvRefOrEmpty(trimmed) || isEnvRefOrEmpty(val)) return false;
      if (val.includes('$') || /^<[^>]*>$/.test(val)) return false;
      return true;
    },
  }, // curl -H Authorization / X-Api-Key header values
  { label: 'bearer-token', re: /(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))[Bb]earer\s+[A-Za-z0-9._~+/-]{20,}=*/ }, // Authorization: Bearer <token>
  {
    label: 'generic-api-key',
    re: GENERIC_API_KEY_RE,
    validate: function (match) {
      if (match.length < 16) return false;
      if (isEnvRefOrEmpty(match)) return false;
      if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(match)) return false;
      if (/^(?:\/|~\/|\.\.?\/)/.test(match)) return false;
      if (
        match.includes('/') &&
        /\.(?:js|mjs|cjs|ts|tsx|jsx|json|jsonl|md|yml|yaml|env|py|go|rs|sh|txt|html|css|sql|log)$/i.test(match)
      ) {
        return false;
      }
      if (shannonEntropy(match) < 3.5) return false;
      return true;
    },
  }, // Generic credential assignment (key=val, entropy >= 3.5)
  { label: 'long-hex-secret', re: /\b[0-9a-fA-F]{40,}\b/, proseSkip: true }, // long hex secret (sha/hmac/hex token)
];

/**
 * A run without the `.`, `_` and `-` at its end (the end of a sentence). Walks back from the end: `/[._-]+$/` tried every
 * start of a long run of dots again to its end, so 100 KB of `.` before one letter took seconds.
 * @param {string} run - The matched run.
 * @returns {string}
 */
function trimSentenceEnd(run) {
  let end = run.length;
  while (end > 0 && '._-'.includes(run.charAt(end - 1))) end--;
  return run.slice(0, end);
}

// FAB-4806: for embedding input only. It covers all of gitleaks' generic-api-key rule, because that text has to pass a
// gitleaks scan with no finding: a bare `key`/`access`/`creds`, the separators `||`, `?=`, `>`, `,` and `:::=`, a newline,
// quotes or JSON escapes before the value, and values from 10 characters. It also takes ordinary values (UUIDs, model
// names, file names) that follow such a word; that costs a little search text and nothing else. The file and history
// scanners do not use it, because there every match is a finding for the user.
const EMBED_ASSIGNED_SECRET = {
  label: 'generic-assigned-secret',
  re: /(?<=(?:access|auth|api|credential|creds|key|passw(?:or)?d|secret|token)[ \t\w.-]{0,20}[\\"'\s]{0,8}(?:=>|:{1,3}=|\|\||\?=|[=:>,])[\\`'"\s=]{0,8})[A-Za-z0-9_.=+/-]{10,}/i,
  validate: function (run) {
    const match = trimSentenceEnd(run);
    if (/^[A-Za-z_.-]+$/.test(match) || !/[A-Za-z]/.test(match)) return false; // letters only: gitleaks allows it too
    return Math.max(shannonEntropy(match), shannonEntropy(run)) >= 3.5;
  },
};
// A chunk can also start or end inside a key's own header line; whole files and messages do not.
const EMBED_CUT_KEY = { label: 'private-key-cut', re: NEVER_MATCHES, spans: pemCutSpans };
const EMBED_PATTERNS = SECRET_PATTERNS.concat([EMBED_CUT_KEY, EMBED_ASSIGNED_SECRET]);

const CRED_KEY =
  /(pass(word|wd|phrase)?|pwd|secret|token|api[_-]?key|access[_-]?key|auth(oriz\w*)?|bearer|credential|priv(ate)?[_-]?key|client[_-]?secret|refresh[_-]?token|session[_-]?(key|token|id)|cookie|otp|mfa|signing[_-]?key)/i;
// Names that LOOK credential-ish but are safe (public material / identifiers).
const CRED_KEY_ALLOW =
  /^(public[_-]?key|pub[_-]?key|key[_-]?id|token[_-]?type|token[_-]?url|auth[_-]?url|secret[_-]?name|key[_-]?name)$/i;

/**
 * Determine whether a key name looks like a credential field (password, token, secret, etc.).
 * @param {string | null | undefined} key - The key name to check.
 * @returns {boolean} True if the key name matches credential patterns.
 */
function isCredentialKey(key) {
  if (key == null) return false;
  const k = String(key)
    .trim()
    .replace(/^["'\[]+|["'\]]+$/g, '');
  if (CRED_KEY_ALLOW.test(k)) return false;
  return CRED_KEY.test(k);
}

/**
 * Check whether a value is empty, a placeholder, or an env-var reference (not a real secret).
 * @param {string | null | undefined} val - The value to check.
 * @returns {boolean} True if the value is a placeholder/env-ref/empty.
 */
function isEnvRefOrEmpty(val) {
  if (val == null) return true;
  const v = String(val)
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (v === '') return true;
  if (v === REDACTED) return true;
  if (/^\[REDACTED(?::[^\]]*)?\]$/.test(v)) return true;
  if (/^\[(?:EMAIL|PHONE|TCKN|PASSPORT|CREDIT_CARD|IBAN|IPV4|IPV6|ADDRESS|CUSTOM|SECRET)\]$/.test(v)) return true;
  if (/^\$\{?[A-Za-z_][A-Za-z0-9_]*\}?$/.test(v)) return true; // $FOO / ${FOO}
  if (/^%[A-Za-z0-9_]+%$/.test(v)) return true; // %FOO% (windows)
  if (/^process\.env\.[A-Za-z_][A-Za-z0-9_]*$/.test(v)) return true;
  if (/^<[^>]*>$/.test(v)) return true; // <your-key-here>
  if (/^your[-_]/i.test(v)) return true; // your-token / your_api_key
  if (/^(null|undefined|none|todo|x{3,}|\*{3,}|\.{3,})$/i.test(v)) return true;
  if (/^changeme(?:[-_].*)?$/i.test(v)) return true;
  return false;
}

/**
 * Check whether a raw string value looks like a secret by shape or entropy.
 * @param {*} val - The value to inspect.
 * @returns {boolean} True if the value appears to be a secret.
 */
function looksSecret(val) {
  if (typeof val !== 'string') return false;
  const v = val.trim();
  if (v.length < 12) return false;
  if (isEnvRefOrEmpty(v)) return false;
  for (const p of SECRET_PATTERNS) {
    if (patternSpans(p, v).length) return true;
  }
  // entropy heuristic: one unbroken token, long, mixed classes or clearly base64/hex.
  if (/\s/.test(v)) return false;
  if (/^[A-Za-z0-9_\-+/=.]{24,}$/.test(v)) {
    const classes = [/[a-z]/, /[A-Z]/, /[0-9]/, /[_\-+/=.]/].filter(function (r) {
      return r.test(v);
    }).length;
    if (classes >= 3) return true;
    if (/^[A-Fa-f0-9]{32,}$/.test(v)) return true; // pure hex
    if (/^[A-Za-z0-9+/]{32,}={0,2}$/.test(v)) return true; // pure base64
  }
  return false;
}

/**
 * Replace every known secret shape in a string with the REDACTED marker (or `opts.marker`).
 * Delegates to `maskSecrets` with `includeGenericHex: true` by default so callers honour
 * `p.validate` while keeping existing long-hex redaction behaviour.
 * @param {string | null | undefined} s - Input text.
 * @param {{ marker?: string, includeGenericHex?: boolean, patterns?: SecretPattern[] }} [opts] - Redaction options.
 * @returns {RedactResult} The redacted text and count of replacements.
 */
function redactShapes(s, opts) {
  const options = opts || {};
  const res = maskSecrets(s, {
    marker: options.marker !== undefined ? options.marker : REDACTED,
    includeGenericHex: options.includeGenericHex !== undefined ? !!options.includeGenericHex : true,
    patterns: options.patterns,
  });
  return { text: res.text, count: res.count };
}

/**
 * Mask secret shapes in free text (skipping prose false positives such as bare 40-hex SHAs
 * unless `opts.includeGenericHex` is true).
 * @param {string | null | undefined} text - Input text.
 * @param {{ marker?: string, includeGenericHex?: boolean, patterns?: SecretPattern[] }} [opts] - Masking options.
 * @returns {MaskSecretsResult} Masked text, total count, and counts per pattern label.
 */
function maskSecrets(text, opts) {
  const options = opts || {};
  const marker = options.marker !== undefined ? options.marker : SECRET_MARKER;
  const includeGenericHex = !!options.includeGenericHex;
  const patterns = Array.isArray(options.patterns) ? options.patterns : SECRET_PATTERNS;
  let out = String(text == null ? '' : text);
  let count = 0;
  /** @type {Record<string, number>} */
  const byLabel = {};
  if (!out) return { text: out, count: 0, byLabel: byLabel };
  for (const p of patterns) {
    if (!p || !p.re) continue;
    if (p.proseSkip && !includeGenericHex) continue;
    const label = p.label || 'unnamed-secret';
    if (p.spans) {
      const spans = patternSpans(p, out);
      if (spans.length) {
        const pieces = [];
        let at = 0;
        for (const sp of spans) {
          if (sp.start < at) continue;
          pieces.push(out.slice(at, sp.start), marker);
          at = sp.end;
        }
        pieces.push(out.slice(at));
        out = pieces.join('');
        count += spans.length;
        byLabel[label] = (byLabel[label] || 0) + spans.length;
      }
      continue;
    }
    let re;
    try {
      re = globalRe(p.re);
    } catch {
      continue;
    }
    out = out.replace(re, function (match) {
      if (p.validate && !p.validate(match)) return match;
      count++;
      byLabel[label] = (byLabel[label] || 0) + 1;
      return marker;
    });
  }
  return { text: out, count: count, byLabel: byLabel };
}

/**
 * Scan text for known secret shapes and return all matches.
 * @param {string | null | undefined} text - The text to scan.
 * @param {{ includeGenericHex?: boolean, patterns?: any[] }} [opts] - Scan options.
 * @returns {string[]} Array of matched secret strings (empty means clean).
 */
function scanText(text, opts) {
  const s = String(text == null ? '' : text);
  const includeGenericHex = !opts || opts.includeGenericHex !== false;
  const matches = [];
  for (const p of (opts && opts.patterns) || SECRET_PATTERNS) {
    if (p.proseSkip && !includeGenericHex) continue;
    for (const sp of patternSpans(p, s)) matches.push(s.slice(sp.start, sp.end));
  }
  return matches;
}

/**
 * Redact every known secret shape in a string, but report WHICH KINDS matched — for a scan that
 * must tell the user "an anthropic-api-key is in there" without printing it.
 * @param {string | null | undefined} text - The text to scan.
 * @returns {string[]} Sorted, unique pattern labels (empty means clean).
 */
function scanLabeled(text) {
  const s = String(text == null ? '' : text);
  const found = new Set();
  for (const p of SECRET_PATTERNS) {
    if (patternSpans(p, s).length) found.add(p.label || 'unnamed-secret');
  }
  return Array.from(found).sort();
}

// Characters `\s` accepts, and the key-name class of the line rule, kept for the linear parser below.
const LINE_WS = /\s/;
const LINE_KEY_CHAR = /[A-Za-z0-9_.\-\[\]]/;
const LINE_TERMINATOR = /[\r\u2028\u2029]/; // `.` in the old rule cannot cross these

// Parse one line the way the old `^(\s*[-*]?\s*)(["']?[A-Za-z0-9_.\-\[\]]+["']?)(\s*[:=]\s*)(.+?)(\s*,?\s*)$`
// did, but in linear time: the old rule could split a whitespace-only run or the lazy value in many ways, which
// made redactLines quadratic on blanks, tabs and carriage returns. This returns the key and the value span only.
function parseLineFrom(line, start) {
  const n = line.length;
  let p = start;
  if (p < n && (line[p] === '"' || line[p] === "'")) p++;
  const keyStart = p;
  while (p < n && LINE_KEY_CHAR.test(line[p])) p++;
  if (p === keyStart) return null;
  const key = line.slice(keyStart, p);
  if (p < n && (line[p] === '"' || line[p] === "'")) p++;
  let q = p;
  while (q < n && LINE_WS.test(line[q])) q++;
  if (q >= n || (line[q] !== ':' && line[q] !== '=')) return null;
  q++;
  while (q < n && LINE_WS.test(line[q])) q++;
  if (q >= n) return null; // the value would be whitespace only, which is never redacted
  const vs = q;
  let j = n;
  while (j > vs && LINE_WS.test(line[j - 1])) j--;
  if (j - 1 >= vs && line[j - 1] === ',') {
    j--;
    while (j > vs && LINE_WS.test(line[j - 1])) j--;
  }
  const ve = j > vs ? j : vs + 1;
  if (LINE_TERMINATOR.test(line.slice(vs, ve))) return null; // the value group cannot contain a line terminator
  return { key: key, vs: vs, ve: ve };
}

function parseCredentialLine(line) {
  const n = line.length;
  let i = 0;
  while (i < n && LINE_WS.test(line[i])) i++;
  const afterLeading = i;
  let dash = false;
  if (i < n && (line[i] === '-' || line[i] === '*')) {
    dash = true;
    i++;
    while (i < n && LINE_WS.test(line[i])) i++;
  }
  const parsed = parseLineFrom(line, i);
  if (parsed || !dash) return parsed;
  return parseLineFrom(line, afterLeading);
}

/**
 * Line-oriented key redaction: redacts values for credential-shaped keys in
 * `key: value` or `key = value` lines.
 * @param {string | null | undefined} s - The text to redact line-by-line.
 * @param {{ marker?: string }} [opts] - Redaction options.
 * @returns {RedactResult} The redacted text and count of replacements.
 */
function redactLines(s, opts) {
  const marker = opts && opts.marker !== undefined ? opts.marker : REDACTED;
  let src = String(s == null ? '' : s);
  let count = 0;
  if (src.indexOf('PRIVATE KEY-----') !== -1) {
    // Private keys first: redacting `name: -----BEGIN ...` as a line would take the header away and leave its body.
    const res = maskSecrets(src, { marker: marker, patterns: SECRET_PATTERNS.filter((p) => p.re === NEVER_MATCHES) });
    src = res.text;
    count = res.count;
  }
  const lines = src.split('\n').map(function (line) {
    const parsed = parseCredentialLine(line);
    if (!parsed) return line;
    const rawVal = line.slice(parsed.vs, parsed.ve);
    if (!isCredentialKey(parsed.key) || isEnvRefOrEmpty(rawVal)) return line;
    count++;
    const q = rawVal[0] === '"' || rawVal[0] === "'" ? rawVal[0] : '';
    return line.slice(0, parsed.vs) + q + marker + q + line.slice(parsed.ve);
  });
  return { text: lines.join('\n'), count: count };
}

/**
 * Redact a single value in the context of its (optional) key.
 * @param {string | null | undefined} key - The key name (used to detect credential keys).
 * @param {*} val - The value to redact.
 * @returns {*} The redacted value, or the original if no redaction was needed.
 */
function redactValue(key, val) {
  if (typeof val !== 'string') return val;
  if (key != null && isCredentialKey(key) && !isEnvRefOrEmpty(val)) return REDACTED;
  if (looksSecret(val)) return REDACTED;
  return redactShapes(val).text;
}

// Deep-redact a parsed JS value; mutates counter.n. Returns the redacted COPY.
function deepRedact(value, key, counter) {
  if (Array.isArray(value))
    return value.map(function (v) {
      return deepRedact(v, null, counter);
    });
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value)) out[k] = deepRedact(value[k], k, counter);
    return out;
  }
  if (typeof value === 'string') {
    if (key != null && isCredentialKey(key) && !isEnvRefOrEmpty(value)) {
      counter.n++;
      return REDACTED;
    }
    if (looksSecret(value)) {
      counter.n++;
      return REDACTED;
    }
    const r = redactShapes(value);
    counter.n += r.count;
    return r.text;
  }
  return value;
}

/**
 * Redact a JSON string. Returns redacted JSON and count, or null if not parseable.
 * @param {string} text - A JSON string to parse and redact.
 * @returns {RedactResult | null} The redacted JSON string and count, or null if not valid JSON.
 */
function redactJson(text) {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    return null;
  }
  const counter = { n: 0 };
  const red = deepRedact(parsed, null, counter);
  return { text: JSON.stringify(red, null, 2), count: counter.n };
}

/**
 * Redact arbitrary config text: JSON if it parses, else key=value lines plus a shape sweep.
 * @param {string | null | undefined} text - Config text to redact.
 * @returns {RedactResult} The redacted text and count of replacements.
 */
function redactConfig(text) {
  const s = String(text == null ? '' : text);
  const trimmed = s.trim();
  if (trimmed && (trimmed[0] === '{' || trimmed[0] === '[')) {
    const j = redactJson(s);
    if (j) return j;
  }
  const lined = redactLines(s);
  const shaped = redactShapes(lined.text);
  return { text: shaped.text, count: lined.count + shaped.count };
}

export {
  REDACTED,
  SECRET_MARKER,
  PATTERN_VERSION,
  hasBase64BodyRun,
  EMBED_PATTERNS,
  patternSpans,
  SECRET_PATTERNS,
  shannonEntropy,
  isCredentialKey,
  isEnvRefOrEmpty,
  looksSecret,
  scanText,
  scanLabeled,
  redactShapes,
  maskSecrets,
  redactValue,
  redactLines,
  redactJson,
  redactConfig,
};
