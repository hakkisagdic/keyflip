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
const PLAIN = /^(?:true|false|yes|no|on|off|none|bearer|basic|token|digest|oauth2?)$/i;

function wordsOf(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[şŞ]/g, 's')
    .replace(/[ıİ]/g, 'i')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}
const isAbout = (words) => NOT_LAST.test(words[words.length - 1]);

function isSecretName(name) {
  const words = wordsOf(name);
  if (!words.length || NOT_FIRST.test(words[0]) || isAbout(words)) return false;
  return words.some((w) => SECRET_WORD.test(w));
}

const unquote = (v) => v.trim().replace(/^["']|["']$/g, '');

// What a shell would run in place: `$(…)` or backticks. What it prints cannot be judged from its text.
const SUBSTITUTION = /\$\(|`/;
const SUBSTITUTION_PLACE = 'a command substitution (use ${NAME}, or put the command in a script file)';

const KEY_SHAPE = 'a value with the shape of a key';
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
  /(?<![\p{L}\p{N}_.-])([\p{L}_][\p{L}\p{N}_.-]{0,80})["']?\s{0,8}([=:])(?!\/\/)\s{0,8}("[^"]{0,600}"|'[^']{0,600}'|[^\s"',;&|]{1,600})/gu;
// What follows the `:` after a path, an image or a host: a mount point, a port or a version.
const AFTER_PATH = /^(?:\/[\w./:-]*|\d{1,5}(?:\/.*)?|v?\d+(?:\.\d+)+(?:-[a-z]+\d*)?|latest|r[ow])$/;
// The query of a URL, which inUrls has judged part by part; not one that ends in `NAME=` before a quote.
const QUERY = /(:\/\/[^\s"'<>?#]*)[?#][^\s"'<>]*(?<!=)(?=[\s"'<>]|$)/g;
function inPairs(whole) {
  const text = whole.replace(QUERY, '$1');
  PAIR.lastIndex = 0;
  for (let m = PAIR.exec(text); m; m = PAIR.exec(text)) {
    // `./token:/run/token` is a mount, `acme/auth:1.2` an image and `//auth:3000` a host. An escaped quote is read in
    // inText, without its backslash.
    const other = m[2] === ':' && text[m.index - 1] === '/' && AFTER_PATH.test(m[3]) && !looksRandom(m[3]);
    const rest = text.slice(m.index + m[0].length);
    const escaped = /^\\+$/.test(m[3]) && /^["']/.test(rest);
    if (isSecretName(m[1]) && !other) {
      // `${KEY:-x}`: the default is the value. `KEY=${A}"x"`: a quoted part right after it belongs to it.
      const isDefault = m[3][0] === '-' && /\$\{(?:env:)?$/.test(text.slice(0, m.index));
      const value = isDefault ? m[3].slice(1).replace(/\}.*$/s, '') : m[3];
      if (!escaped && (isLiteral(value) || (/\}$/.test(value) && /^["'][\w$./~+-]/.test(rest)))) return place(m[1]);
    } else PAIR.lastIndex = m.index + m[0].length - m[3].length; // `conn="Server=h;Pwd=x"`: read on inside the value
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
const SPLITS = [/(?:"(?:\\.|[^"\\])*"|'[^']*'|\S)+/g, /\S+/g];
const shellWord = (w) => unquote(w.replace(/[;&|)]+$/, ''));

// A text that is JSON is read as JSON: each string is judged under its own name.
const PLURAL = /(?:key|token|secret|password|passwd|passphrase|cookie|credential|cred)s$/i;
const quotes = (text) => text.split('"').length;
function parse(text) {
  if (!/^\s*[[{]/.test(text)) return undefined;
  try {
    const node = JSON.parse(text);
    // A name that stands twice would hide its first value.
    return quotes(JSON.stringify(node)) === quotes(text) ? node : undefined;
  } catch {
    return undefined;
  }
}

// `name`: the secret's name this node stands under, and `where` how it is called; null outside of one.
function inJson(node, name, where, depth) {
  if (node === null || typeof node === 'boolean') return null;
  if (typeof node !== 'object') return (where && isLiteral(node) && where) || inText(String(node), depth);
  // `"tokens": {"input": 4096}` counts something
  const count = (v) => typeof v === 'number' && PLURAL.test(name || '');
  if (Array.isArray(node)) {
    for (const v of node) {
      const hit = count(v) ? null : inJson(v, name, where, depth);
      if (hit) return hit;
    }
    return inWords(node.filter((v) => typeof v === 'string').map(String), depth);
  }
  const label = node.name || node.key; // {"name":"password","value":"x"}
  for (const [k, v] of Object.entries(node)) {
    let own = isSecretName(k) ? k : null;
    if (k === 'value' && typeof label === 'string' && isSecretName(label)) own = label;
    // Under `"api_keys": {"prod": …}` the names say whose key it is; under `"auth": {"type": …}` what it is.
    const says = !PLURAL.test(name || '') && (isAbout(wordsOf(k)) || k === 'realm');
    const [under, at] = own ? [own, "the field '" + own + "'"] : says ? [null, null] : [name, where];
    const hit = count(v) && !own ? null : inJson(v, under, at, depth);
    if (hit) return hit;
  }
  return null;
}

// Quotes lose their backslashes, however many; `'\''` is one quote inside a single-quoted text.
const unescape = (text) => text.replace(/'\\+''/g, "'").replace(/\\+(?=["'])/g, '');

function inText(text, depth) {
  const url = inUrls(text);
  if (url) return url;
  const named = NAMED.exec(text);
  const node = depth < 4 ? (parse(text) ?? (named ? parse(named[2]) : undefined)) : undefined;
  if (node !== undefined) {
    const name = named && isSecretName(named[1]) ? named[1] : null;
    return inJson(node, name, name && place(name), depth + 1) || (hasKeyShape(text) ? KEY_SHAPE : null);
  }
  if (named && isSecretName(named[1])) return isLiteral(named[2]) ? place(named[1]) : null;
  const inner = named && depth < 4 ? inText(unquote(named[2]), depth + 1) : null;
  if (inner) return inner;
  const plain = unescape(text);
  if (plain !== text && depth < 4) {
    const hit = inText(plain, depth + 1);
    if (hit) return hit;
  }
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
      const hit = inWords(text.match(split).map(shellWord), depth + 1);
      if (hit) return hit;
    }
  }
  const bare = text.replace(new RegExp('(?:\\b(?:Bearer|Basic|Token)\\s+)?(?:' + REF.source + ')', 'gi'), REDACTED);
  return hasKeyShape(bare) ? KEY_SHAPE : null;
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

/** Where a server's own words (command, arguments, URL, headers helper, oauth) hold a secret, or null. */
function secretIn(def) {
  const words = [def.command]
    .concat(def.args || [], def.url, def.headersHelper)
    .filter((v) => v !== undefined && v !== null && v !== '')
    .map(String);
  const oauth = def.oauth ? JSON.stringify(def.oauth) : '';
  if (words.concat(oauth).some((w) => SUBSTITUTION.test(w))) return SUBSTITUTION_PLACE;
  return inWords(words, 0) || (oauth && inText(oauth, 0)) || null;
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
