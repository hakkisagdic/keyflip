// Secrets in command lines and environment assignments, for text that a remote MCP client gets (src/remotemask.js).
//
// A command line names its secret (`--access-token V`, `X_KEY=V`) or puts it at a place its program knows
// (`curl -u user:V`, `docker login -p V`), so the value goes whatever it looks like. The rules are only about the name
// and the place: what looks like a key by itself is the business of secretscan.js and outboundmask.js. When in doubt a
// value is masked. What stays is a value that cannot be the secret itself: a reference (`$X`, `op://…`), a number after
// `--max-tokens`, a file after `--key-file`, a column after `sort_key=`.
import { blankMarkers, isBlank } from './outboundmask.js';
import { SECRET_MARKER, isEnvRefOrEmpty } from './secretscan.js';

/** @typedef {{ start: number, end: number, quote: string }} Word */

const set = (words) => new Set(words.split(/\s+/));

// ---- 1. names --------------------------------------------------------------------------------------------------

const PASSWORDS = set('password passwords passwd passphrase passcode pass pwd pw pin otp');
const SECRETS = set(
  'token secret secrets credential credentials cred creds auth authorization bearer cookie cookies session signature sig ' +
    'key apikey apikeys jwt pat',
);
// Names written as one word: `accesstoken`, `PGPASSWORD`, `authkey`, `storepass`.
const JOINED_RE = /(?:token|secret|password|passwd|passphrase|credentials?|cookie|key|pass|pwd)$/;
const NOT_JOINED = set(
  'monkey turkey donkey jockey hockey whiskey hotkey newkey genkey pubkey subkey bypass compass encompass trespass surpass',
);
// The last word of a name that says something about a secret and holds none: `--key-file`, `--token-type`.
const ABOUT = set(
  'file files path paths dir directory folder name names id ids type types url uri endpoint host port mode method scheme ' +
    'provider count limit budget usage label prefix suffix format length len size bits status state error message reason env ' +
    'var ttl expiry expires expiration timeout age lifetime duration interval rotation algorithm algo alg curve store storage ' +
    'helper manager backend cache jar browser field column index order header source policy version scope scopes domain stdin ' +
    'fd sock socket address command cmd hint prompt required enabled disabled only binding bindings map ring chain server ' +
    'user username realm audience issuer tag alias fingerprint list ref refs through tests check date day',
);
// The first word of a switch, which takes no value: `--no-auth`, `--with-token`.
const SWITCH = set(
  'no skip allow show print list disable enable require ignore verify check with without generate save dont',
);
// What can follow the secret's word in the name of a variable: `STRIPE_KEY_LIVE`, `API_KEY_2`.
const VARIANT_RE =
  /^(?:\d+|v\d+|prod(?:uction)?|dev(?:elopment)?|live|test(?:ing)?|stag(?:e|ing)|local|old|new|next|prev(?:ious)?|current|default|main|backup|b64|base64|hex|raw|plain(?:text)?|value|primary|secondary|admin|root|eu|us|uk|tr|de|ap)$/;
// Keys that open nothing: `sort_key=name`, `rowKey="id"`, `issueKey=FAB-12`. Only a value that looks like a key goes.
const PLAIN_KEY = set(
  'primary foreign sort partition public pub cache group row index unique map order dict shortcut hot json config object ' +
    'event idempotency dedupe dedup routing lookup composite natural range storage registry lock data name item field label ' +
    'value column table list node react state query param route tab menu i18n translation locale lang message msg theme ' +
    'model provider title current selected active last first next prev this any new old by per each same sub meta entry job task issue project ' +
    'ticket thread file path search filter',
);

/**
 * Does a name (of an option, a variable, a header) belong to a secret?
 * @param {string} name - As written: `access-token`, `STRIPE_KEY`, `dbPassword`.
 * @param {boolean} option - The secret's word may stand anywhere (an option), not only at the end (a variable).
 * @returns {{ password: boolean, plain: boolean, word: string, words: string[] } | null} `password`: digits alone can be
 *   it too; `plain`: more likely the name of a column or an index.
 */
function secretName(name, option) {
  const caps = /^[A-Z_][A-Z0-9_]*$/.test(name);
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .toLowerCase()
    .split(/[-_.]+/)
    .filter(Boolean);
  const known = (w) => PASSWORDS.has(w) || SECRETS.has(w) || (JOINED_RE.test(w) && !NOT_JOINED.has(w));
  let at = words.length - 1;
  if (at < 0 || ABOUT.has(words[at])) return null;
  if (option) {
    while (at >= 0 && !(known(words[at]) && (words[at] !== 'pass' || at === words.length - 1))) at--;
    // `--max-tokens` is judged by its number, `--api-keys` by its first word, `--private` alone is a switch.
    if (at < 0 && /^(?:tokens|keys)$/.test(words[words.length - 1]) && words.length > 1) at = words.length - 1;
    if (at < 0 && words.length > 1 && words.includes('private')) at = words.indexOf('private');
  } else {
    while (caps && at > 0 && !known(words[at]) && VARIANT_RE.test(words[at])) at--;
    if (at >= 0 && !known(words[at])) at = -1;
  }
  if (at < 0) return null;
  const word = words[at];
  if (word === 'keys' && !/^(?:api|access|secret|private|auth)$/.test(words[at - 1])) return null;
  if (word === 'tokens' && /^(?:max|min|num|n|total|input|output)$/.test(words[0])) return null;
  const password = PASSWORDS.has(word) || /pass(?:word|wd|phrase)?$|pwd$/.test(word);
  const about = at > 0 && PLAIN_KEY.has(words[at - 1]) && !(caps && words[at - 1] === 'storage' && at > 1);
  // `--session main` names a conversation, which later calls ask for.
  const plain =
    (word === 'key' && about && !words.slice(0, at - 1).some(known)) ||
    (option && word === 'session' && words.length === 1);
  return { password: password, plain: plain, word: word, words: words };
}

