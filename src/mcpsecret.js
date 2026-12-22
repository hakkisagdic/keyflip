// Does an MCP server's definition carry a secret where others can read it (FAB-1904)? Its command, arguments,
// URL and headers helper go into Codex's argv, which every program on the machine sees, and into a project's
// .mcp.json, which is committed. redact() cleans known key shapes out of text for a report; here a value that a
// NAME calls a secret counts too, whatever it looks like: `--api-key x`, `?token=x`, `X-Api-Key: x`.
//
// The answer is the PLACE ("the argument --api-key"), never the value, or null. It errs towards refusing: what
// a secret's name holds must be nothing but variable references, a plain word such as `none`, or one file path, and
// a command substitution is refused wherever it stands. The way out is a reference such as ${NAME}.
import fs from 'fs';
import path from 'path';
import { redact, REDACTED } from './redact.js';
import { scanText } from './secretscan.js';

// ${NAME}, ${NAME:-} and Cursor's ${env:NAME}; also $NAME in capitals. A default (${NAME:-x}) is a value.
const REF = /\$\{(?:env:)?[A-Za-z_]\w*(?::-)?\}|\$[A-Z_][A-Z0-9_]*/g;
const ONLY_REF = new RegExp('^(?:' + REF.source + ')$');
const ONLY_REFS = new RegExp('^(?:(?:' + REF.source + ')[:@/.,_-]?)+$'); // `${USER}:${PASS}`
const SCHEME = /^(?:bearer|basic|token)\s+/i;

const SECRET_WORD =
  /^(?:keys?|pass|pwd|pw|pswd|pat|auth|authorization|bearer|cookies?|jwt|otp|sig|signature|credentials?|creds)$|(?:token|secret|password|passwd|passphrase|passwort|sifre(?:si|m)?|parola(?:si|m)?|apikey|accesskey|secretkey|privatekey|authkey)s?$/;
// `--public-key`, `--max-tokens`, `--no-auth`; `--token-file`, `--auth-type`, `--key-id`: about a secret, not one.
const NOT_FIRST = /^(?:public|pub|max|min|num|no|disable|enable|skip|total|count)$/;
const NOT_LAST =
  /^(?:files?|path|dir|url|uri|type|name|id|env|var|variable|limit|count|size|length|budget|ttl|expiry|timeout|helper|command|cmd|store|cache|provider|method|mode|scheme|format|alg|algorithm|issuer|endpoint|header|prefix|field|server|host|port|scopes?|required|enabled)$/;
const PLAIN = /^(?:true|false|yes|no|on|off|none|bearer|basic|digest|oauth2?)$/i;

function isSecretName(name) {
  const words = String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[şŞ]/g, 's')
    .replace(/[ıİ]/g, 'i')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!words.length || NOT_FIRST.test(words[0]) || NOT_LAST.test(words[words.length - 1])) return false;
  return words.some((w) => SECRET_WORD.test(w));
}

