// What of an MCP server's definition may stand in a project's .mcp.json, which is committed (FAB-1904)? secretIn()
// looks for what is a secret; no list of shapes is ever complete, so here it is the other way round: only what is known
// to be public is written without asking. A program's name, a switch, a package, a file, a port, a plain address and
// a ${NAME} reference are; every other word is one that only the person can judge.
import path from 'path';
import fs from 'fs';
import { isReference, looksRandom, publicPath } from './mcpsecret.js';

const LONG_OPTION = /^--[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*$/i;
const SHORT_OPTION = /^-(?:[A-Za-z]|it|ti|jar|rm|vv|cp|cwd|stdio|port|host)$/;
// Long options whose value describes the setup. A value of any other option is asked about.
const PUBLIC_OPTION =
  /^--(?:.*-)?(?:port|host|hostname|region|zone|dir|directory|folder|path|root|cwd|file|config|transport|level|format|output|timeout|limit|package|from|python|with|toolsets?|tools|browser|viewport|headless|mode|loglevel|log|version|locale|lang|language|timezone|network|name|platform|pull|entrypoint)$/i;
const PLAIN_VALUE = /^[\p{L}\p{N}@][\p{L}\p{N}_.,:/@+=-]{0,80}$/u;
const NUMBER = /^\d{1,5}$/;
const PLACEHOLDER_ONLY = (word) => isReference(word) || /^\$[A-Z_][A-Z0-9_]*$/.test(word);
const PACKAGE = /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:\[[\w,-]+\])?(?:(?:@|==)(?:latest|next|v?\d[\w.-]*))?$/i;
const SCOPED = /^@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*(?:@(?:latest|next|v?\d[\w.-]*))?$/i;
const IMAGE = /^[a-z0-9][a-z0-9.-]*(?::\d+)?(?:\/[a-z0-9][\w.-]*)*(?::[\w.-]+)?(?:@sha256:[0-9a-f]{64})?$/;
const SCRIPT = /^[\w.@+~\\/:-]+\.(?:[cm]?[jt]s|py|rb|php|pl|sh|jar|dll|exe)$/i;

// Programs whose first word (after these subcommands and any switches) is a package, an image, a script or a module.
const RUNNERS = [
  [/^(?:npx|bunx|pnpx|uvx|pipx|yarn|pnpm|npm|bun|uv|deno)$/, /^(?:run|exec|dlx|x|tool)$/, PACKAGE],
  [/^(?:docker|podman|nerdctl)$/, /^(?:run|container|exec)$/, IMAGE],
  [/^(?:node|python[\d.]*|ruby|php|perl|bash|sh|zsh|java|dotnet|tsx|ts-node)$/, null, SCRIPT],
];
const WORD = /^(?:mcp|serve|server|start|run|stdio|sse|http|streamable-http|mcp-server|mcp-remote)$/;

const programOf = (command) =>
  String(command || '')
    .replace(/^.*[\\/]/, '')
    .replace(/\.(?:exe|cmd)$/i, '');

function isFile(word) {
  if (/\s/.test(word) || word.split(/[\\/]/).some(looksRandom)) return false;
  return /^(?:~|\.{1,2})[\\/][\p{L}\p{N}_.@+\\/-]*$/u.test(word) || (path.isAbsolute(word) && fs.existsSync(word));
}

function isPublicUrl(raw) {
  // References stand for a word while the address is taken apart; one that is not whole makes it unknown.
  const text = String(raw).replace(/\$\{(?:env:)?[A-Za-z_]\w*(?::-)?\}/g, 'mcp');
  let u;
  try {
    u = new URL(text);
  } catch {
    return false;
  }
  if (!/^(?:https?|wss?):$/.test(u.protocol) || /[${}]/.test(text)) return false;
  const ref = (v) => v === '' || v === 'mcp';
  if (![u.username, u.password].every(ref) || u.hash) return false;
  if (looksRandom(u.hostname) || publicPath(u.pathname) !== u.pathname) return false;
  return [...u.searchParams.values()].every(ref);
}

