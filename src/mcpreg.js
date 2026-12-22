// #15 Central MCP-server registry, projected into every agent that reads a plain JSON MCP
// config: Claude Code (~/.claude.json), Claude Desktop (claude_desktop_config.json), Cursor,
// Kiro, Gemini CLI, Antigravity (agy), Command Code (~/.commandcode/mcp.json), Devin Desktop/Windsurf (an EXISTING
// file only — its location moved across renames), opencode (which keeps servers under `mcp`,
// not `mcpServers`) and Codex (TOML tables). Define a server once, then enable/disable it per surface. Enable = upsert
// the entry (preserving every other key); disable = delete it. A target is only CREATED when its
// agent is installed and its path is unambiguous; an agent whose format keyflip cannot write
// safely is listed by `surfaces()` as not projected, with the reason, instead of being written
// blind. On Windows, stdio npx/node commands are wrapped as `cmd /c …` (except under WSL UNC paths).
import fs from 'fs';
import path from 'path';
import { atomicWrite, writeJsonStable } from './fsutil.js';
import * as claude from './claude.js';
import * as profiles from './profiles.js';
import * as _wsl from './wsl.js';
import * as _selfbin from './selfbin.js';
import * as _codex from './codex.js';
import * as _toml from './tomlmcp.js';
import * as _jsonc from './jsoncedit.js';
import { secretIn, isReference, publicPath } from './mcpsecret.js';
import { unsureParts } from './mcpshare.js';

function regFile(ctx) {
  return path.join(ctx.configDir, 'mcp-registry.json');
}
function desktopConfigPath(ctx) {
  return ctx.appDataDir ? path.join(ctx.appDataDir, 'claude_desktop_config.json') : null;
}

// Where each agent reads MCP servers, and which key shape it expects:
//   mcpServers → { name: { command, args, env } }
//   opencode   → { name: { type:'local', command:[cmd, ...args], environment } } under `mcp`
//   codex      → [mcp_servers.<name>] tables in config.toml
// `url` says how the agent writes a server reached by URL (FAB-1904): the key names differ per agent, and
// each form is the one in that agent's own documentation (read 2026-12). No `url` = it takes stdio only.
//   refs: false → the agent does not expand ${VAR}, so a header that names a variable cannot go there.
// `home` entries are relative to ctx.home; `agentDir(s)` say how a target is detected when its
// config file does not exist yet (so keyflip never invents a config for an app that isn't there).
const TARGETS = [
  {
    id: 'claude-code',
    app: 'Claude Code',
    shape: 'mcpServers',
    path: (ctx) => ctx.claudeConfigPath,
    always: true,
    url: claudeUrl,
  },
  {
    id: 'claude-desktop',
    app: 'Claude Desktop',
    shape: 'mcpServers',
    path: (ctx) => desktopConfigPath(ctx),
    existingOnly: true,
  },
  {
    id: 'cursor',
    app: 'Cursor',
    shape: 'mcpServers',
    home: '.cursor/mcp.json',
    // The MCP file lives in ~/.cursor, but a fresh install may not have created that dir yet;
    // the app's own data dir proves the agent is there.
    agentDirs: ['.cursor', '.config/Cursor', 'Library/Application Support/Cursor'],
    url: (d) => ({ url: d.url }),
    refs: false, // Cursor writes ${env:NAME}
  },
  {
    id: 'kiro',
    app: 'Kiro',
    shape: 'mcpServers',
    home: '.kiro/settings/mcp.json',
    agentDir: '.kiro',
    url: (d) => ({ url: d.url }),
  },
  {
    id: 'gemini',
    app: 'Gemini CLI',
    shape: 'mcpServers',
    home: '.gemini/settings.json',
    agentDir: '.gemini',
    url: (d) => (d.type === 'sse' ? { url: d.url } : { httpUrl: d.url }),
  },
  {
    // Antigravity (agy) reads its MCP servers from ~/.gemini/antigravity/mcp_config.json with the standard
    // `mcpServers` shape (verified against a live install, Dec 2026); the directory proves the agent.
    id: 'antigravity',
    app: 'Antigravity (agy)',
    shape: 'mcpServers',
    home: '.gemini/antigravity/mcp_config.json',
    agentDir: '.gemini/antigravity',
    url: (d) => ({ serverUrl: d.url }),
    sse: false,
    refs: false,
  },
  {
    // Command Code keeps its MCP servers at ~/.commandcode/mcp.json with the standard
    // `mcpServers` shape (verified against command-code@1.81.0, which also imports from
    // Claude/Cursor/Gemini). `cmd mcp add` writes the same file, so both stay in sync.
    id: 'command-code',
    app: 'Command Code',
    shape: 'mcpServers',
    home: '.commandcode/mcp.json',
    agentDir: '.commandcode',
    url: (d) => ({ transport: d.type, url: d.url }),
  },
  {
    // Windsurf became Devin Desktop; the file moved and the old locations are still read by
    // existing installs. All three are plausible, so only an EXISTING file is ever edited —
    // keyflip will not guess which one a fresh install reads.
    id: 'devin',
    app: 'Devin Desktop / Windsurf',
    shape: 'mcpServers',
    homes: ['.config/devin/mcp_config.json', '.windsurf/mcp_config.json', '.codeium/windsurf/mcp_config.json'],
    agentDirs: ['.config/devin', '.windsurf', '.codeium/windsurf'],
    existingOnly: true,
    url: (d) => ({ url: d.url, transport: d.type }),
    refs: false,
  },
  {
    // opencode keeps its whole config in one file and names servers under `mcp`. The shipped file is
    // opencode.jsonc; both forms are edited in place (jsoncedit.js), so the user's comments stay.
    id: 'opencode',
    app: 'opencode',
    shape: 'opencode',
    homes: ['.config/opencode/opencode.json', '.config/opencode/opencode.jsonc'],
    agentDirs: ['.config/opencode'],
    existingOnly: true,
    url: (d) => ({ type: 'remote', url: d.url }),
    refs: false, // opencode writes {env:NAME}
  },
  {
    // Codex keeps servers in TOML; only the named server's tables are edited (tomlmcp.js).
    id: 'codex',
    app: 'Codex CLI',
    shape: 'codex',
    path: (ctx) => path.join(_codex.codexHome(ctx), 'config.toml'),
    detect: (ctx) => _codex.codexHome(ctx),
    url: (d) => ({ url: d.url }),
    sse: false,
    refs: false, // it names variables in keys of its own (env_http_headers)
  },
];

