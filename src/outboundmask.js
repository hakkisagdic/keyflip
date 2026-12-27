// Masking for text that leaves this machine (FAB-4805): an external embedding package, a remote embedding endpoint.
// The rules of secretscan.js name known shapes and are used by reports too, where every match is a finding for the
// user, so they stay narrow. Here a wrong match costs one word of search text and a missed one cannot be taken back.
// So this list is wide on purpose: anything that looks random, whatever follows a password's or a token's name, and on
// the same line as a password's name every word that could be one.
//
// What it cannot see: a password of letters only in running text (`the password is kiraz`), and the rest of a value
// that was cut by the end of a chunk.
import { SECRET_MARKER, isEnvRefOrEmpty } from './secretscan.js';

const LABEL = 'outbound-secret';
const NEVER_MATCHES = /(?!)/;

// Markers that earlier steps left: `[REDACTED:secret]`, `[EMAIL]`, `[CREDIT_CARD]`. They are read as BLANK characters,
// so the word `secret` in one is no name and a masked value is not masked again.
const MARKER_RE = /\[REDACTED(?::[^\]\n]{0,40})?\]|\[[A-Z][A-Z0-9_]{2,30}\]|«keyflip_redacted»/g;
const BLANK = '\u0000';
const blankMarkers = (s) => s.replace(MARKER_RE, (m) => BLANK.repeat(m.length));

/** @typedef {{ start: number, end: number }} Span */

// ---- 1. tokens by prefix or by look ----------------------------------------------------------------------------

// Prefixes that providers document, for tokens too short or too regular for looksRandom().
const PREFIXED_RE = new RegExp(
  '(?:(?<![A-Za-z0-9])|(?<=\\\\[nrt]))(?:' +
    [
      'SG\\.', // SendGrid
      '[sprk]k_(?:live|test|prod)_|whsec_', // Stripe
      'xapp-|xox[a-z]-|xoxe\\.', // Slack
      'shp(?:at|ca|pa|ss)_', // Shopify
      'gsk_|xai-|pplx-|csk-|tvly-|r8_|fw_|nvapi-|jina_|sess-|wk-|e2b_|pa-', // AI services
      'lin_(?:api|oauth)_|ntn_|secret_|figd_|ATATT|ATCTT|ATBB|PMAK-', // work tools
      'hv[sbr]\\.|dapi|NR(?:AK|II|JS)-|dp\\.(?:pt|st|ct|sa|scim|audit)\\.|pul-|pscale_|sbp_|sb_secret_', // infrastructure
      'xkeysib-|xsmtpsib-|re_|key-|SK|AC', // mail and phone services
      'tskey-|AGE-SECRET-KEY-|GOCSPX-|1//0|dckr_(?:pat|oat)_|pypi-|rubygems_|gl[a-z]{2,6}-|sq0[a-z]{3}-|EAAA', // others
      'gh[a-z]_|github_pat_|npm_|dop_v1_|hf_|ks_|sgp_|sk-|rk-|AKIA|ASIA|AIza|ya29\\.', // as in secretscan.js, but shorter
    ].join('|') +
    ')[A-Za-z0-9_.=+/-]{16,}',
  'g',
);

