// Does an MCP server's definition carry a secret where others can read it (FAB-1904)? Its command, arguments,
// URL and headers helper go into Codex's argv, which every program on the machine sees, and into a project's
// .mcp.json, which is committed. redact() cleans known key shapes out of text for a report; here a value that a
// NAME calls a secret counts too, whatever it looks like: `--api-key x`, `?token=x`, `X-Api-Key: x`.
//
// The answer is the PLACE ("the argument --api-key"), never the value, or null. It errs towards refusing: the
// way out is always the same, an environment variable reference such as ${NAME}.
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
  /^(?:keys?|pass|pwd|pw|pat|auth|authorization|bearer|cookies?|jwt|otp|sig|signature|credentials?|creds)$|(?:token|secret|password|passwd|passphrase|apikey|accesskey|secretkey|privatekey|authkey)s?$/;
// `--public-key`, `--max-tokens`, `--no-auth`; `--token-file`, `--auth-type`, `--key-id`: about a secret, not one.
const NOT_FIRST = /^(?:public|pub|max|min|num|no|disable|enable|skip|total|count)$/;
const NOT_LAST =
  /^(?:files?|path|dir|url|uri|type|name|id|env|var|variable|limit|count|size|length|budget|ttl|expiry|timeout|helper|command|cmd|store|cache|provider|method|mode|scheme|format|alg|algorithm|issuer|endpoint|header|prefix|field|server|host|port|scopes?|required|enabled)$/;
const PLAIN = /^(?:true|false|yes|no|on|off|none|bearer|basic|digest|oauth2?)$/i;

function isSecretName(name) {
  const words = String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  if (!words.length || NOT_FIRST.test(words[0]) || NOT_LAST.test(words[words.length - 1])) return false;
  return words.some((w) => SECRET_WORD.test(w));
}