function claudeUrl(d) {
  return { type: d.type, url: d.url };
}

// Agents that take MCP servers but not through a file keyflip can write safely today. They are
// NAMED (with the reason) wherever surfaces are reported — a silent gap reads like coverage.
const NOT_PROJECTED = [
  {
    id: 'qoder',
    app: 'Qoder',
    reason:
      'no user-level MCP config file was found on a live install (~/.qoder holds no mcpServers); add the server in Qoder’s own MCP settings',
  },
  {
    id: 'continue',
    app: 'Continue',
    reason:
      'its server list is an ARRAY under experimental.mcpServers — a shape keyflip has not verified against a live config',
  },
  {
    id: 'copilot',
    app: 'GitHub Copilot',
    reason: 'its MCP file is repo-scoped (.github/copilot/.mcp.json), not a user-level config',
  },
];

function targetById(id) {
  for (let i = 0; i < TARGETS.length; i++) if (TARGETS[i].id === id) return TARGETS[i];
  return null;
}
const TARGET_IDS = TARGETS.map((t) => t.id);

// Resolve a target to { file | reason }. reason is a status word the caller prints verbatim:
//   skipped-no-config | skipped-not-installed
function resolve(ctx, t) {
  const exists = (p) => {
    try {
      return fs.existsSync(p);
    } catch (e) {
      return false;
    }
  };
  const isConfig = (p) => exists(p) || isLink(p); // a link to nothing is a config with a problem, not a missing one
  const agentPresent = () => {
    if (t.always) return true;
    if (t.detect) return exists(t.detect(ctx));
    const dirs = t.agentDirs || (t.agentDir ? [t.agentDir] : []);
    return dirs.some((d) => exists(path.join(ctx.home, d)));
  };
  if (t.homes) {
    for (let i = 0; i < t.homes.length; i++) {
      const p = path.join(ctx.home, t.homes[i]);
      if (isConfig(p)) return { file: p };
    }
    return { reason: agentPresent() ? 'skipped-no-config' : 'skipped-not-installed' };
  }
  const file = t.path ? t.path(ctx) : t.home ? path.join(ctx.home, t.home) : null;
  if (!file) return { reason: 'skipped-no-config' };
  if (isConfig(file)) return { file: file };
  if (t.existingOnly) return { reason: agentPresent() ? 'skipped-no-config' : 'skipped-not-installed' };
  if (!agentPresent()) return { reason: 'skipped-not-installed' };
  return { file: file };
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

// The file a write must go to. A config kept in a dotfiles folder is a symbolic link, and a temp-and-rename on
// the link itself would leave a plain file in its place and the real one unchanged.
function realTarget(file) {
  if (!isLink(file)) return file;
  try {
    return fs.realpathSync(file);
  } catch (e) {
    let to = '';
    try {
      to = ' to ' + fs.readlinkSync(file);
    } catch {
      /* the link is named without it */
    }
    throw new Error(
      file +
        ' is a symbolic link' +
        to +
        (e && e.code === 'ENOENT' ? ', which does not exist' : ', which cannot be followed') +
        ' — nothing was written (create that file or remove the link first)',
    );
  }
}

function readReg(ctx) {
  try {
    const o = JSON.parse(fs.readFileSync(regFile(ctx), 'utf8'));
    return o && typeof o === 'object' ? o : {};
  } catch (e) {
    return {};
  }
}
function writeReg(ctx, reg) {
  writeJsonStable(regFile(ctx), reg, 0o600);
}

function list(ctx) {
  const reg = readReg(ctx);
  return Object.keys(reg)
    .sort()
    .map(function (n) {
      return Object.assign({ name: n }, reg[n]);
    });
}

// Extract the basename of the first token in a command string so public views never expose local paths.
function commandBasename(cmd) {
  const first =
    String(cmd || '')
      .trim()
      .split(/\s+/)[0] || '';
  if (!first) return '';
  return path.posix.basename(first.replace(/\\/g, '/'));
}

// Validate and normalize an optional surface allow-list:
//   undefined -> caller did not specify (preserve existing on update)
//   null / [] / ['all'] -> clear restriction (unrestricted)
//   array of target ids -> deduplicated array of valid surface ids
function normalizeSurfaces(raw) {
  if (raw === undefined) return undefined;
  if (raw === null) return null;
  if (!Array.isArray(raw)) throw new Error('surfaces must be an array of surface ids');
  if (raw.length === 0 || (raw.length === 1 && raw[0] === 'all')) return null;
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const id = typeof raw[i] === 'string' ? raw[i].trim() : '';
    if (!id || !targetById(id)) {
      const err = new Error(
        "unknown MCP surface: '" + String(raw[i]) + "' (known: " + TARGET_IDS.join(', ') + ', or all)',
      );
      err.code = 'E_UNKNOWN_SURFACE';
      throw err;
    }
    if (out.indexOf(id) === -1) out.push(id);
  }
  return out;
}