// Password hashes: bcrypt, sha-crypt, argon2, scrypt.
const HASH_RE = /\$(?:2[abxy]?|1|5|6|7|y|gy|apr1|argon2(?:id?|d)|scrypt|pbkdf2[a-z0-9-]*)\$[^\s"'`]{8,}/g;

// What an earlier, narrower mask left of a token: text glued to its marker (`[…].t02nL5` after `SG.`).
const MASKED_RE = /\[…\]|\[REDACTED:secret\]|«keyflip_redacted»/g;
const isTokenChar = (c) => c !== undefined && /[A-Za-z0-9_.+~-]/.test(c);

const RUN_RE = /[A-Za-z0-9_-]{20,}/g;
const RUN64_RE = /[A-Za-z0-9+/]{32,}={0,2}/g;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// `commit <40 hex>` is a commit id, which is worth finding; without such a word it could as well be a key.
const COMMIT_RE = /^[0-9a-f]{40}$/;
const COMMIT_WORD_RE = /(?:commit|sha1?|rev(?:ision)?|head|merge[ds]?|parent|tree|blob|tip)[^\p{L}\d\n]{0,8}$/iu;

const classOf = (code) => (code >= 48 && code <= 57 ? 0 : code >= 65 && code <= 90 ? 1 : 2);

/**
 * Does a run look like a key? A random one changes between digits, capitals and small letters at every second
 * character; words, dates and paths at every fifth or less, camelCase names at every third, but without digits.
 * @param {string} run - Letters, digits and separators.
 * @returns {boolean}
 */
function looksRandom(run) {
  if (/(?<![0-9a-f])(?=[a-f]*\d)[0-9a-f]{32,}(?![0-9a-f])/i.test(run)) return true; // a hex key, or a digest or commit id
  const s = run.replace(/[^A-Za-z0-9]/g, '');
  if (s.length < 18) return false;
  const digits = s.replace(/\D/g, '').length;
  let changes = 0;
  for (let i = 1; i < s.length; i++) if (classOf(s.charCodeAt(i)) !== classOf(s.charCodeAt(i - 1))) changes++;
  if (digits > 1 && changes >= 7 && s.length === run.length && s.length >= 24) return true;
  // A long key can by chance have few digits or changes. In names a capital starts a word: several capitals before a
  // small letter, or one or two small letters between capitals, are rare there and frequent in a key.
  const uneven = run.match(/(?<![A-Z])[A-Z]{2,}(?=[a-z])|(?<=[A-Z])[a-z]{1,2}(?=[A-Z])/g) || [];
  if (s.length >= 30 && uneven.length >= 5) return true;
  return changes / (s.length - 1) >= (digits ? 0.29 : 0.45);
}

// ---- 2. values after a name ------------------------------------------------------------------------------------

const S = '(?:[sSşŞ]\\u0327?)';
const I = '[iIıİ]\\u0307?';
// A password's name, English and Turkish, also inside another name (dbPassword, PGPASSWORD, şifremiz).
const PASS =
  '(?:[Pp][Aa][Ss][Ss][ _-]?(?:[Ww][Oo][Rr][Dd]|[Ww][Dd]|[Pp][Hh][Rr][Aa][Ss][Ee]|[Cc][Oo][Dd][Ee]|[Kk][Ee][Yy])' +
  '|(?:(?<![A-Za-z])(?:pass|pwd|pw|pswd)|(?<![A-Z])(?:Pass|Pwd|PASS|PWD|PW|PSWD)|(?<=[A-Z]{2})(?:PASS|PWD))(?![a-z])' +
  '|' +
  S +
  I +
  '[fF][rR][eE]|[pP][aA][rR][oO][lL][aA])';
const TOKEN =
  '(?:[Ss][Ee][Cc][Rr][Ee][Tt]|[Tt][Oo][Kk][Ee][Nn]|[Cc][Rr][Ee][Dd][Ee][Nn][Tt][Ii][Aa][Ll]|[Aa][Pp][Ii][ _-]?[Kk][Ee][Yy]' +
  '|(?:[Aa][Cc][Cc][Ee][Ss][Ss]|[Pp][Rr][Ii][Vv][Aa][Tt][Ee]|[Ss][Ii][Gg][Nn][Ii][Nn][Gg]|[Aa][Cc][Cc][Oo][Uu][Nn][Tt]|[Aa][Uu][Tt][Hh]|[Ee][Nn][Cc][Rr][Yy][Pp][Tt][Ii][Oo][Nn])[ _-]?[Kk][Ee][Yy]' +
  '|[Ss][Ii][Gg][Nn][Aa][Tt][Uu][Rr][Ee]|(?<![A-Za-z])(?:sig|otp|OTP)(?![A-Za-z]))';
const TAIL = '[\\p{L}\\p{N}_-]{0,24}'; // what a name goes on with: `_hash`, `sini`, `2`
// Quotes, backslashes, markdown and brackets around a name or a value.
const WRAP = '[\\\\"\'`*_\\])]{0,8}';
const SEP = '(?:[ \\t]{0,8}(?:=>|:=|\\?=|==?|::?|\\||>|→|->)[ \\t]{0,8}(?:\\\\[nrt]|\\r?\\n){0,3}[ \\t|*_`-]{0,8})';
const NAMED_RE = new RegExp('(?<name>' + PASS + '|' + TOKEN + ')' + TAIL + WRAP + SEP, 'gu');
const PASS_RE = new RegExp(PASS + TAIL, 'gu');
const IS_PASS_RE = new RegExp('^' + PASS, 'u');

/**
 * The value that starts at `at`: up to its closing quote when it is quoted, else up to the next space.
 * @param {string} s - The text.
 * @param {number} at - Where the value starts.
 * @returns {Span}
 */
function valueAt(s, at) {
  const open = matchAt(/\\{0,8}["'`]/y, s, at);
  if (open) {
    const quote = open[open.length - 1];
    const from = at + open.length;
    const eol = lineEnd(s, from, 400);
    for (let i = from; i < eol; i++) {
      if (s[i] === '\\' && open.length === 1 && i + 1 < eol)
        i++; // an escaped quote inside a plain string
      else if (s[i] === quote) {
        let end = i;
        while (end > from && s[end - 1] === '\\') end--;
        return { start: from, end: end };
      }
    }
  }
  const word = matchAt(/[^\s]{1,4000}/y, s, at);
  return { start: at, end: at + (word ? word.length : 0) };
}

function matchAt(re, s, at) {
  re.lastIndex = at;
  const m = re.exec(s);
  return m ? m[0] : '';
}

// The end of the line from `at` on, looked for in the next `max` characters only: a chunk can be one long line.
function lineEnd(s, at, max) {
  const nl = s.slice(at, at + max).indexOf('\n');
  return nl === -1 ? Math.min(s.length, at + max) : at + nl;
}

const isBlank = (v) => !/[\p{L}\p{N}]/u.test(v); // nothing but markers and punctuation
const bare = (v) => v.replace(/^[\s"'`([{<,;]+|[\s"'`)\]}>,;]+$/g, '');

/** @param {string} v @param {boolean} isPass */
function isValue(v, isPass) {
  const b = bare(v);
  if (isBlank(b) || isEnvRefOrEmpty(b)) return false;
  return isPass || !/^\d{1,7}(?:[.,]\d+)?[%kKmM]?[.,;]?$/.test(b); // `max_tokens: 4096` is a number, not a token
}

// ---- 3. words beside a password's name -------------------------------------------------------------------------

/** Could this word be a password somebody chose? Letters with a digit, or with a sign between them. */
function isStrong(word) {
  const b = bare(word);
  if (b.length < 5 || b.length > 200 || /^[A-Z]{2,10}-\d+$/.test(b)) return false; // `FAB-12` is a card
  return /\p{L}/u.test(b) && (/\d/.test(b) || /[\p{L}\d][!@#$%^&*?~+=]+[\p{L}\d]/u.test(b));
}

const AROUND = 120;
const LOGIN_RE = /(?:[Ll]ogin|LOGIN|[Gg]iri[sş]|[Kk]ullan[iı]c[iı]|[Uu]ser(?:name)?|[Hh]esap)[\p{L}]{0,12}/gu;

// ---- 4. fixed places in commands, URLs and headers --------------------------------------------------------------
// Each has the secret in the group `v`.
const PLACES = [
  /[a-z][a-z0-9+.-]{1,20}:\/\/(?<v>[^\s/@"'`<>]{0,200}:[^\s"'`<>]{1,400})@/gi, // user:password@ in a URL
  /(?<![\w-])--?(?:pass(?:word|wd|phrase|code)?|pwd|token|secret|api-?key|key|auth)(?:[ \t]+|=)(?!-)(?<v>"[^"\n]{1,400}"|'[^'\n]{1,400}'|[^\s]{1,400})/gi,
  /\bsshpass[ \t]+-p[ \t]*(?<v>"[^"\n]{1,400}"|'[^'\n]{1,400}'|[^\s]{1,400})/gi,
  /\b(?:mysql\w*|mariadb\w*|mongo\w*)\b[^\n|;]{0,200}?[ \t]-p(?<v>"[^"\n]{1,400}"|'[^'\n]{1,400}'|[^\s]{1,400})/gi,
  /\b(?:redis-cli|ssh-keygen|7z|unzip|zip|openssl)\b[^\n|;]{0,200}?[ \t]-(?:a|N|P|p|k|passin|passout)[ \t]*(?<v>"[^"\n]{1,400}"|'[^'\n]{1,400}'|[^\s]{3,400})/g,
  /\b(?:echo|printf)[ \t]+(?<v>[^\n|]{1,200}?)[ \t]*\|[ \t]*(?:sudo\b[^\n]{0,40}-S|docker login|\S+[^\n]{0,60}--password-stdin)/gi,
  /\b(?:IDENTIFIED[ \t]+(?:WITH[ \t]+\S+[ \t]+)?(?:BY|AS)|PASSWORD)[ \t]+(?<v>'[^'\n]{1,400}'|"[^"\n]{1,400}")/gi,
  /\blogin[ \t]+\S{1,200}\s+password[ \t]+(?<v>[^\s]{1,400})/gi, // .netrc
  /\b(?:set-)?cookie["']?[ \t]*:[ \t]*(?<v>[^\r\n]{1,8000})/gi,
  /\b(?:proxy-)?authorization["']?[ \t]*[:=][ \t]*(?<v>[^\r\n]{1,8000})/gi,
  /\bBasic[ \t]+(?<v>[A-Za-z0-9+/_-]{8,}={1,2}|(?=[A-Za-z+/]*\d)[A-Za-z0-9+/_-]{12,})/g,
];

/**
 * Every place in `text` that must not leave the machine, in order and without overlaps.
 * @param {string} text - The text.
 * @returns {Span[]}
 */
function outboundSpans(text) {
  const s = blankMarkers(String(text));
  /** @type {Span[]} */
  const found = [];
  const add = (start, end) => {
    if (end > start && !isBlank(s.slice(start, end))) found.push({ start: start, end: end });
  };
  const isCommitId = (m) =>
    COMMIT_RE.test(m[0]) &&
    COMMIT_WORD_RE.test(s.slice(Math.max(0, m.index - 24), m.index)) &&
    !/\w/.test(s[m.index + 40] || '');
  for (const m of s.matchAll(PREFIXED_RE)) if (/\d/.test(m[0])) add(m.index, m.index + m[0].length);
  for (const m of String(text).matchAll(MASKED_RE)) {
    const end = m.index + m[0].length;
    let from = m.index;
    let to = end;
    while (m.index - from < 400 && isTokenChar(s[from - 1])) from--;
    while (to - end < 400 && isTokenChar(s[to])) to++;
    const left = s.slice(from, m.index);
    if (/\d/.test(left) || left.length >= 8) add(from, m.index);
    if (/[A-Za-z0-9]{3}/.test(s.slice(end, to))) add(end, to);
  }
  for (const m of s.matchAll(HASH_RE)) add(m.index, m.index + m[0].length);
  for (const re of [RUN_RE, RUN64_RE])
    for (const m of s.matchAll(re))
      if (!UUID_RE.test(m[0]) && !isCommitId(m) && looksRandom(m[0])) add(m.index, m.index + m[0].length);

  for (const m of s.matchAll(NAMED_RE)) {
    const v = valueAt(s, m.index + m[0].length);
    if (isValue(s.slice(v.start, v.end), IS_PASS_RE.test(m[0]))) add(v.start, v.end);
  }
  for (const re of PLACES)
    for (const m of s.matchAll(re)) {
      const v = (m.groups && m.groups.v) || '';
      const start = m.index + m[0].lastIndexOf(v);
      if (isValue(v, true)) add(start, start + v.length);
    }

  const words = (from, to) => {
    // whole words only: one that begins before `from` or goes on after `to` is taken too
    while (from > 0 && /\S/.test(s[from - 1]) && to - from < 1000) from--;
    for (const w of s.slice(from, to + 200).matchAll(/\S+/g)) {
      if (from + w.index >= to) break;
      if (isStrong(w[0])) add(from + w.index, from + w.index + w[0].length);
    }
  };
  let done = 0;
  for (const m of s.matchAll(PASS_RE)) {
    const before = Math.max(0, m.index - AROUND);
    const start = before + s.slice(before, m.index).lastIndexOf('\n') + 1;
    const end = m.index + m[0].length;
    const to = lineEnd(s, end, AROUND);
    words(Math.max(start, done), to);
    done = Math.max(done, to);
    // `the PIN password 4711`, `şifre 123456`: a number right after the name
    const num = matchAt(/[ \t]{1,4}(?:(?:is|was|to|ise|olarak)[ \t]{1,4})?\d{4,16}(?![\w.,:/-])/y, s, end);
    if (num) add(end + num.search(/\d/), end + num.length);
  }
  for (const m of s.matchAll(LOGIN_RE)) {
    const end = m.index + m[0].length;
    const rest = s.slice(end, lineEnd(s, end, AROUND));
    const pair = /[ \t][/|][ \t]*(\S+)/.exec(rest); // `login: admin / secret1`
    if (pair && isStrong(pair[1])) {
      const at = end + pair.index + pair[0].length - pair[1].length;
      add(at, at + pair[1].length);
    }
  }

  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const f of found) {
    const last = out[out.length - 1];
    if (last && f.start <= last.end) last.end = Math.max(last.end, f.end);
    else out.push(f);
  }
  return out;
}

const OUTBOUND_PATTERN = { label: LABEL, re: NEVER_MATCHES, spans: outboundSpans };

// The first and the last word of a piece can be the rest of a longer one. Only a plain word stays.
const isPlainWord = (w) =>
  w.length < 12 && /^[\p{L}\p{P}\u0000]*$/u.test(w) && !/[\p{L}\d][@#%&*_-]+[\p{L}\d]/u.test(w);

/**
 * Mask a text that is about to leave the machine. A masked value can uncover the end of another one, so it is read
 * again until nothing is found.
 * @param {string} text - The text, after secretscan's own masking.
 * @param {{ before?: string, cutStart?: boolean, cutEnd?: boolean }} [piece] - For a text cut out of a longer one: what
 *   stood before it (a password's name can be there and its value here), and whether its first and last word may be
 *   parts of words.
 * @returns {{ text: string, count: number }}
 */
function maskOutbound(text, piece) {
  const p = piece || {};
  let out = String(text == null ? '' : text);
  let count = 0;
  const mask = (spans) => {
    let next = '';
    let at = 0;
    for (const sp of spans) {
      next += out.slice(at, sp.start) + SECRET_MARKER;
      at = sp.end;
    }
    out = next + out.slice(at);
    count += spans.length;
  };
  if (p.cutStart || p.cutEnd) {
    const s = blankMarkers(out);
    const first = p.cutStart ? /^\S+/.exec(s) : null;
    const last = p.cutEnd ? /\S+$/.exec(s.slice(-4000)) : null;
    const ends = [];
    if (first && !isPlainWord(first[0])) ends.push({ start: 0, end: first[0].length });
    if (last && !isPlainWord(last[0]) && s.length - last[0].length >= (ends.length ? ends[0].end : 0))
      ends.push({ start: s.length - last[0].length, end: s.length });
    mask(ends);
  }
  let before = String(p.before || '');
  for (let round = 0; round < 8; round++) {
    const seen = blankMarkers(out); // once for all spans: per span it made a long text with many values take minutes
    const spans = outboundSpans(before + out)
      .filter((sp) => sp.end > before.length)
      .map((sp) => ({ start: Math.max(0, sp.start - before.length), end: sp.end - before.length }))
      .filter((sp) => !isBlank(seen.slice(sp.start, sp.end)));
    if (spans.length) mask(spans);
    else if (before)
      before = ''; // and once more as the reader of the text sees it
    else break;
  }
  return { text: out, count: count };
}

// src/remotemask.js reads out of these how a key begins.
const KEY_RULES = [PREFIXED_RE, HASH_RE].concat(PLACES);

export { maskOutbound, outboundSpans, blankMarkers, isBlank, OUTBOUND_PATTERN, KEY_RULES };
