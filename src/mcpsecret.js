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

/** Is this, the value of something with a secret's name, a secret written out? */
function isLiteral(raw) {
  const v = unquote(String(raw)).replace(SCHEME, '').trim();
  if (!v || ONLY_REF.test(v) || PLAIN.test(v)) return false;
  // `--key ./server.pem`: the name of a file. An absolute one must exist: base64 can start with a slash too.
  return !(/^(?:~|\.{1,2})[\\/]/.test(v) || (path.isAbsolute(v) && fs.existsSync(v)));
}

function decode(s) {
  try {
    return decodeURIComponent(s.replace(/\+/g, ' '));
  } catch {
    return s;
  }
}

function inUserInfo(authority) {
  const at = authority.lastIndexOf('@');
  if (at === -1) return false;
  const info = authority.slice(0, at);
  const colon = info.indexOf(':');
  const user = decode(colon === -1 ? info : info.slice(0, colon));
  const pass = colon === -1 ? '' : decode(info.slice(colon + 1));
  if (pass) return !ONLY_REF.test(pass); // a key can also be the user name: https://<key>:x@host
  return !!user && user !== 'git' && !ONLY_REF.test(user);
}

function inUrls(text) {
  for (const m of text.matchAll(/[a-z][a-z0-9+.-]{0,30}:\/\/([^\s"'<>/?#]*)([^\s"'<>]*)/gi)) {
    if (inUserInfo(m[1])) return 'the user name or password in a URL';
    const from = m[2].search(/[?#]/);
    if (from === -1) continue;
    for (const pair of m[2].slice(from + 1).split(/[?&#;]/)) {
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
  if (named && isSecretName(named[1])) return isLiteral(named[2]) ? place(named[1]) : null;
  const inner = named && depth < 4 ? inText(unquote(named[2]), depth + 1) : null;
  if (inner) return inner;
  for (const m of text.matchAll(/"([\w.-]+)"\s*:\s*"([^"]*)"/g))
    if (isSecretName(m[1]) && isLiteral(m[2])) return "the field '" + m[1] + "'";
  if (/\s/.test(text.trim()) && depth < 4) {
    const words = inWords(text.trim().split(/\s+/).map(unquote), depth + 1); // a command line in one argument
    if (words) return words;
  }
  const bare = text.replace(new RegExp('(?:\\b(?:Bearer|Basic|Token)\\s+)?(?:' + REF.source + ')', 'gi'), REDACTED);
  return redact(bare) !== bare || scanText(bare, { includeGenericHex: false }).length
    ? 'a value with the shape of a key'
    : null;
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

/** May this env value or header be written out? Only when it names variables and holds no secret beside them. */
function isReference(name, value) {
  const v = String(value);
  return v.indexOf('${') !== -1 && !inText(name + ': ' + v, 0);
}

export { secretIn, isReference, isSecretName };