function surfaceRestrictedError(name, surface, allowed) {
  const err = new Error(
    "MCP server '" +
      name +
      "' is restricted to surfaces [" +
      allowed.join(', ') +
      "]; cannot enable on '" +
      surface +
      "'",
  );
  err.code = 'E_SURFACE_RESTRICTED';
  err.surface = surface;
  err.allowedSurfaces = allowed.slice();
  return err;
}

// The fields of an entry that say how to reach the server. Everything else in an entry (a timeout, a field a
// later version writes, one the user added by hand) is kept when the entry is updated.
const STDIO_FIELDS = ['command', 'args', 'env'];
const URL_FIELDS = ['type', 'url', 'headers', 'headersHelper'];
// Claude Code's own optional per-server fields: carried from its config into the registry and back to it.
const CLAUDE_FIELDS = ['timeout', 'alwaysLoad', 'oauth'];

function isUrlDef(def) {
  return !!(def && def.url && !def.command);
}

// 'http' (streamable HTTP, also written 'streamable-http') or 'sse' (the older transport).
function urlType(raw) {
  const t = raw === undefined || raw === null || raw === '' ? 'http' : String(raw);
  if (t === 'http' || t === 'streamable-http') return 'http';
  if (t === 'sse') return 'sse';
  throw new Error("unknown MCP transport: '" + t + "' (known: http, sse)");
}

function checkUrl(raw) {
  let u = null;
  try {
    u = new URL(String(raw));
  } catch {
    /* refused below */
  }
  if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:'))
    throw new Error('an MCP server URL must start with http:// or https://');
  return String(raw);
}

