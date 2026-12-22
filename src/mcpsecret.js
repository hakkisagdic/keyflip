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

// A command line is split at the shell's operators, then into words. Quoted text stays whole, and so does the query of
// a URL, which inUrls has judged. The second round takes only a quote around a whole value for one, not `don't`.
const QUOTED = /"(?:\\.|[^"\\])*"|'[^']*'/.source;
const QUERY = /:\/\/[^\s"'<>?#;&|()]*[?#][^\s"'<>|()]*(?=[\s|()]|$)/.source;
const SPLITS = [QUOTED, '(?<![\\\\\\w])(?:' + QUOTED + ')(?!\\w)'].map((quoted) => ({
  commands: new RegExp('(?:' + quoted + '|' + QUERY + '|[^;&|()])+', 'g'),
  words: new RegExp('(?:' + quoted + '|\\S)+', 'g'),
}));
const shellWord = (w) => unquote(w.replace(/[;&|)]+$/, ''));

// `shell`: operators in this text separate commands; in a quoted word they are only characters.
function inText(text, depth, shell) {
  const url = inUrls(text);
  if (url) return url;
  const named = NAMED.exec(text);
  if (named && isSecretName(named[1])) return isLiteral(named[2]) ? place(named[1]) : null;
  const inner = named && depth < 4 ? inText(unquote(named[2]), depth + 1, shell && !/^["']/.test(named[2])) : null;
  if (inner) return inner;
  for (const m of text.matchAll(/"([\w.-]+)"\s*:\s*"([^"]*)"/g))
    if (isSecretName(m[1]) && isLiteral(m[2])) return "the field '" + m[1] + "'";
  // a command line in one argument
  for (const split of depth < 4 ? SPLITS : []) {
    for (const line of shell ? text.match(split.commands) || [] : [text]) {
      if (line === text && !/\s/.test(text.trim())) continue; // one word, judged here
      const hit = inWords((line.match(split.words) || []).map(shellWord), depth + 1, false);
      if (hit) return hit;
    }
  }
  const bare = text.replace(new RegExp('(?:\\b(?:Bearer|Basic|Token)\\s+)?(?:' + REF.source + ')', 'gi'), REDACTED);
  return hasKeyShape(bare) ? 'a value with the shape of a key' : null;
}

function place(name) {
  return (name[0] === '-' ? 'the argument ' : "the value of '") + name + (name[0] === '-' ? '' : "'");
}

function inWords(words, depth, shell) {
  for (let i = 0; i < words.length; i++) {
    // `sh -c "…"`: the quoted word is a command line again
    const hit = inText(words[i], depth, shell || /^-[a-z]*c$/.test(words[i - 1]));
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
  const words = [def.command]
    .concat(def.args || [], def.url, def.headersHelper)
    .filter((v) => v !== undefined && v !== null && v !== '')
    .map(String);
  const oauth = def.oauth ? JSON.stringify(def.oauth) : '';
  if (words.concat(oauth).some((w) => SUBSTITUTION.test(w))) return SUBSTITUTION_PLACE;
  return inWords(words, 0, true) || (oauth && inText(oauth, 0, false)) || null;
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