const unquote = (v) => v.trim().replace(/^["']|["']$/g, '');

// What a shell would run in place: `$(…)` or backticks. What it prints cannot be judged from its text.
const SUBSTITUTION = /\$\(|`/;
const SUBSTITUTION_PLACE = 'a command substitution (use ${NAME}, or put the command in a script file)';

// Known key shapes, whatever the text around them says.
function hasKeyShape(text) {
  return redact(text) !== text || scanText(text, { includeGenericHex: false }).length > 0;
}

// `./server.pem`, `~/.ssh/id_x`: only file name characters, an extension or a folder in it, and nothing in it that
// looks like a key.
function isFilePath(word) {
  const p = word.replace(REF, 'x');
  if (!/^(?:~|\.{1,2})[\\/][\p{L}\p{N}_.@+~\\/-]+$/u.test(p)) return false;
  if (!/[\\/].*[\\/]|\.[A-Za-z]\w{0,9}$/.test(p.replace(/^\.{1,2}/, ''))) return false;
  return !hasKeyShape(p) && !p.split(/[\\/]/).some(looksRandom);
}

/** Is this value of something with a secret's name a secret written out? It is judged whole, never cut at a space. */
function isLiteral(raw) {
  const v = unquote(String(raw)).replace(SCHEME, '').trim();
  if (!v || ONLY_REFS.test(v) || PLAIN.test(v)) return false;
  // `--key ./server.pem`: the name of a file. An absolute one must exist: base64 can start with a slash too.
  return !(path.isAbsolute(v) && fs.existsSync(v)) && !isFilePath(v);
}

function decode(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

// Does this look like the output of a random generator? In random letters and digits about every second step goes
// from a digit to a letter, back, or from lower case to upper; in words, camelCase, versions, dates and platform
// names it is rarely more than one in five. A UUID and a hex digest are random whatever their digits are.
const RANDOM_MIN = 20;
const UUID_OR_HEX = /(?<![0-9a-z])(?:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[0-9a-f]{32,})(?![0-9a-z])/i;
function looksRandom(text) {
  if (UUID_OR_HEX.test(text)) return true;
  return [text].concat(text.split(/[^A-Za-z0-9]+/)).some(function (part) {
    const size = part.replace(/[^A-Za-z0-9]+/g, '').length;
    if (size < RANDOM_MIN) return false;
    const steps = part.match(/[0-9](?=[A-Za-z])|[A-Za-z](?=[0-9])|[a-z](?=[A-Z])/g) || [];
    return steps.length / size > 0.23;
  });
}

// A commit or a content digest in a URL pins what is fetched; it is as long and random as a key, and public.
const DIGEST = /(?:@|\bsha(?:1|256)[:-])(?:[0-9a-f]{64}|[0-9a-f]{40})(?![0-9a-z])/gi;
const CODE_HOST = /(?:^|[.@])(?:github|githubusercontent|gitlab|bitbucket|codeberg|jsdelivr)\.[a-z]+(?::\d+)?$/i;
const COMMIT = /(?<![0-9a-z])[0-9a-f]{40}(?![0-9a-z])/gi;
const GIT_PATH = /\/(?:commit|blob|tree|raw|archive|tarball)\/[0-9a-f]{40}(?![0-9a-z])/gi;

function inPath(authority, where) {
  let p = where.replace(REF, '').replace(DIGEST, '').replace(GIT_PATH, '');
  if (CODE_HOST.test(authority)) p = p.replace(COMMIT, '');
  return p.split('/').some((segment) => looksRandom(decode(segment)));
}

// The user names code hosts document for a token in the password: the same for everyone.
const FIXED_USER = /^(?:git|oauth2|x-access-token|x-token-auth)$/;

function inUserInfo(authority, scheme) {
  const at = authority.lastIndexOf('@');
  if (at === -1) return false;
  const info = authority.slice(0, at);
  const colon = info.indexOf(':');
  const user = decode(colon === -1 ? info : info.slice(0, colon));
  const pass = colon === -1 ? '' : decode(info.slice(colon + 1));
  if (pass && !ONLY_REF.test(pass)) return true;
  if (!user || FIXED_USER.test(user) || ONLY_REF.test(user)) return false;
  // Over HTTP the name can be the key, whatever the password is; `postgresql://postgres@localhost/db` only says who
  // connects.
  return /^(?:[a-z0-9.-]+\+)?https?$/i.test(scheme) || looksRandom(user);
}

// A password can hold the `/`, `?` or `#` that ends the host for a parser: `scheme://user:pa/ss@host`. A port and a
// path with an `@` (`https://host:8080/@scope/x`) is not one.
function inSplitUserInfo(text) {
  for (let at = text.indexOf('://'); at !== -1; at = text.indexOf('://', at + 3)) {
    const rest = text.slice(at + 3, at + 2000);
    const end = rest.search(/[\s"'<>]/);
    const word = end === -1 ? rest : rest.slice(0, end);
    const cut = word.search(/[/?#]/);
    const colon = word.indexOf(':');
    const last = word.lastIndexOf('@');
    if (colon === -1 || cut < colon || last < cut || word.slice(0, cut).includes('@')) continue;
    if (!/^\d{1,5}$/.test(word.slice(colon + 1, cut)) && isLiteral(word.slice(colon + 1, last))) return true;
  }
  return false;
}

function inUrls(text) {
  if (inSplitUserInfo(text)) return 'the user name or password in a URL';
  for (const m of text.matchAll(/([a-z][a-z0-9+.-]{0,30}):\/\/([^\s"'<>/?#]*)([^\s"'<>]*)/gi)) {
    if (inUserInfo(m[2], m[1])) return 'the user name or password in a URL';
    const from = m[3].search(/[?#]/);
    if (m[1].toLowerCase() !== 'file' && inPath(m[2], from === -1 ? m[3] : m[3].slice(0, from)))
      return 'the long random part in the path of a URL';
    if (from === -1) continue;
    for (const pair of m[3].slice(from + 1).split(/[?&#;]/)) {
      const eq = pair.indexOf('=');
      const name = decode(eq === -1 ? '' : pair.slice(0, eq));
      const value = decode(pair.slice(eq + 1));
      if ((isSecretName(name) || name.toLowerCase() === 'code') && isLiteral(value))
        return "the query parameter '" + name + "' of a URL";
      if (eq !== -1 && inPairs(value)) return "the query parameter '" + name + "' of a URL";
    }
  }
  return null;
}

// `name=value` and `name: value` anywhere in a text: a connection string (`Server=h;Pwd=x`), `a=1&pwd=x`,
// `{'pwd': 'x'}`.
const PAIR =
  /(?<![\p{L}\p{N}_.-])([\p{L}_][\p{L}\p{N}_.-]{0,80})["']?\s{0,8}[=:](?!\/\/)\s{0,8}("[^"]{0,600}"|'[^']{0,600}'|[^\s"',;&|]{1,600})/gu;
function inPairs(text) {
  PAIR.lastIndex = 0;
  for (let m = PAIR.exec(text); m; m = PAIR.exec(text)) {
    if (isSecretName(m[1])) {
      if (isLiteral(m[2])) return place(m[1]);
    } else PAIR.lastIndex = m.index + m[0].length - m[2].length; // `conn="Server=h;Pwd=x"`: read on inside the value
  }
  return null;
}

// Passwords in a fixed place of a text: SQL, .netrc and `user:password@host` without a scheme. `npm:name@1.2.3` and
// `image:tag@sha256:…` name a version.
const PLACES = [
  /\bidentified\s+(?:with\s+\S+\s+)?(?:by|as)\s+(?:"([^"]+)"|'([^']+)')/gi,
  /\bpassword\s+(?:"([^"]+)"|'([^']+)')/gi,
  /\blogin\s+\S+\s+password\s+(\S+)/gi,
  /(?<![\w/@.:-])(?!(?:npm|jsr|file|git|docker|pkg|workspace):)[\w.-]+:([^\s@/:"']+)@(?!sha(?:256|512):|v?\d+(?:\.\d+){0,2}(?![\w.]))[\w[]/gi,
];
function inPlaces(text) {
  for (const re of PLACES)
    for (const m of text.matchAll(re))
      if (isLiteral(m.slice(1).find((v) => v !== undefined) || '')) return 'a password in a text';
  return null;
}

// NAME=value, --name=value and `Name: value`, in one argument.
const NAMED = /^["']?((?:-{0,2}|\/)[\p{L}_][\p{L}\p{N}_.-]*)["']?\s*[=:](?!\/\/)\s*([\s\S]*)$/u;

// The words of a command line: first with quoted text kept whole, then split at every space, for a quote that is not
// one (`don't`). A `;` or `)` after a word belongs to the shell.
const SPLITS = [quotedWords, (text) => text.match(/\S+/g) || []];
const QUOTED = { '"': /"(?:\\[\s\S]|[^"\\])*"/y, "'": /'[^']*'/y };
function quotedWords(text) {
  const words = [];
  const closes = { '"': true, "'": true }; // once a quote has no end, no later one has: they are letters
  let from = -1;
  for (let i = 0; i <= text.length; i++) {
    const c = text[i];
    if (c === undefined || /\s/.test(c)) {
      if (from !== -1) words.push(text.slice(from, i));
      from = -1;
      continue;
    }
    if (from === -1) from = i;
    if (!closes[c]) continue;
    QUOTED[c].lastIndex = i;
    const m = QUOTED[c].exec(text);
    if (m) i += m[0].length - 1;
    else closes[c] = false;
  }
  return words;
}
const shellWord = (w) => unquote(w.replace(/[;&|)]+$/, ''));

function inText(text, depth) {
  const url = inUrls(text);
  if (url) return url;
  const named = NAMED.exec(text);
  if (named && isSecretName(named[1])) return isLiteral(named[2]) ? place(named[1]) : null;
  const inner = named && depth < 4 ? inText(unquote(named[2]), depth + 1) : null;
  if (inner) return inner;
  for (const m of text.matchAll(/"([\w.-]+)"\s*:\s*"([^"]*)"/g))
    if (isSecretName(m[1]) && isLiteral(m[2])) return "the field '" + m[1] + "'";
  // {"name":"password","value":"x"}
  for (const m of text.matchAll(/"(?:name|key)"\s*:\s*"([\w.-]+)"\s*,\s*"value"\s*:\s*"([^"]*)"/g))
    if (isSecretName(m[1]) && isLiteral(m[2])) return "the field '" + m[1] + "'";
  const written = inPairs(text) || inPlaces(text);
  if (written) return written;
  if (/\s/.test(text.trim()) && depth < 4) {
    // a command line in one argument
    for (const split of SPLITS) {
      const hit = inWords(split(text).map(shellWord), depth + 1);
      if (hit) return hit;
    }
  }
  const bare = text.replace(new RegExp('(?:\\b(?:Bearer|Basic|Token)\\s+)?(?:' + REF.source + ')', 'gi'), REDACTED);
  return hasKeyShape(bare) ? 'a value with the shape of a key' : null;
}

function place(name) {
  return (name[0] === '-' ? 'the argument ' : "the value of '") + name + (name[0] === '-' ? '' : "'");
}

// `-u user:password`: curl, wget and others. `docker run -u 1000:1000` is a user and a group, and a name alone is no
// secret; a name with nothing after the colon is how an API key is sent.
const USER_OPTION = /^(?:-u|-U|--user|--proxy-user|--userpwd|--auth|--basic-auth|--creds?)$/;
const USER_JOINED = /^(?:-[uU]|--(?:proxy-)?user=|--userpwd=|--auth=|--basic-auth=|--creds?=)(?=[^=])(.*)$/;
function isUserPass(value) {
  const v = unquote(value);
  const colon = v.replace(REF, (r) => 'x'.repeat(r.length)).search(/[:%]/);
  if (colon === -1 || /^\d+:\d+$/.test(v) || v.includes('://')) return false;
  const pass = v.slice(colon + 1);
  return pass ? isLiteral(pass) : isLiteral(v.slice(0, colon));
}

// Options of one letter that hold a password, by program: [apart or joined, joined only].
const SHORT = [
  [/^(?:sshpass|mongo(?:sh|dump|restore|export|import)?|7za?|7zr|unrar|rar|cqlsh|influx)$/, /^-p$/, /^-p(.+)$/],
  [/^(?:mysql\w*|mariadb[\w-]*|mycli)$/, null, /^-p(.+)$/],
  [/^(?:sqlcmd|bcp|osql|unzip|zip|isql|tsql|ncrack)$/, /^-P$/, /^-P(.+)$/],
  [/^redis-cli$/, /^-a$/, /^-a(.+)$/],
  [/^ldap\w+$/, /^-w$/, /^-w(.+)$/],
];
const program = (word) => word.replace(/^.*[\\/]/, '').replace(/\.(?:exe|cmd)$/i, '');

// `docker login -u me -p x`, also podman, helm, oc and other tools that sign in with `login`.
function inLogin(words) {
  const at = words.indexOf('login');
  if (at < 1) return null;
  for (let i = at + 1; i < words.length; i++) {
    if (words[i] === '-p' && words[i + 1] !== undefined && isLiteral(words[i + 1])) return place('-p');
    const m = /^-p(.+)$/.exec(words[i]);
    if (m && isLiteral(m[1])) return 'the argument -p';
  }
  return null;
}

function inShort(words) {
  const login = inLogin(words);
  if (login) return login;
  const rules = SHORT.filter((r) => words.some((w) => r[0].test(program(w))));
  for (let i = 0; i < words.length; i++) {
    const next = words[i + 1];
    if (USER_OPTION.test(words[i]) && next !== undefined && isUserPass(next)) return place(words[i]);
    const joined = USER_JOINED.exec(words[i]);
    if (joined && isUserPass(joined[1])) return 'the argument ' + words[i].slice(0, words[i].length - joined[1].length);
    for (const r of rules) {
      if (r[1] && r[1].test(words[i]) && next !== undefined && isLiteral(next)) return place(words[i]);
      const m = r[2].exec(words[i]);
      if (m && isLiteral(m[1])) return 'the argument ' + words[i].slice(0, 2);
    }
  }
  return null;
}

const BARE_NAME = /^(?:pass(?:word|wd|phrase)|pwd|şifre|sifre|parola|(?:api|access|secret|private)[_-]?key|secret)$/iu;
function inWords(words, depth) {
  const short = inShort(words);
  if (short) return short;
  for (let i = 0; i < words.length; i++) {
    const hit = inText(words[i], depth);
    if (hit) return hit;
    // the value is the next word: `--token x`, or a header split at its space
    const name = /^(?:(--?\p{L}[\p{L}\p{N}_.-]*)|(\p{L}[\p{L}\p{N}_-]*):)$/u.exec(words[i]);
    // `--token Bearer x`: the word after the scheme.
    const next = /^(?:bearer|basic|token)$/i.test(words[i + 1]) ? words[i + 2] : words[i + 1];
    if (next === undefined || /^(?:--|-[A-Za-z]$)/.test(next)) continue;
    if (name && isSecretName(name[1] || name[2]) && isLiteral(next)) return place(name[1] || name[2]);
    // a list of names and values: `password x`
    if (BARE_NAME.test(words[i]) && isLiteral(next)) return place(words[i]);
  }
  return null;
}

// ---- ordinary text that the rules above take for a secret --------------------------------------------------------
// calm() takes the misleading NAME out of a few exact forms and keeps everything else, so the same rules read the rest.
// A form is listed only when no part of it can be a secret: names are small letters, targets paths, tags versions.
const SMALL_NAME = '[a-z]{1,20}(?:[-_.][a-z]{1,20}){0,3}';
const SEGMENT = '[a-z0-9][a-z0-9._-]{0,40}';
const MOUNT = new RegExp(
  '^((?:~|\\.{1,2})?(?:/' +
    SEGMENT +
    ')*/)' +
    SMALL_NAME +
    '(:(?:/' +
    SEGMENT +
    ')*/)' +
    SMALL_NAME +
    '((?::(?:ro|rw|z|Z))?)$',
);
const IMAGE = new RegExp(
  '^((?:' +
    SEGMENT +
    '(?::\\d{2,5})?/)(?:' +
    SEGMENT +
    '/)*)' +
    SMALL_NAME +
    '(:(?:v?\\d{1,4}(?:\\.\\d{1,6}){0,3}|latest))$',
);
const HOST = new RegExp(
  '^([a-z][a-z0-9+.-]{0,20}://)' + SMALL_NAME + '(:\\d{1,5}(?:/(?:[a-z]{1,16}|v\\d{1,2})){0,4}/?)$',
);
// `--port=${NAME:-}` and `--mode=${NAME:-none}` hold no value.
const NO_DEFAULT = /^((?:--?[A-Za-z][\w-]{0,40}=)?\$\{(?:env:)?[A-Za-z_]\w*):-(?:none|true|false|yes|no|on|off)?(\})$/;
// An image needs a registry or an owner before its name: `password:1234` alone is a name and its value.
function calm(word) {
  const mount = MOUNT.exec(word) || IMAGE.exec(word);
  if (mount && !mount.slice(1).join('').split(/[/:]/).some(looksRandom))
    return mount[1] + 'x' + mount[2] + (mount[3] === undefined ? '' : 'x' + mount[3]);
  const json = parseJson(word);
  if (!json) return word.replace(NO_DEFAULT, '$1$2').replace(HOST, '$1x$2');
  if (!isWhole(json)) return word;
  const name = json.name.replace(/^--?/, '');
  if (isSecretName(name) && PLAIN_NAME.test(name) && holdsNothing(json.node, name)) return 'x=0';
  return json.before + JSON.stringify(calmJson(json.node));
}

// ---- JSON ----------------------------------------------------------------------------------------------------------
// `"tokens": {"input": 4096}` counts; a number anywhere else under a secret's name can be a PIN.
const COUNTED = /tokens$/i;
const COUNTER = /^(?:input|output|total|max|min|limit|count|used|remaining|cached|prompt|completion|budget)$/i;
const PLAIN_NAME = /^[A-Za-z]{1,20}(?:[-_.]?[A-Za-z]{1,20}){0,3}$/;
const STRING = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"/g;
const strings = (text) => (text.match(STRING) || []).length;
// `4096.00000000000000001234`: digits that the parsed number no longer has.
const exactNumbers = (text) =>
  (text.replace(STRING, ' ').match(/-?\d[\d.eE+-]*/g) || []).every(
    (n) => /^-?[\d.]{1,15}$/.test(n) || String(Number(n)) === n,
  );

// A text that is JSON, or a name with JSON after it (`--conf={…}`) -> { before, name, body, node }, else null.
function parseJson(text) {
  const at = text.search(/[[{]/);
  if (at === -1) return null;
  const named = at ? NAMED.exec(text) : null;
  if (at && !(named && /^[[{]/.test(named[2]))) return null;
  const body = named ? named[2] : text;
  let level = 0;
  for (const c of body.match(/[[\]{}]/g)) if ((level += c === '[' || c === '{' ? 1 : -1) > 100) return null;
  try {
    const node = JSON.parse(body);
    return { before: text.slice(0, text.length - body.length), name: named ? named[1] : '', body, node };
  } catch {
    return null;
  }
}

// Does the result hold all that the text says? A name that stands twice hides its first value: then the text has more
// strings than the result. A text too long for a regular expression (megabytes) counts as no.
function isWhole(json) {
  try {
    return strings(JSON.stringify(json.node)) === strings(json.body) && exactNumbers(json.body);
  } catch {
    return false;
  }
}

// Under a secret's name: only references, plain words, and the counters right in a `tokens` object.
function holdsNothing(node, name) {
  if (node === null || typeof node === 'boolean') return true;
  if (typeof node === 'number') return false;
  if (typeof node === 'string') return !isLiteral(node);
  if (Array.isArray(node)) return node.every((v) => holdsNothing(v, ''));
  return Object.entries(node).every(function ([k, v]) {
    if (typeof v === 'number') return COUNTED.test(name) && COUNTER.test(k) && Number.isInteger(v) && v >= 0 && v < 1e7;
    return PLAIN_NAME.test(k) && holdsNothing(v, '');
  });
}

function calmJson(node) {
  if (node === null || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map(calmJson);
  const out = Object.create(null); // a name such as `__proto__` stays a name
  let x = 'x';
  Object.entries(node).forEach(function ([k, v]) {
    if (typeof v !== 'string' && typeof v !== 'number' && isSecretName(k) && PLAIN_NAME.test(k) && holdsNothing(v, k)) {
      while (x in node || x in out) x += 'x';
      out[x] = 0;
    } else out[k] = calmJson(v);
  });
  return out;
}

// Each string under its own name, or under the secret's name it stands in: a list, or an object of accounts.
function inJson(node, where) {
  if (node === null || typeof node === 'boolean') return null;
  if (typeof node !== 'object') return where && isLiteral(node) ? where : inWords([String(node)], 1);
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = typeof v === 'number' && !where ? null : inJson(v, where);
      if (hit) return hit;
    }
    // `["--token", 1234]`: a number right after a word can be its value
    const isWord = (v, i) => typeof v === 'string' || (typeof v === 'number' && typeof node[i - 1] === 'string');
    return inWords(node.filter(isWord).map(String), 1);
  }
  for (const [k, v] of Object.entries(node)) {
    const own = isSecretName(k) ? "the field '" + k + "'" : null;
    const hit = inWords([k], 1) || (typeof v === 'number' && !own ? null : inJson(v, own || where));
    if (hit) return hit;
  }
  return null;
}

// ---- what only shows in another reading of the text ------------------------------------------------------------------
// Quotes lose their backslashes, however many; `'\''` is one quote inside a single-quoted text.
const unescape = (text) => text.replace(/'\\+''/g, "'").replace(/\\+(["']?)/g, (all, quote) => quote || all);
// `TOKEN=${A}"x"`: a quoted part right after a reference belongs to the value.
const AFTER_REF = /([\p{L}_][\p{L}\p{N}_.-]{0,80})\s{0,8}[=:]\s{0,8}\$\{[^\s"'}]{1,100}\}["'][\w$./~+-]/gu;
function inOtherReading(words) {
  for (const word of words) {
    const json = parseJson(word);
    const hit = json && inJson(json.node, isSecretName(json.name) ? place(json.name) : null);
    if (hit) return hit;
    for (const m of word.matchAll(AFTER_REF)) if (isSecretName(m[1])) return place(m[1]);
  }
  const plain = words.map(unescape);
  return plain.some((w, i) => w !== words[i]) ? inWords(plain.map(calm), 0) : null;
}

/** Where a server's own words (command, arguments, URL, headers helper, oauth) hold a secret, or null. */
function secretIn(def) {
  const words = [def.command]
    .concat(def.args || [], def.url, def.headersHelper)
    .filter((v) => v !== undefined && v !== null && v !== '')
    .map(String);
  const oauth = def.oauth ? JSON.stringify(def.oauth) : '';
  if (words.concat(oauth).some((w) => SUBSTITUTION.test(w))) return SUBSTITUTION_PLACE;
  const read = (list, extra) => inWords(list, 0) || (extra && inText(extra, 0)) || null;
  return (read(words, oauth) && read(words.map(calm), calm(oauth))) || inOtherReading(words.concat(oauth || []));
}

// `${NAME}`, `Bearer ${NAME}`, `Basic ${USER}:${PASS}`; not `$NAME`, which is not expanded in env and headers.
const BRACED = '\\$\\{(?:env:)?[A-Za-z_]\\w*(?::-)?\\}';
const ONLY_BRACED = new RegExp('^' + BRACED + '(?:[:@/.,_-]?' + BRACED + ')*$');

/** May this env value or header be written out? Only when it is nothing but variable references. */
function isReference(value) {
  return ONLY_BRACED.test(String(value).trim().replace(SCHEME, ''));
}

// The path of a URL for a report. Any part can be a key, so only the usual names of an endpoint are shown.
const ENDPOINT = /^(?:|mcp|sse|api|rpc|https?|stream|streamable|messages?|servers?|v\d{1,2}(?:(?:alpha|beta)\d?)?)$/;
function publicPath(pathname) {
  return pathname
    .split('/')
    .map((part) => (ENDPOINT.test(part) ? part : REDACTED))
    .join('/');
}

export { secretIn, isReference, isSecretName, looksRandom, publicPath };