// Add/update a server definition. def: { command, args, env } or { url, type, headers, headersHelper }, plus
// surfaces?. What def does not mention is kept from the entry that is there: env (the CLI has no way to give
// it, so re-adding a server must not erase it), headers, unknown fields. A def with neither a command nor a
// url changes only the rest (surfaces) of an existing entry.
function add(ctx, name, def) {
  if (!profiles.isValidName(name)) throw new Error("invalid MCP server name: '" + name + "'");
  def = def || {};
  const reg = readReg(ctx);
  const prev = Object.prototype.hasOwnProperty.call(reg, name) ? reg[name] : null;
  if (def.command && def.url) throw new Error('an MCP server has a command or a url, not both');
  if (!def.command && !def.url && !prev) throw new Error('an MCP server needs a command or a url');
  const surf = normalizeSurfaces(def.surfaces);
  const next = Object.assign({}, prev);
  if (def.command || def.url) {
    const url = !def.command;
    (url ? STDIO_FIELDS : URL_FIELDS).forEach((k) => delete next[k]);
    if (url) {
      next.url = checkUrl(def.url);
      next.type = urlType(def.type);
      ['headers', 'headersHelper'].forEach(function (k) {
        if (def[k] !== undefined) next[k] = def[k];
        if (!next[k] || (typeof next[k] === 'object' && !Object.keys(next[k]).length)) delete next[k];
      });
    } else {
      next.command = def.command;
      next.args = def.args || [];
      next.env = (def.env !== undefined ? def.env : next.env) || {};
    }
    CLAUDE_FIELDS.forEach(function (k) {
      if (def[k] !== undefined) next[k] = def[k];
    });
  }
  if (surf === null) delete next.surfaces;
  else if (surf !== undefined) next.surfaces = surf;
  reg[name] = next;
  writeReg(ctx, reg);
  return reg[name];
}

// A URL as a report may show it: no user info, no query, and of the path only the usual endpoint names (each of
// them can hold a key).
function publicUrl(raw) {
  try {
    const u = new URL(String(raw));
    return u.origin + publicPath(u.pathname);
  } catch {
    return '';
  }
}

// Redacted machine-readable list for CLI --json and MCP tools: omits args, full command paths, and env values.
function listPublic(ctx, surfaceRows) {
  const reg = readReg(ctx);
  const rows = surfaceRows || surfaces(ctx);
  return Object.keys(reg)
    .sort()
    .map(function (name) {
      const def = reg[name] || {};
      const enabledOn = rows
        .filter(function (r) {
          return r.state === 'ready' && Array.isArray(r.servers) && r.servers.indexOf(name) !== -1;
        })
        .map(function (r) {
          return r.id;
        });
      const envNames = def.env && typeof def.env === 'object' ? Object.keys(def.env).sort() : [];
      const row = {
        name: name,
        command: commandBasename(def.command),
        surfaces: Array.isArray(def.surfaces) && def.surfaces.length ? def.surfaces.slice() : null,
        enabledOn: enabledOn,
        envNames: envNames,
      };
      if (!isUrlDef(def)) return row;
      return Object.assign(row, {
        type: def.type,
        url: publicUrl(def.url),
        headerNames: Object.keys(def.headers || {}).sort(),
        headersHelper: !!def.headersHelper,
      });
    });
}

function remove(ctx, name) {
  const reg = readReg(ctx);
  if (!Object.prototype.hasOwnProperty.call(reg, name)) {
    throw new Error(
      'no MCP server named "' + name + '" is registered, nothing was removed (see `keyflip mcpreg list`)',
    );
  }
  delete reg[name];
  writeReg(ctx, reg);
  // also unhook from every surface this machine has
  TARGETS.forEach(function (t) {
    try {
      setEnabled(ctx, name, t.id, false);
    } catch (e) {
      /* a surface whose config is corrupt/absent: leave it alone */
    }
  });
}

// The server entry as a target app expects it, applying the Windows cmd-wrap.
function entryFor(ctx, def) {
  const isWin = ctx.platform === 'win32';
  const underWsl = _wsl.isWslPath(ctx.claudeDir || '');
  if (isWin && !underWsl && /^(npx|node|npm)$/.test(def.command)) {
    return { command: 'cmd', args: ['/c', def.command].concat(def.args || []), env: def.env || {} };
  }
  return { command: def.command, args: def.args || [], env: def.env || {} };
}

// The entry as Claude Code reads it (its config files and --mcp-config): both transports, plus the fields only
// Claude Code knows.
function claudeEntry(ctx, def) {
  const e = isUrlDef(def) ? claudeUrl(def) : entryFor(ctx, def);
  (isUrlDef(def) ? ['headers', 'headersHelper'] : []).concat(CLAUDE_FIELDS).forEach(function (k) {
    if (def[k] !== undefined) e[k] = def[k];
  });
  return e;
}