// Is this word public wherever it stands?
function isPublicWord(word) {
  return (
    PLACEHOLDER_ONLY(word) || LONG_OPTION.test(word) || SHORT_OPTION.test(word) || SCOPED.test(word) || isFile(word)
  );
}

function isPublicValue(option, value) {
  if (PLACEHOLDER_ONLY(value) || isFile(value) || isPublicUrl(value)) return true;
  if (/^(?:-e|--env)$/.test(option) && /^[A-Z][A-Z0-9_]*$/.test(value)) return true; // docker: the name alone
  return PUBLIC_OPTION.test(option) && (NUMBER.test(value) || PLAIN_VALUE.test(value)) && !looksRandom(value);
}

function unsureArgs(command, args) {
  const program = programOf(command);
  const runner = RUNNERS.find((r) => r[0].test(program));
  let wanted = runner ? runner[2] : null; // the package, image or script that is still to come
  const out = [];
  args.forEach(function (raw, i) {
    const word = String(raw);
    const before = i ? String(args[i - 1]) : '';
    const option = /^-/.test(before) && !before.includes('=') ? before : '';
    const eq = /^(--?[A-Za-z][\w-]*)=([\s\S]*)$/.exec(word);
    if (eq) {
      if (!isPublicValue(eq[1], eq[2])) out.push('the value of the argument ' + eq[1]);
      return;
    }
    if (isPublicWord(word) || isPublicUrl(word) || (option && isPublicValue(option, word))) {
      if (wanted && !/^-/.test(word) && !(option && isPublicValue(option, word))) wanted = null;
      return;
    }
    if (wanted && runner[1] && runner[1].test(word)) return;
    // `npx -y name`, `docker run --rm image`, `python -m module`: a switch that takes no value stands before it.
    const free = !option || /^(?:-[yim]|-it|-ti|--yes|--rm|--interactive|--init|--quiet|-q|--silent)$/.test(option);
    if (
      wanted &&
      free &&
      (wanted.test(word) || (option === '-m' && /^[a-z_][\w.]*$/.test(word))) &&
      !looksRandom(word)
    ) {
      wanted = null;
      return;
    }
    if (!option && WORD.test(word)) return;
    out.push('argument ' + (i + 1) + (option && LONG_OPTION.test(option) ? ' (after ' + option + ')' : ''));
  });
  return out;
}

const OAUTH_PUBLIC = /^(?:clientId|callbackPort|scopes?|authServerMetadataUrl)$/;

/**
 * The places of a Claude Code entry that only a person can call public; none of them names a value. env and headers
 * are not asked about: only references of theirs are written.
 * @param {any} entry - The entry as it would be written.
 * @returns {string[]} E.g. ['argument 3', 'the value of the argument --org'].
 */
function unsureParts(entry) {
  const out = [];
  if (entry.command !== undefined) {
    const c = String(entry.command);
    if (!PLACEHOLDER_ONLY(c) && !isFile(c) && !(/^[\w.@+~\\/:-]+$/.test(c) && !looksRandom(c))) out.push('the command');
    out.push(...unsureArgs(c, entry.args || []));
  }
  if (entry.url !== undefined && !isPublicUrl(entry.url)) out.push('the URL');
  if (entry.headersHelper !== undefined && !isFile(String(entry.headersHelper))) out.push('the headers helper');
  Object.keys(entry.oauth || {}).forEach(function (k) {
    if (!OAUTH_PUBLIC.test(k)) out.push("the oauth field '" + k + "'");
  });
  Object.keys(entry).forEach(function (k) {
    if (/^(?:command|args|url|headersHelper|oauth|env|headers|type)$/.test(k)) return;
    if (typeof entry[k] !== 'boolean' && typeof entry[k] !== 'number') out.push("the field '" + k + "'");
  });
  return out;
}

export { unsureParts };