// ---- 2. values -------------------------------------------------------------------------------------------------

const QUOTE_RE = /\$?\\{0,8}["'`]/y;
// A quote that closes what stood before it: `'--token ' + token`, `['-w'], next`.
const CLOSES_RE = /\\{0,8}["'](?:$|[,;)\]}]|\s*(?:[+.,)]|$))|`(?:$|[\s,;:.)\]}])/my;
const at = (re, s, i) => {
  re.lastIndex = i;
  const m = re.exec(s);
  return m ? m[0] : '';
};
// The longest value that is taken whole, and how much of it is looked at to tell what it is.
const MAX_VALUE = 40000;
const LOOK = 300;
const PLAIN_LOOK = 80; // of `sort_key=V`, which goes only when it looks like a key
const PAIR_LOOK = 4000; // of `user:V`, where the sign between the two is looked for
// How much more all the values of one text may read together. No part of a text is a value many times over, unless it was
// made for that: then what is left of a line goes without being read.
let toRead = 0;
// The next line break is asked for again and again from places of one long line, so the last answer is kept.
let line = { s: '', from: 0, to: -1 };
const lineEnd = (s, i, max) => {
  if (line.s !== s || i < line.from || i > line.to) {
    BREAK_RE.lastIndex = i;
    const m = BREAK_RE.exec(s);
    line = { s: s, from: i, to: m ? m.index : s.length };
  }
  return Math.min(line.to, i + (max || MAX_VALUE));
};
const BREAK_RE = /[\r\n]/g;
// So is the place of the next `”`, `’` and `»`.
let curls = { s: '' };
function curlyEnd(s, quote, i) {
  if (curls.s !== s) curls = { s: s };
  const last = curls[quote];
  if (last && i >= last.from && i <= last.to) return last.to;
  const to = s.indexOf(quote, i);
  curls[quote] = { from: i, to: to === -1 ? s.length : to };
  return curls[quote].to;
}

// And the last `'` before `eol`: every piece of one word asks for the same one.
let lastQuote = { s: '', eol: -1, at: -1 };
function lastQuoteBefore(s, eol) {
  if (lastQuote.eol !== eol || lastQuote.s !== s) lastQuote = { s: s, eol: eol, at: s.lastIndexOf("'", eol - 1) };
  return lastQuote.at;
}

// Where a quoted piece that was opened by `open` ends: the index of its closing quote, or -1. `eol`: where to stop.
function closing(s, from, open, eol) {
  const quote = open[open.length - 1];
  const slashes = open.replace(/[^\\]/g, '').length;
  for (let i = from; i < eol; i++) {
    if (s[i] !== quote) continue;
    let n = 0;
    while (i - n > from && s[i - n - 1] === '\\') n++;
    if (n <= slashes) return i - n;
    // `\"` goes on, but a shell knows no escape in '…': there it is the end when no other quote follows.
    if (open === "'" && i >= lastQuoteBefore(s, eol)) return i;
  }
  toRead -= eol - from; // the next quote may look as far again
  return -1;
}

/**
 * The word of a command line at `from`, its quoted pieces included: `V`, `'two words'`, `$'V'`, `ab"c d"e`, `\"V\"`.
 * @param {string} s - The text.
 * @param {number} from - Where the word starts.
 * @param {RegExp} [stop] - Characters that end it too when it is not quoted.
 * @param {number} [size] - How far to read, MAX_VALUE when not given.
 * @returns {Word} Without its quotes when it is one quoted piece.
 */
function wordAt(s, from, stop, size) {
  const eol = lineEnd(s, from, size);
  const curly = '“‘«'.indexOf(s[from] || ' ');
  if (curly !== -1) {
    const end = curlyEnd(s, '”’»'[curly], from);
    if (end < eol) return { start: from + 1, end: end, quote: s[from] };
  }
  const first = at(QUOTE_RE, s, from);
  let i = from;
  if (first) {
    const end = closing(s, from + first.length, first, eol);
    if (end === -1) return { start: from + first.length, end: eol, quote: first };
    i = end + first.replace('$', '').length;
    if (!/[^\s,;:)\]}|&<>\\]/.test(s[i] || ' ') && !s.startsWith("\\''", i))
      return { start: from + first.length, end: end, quote: first };
  }
  const max = Math.min(s.length, from + (size || MAX_VALUE));
  while (i < max && !/\s/.test(s[i]) && !(stop && stop.test(s[i]))) {
    if (s.startsWith("\\''", i)) i += 2; // `'it'\''s'`: how a shell writes a quote in '…'
    const plain = at(/[^\s"'`\\$&#,\]}]{1,1000}/y, s, i); // none of these ends a word
    if (plain) {
      i += plain.length;
      continue;
    }
    const open = at(QUOTE_RE, s, i);
    if (!open) {
      i += s[i] === '\\' && s[i + 1] === ' ' ? 2 : 1; // `two\ words`
      continue;
    }
    // A quote inside a word opens a piece of it, or closes what the whole command stands in (`"tool --token V"`).
    if (/[\s,:}\])]/.test(s[i + open.length] || ' ')) break;
    const end = toRead > 0 ? closing(s, i + open.length, open, eol) : -1;
    i = end === -1 ? i + open.length : end + open.replace('$', '').length;
  }
  return { start: from, end: Math.min(i, max), quote: '' };
}