// The same entry in the target's own shape: { entry }, or { reason } when that agent cannot reach such a
// server; a reason is a status word like resolve()'s.
function storedEntry(ctx, t, def) {
  if (t.shape === 'codex' && !_toml.BARE_KEY.test(def.name)) return { reason: 'skipped-server-name' };
  if (t.id === 'claude-code') return { entry: claudeEntry(ctx, def) };
  if (!isUrlDef(def)) {
    const e = entryFor(ctx, def);
    if (t.shape !== 'opencode') return { entry: e };
    // opencode wants one argv array and `environment`.
    const local = { type: 'local', command: [e.command].concat(e.args || []) };
    if (e.env && Object.keys(e.env).length) local.environment = e.env;
    return { entry: local };
  }
  if (!t.url) return { reason: 'skipped-stdio-only' };
  if (def.type === 'sse' && t.sse === false) return { reason: 'skipped-no-sse' };
  if (t.refs === false && /\$\{/.test(def.url + JSON.stringify(def.headers || {})))
    return { reason: 'skipped-variable-in-headers' };
  const e = t.url(def);
  const codex = t.shape === 'codex';
  if (def.headersHelper && !codex) return { reason: 'skipped-headers-helper' };
  if (def.headersHelper) e.http_headers_helper = def.headersHelper;
  if (def.headers && Object.keys(def.headers).length) e[codex ? 'http_headers' : 'headers'] = def.headers;
  return { entry: e };
}

// Every key that says how to reach a server, in any agent's spelling. The other keys of an entry that is
// already in an agent's config (a timeout, a tool list, `trust`) are the user's and survive an enable.
const REACH_KEYS = STDIO_FIELDS.concat(URL_FIELDS, ['environment', 'httpUrl', 'serverUrl', 'transport']);

function mergeEntry(old, entry) {
  const out = {};
  if (old && typeof old === 'object' && !Array.isArray(old))
    Object.keys(old).forEach(function (k) {
      const off = (k === 'disabled' && old[k] === true) || (k === 'enabled' && old[k] === false);
      if (!off && REACH_KEYS.indexOf(k) === -1) out[k] = old[k];
    });
  return Object.assign(out, entry);
}

// Strict read of a target config: {} when missing, THROW when it exists but is not a JSON
// object — rewriting a corrupt config as {} would destroy every other server it holds.
function readTarget(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return {};
    throw e;
  }
  let obj;
  try {
    obj = JSON.parse(raw);
  } catch (e) {
    throw new Error(file + ' exists but is not valid JSON — refusing to overwrite it (fix or remove it first)');
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new Error(file + ' must contain a JSON object — refusing to overwrite it');
  }
  return obj;
}

function writeTarget(file, obj) {
  let mode = 0o600;
  try {
    mode = fs.statSync(file).mode & 0o777;
  } catch (e) {
    /* new file */
  }
  // Deliberately NOT key-sorted: these are other apps' config files (a whole settings document
  // in Gemini's case) and reordering their keys would bury a one-line change in a full rewrite.
  atomicWrite(file, JSON.stringify(obj, null, 2) + '\n', mode);
}

function bucket(cfg) {
  if (!cfg.mcpServers || typeof cfg.mcpServers !== 'object' || Array.isArray(cfg.mcpServers)) cfg.mcpServers = {};
  return cfg.mcpServers;
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return '';
    throw e;
  }
}

// The servers a target's file holds, by name, in that file's own shape. Throws when it cannot be read.
function readServers(file, shape) {
  if (shape === 'mcpServers') return bucket(readTarget(file));
  try {
    if (shape === 'codex') return _toml.readServers(readText(file));
    const cfg = _jsonc.read(readText(file));
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) throw new Error('must contain a JSON object');
    return cfg.mcp && typeof cfg.mcp === 'object' && !Array.isArray(cfg.mcp) ? cfg.mcp : {};
  } catch (e) {
    throw new Error(file + ': ' + e.message + ' — refusing to overwrite it (fix or remove it first)');
  }
}

// Set (entry) or delete (null) one server in a target's file.
function writeServer(file, shape, name, entry) {
  file = realTarget(file);
  if (shape === 'mcpServers') {
    const cfg = readTarget(file);
    const servers = bucket(cfg);
    if (entry) servers[name] = mergeEntry(servers[name], entry);
    else delete servers[name];
    writeTarget(file, cfg);
    return;
  }
  const old = readServers(file, shape)[name]; // also the check that the file can be read at all
  const text = readText(file);
  let out;
  try {
    if (shape === 'codex') out = entry ? _toml.upsert(text, name, entry) : _toml.remove(text, name);
    else
      out = entry
        ? _jsonc.setMember(text, 'mcp', name, mergeEntry(old, entry))
        : _jsonc.removeMember(text, 'mcp', name);
  } catch (e) {
    throw new Error(file + ': ' + e.message);
  }
  if (out !== text) atomicWrite(file, out);
}