const unquote = (v) => v.trim().replace(/^["']|["']$/g, '');

// `$(cat file)` or `…` with backticks at the start of a shell value -> { inner, rest }, else null. A command line
// that was split at its spaces has only the first word of it.
function substitution(v) {
  const open = /^(?:\$\(|`)/.exec(v);
  if (!open) return null;
  let depth = 1;
  let end = open[0].length;
  for (; end < v.length; end++) {
    if (open[0] === '`' ? v[end] === '`' : v[end] === ')') depth--;
    else if (open[0] !== '`' && v[end] === '(') depth++;
    if (!depth) break;
  }
  return { inner: v.slice(open[0].length, end), rest: v.slice(end + 1) };
}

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

const BREAK = /[\s"';&|)]/; // what ends a value in a command line
const NOT_BREAK = /[^\s"';&|)]/;

// The value of something with a secret's name -> { literal, inner, rest }. literal: a secret is written out in it.
// inner: the command that prints the value. rest: the text after the value (a command line can go on there). The
// caller still has to look into the last two.
function judge(raw) {
  const text = unquote(String(raw));
  const v = text.replace(SCHEME, '').trim();
  const none = { literal: false, inner: '', rest: '' };
  if (!v || ONLY_REFS.test(v) || PLAIN.test(v)) return none;
  const sub = substitution(v);
  if (sub) {
    // The value comes from a command, unless that only prints what stands here or more text is glued to it. After
    // `Bearer $(…)` no command line goes on: more than references there is a part of the value.
    const printed = /^\s*(?:echo|printf)\b/.test(sub.inner) && sub.inner.search(REF) === -1;
    const glued = sub.rest !== '' && !BREAK.test(sub.rest[0]);
    const more = SCHEME.test(text) && NOT_BREAK.test(sub.rest.replace(REF, ''));
    return { literal: printed || glued || more, inner: sub.inner, rest: sub.rest };
  }
  // `--key ./server.pem`: the name of a file. An absolute one must exist: base64 can start with a slash too.
  if (path.isAbsolute(v) && fs.existsSync(v)) return none;
  const end = v.search(BREAK);
  const word = end === -1 ? v : v.slice(0, end);
  return { literal: !isFilePath(word), inner: '', rest: v.slice(word.length) };
}

/** Is this a secret written out? For a value that stands alone: text after it that is no reference counts as one. */
function isLiteral(raw) {
  const r = judge(raw);
  return r.literal || NOT_BREAK.test(r.rest.replace(REF, ''));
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

function inUrls(text) {
  for (const m of text.matchAll(/([a-z][a-z0-9+.-]{0,30}):\/\/([^\s"'<>/?#]*)([^\s"'<>]*)/gi)) {
    if (inUserInfo(m[2], m[1])) return 'the user name or password in a URL';
    const from = m[3].search(/[?#]/);
    if (m[1].toLowerCase() !== 'file' && inPath(m[2], from === -1 ? m[3] : m[3].slice(0, from)))
      return 'the long random part in the path of a URL';
    if (from === -1) continue;
    for (const pair of m[3].slice(from + 1).split(/[?&#;]/)) {
      const eq = pair.indexOf('=');
      const name = decode(eq === -1 ? '' : pair.slice(0, eq));
      if ((isSecretName(name) || name.toLowerCase() === 'code') && isLiteral(decode(pair.slice(eq + 1))))
        return "the query parameter '" + name + "' of a URL";
    }
  }
  return null;
}

// NAME=value, --name=value and `Name: value`, in one argument.
const NAMED = /^["']?((?:-{0,2}|\/)[A-Za-z_][\w.-]*)["']?\s*[=:](?!\/\/)\s*([\s\S]*)$/;

function inText(text, depth) {
  const url = inUrls(text);
  if (url) return url;
  const named = NAMED.exec(text);
  if (named && isSecretName(named[1])) {
    const value = judge(named[2]);
    // only after `NAME=value` can a command line go on; after `Name: value` more text is a part of the value
    const assigned = /^["']?[\w./-]+["']?\s*=/.test(text);
    if (value.literal || (!assigned && isLiteral(named[2]))) return place(named[1]);
    // a command line goes on inside and after `TOKEN=$(cat file)`, and after `KEY=./file.pem`
    const rest = value.rest.slice(Math.max(0, value.rest.search(NOT_BREAK)));
    return (value.inner && inText(value.inner.trim(), depth)) || (rest && inText(rest, depth)) || null;
  }
  const inner = named && depth < 4 ? inText(unquote(named[2]), depth + 1) : null;
  if (inner) return inner;
  for (const m of text.matchAll(/"([\w.-]+)"\s*:\s*"([^"]*)"/g))
    if (isSecretName(m[1]) && isLiteral(m[2])) return "the field '" + m[1] + "'";
  if (/\s/.test(text.trim()) && depth < 4) {
    const words = inWords(text.trim().split(/\s+/).map(unquote), depth + 1); // a command line in one argument
    if (words) return words;
  }
  const bare = text.replace(new RegExp('(?:\\b(?:Bearer|Basic|Token)\\s+)?(?:' + REF.source + ')', 'gi'), REDACTED);
  return hasKeyShape(bare) ? 'a value with the shape of a key' : null;
}

function place(name) {
  return (name[0] === '-' ? 'the argument ' : "the value of '") + name + (name[0] === '-' ? '' : "'");
}

function inWords(words, depth) {
  for (let i = 0; i < words.length; i++) {
    const hit = inText(words[i], depth);
    if (hit) return hit;
    // the value is the next word: `--token x`, or a header split at its space
    const name = /^(?:(--?[A-Za-z][\w.-]*)|([A-Za-z][\w-]*):)$/.exec(words[i]);
    const next = words[i + 1];
    if (!name || next === undefined || /^(?:--|-[A-Za-z]$)/.test(next)) continue;
    if (isSecretName(name[1] || name[2]) && isLiteral(next)) return place(name[1] || name[2]);
  }
  return null;
}

/** Where a server's own words (command, arguments, URL, headers helper, oauth) hold a secret, or null. */
function secretIn(def) {
  const words = [def.command].concat(def.args || [], def.url, def.headersHelper);
  return (
    inWords(words.filter((v) => v !== undefined && v !== null && v !== '').map(String), 0) ||
    (def.oauth ? inText(JSON.stringify(def.oauth), 0) : null)
  );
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

export { secretIn, isReference, isSecretName, publicPath };