const NUMBER_RE = /^[+-]?\d{1,7}(?:[.,]\d+)?[%kKmMgGbBsh]?$/;
const FIXED_RE =
  /^(?:true|false|yes|no|on|off|auto|always|never|required|optional|string|str|text|value|number|boolean|any|unknown)$/i;
const SCHEME_RE =
  /^(?:basic|digest|bearer|oauth2?|oidc|saml|sso|ntlm|kerberos|negotiate|token|api[-_]?key|password|key|jwt|ssh|https?|iam|browser|device)$/i;
const POINTER_RE = /^(?:op|fileb?|arn|vault|keychain|secretsmanager|ssm):|^env:[A-Za-z_]\w*$/;
const PATH_RE =
  /^@?(?:~|\.{1,2}|[A-Za-z]:)[\\/]|^@?\/[\w.@-]+\/|^@?[\w./~-]*\.(?:pem|key|pub|crt|cer|p12|pfx|jks|json|ya?ml|toml|txt|env|conf|ini|asc|gpg|sig|js|ts|py|sh)$/;
const PLACEHOLDER_RE = /^(?:ID|NAME|VALUE|STRING|TEXT|FILE|DIR|PATH|USER|N|X|XXX+|VAR|ENV)$/;
const EXPANDS_RE = /^(?:\$\(|`|<\(|\$\{\{)/;
// `$X`, `%X%`, `${X}`, `${1:-}`, `${X%%#*}`; not a default that is written out (`${X:-V}`).
const REFS_RE =
  /\$(?:env:)?\w+|\$\{(?:env:)?[\w[\]$@*#]+(?:[%#/^,][^{}]*|:?[-=?+](?:\$\w+)?(?:\/[\w./-]*)?(?=\}))?\}|%\w+%/gi;
const isRefs = (v) => /[$%]/.test(v) && /^[/:.,_;()"'\s-]*$/.test(v.replace(REFS_RE, ''));
// `{session}`, `{exec:…}`: filled in, or looked up, by the program.
const FILLED_RE = /^\{(?:[\w.-]+\}|(?:exec|json|dotenv|env|file|keychain):)/;
const CODE_RE =
  /^(?:[A-Za-z_][\w.]*\(|(?:process\.env|import\.meta|os\.environ|Deno\.env|config|settings|self|this)\b[.[]|\{[\w.]+\}$)/;
const ID_RE =
  /^(?:[a-z]{1,10}[_-])?(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{6,12}|\d[\dT:_-]*)$|^(?:ses|local|j|msg|thread)[_-][\w-]+$/i;
// A word after an option in a sentence about it, English and Turkish: `--access-token is required`.
const PROSE_WORDS = set(
  'a an the is are was were be been and or but to for from with without in into of on at by as if when then than that this ' +
    'which it its not no nor must should can could will would may has have had does do did only also instead before after ' +
    'flag flags overrides option options argument arguments parameter switch works takes needs means sets gives ' +
    've veya ile için gibi bir bu şu da de ki mi olarak olan olmadan verilmeden gerekli yok var değil ise bayrağı seçeneği ' +
    'parametresi değeri',
);

const bare = (v) => v.replace(/^[\s"'`([{<,;]+|(?:\\[nrt]|[\s"'`)\]}>,;:.])+$/g, '');
// A run that is no word: 16 letters and digits, both of them.
const hasRun = (v) => (v.match(/[A-Za-z0-9+/]{16,}/g) || []).some((r) => /\d/.test(r) && /[A-Za-z]/.test(r));

/**
 * Can this value be the secret that `name` names?
 * @param {string} s - The text.
 * @param {Word} w - The value.
 * @param {{ password: boolean, plain: boolean, word: string }} name - From secretName().
 * @returns {boolean}
 */
function isSecretValue(s, w, name) {
  const v = s.slice(w.start, Math.min(w.end, w.start + LOOK));
  if (/-----(?:BEGIN|END) /.test(v)) return false; // a private key is masked whole, by its first and last line
  const b = bare(v);
  if (
    isBlank(b) ||
    /^(?:true|false|null|none)$/i.test(b) ||
    /^<[\w |.:-]+>/.test(v) ||
    /^%(?:[sd]|\(\w+\)s)$/.test(b) ||
    FILLED_RE.test(v)
  )
    return false;
  const literal = w.quote === "'";
  if (isEnvRefOrEmpty(v) || isEnvRefOrEmpty(b) || POINTER_RE.test(b) || (!literal && isRefs(v))) return false;
  if (!literal && (EXPANDS_RE.test(v) || (!w.quote && (CODE_RE.test(v) || EXPANDS_RE.test(b))))) return false;
  // `--token TOKEN` in a usage line, `API_KEY_NAME = 'STRIPE_KEY'`
  if (/^[A-Z][A-Z_]*$/.test(b) && (secretName(b, false) || PLACEHOLDER_RE.test(b))) return false;
  if (name.plain) return hasRun(b);
  if (/^\d{1,3}$/.test(b)) return false;
  if (name.password) return !(name.word === 'pin' && /^\d+\.\d+[\w.]*$/.test(b)); // `--pin 1.2.3`
  // The name of another constant, the number of an issue.
  if (name.word === 'key' && /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$|^[A-Z]{2,10}-\d{1,6}$|^[a-z]+_key$/.test(b)) return false;
  if (NUMBER_RE.test(b) || FIXED_RE.test(b)) return false;
  if (name.word === 'auth' && SCHEME_RE.test(b)) return false;
  if (name.word === 'session' && ID_RE.test(b)) return false;
  return /^(?:token|secret)/.test(name.word) || !PATH_RE.test(b.replace(REFS_RE, '~')) || hasRun(b);
}

// ---- 3. named values: --option V, NAME=V, "NAME": "V" ----------------------------------------------------------

const NAME_RE = /(?<![\w.-])(--?|[–—]|\/)?([A-Za-z_][\w.-]{0,80})(?![\w.-])/g;
const NAME_HINT_RE = /key|token|secret|pass|pwd|pw|pin|otp|cred|auth|bearer|cookie|session|sig|jwt|pat|private|user/i;
const NEXT_LINE = '[ \\t]*[\\\\`^]\\r?\\n[ \\t]*'; // a line that goes on in the next one: sh, PowerShell, cmd
const ESC_WS = '(?:\\s|\\\\{1,8}[nrt]){0,200}';
// Between the pieces of a list: `"--token", "V"`, `'-p' 'V'`; and of a YAML list, one piece a line.
const PIECE =
  '\\\\{0,8}["\'][ \\t]*,' +
  ESC_WS +
  '(?=\\\\{0,8}["\'])|["\'][ \\t]+(?=\\$?["\'])|["\']?\\r?\\n[ \\t]*-[ \\t]+(?=[^-\\s])';
const GAP_RE = new RegExp('(?:' + PIECE + '|(?:' + NEXT_LINE + '|[ \\t]+))', 'y');
const OPTION_SEP_RE = new RegExp('(?:=|:(?=\\S)|' + PIECE + '|(?:' + NEXT_LINE + '|[ \\t]+)+(?!--))', 'y');
const ASSIGN_RE = /(\\{0,8}["'`]?\]?|\})([ \t]{0,40})([?:+]?=(?![=~>])|:(?![:=/])|,)([ \t]{0,40})/y;
const NEXT_OPTION_RE =
  /^(?:--[A-Za-z]|-\w{1,4}(?!\S)|-[a-z]+(?![^\s=])|\\{0,8}["'](?:--[A-Za-z][\w-]*|-\w{1,4}|-[a-z]+)\\{0,8}["'=])/;
const DEFAULT_RE = /:?[-=](?=[^}\s])/y; // `${X_KEY:-V}`
const SETTER_RE =
  /(?:^|[\s;&|"'`(])(?:set|setx|setenv|config(?:[ \t]+set)?|ENV|Set-Item)(?:[ \t]+--?[\w-]+){0,4}[ \t]+["']?(?:\/\/[^\s"']{1,200}:|env:\\?)?$/i;

function namedValues(s, found) {
  let done = 0; // a name inside a value that goes is gone with it
  const add = (start, end) => {
    found(start, end);
    done = Math.max(done, end);
  };
  for (const m of s.matchAll(NAME_RE)) {
    if (m.index < done) continue;
    let name = m[2];
    const dash = m[1] || '';
    if (!NAME_HINT_RE.test(name) && dash !== '/') continue;
    const end = m.index + m[0].length;
    let start = end - name.length;
    if (dash && dash !== '/') {
      // Chat programs write `--` as one long dash. In a sentence that is a dash too, so the name must look like an option.
      if (!dash.startsWith('-') && !name.includes('-') && s[end] !== '=') continue;
      const read = option(s, name, end, add);
      if (read > done) done = read;
      continue;
    }
    if (dash === '/') {
      // `/password:V`, `/p:V`, as Windows programs take it
      const named = secretName(name, true) || (/^p$/i.test(name) ? secretName('pass', true) : null);
      if (named && s[end] === ':' && !/\w/.test(s[m.index - 1] || '')) value(s, end + 1, named, add);
      continue;
    }
    if (s[start - 1] === '\\' && /^[nrt]./.test(name)) {
      name = name.slice(1); // the line break before it is written as \n
      start++;
    }
    const last = name.slice(name.lastIndexOf('.') + 1);
    const named = secretName(last, false);
    if (named) assignment(s, last, named, start, end, add);
  }
}

/**
 * Give the value at `from` to `add` when it can be the secret that `named` stands for.
 * @param {string} s @param {number} from @param {any} named - From secretName().
 * @param {(a: number, b: number) => void} add
 * @param {RegExp} [stop] - See wordAt().
 * @param {string} [open] - The quote that stands before the name (`"X_KEY=two words"`): the value ends with it.
 */
function value(s, from, named, add, stop, open) {
  if (!open && at(CLOSES_RE, s, from)) return;
  const read = function (size) {
    const end = open ? closing(s, from, open, lineEnd(s, from, size)) : -1;
    return end > from ? { start: from, end: end, quote: open || '' } : wordAt(s, from, stop, size);
  };
  // Its beginning tells what it is. Only a value that goes is read to its end, so many long ones cost no more than one.
  const look = named.plain ? PLAIN_LOOK : LOOK;
  let w = read(look);
  const more = lineEnd(s, from, MAX_VALUE) > from + look;
  // The quote that it began with is not closed yet: all of this is in it.
  if (open && more && !w.quote) w = { start: from, end: from + look, quote: open };
  if (!isSecretValue(s, w, named)) return;
  if (more) {
    w = toRead > 0 ? read(MAX_VALUE) : { start: w.start, end: lineEnd(s, from, MAX_VALUE), quote: w.quote };
    toRead -= w.end - from;
  }
  add(w.start, w.end);
}

function option(s, name, end, add) {
  const sep = at(OPTION_SEP_RE, s, end);
  const listed = !sep && s[end] === ',' && /\[[^\]\n]*$/.test(s.slice(Math.max(0, end - 300), end)); // [--token, V]
  if (!sep && !listed) return;
  const from = end + (listed ? at(/,[ \t]*/y, s, end).length : sep.length);
  if (/^(?:[\w-]*-)?user$/i.test(name)) return userPass(s, from, add, ':');
  const named = secretName(name, true);
  if (!named || (named.word === 'pw' && named.words.length > 1)) return;
  const spaced = sep !== '=' && sep !== ':';
  if (spaced && SWITCH.has(named.words[0]) && named.words.length > 1) return;
  if (spaced && !at(QUOTE_RE, s, from) && isProse(s, from)) return;
  // `--token --verbose`, `--password -h db`: it has no value
  if (spaced && NEXT_OPTION_RE.test(s.slice(from, from + 40))) return;
  // `[--session ID-PREFIX]`: a usage line
  if (/[[|]\s?-{0,2}$/.test(s.slice(Math.max(0, end - name.length - 4), end - name.length)))
    if (/^[ =][A-Z][A-Z-]*\]/.test(s.slice(end, end + 40))) return;
  value(s, from, named, add, listed ? /[,\]]/ : undefined);
}

const isProse = (s, from) => PROSE_WORDS.has(bare(at(/\S{1,40}/y, s, from)).toLowerCase());
// The same for a place that a program knows: `-p 'for …'` is no sentence.
const isWord = (s, from) => !at(QUOTE_RE, s, from) && isProse(s, from);

function assignment(s, name, named, start, end, add) {
  const caps = /^[A-Z_][A-Z0-9_]*$/.test(name);
  const lead = s[start - 1] || '';
  if (lead === '{' && s[start - 2] === '$') {
    const sep = at(DEFAULT_RE, s, end);
    if (sep) return value(s, end + sep.length, named, add, /\}/);
  }
  ASSIGN_RE.lastIndex = end;
  const m = ASSIGN_RE.exec(s);
  if (!m) {
    const gap = at(/["']?[ \t]+/y, s, end);
    if (
      gap &&
      (named.words.length > 1 || /[._]/.test(s.slice(start, end))) &&
      SETTER_RE.test(s.slice(Math.max(0, start - 240), start))
    )
      if (s[end + gap.length] !== '-' && !isProse(s, end + gap.length)) value(s, end + gap.length, named, add);
    return;
  }
  const from = end + m[0].length;
  // A YAML block: `X_KEY: |` and the lines under it that are set in
  const block = m[3] === ':' && /^[|>][-+\d]*[ \t]*\r?\n([ \t]+)/.exec(s.slice(from, from + 200));
  if (block) {
    let to = from + block[0].length - block[1].length;
    const first = to;
    const go = (max) => {
      while (s.startsWith(block[1], to) && to - first < max)
        to = Math.min(s.length, s.indexOf('\n', to) + 1 || s.length);
    };
    go(LOOK);
    const w = { start: first + block[1].length, end: to, quote: '|' };
    if (!isSecretValue(s, w, named)) return;
    go(MAX_VALUE);
    add(w.start, s[to - 1] === '\n' ? to - 1 : to);
    return;
  }
  const quoted = at(QUOTE_RE, s, from) !== '';
  const shut = m[1].replace(/[\]}]/g, '');
  const query = lead === '?' || lead === '&';
  // One plain word says too little: `key=ArrowUp`, `session=main`. In an address it is a parameter with a value.
  const single = !caps && named.words.length === 1 && /^(?:key|pat|sig)$/.test(named.word);
  const weak = !query && (single || (named.word === 'session' && m[3] !== ','));
  const rule = weak ? Object.assign({}, named, { plain: true }) : named;
  if (m[3] === ',') {
    // SetEnvironmentVariable("X_KEY", "V")
    if (caps && shut && quoted && /\(\s*\\{0,8}["'`]$/.test(s.slice(Math.max(0, start - 20), start)))
      value(s, from, rule, add);
    return;
  }
  if (m[3] === ':') {
    const alone = /(?:^|\n)[ \t]*(?:-[ \t]+)?$/.test(s.slice(Math.max(0, start - 60), start));
    const line = s.slice(from, lineEnd(s, from, 400)).trimEnd();
    const one = /^\S+[ \t]*(?:$|[\r\n])/.test(s.slice(from, from + 400));
    if (
      !(shut && quoted) &&
      !(caps && name.includes('_') && m[4]) &&
      !(alone && m[4] && (quoted || (one && !/[,;({[|>]$/.test(line))))
    )
      return;
    return value(s, from, rule, add);
  }
  if (m[4] && !m[2] && !quoted && !/^\S+[ \t]*(?:$|[\r\n])/.test(s.slice(from, from + 400))) return; // `X_KEY= cmd`
  // `rowKey = next` is code, and so are `ROW_KEY = next;` and `ROW_RE = new RegExp(`: `X_KEY = V` stands alone on its line.
  const lone = /^[^\s/][^\s]*(?<![;({,])(?:$|\s+#)/;
  if (m[2] && !quoted && !(caps && lone.test(s.slice(from, lineEnd(s, from, 400)).trimEnd()))) return;
  // `"X_KEY=two words"`: the quote stands before the name
  const open = !shut && /["']/.test(lead) ? at(/\\{0,8}["']/y, s, start - 1 - slashesBefore(s, start - 1)) : '';
  if (open && !quoted) return value(s, from, rule, add, undefined, open);
  // requests.get(url, auth=("user", "V"))
  const pair = /^\(\s*["'][^"'\n]{0,200}["']\s*,\s*/.exec(s.slice(from, from + 300));
  if (pair && named.word === 'auth') return value(s, from + pair[0].length, secretName('password', true), add);
  value(s, from, rule, add, query ? /[&#]/ : undefined);
}

function slashesBefore(s, i) {
  let n = 0;
  while (n < 8 && s[i - n - 1] === '\\') n++;
  return n;
}

// ---- 4. places that a program knows ------------------------------------------------------------------------------

/**
 * `user:V` after `-u`. With no password, or a placeholder for one, the name alone is the secret (`-u sk_…:`).
 * @param {string} s @param {number} from @param {(a: number, b: number) => void} add
 * @param {string} sign - What divides the two.
 * @param {boolean} [sure] - The program is one that takes a password here.
 * @returns {number} where the word ends: no other place begins inside it.
 */
function userPass(s, from, add, sign, sure) {
  const w = wordAt(s, from, undefined, PAIR_LOOK);
  const v = s.slice(w.start, w.end);
  const cut = v.indexOf(sign);
  if (cut === -1 || /^\w+:\/\//.test(v)) return w.end;
  const user = v.slice(0, cut);
  const pass = v.slice(cut + 1);
  // `-u 1000:1000`, `-u node:node`: a user and a group
  if (!sure && (/^\d*$/.test(pass) || pass === user || /^[\\/]/.test(pass))) return w.end;
  const isRef = (x) => isBlank(x) || isEnvRefOrEmpty(x) || isRefs(x) || EXPANDS_RE.test(x);
  if (isRef(user)) {
    if (!isRef(pass)) add(w.start + cut + 1, w.end);
  } else if (!isRef(pass) || !/[$%{<`(]/.test(pass)) add(w.start, w.end); // the name can be a key: `-u KEY:unused`
  return w.end;
}

const LOGIN =
  '(?:docker|podman|nerdctl|buildah|skopeo|helm|oras|crane|az|oc|cf|ibmcloud|cloudctl)\\b[^\\n|;&]{0,80}?\\blogin';
// [program, the options that hold a secret, what divides user and password when it is a pair, only glued (`-pV`), what follows a space and is no secret]
const PROGRAMS = [
  ['curl', '[a-zA-Z#]{0,8}?[uU]', ':'],
  ['https?|xh|hey', 'a', ':'],
  ['ab', '[AP]', ':'],
  ['lftp', 'u', ','],
  ['smbclient|rpcclient|smbget|smbmap', 'U', '%'],
  ['(?:mysql|mongo)\\w*|mariadb[\\w-]*|mycli', 'p', '', false, /^\d{1,5}(?!\S)/], // `ssh mysql -p 2222` is a port
  ['sshpass|rabbitmqadmin|cqlsh|ncftp\\w*|rdesktop|' + LOGIN, 'p'],
  ['7z\\w{0,2}|rar|unrar', 'p', '', true],
  ['redis-cli', 'a'],
  ['sqlcmd|bcp|osql|unzip|zip|zipcloak|mosquitto_\\w+', 'P'],
  ['ldap[a-z]+', '[wW]'],
  ['ssh-keygen', '[NP]'],
  ['openssl', '[kK]'],
  ['security', '[wpP]'],
].map(function (p) {
  return {
    program: new RegExp('(?<![\\w.@:-])(?:' + p[0] + ')(?:\\.exe)?(?=[\\s"\'`\\\\])', 'g'),
    flag: new RegExp('(?<=[\\s"\'`])-' + p[1], 'g'),
    pair: p[2],
    glued: !!p[3],
    not: p[4],
  };
});
// Another program's options begin here, also in a sentence: `after the mysql dump I ran mkdir -p out`.
const OTHER = '\\b(?:mkdir|cp|scp|ssh|tar|psql|install|ps|nc|nmap|make|cargo|git)(?=[ \\t])';
const COMMAND_END_RE = new RegExp(
  '"(?:[^"\\\\\\n]|\\\\[^\\n]){0,400}"|\'[^\'\\n]{0,400}\'|(?<end>[|;\\n]|&&|[ \\t]&[ \\t]|' + OTHER + ')',
  'g',
);

// `-p 8080:80`, `-p 127.0.0.1:80:80/tcp`: published ports, also where a program's name is only an argument before it
const PORTS_RE = /^"?(?:[\d.]+:)?\d{1,5}(?:-\d{1,5})?:\d{1,5}(?:-\d{1,5})?(?:\/(?:tcp|udp|sctp))?(?=$|[\s"'`,;|&)\]])/;

function commandEnd(s, from) {
  const max = Math.min(s.length, from + 4000);
  const part = s.slice(from, max);
  for (const m of part.matchAll(COMMAND_END_RE)) {
    if (!m.groups || m.groups.end === undefined) continue;
    if (m[0] === '\n' && /[\\`^,[]\r?$/.test(part.slice(Math.max(0, m.index - 2), m.index))) continue; // it goes on
    return from + m.index;
  }
  return max;
}

function programPlaces(s, add) {
  const password = secretName('password', true);
  for (const p of PROGRAMS) {
    let done = 0;
    let read = 0; // an option inside a value that goes is gone with it
    const take = (start, end) => {
      add(start, end);
      read = Math.max(read, end);
    };
    for (const m of s.matchAll(p.program)) {
      if (m.index < done) continue;
      const from = m.index + m[0].length;
      done = commandEnd(s, from);
      for (const f of s.slice(from - 1, done).matchAll(p.flag)) {
        const end = from - 1 + f.index + f[0].length;
        if (end < read) continue;
        const gap = s[end] === '=' ? '=' : at(GAP_RE, s, end);
        if ((p.glued && gap) || (!gap && at(CLOSES_RE, s, end))) continue;
        const word = end + gap.length;
        if (gap && gap !== '=' && (/^(?:-[-\w]|[<>|&])/.test(s.slice(word, word + 2)) || isWord(s, word))) continue;
        const next = gap ? s.slice(word, word + 80) : '';
        if (PORTS_RE.test(next) || (p.not && p.not.test(next))) continue;
        if (p.pair) read = Math.max(read, userPass(s, word, add, p.pair, true));
        else value(s, word, password, take);
      }
    }
  }
}

const HEADER = '(?<name>[A-Za-z][\\w-]{1,60})[ \\t]{0,4}:[ \\t]{0,8}';
const HEADER_RE = new RegExp(
  '(?:(?<![\\w-])(?:-H|--header|--proxy-header)(?:=|' +
    PIECE +
    '|[ \\t]+)?\\$?(?:\\\\{0,8}["\'])?|(?<![\\w-])(?=[Xx]-))' +
    HEADER,
  'g',
);
const COOKIE_RE = new RegExp(
  '(?<![\\w-])(?:-b|--cookie)(?:=|' + PIECE + '|[ \\t]+)?(?=\\$?\\\\{0,8}["\']?[\\w.-]{1,60}=)',
  'g',
);
const USER_RE = new RegExp('(?<![\\w-])-u(?:=|' + PIECE + '|[ \\t]+)', 'g'); // of any program
const OTHER_PLACES = [
  /\bhtpasswd[ \t]+-[a-zA-Z]{0,8}b[a-zA-Z]{0,8}[ \t]+(?:-\S{1,40}[ \t]+){0,6}(?:[^\s-]\S{0,200}[ \t]+){1,2}(?=\S{1,200}[ \t]*(?:$|[\n;|&]))/g,
  /\bgh[ \t]+secret[ \t]+set\b[^\n;|&]{0,200}?[ \t](?:--body(?:=|[ \t]+)|-b(?:=|[ \t]*))/g,
  /\bvault[ \t]+login[ \t]+(?![-\w]*=|-)/g,
  /\bConvertTo-SecureString[ \t]+(?:-(?:String|AsPlainText|Force)[ \t]+)*(?!-)/gi,
];

// { "name": "X_KEY", "value": "V" }, and the same in YAML
const PAIR_RE =
  /(?<![\w-])(?:name|key)\\{0,8}["']?[ \t]*:[ \t]*\\{0,8}["']?([\w.-]{1,80})\\{0,8}["']?[ \t]*(?:,|\\{1,8}n|\r?\n)(?:\s|\\{1,8}[nrt]){0,40}\\{0,8}["']?value\\{0,8}["']?[ \t]*:[ \t]*/gi;

function otherPlaces(s, found) {
  let done = 0;
  const add = (start, end) => {
    found(start, end);
    done = end;
  };
  for (const m of s.matchAll(PAIR_RE)) {
    const named = m.index >= done && secretName(m[1], true);
    if (named && named.words.length + (named.word === 'key' ? 0 : 1) > 1 && !m[1].includes('.'))
      value(s, m.index + m[0].length, named, add);
  }
  done = 0;
  for (const m of s.matchAll(HEADER_RE)) {
    const named = m.groups && secretName(m.groups.name, true);
    if (!named || m.index < done) continue;
    const from = m.index + m[0].length;
    const open = /(\\{0,8}["'])[^"'\n]*$/.exec(m[0]);
    value(s, from, named, add, undefined, open ? open[1] : undefined);
  }
  done = 0;
  for (const m of s.matchAll(COOKIE_RE)) {
    if (m.index < done) continue;
    const w = wordAt(s, m.index + m[0].length, undefined, PAIR_LOOK);
    done = w.end;
    const cut = s.indexOf('=', w.start) + 1;
    if (isSecretValue(s, { start: cut, end: w.end, quote: w.quote }, secretName('token', true))) found(cut, w.end);
  }
  done = 0;
  for (const m of s.matchAll(USER_RE)) if (m.index >= done) done = userPass(s, m.index + m[0].length, found, ':');
  for (const re of OTHER_PLACES) {
    done = 0;
    for (const m of s.matchAll(re)) {
      const from = m.index + m[0].length;
      if (from >= done && !isWord(s, from)) value(s, from, secretName('password', true), add);
    }
  }
}

// ---- 5. masking --------------------------------------------------------------------------------------------------

/**
 * Every value in `text` that a command line or an assignment names as a secret, in order and without overlaps.
 * @param {string} text - The text.
 * @returns {{ start: number, end: number }[]}
 */
function commandSpans(text) {
  const s = blankMarkers(String(text));
  /** @type {{ start: number, end: number }[]} */
  const found = [];
  const add = (start, end) => {
    if (end > start && !isBlank(s.slice(start, end))) found.push({ start: start, end: end });
  };
  toRead = 20 * s.length;
  namedValues(s, add);
  programPlaces(s, add);
  otherPlaces(s, add);
  line = { s: '', from: 0, to: -1 }; // the text is not kept
  curls = { s: '' };
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const out = [];
  for (const f of found) {
    const last = out[out.length - 1];
    if (last && f.start <= last.end) last.end = Math.max(last.end, f.end);
    else out.push(f);
  }
  return out;
}

function maskSpans(text, spans) {
  let out = '';
  let from = 0;
  for (const sp of spans) {
    out += text.slice(from, sp.start) + SECRET_MARKER;
    from = sp.end;
  }
  return out + text.slice(from);
}

/**
 * Mask the secrets that command lines and assignments name.
 * @param {string} text - The text.
 * @returns {string}
 */
function maskCommands(text) {
  return maskSpans(text, commandSpans(text));
}

/**
 * What the pieces before it say about one piece of a command line that is kept as a list (`["tool", "--token", "V"]`).
 * What a piece says itself (`sh -c '…'`) is not in it: see commandSpans().
 * @param {string} piece - The piece.
 * @param {string[]} lead - The pieces before it.
 * @returns {{ start: number, end: number }[]}
 */
function pieceSpans(piece, lead) {
  // Read as a list of quoted texts. A quote or a backslash in a piece would end it, and a line break the line, so each
  // stands as one other character: only where the secret is matters here.
  const plain = (p) => p.replace(/["\\]/g, '\u0001').replace(/[\r\n]/g, ' ');
  const before = lead.map((p) => '"' + plain(p) + '", ').join('') + '"';
  return commandSpans(before + plain(piece) + '"')
    .filter((sp) => sp.end > before.length)
    .map((sp) => ({
      start: Math.max(0, sp.start - before.length),
      end: Math.min(piece.length, sp.end - before.length),
    }));
}

export { maskCommands, pieceSpans, commandSpans, secretName };