// The files of a target that hold servers on this machine: opencode reads opencode.json and opencode.jsonc,
// and a server may stand in either.
function filesOf(ctx, t, file) {
  if (t.shape !== 'opencode') return [file];
  return t.homes.map((h) => path.join(ctx.home, h)).filter((p) => fs.existsSync(p));
}

// enable/disable a registered server on one surface id. Returns
// 'applied', or 'skipped-…': resolve()'s and storedEntry()'s reasons.
function setEnabled(ctx, name, surface, enabled) {
  const t = targetById(surface);
  if (!t) throw new Error("unknown MCP surface: '" + surface + "' (known: " + TARGET_IDS.join(', ') + ', or all)');
  const reg = readReg(ctx);
  const def = reg[name];
  if (enabled && !def) throw new Error("no such MCP server: '" + name + "'");
  if (enabled && Array.isArray(def.surfaces) && def.surfaces.length > 0 && def.surfaces.indexOf(t.id) === -1) {
    throw surfaceRestrictedError(name, t.id, def.surfaces);
  }
  const stored = enabled ? storedEntry(ctx, t, Object.assign({ name: name }, def)) : { entry: null };
  if (t.id === 'claude-code') {
    const file = realTarget(ctx.claudeConfigPath);
    const cfg = claude.loadForWrite(file); // {} if missing, throws if corrupt
    cfg.mcpServers = cfg.mcpServers || {};
    if (enabled) cfg.mcpServers[name] = mergeEntry(cfg.mcpServers[name], stored.entry);
    else delete cfg.mcpServers[name];
    claude.writeConfig(file, cfg);
    return 'applied';
  }
  const r = resolve(ctx, t);
  if (!r.file) return r.reason;
  if (stored.reason) return stored.reason;
  const files = filesOf(ctx, t, r.file);
  if (!enabled) {
    files.forEach((f) => writeServer(f, t.shape, name, null));
    return 'applied';
  }
  // Where the server already stands, else the first file: two entries for one server would hide each other.
  const holds = files.filter((f) => Object.prototype.hasOwnProperty.call(readServers(f, t.shape), name));
  writeServer(holds[0] || r.file, t.shape, name, stored.entry);
  return 'applied';
}

// ---- Claude Code's narrower scopes ------------------------------------------------------------------
// local:   ~/.claude.json, projects[<dir>].mcpServers — this user, this project (`claude mcp add -s local`)
// project: <dir>/.mcp.json — everyone who works in the project; the file is meant to be committed

// The key Claude Code files a project under: the main checkout of the git repository `dir` is in (a linked
// worktree and a subfolder share it), else the folder itself; symlinks resolved. Checked with Claude Code
// 2.1.354: `claude mcp add-json -s local` in a subfolder, a linked worktree and a symlinked folder.
function claudeProjectKey(dir) {
  let real;
  try {
    real = fs.realpathSync(path.resolve(dir));
  } catch {
    throw new Error('no such directory: ' + dir);
  }
  for (let d = real; ; d = path.dirname(d)) {
    const git = path.join(d, '.git');
    let st = null;
    try {
      st = fs.statSync(git);
    } catch {
      /* look one level up */
    }
    if (st && st.isDirectory()) return d;
    if (st) {
      const m = /^gitdir:\s*(.+?)\s*$/m.exec(readText(git));
      const wt = m && /^(.*)[\\/]\.git[\\/]worktrees[\\/][^\\/]+$/.exec(path.resolve(d, m[1]));
      return wt ? wt[1] : d; // a submodule has a .git file too, and is a project of its own
    }
    if (path.dirname(d) === d) return real;
  }
}

// What may stand in a file that gets committed: env values become ${NAME} references (Claude Code expands
// them when it starts the server), a header is written only when its value is such a reference, and a secret in
// the command, its arguments or the URL is refused. A part that is not known to be public is written only when the
// person said that it is (allowPublic).
function committable(entry, allowPublic) {
  const secret = secretIn(entry);
  if (secret)
    throw new Error(
      secret +
        ' is a secret that would be written into .mcp.json, which is meant to be committed; use an environment ' +
        'variable reference like ${NAME} there, or give it to the server in env',
    );
  const unsure = allowPublic ? [] : unsureParts(entry);
  if (unsure.length) {
    const e = /** @type {any} */ (
      new Error(
        'keyflip cannot tell whether these may be public: ' +
          unsure.join(', ') +
          '. They would be written into .mcp.json, which is meant to be committed. Use an environment variable ' +
          'reference like ${NAME} for a secret; if none of them is one, run this again with --public-args',
      )
    );
    e.code = 'E_NOT_KNOWN_PUBLIC';
    throw e;
  }
  const out = Object.assign({}, entry);
  const names = Object.keys(entry.env || {});
  if (names.length) {
    out.env = {};
    names.forEach(function (k) {
      out.env[k] = isReference(entry.env[k]) ? entry.env[k] : '${' + k + '}';
    });
  }
  const literal = Object.keys(entry.headers || {}).filter((h) => !isReference(entry.headers[h]));
  if (literal.length)
    throw new Error(
      'the header value of ' +
        literal.join(', ') +
        ' would be written into .mcp.json, which is meant to be committed; use a ${NAME} reference or headersHelper',
    );
  return out;
}

// Enable/disable a registered server for one project only. scope: 'local' | 'project'.
// Returns { file, project?, envNames }: envNames are the variables .mcp.json now expects in the environment.
// opts.publicArgs: the person looked at the parts keyflip cannot judge and says that they may be public.
function setScoped(ctx, name, scope, dir, enabled, opts) {
  if (scope !== 'local' && scope !== 'project') throw new Error("unknown scope: '" + scope + "' (local, project)");
  const def = readReg(ctx)[name];
  if (enabled && !def) throw new Error("no such MCP server: '" + name + "'");
  if (enabled && Array.isArray(def.surfaces) && def.surfaces.length && def.surfaces.indexOf('claude-code') === -1)
    throw surfaceRestrictedError(name, 'claude-code', def.surfaces);
  const entry = enabled ? claudeEntry(ctx, def) : null;
  const key = claudeProjectKey(dir);
  if (scope === 'project') {
    const file = path.join(fs.realpathSync(path.resolve(dir)), '.mcp.json');
    const shared = entry && committable(entry, !!(opts && opts.publicArgs));
    if (!enabled && !fs.existsSync(file)) return { file: file, envNames: [] };
    const fresh = !fs.existsSync(file);
    writeServer(file, 'mcpServers', name, shared);
    if (fresh) fs.chmodSync(file, 0o644); // a shared project file, not a private one
    return {
      file: file,
      envNames: Object.keys((shared && shared.env) || {}).filter((k) => def.env[k] !== shared.env[k]),
    };
  }
  const real = realTarget(ctx.claudeConfigPath);
  const cfg = claude.loadForWrite(real);
  const own = function (o, k) {
    if (!o[k] || typeof o[k] !== 'object' || Array.isArray(o[k])) o[k] = {};
    return o[k];
  };
  const known = cfg.projects && Object.prototype.hasOwnProperty.call(cfg.projects, key);
  if (enabled || known) {
    const servers = own(own(own(cfg, 'projects'), key), 'mcpServers');
    if (enabled) servers[name] = mergeEntry(servers[name], entry);
    else delete servers[name];
    claude.writeConfig(real, cfg);
  }
  return { file: ctx.claudeConfigPath, project: key, envNames: [] };
}

// Every surface keyflip knows about, whether it is on this machine, and which registered
// servers it currently carries. Read-only.
function surfaces(ctx) {
  const reg = readReg(ctx);
  const names = Object.keys(reg).sort();
  const rows = TARGETS.map(function (t) {
    const r = resolve(ctx, t);
    const row = { id: t.id, app: t.app, shape: t.shape, path: r.file || resolvePathForDisplay(ctx, t) };
    if (!r.file) {
      row.state = r.reason.slice('skipped-'.length); // 'no-config' | 'not-installed'
      row.supported = true; // supported, just not usable on this machine right now
      return row;
    }
    row.supported = true;
    // 'ready' means the file is on disk; 'will-create' means the agent is installed and enable
    // would write it. They are different facts and the report must not blur them.
    if (!fs.existsSync(r.file)) {
      row.state = isLink(r.file) ? 'unreadable' : 'will-create';
      if (isLink(r.file)) row.error = r.file + ' is a symbolic link to a file that does not exist';
      return row;
    }
    row.state = 'ready';
    try {
      const s = Object.assign({}, ...filesOf(ctx, t, r.file).map((f) => readServers(f, t.shape)));
      row.servers = names.filter((n) => Object.prototype.hasOwnProperty.call(s, n));
    } catch (e) {
      row.state = 'unreadable';
      row.error = e.message;
    }
    return row;
  });
  NOT_PROJECTED.forEach(function (n) {
    rows.push({ id: n.id, app: n.app, supported: false, state: 'not-projected', reason: n.reason });
  });
  return rows;
}

// The path a target WOULD use, for messages about a config that is not there yet.
function resolvePathForDisplay(ctx, t) {
  if (t.homes) return path.join(ctx.home, t.homes[0]);
  if (t.home) return path.join(ctx.home, t.home);
  return t.path ? t.path(ctx) : null;
}

// Import servers already configured in the live files into the registry.
// Only reads target files and updates the registry; add() preserves any existing entry's `surfaces` allow-list.
function importLive(ctx) {
  const imported = [];
  TARGETS.forEach(function (t) {
    const r = resolve(ctx, t);
    if (!r.file) return;
    let s;
    try {
      s = Object.assign({}, ...filesOf(ctx, t, r.file).map((f) => readServers(f, t.shape)));
    } catch (e) {
      return; // corrupt or unreadable: import is a convenience, not a repair
    }
    Object.keys(s).forEach(function (n) {
      if (!profiles.isValidName(n) || imported.indexOf(n) !== -1) return;
      let def;
      try {
        def = fromStored(t, s[n]);
        if (def) add(ctx, n, def);
      } catch (e) {
        return; // one entry keyflip cannot hold (a ws:// URL, a bad surfaces list) does not stop the rest
      }
      if (def) imported.push(n);
    });
  });
  return imported;
}

// A target's entry as a registry definition, or null when the registry has no form for it.
function fromStored(t, raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (raw.command) return t.shape === 'opencode' ? fromOpencode(raw) : fromStdio(t, raw);
  // Codex can take a token from a variable by name; the registry has no field for it, and importing the
  // server without it would drop its login unseen.
  if (raw.bearer_token_env_var || raw.env_http_headers) return null;
  const url = raw.url || raw.httpUrl || raw.serverUrl;
  if (!url) return null;
  const given = raw.transport || (t.shape === 'opencode' ? undefined : raw.type);
  return withClaudeFields(t, raw, {
    url: url,
    // Gemini tells the two apart by key: `url` is SSE, `httpUrl` streamable HTTP.
    type: given || (t.id === 'gemini' && !raw.httpUrl ? 'sse' : 'http'),
    headers: raw.headers || raw.http_headers || {},
    headersHelper: raw.headersHelper || raw.http_headers_helper || '',
  });
}

function fromStdio(t, raw) {
  const def = { command: raw.command, args: raw.args, env: raw.env || {}, surfaces: raw.surfaces };
  return withClaudeFields(t, raw, def);
}

function withClaudeFields(t, raw, def) {
  if (t.id === 'claude-code')
    CLAUDE_FIELDS.forEach(function (k) {
      if (raw[k] !== undefined) def[k] = raw[k];
    });
  return def;
}

function fromOpencode(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.command) || !raw.command.length) return null;
  return {
    command: raw.command[0],
    args: raw.command.slice(1),
    env: raw.environment && typeof raw.environment === 'object' ? raw.environment : {},
  };
}

// The entry for keyflip's OWN MCP server, in absolute paths. A bare `keyflip` command only works for
// launchers whose $PATH happens to include it — a GUI app (Claude Desktop/Code) inherits launchd's
// minimal PATH and reports "Executable not found in $PATH", and an fnm node switch silently drops a
// global install. A stable node link (selfbin.nodePath; else the node running THIS process) plus the
// script it is running always exist — and the link survives the version manager removing a version.
function selfEntry() {
  let bin = process.argv[1] || '';
  try {
    bin = fs.realpathSync(bin);
  } catch (e) {
    /* keep the raw path */
  }
  return { command: _selfbin.nodePath(), args: [bin, 'mcp'], env: {} };
}

export {
  list,
  listPublic,
  add,
  remove,
  setEnabled,
  setScoped,
  claudeProjectKey,
  claudeEntry,
  isUrlDef,
  publicUrl,
  readServers,
  importLive,
  readReg,
  entryFor,
  desktopConfigPath,
  selfEntry,
  surfaces,
  targetById,
  commandBasename,
  TARGET_IDS,
  NOT_PROJECTED,
};
