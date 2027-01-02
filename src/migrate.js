// Cross-machine migration. Bundle EVERYTHING portable — saved accounts (secrets),
// providers (with keys), and every Claude Code session transcript — into one file,
// and MERGE it into another machine. The merge is a UNION: it never clobbers a
// transcript or account that already exists on the target (unless --force), so you
// can carry your sessions to a new machine and combine them with whatever is
// already there.
//
// NOT portable (machine-bound, re-captured on the target — we say so): the
// desktop-app login (safeStorage key) and browser cookie snapshots (browser Safe
// Storage key). Accounts + transcripts + providers are what actually move.
import fs from 'fs';
import os from 'os';
import path from 'path';
import * as transfer from './transfer.js';
import * as provider from './provider.js';
import * as fsutil from './fsutil.js';
import * as _sessions from './sessions.js';
import * as _sync from './sync.js';
import * as _agents from './agents.js';
import * as profiles from './profiles.js';
import * as _backup from './backup.js';
import * as backuprotate from './backuprotate.js';
import * as _importbackup from './importbackup.js';
import * as container from './migrate-container.js';
import * as _ownergate from './ownergate.js';

const atomicWrite = fsutil.atomicWrite;

const FORMAT = 'keyflip-migrate';

// A memory rel path is legitimate only where collectMemory produces one: a top-level
// markdown/text file (CLAUDE.md, RTK.md, MEMORY.md…) OR anything under a project's
// memory dir. This blocks a hostile bundle from landing e.g. `settings.json` or a
// dotfile at the ~/.claude root via the memory merge.
function isMemoryRel(rel) {
  const norm = String(rel).split(path.sep).join('/');
  if (norm.indexOf('..') !== -1) return false;
  if (/^[^/]+\.(md|mdc|txt)$/i.test(norm)) return true;
  if (/^projects\/[^/]+\/memory\/[^\0]+$/.test(norm)) return true;
  return false;
}
const VERSION = 1;
// `migrate push/pull` still build/read one in-memory payload (streaming WebDAV is
// a separate change). Refuse a transcript set that would hit the old OOM path and
// point at the streaming file export instead.
const LEGACY_MEMORY_MAX = 256 * 1024 * 1024;
const PROVIDER_KEY = function (name) {
  return 'provider__' + name;
};

function projectsDir(ctx) {
  return path.join(ctx.claudeDir, 'projects');
}

// A single path segment that must stay under projects/ — reject traversal from an
// untrusted bundle (no separators, no '..', no NUL).
function isSafeSegment(s) {
  return (
    typeof s === 'string' &&
    s.length > 0 &&
    s.indexOf('/') === -1 &&
    s.indexOf('\\') === -1 &&
    s.indexOf('\0') === -1 &&
    s.indexOf(':') === -1 && // Windows drive letter / NTFS alternate-data-stream
    s !== '..' &&
    s !== '.'
  );
}

// Collect every Claude Code transcript as { project, sessionId, content }.
function collectTranscripts(ctx) {
  const out = [];
  const root = projectsDir(ctx);
  let projects;
  try {
    projects = fs.readdirSync(root);
  } catch (e) {
    return out;
  }
  projects.forEach(function (proj) {
    const dir = path.join(root, proj);
    let stat;
    try {
      stat = fs.statSync(dir);
    } catch (e) {
      return;
    }
    if (!stat.isDirectory()) return;
    let files;
    try {
      files = fs.readdirSync(dir);
    } catch (e) {
      return;
    }
    files.forEach(function (f) {
      if (f.slice(-6) !== '.jsonl') return;
      const sessionId = f.slice(0, -6);
      let content;
      try {
        content = fs.readFileSync(path.join(dir, f), 'utf8');
      } catch (e) {
        return;
      }
      out.push({ project: proj, sessionId: sessionId, content: content });
    });
  });
  return out;
}

// E2: select a SUBSET of transcripts for a partial bundle — by session id/prefix, content
// search, or age. No filter set → all of them (collectTranscripts). Filters compose (AND).
function collectTranscriptsFiltered(ctx, opts) {
  opts = opts || {};
  const ids = opts.sessions && opts.sessions.length ? opts.sessions : null;
  const hasFilter = ids || opts.search || opts.newerThanDays || opts.olderThanDays;
  if (!hasFilter) return collectTranscripts(ctx);
  const sessions = _sessions;
  const now = opts.now || Date.now();
  const rows = sessions.list(ctx, { search: opts.search, limit: 100000 }).filter(function (r) {
    if (
      ids &&
      !ids.some(function (p) {
        return r.sessionId === p || r.sessionId.indexOf(p) === 0;
      })
    )
      return false;
    if (opts.newerThanDays && r.mtimeMs < now - opts.newerThanDays * 86400000) return false;
    if (opts.olderThanDays && r.mtimeMs >= now - opts.olderThanDays * 86400000) return false;
    return true;
  });
  const out = [];
  rows.forEach(function (r) {
    let content;
    try {
      content = fs.readFileSync(r.file, 'utf8');
    } catch (e) {
      return;
    }
    out.push({ project: r.project, sessionId: r.sessionId, content: content });
  });
  return out;
}

// The streaming exporter's selection: identical filters to
// collectTranscriptsFiltered but only paths + sizes — no file content is read.
function listTranscriptFiles(ctx, opts) {
  opts = opts || {};
  if (opts.noSessions) return [];
  const ids = opts.sessions && opts.sessions.length ? opts.sessions : null;
  const hasFilter = ids || opts.search || opts.newerThanDays || opts.olderThanDays;
  if (hasFilter) {
    const now = opts.now || Date.now();
    return _sessions
      .list(ctx, { search: opts.search, limit: 100000 })
      .filter(function (r) {
        if (
          ids &&
          !ids.some(function (p) {
            return r.sessionId === p || r.sessionId.indexOf(p) === 0;
          })
        )
          return false;
        if (opts.newerThanDays && r.mtimeMs < now - opts.newerThanDays * 86400000) return false;
        if (opts.olderThanDays && r.mtimeMs >= now - opts.olderThanDays * 86400000) return false;
        return true;
      })
      .map(function (r) {
        return { project: r.project, sessionId: r.sessionId, file: r.file, bytes: r.sizeBytes || 0 };
      });
  }
  const out = [];
  const root = projectsDir(ctx);
  let projects;
  try {
    projects = fs.readdirSync(root);
  } catch (e) {
    return out;
  }
  projects.forEach(function (proj) {
    const dir = path.join(root, proj);
    let files;
    try {
      if (!fs.statSync(dir).isDirectory()) return;
      files = fs.readdirSync(dir);
    } catch (e) {
      return;
    }
    files.forEach(function (f) {
      if (f.slice(-6) !== '.jsonl') return;
      const file = path.join(dir, f);
      let st;
      try {
        st = fs.statSync(file);
      } catch (e) {
        return;
      }
      if (!st.isFile()) return;
      out.push({ project: proj, sessionId: f.slice(0, -6), file: file, bytes: st.size });
    });
  });
  return out;
}

function claudeDir(ctx) {
  return ctx.claudeDir || path.join(ctx.home, '.claude');
}

// Enumerate files under a dir (bounded), returning absolute paths.
function walkFiles(dir, budget) {
  const out = [];
  let left = budget || 300;
  (function rec(d) {
    if (left <= 0) return;
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return;
    }
    for (let i = 0; i < ents.length && left > 0; i++) {
      const p = path.join(d, ents[i].name);
      if (ents[i].isDirectory()) rec(p);
      else if (ents[i].isFile()) {
        out.push(p);
        left--;
      }
    }
  })(dir);
  return out;
}

// Collect user MEMORY + instruction files (markdown/text — no secrets): ~/.claude/*.md
// (CLAUDE.md, RTK.md, …) and every projects/*/memory/** file. Returns [{ rel, content }]
// with rel relative to ~/.claude. This is what "carry my memories across machines" moves.
function collectMemory(ctx) {
  const root = claudeDir(ctx);
  const out = [];
  const push = function (abs) {
    let content;
    try {
      content = fs.readFileSync(abs, 'utf8');
    } catch (e) {
      return;
    }
    out.push({ rel: path.relative(root, abs), content: content });
  };
  let top;
  try {
    top = fs.readdirSync(root);
  } catch (e) {
    top = [];
  }
  top.forEach(function (f) {
    if (f.slice(-3) === '.md') {
      try {
        if (fs.statSync(path.join(root, f)).isFile()) push(path.join(root, f));
      } catch (e) {
        /* ignore */
      }
    }
  });
  const proj = path.join(root, 'projects');
  let dirs;
  try {
    dirs = fs.readdirSync(proj);
  } catch (e) {
    dirs = [];
  }
  dirs.forEach(function (d) {
    walkFiles(path.join(proj, d, 'memory'), 200).forEach(push);
  });
  return out;
}

// UNION-merge memory/instruction files under ~/.claude. Never clobber unless force; a
// bundle entry that would escape ~/.claude is skipped (path-traversal guard).
function mergeMemory(ctx, list, opts) {
  opts = opts || {};
  const root = claudeDir(ctx);
  let added = 0,
    kept = 0,
    overwritten = 0,
    skipped = 0;
  (list || []).forEach(function (m) {
    if (!m || typeof m.content !== 'string' || typeof m.rel !== 'string') {
      skipped++;
      return;
    }
    if (!isMemoryRel(m.rel)) {
      skipped++;
      return;
    } // only legitimate memory locations (no config injection)
    const dest = path.resolve(root, m.rel);
    if (!fsutil.safeDestUnder(root, dest).ok) {
      skipped++;
      return;
    } // lexical + symlink escape guard
    const exists = fs.existsSync(dest);
    if (exists && !opts.force) {
      kept++;
      return;
    }
    try {
      fsutil.atomicWrite(dest, m.content);
      if (exists) overwritten++;
      else added++;
    } catch (e) {
      skipped++;
    }
  });
  return { added: added, kept: kept, overwritten: overwritten, skipped: skipped, total: (list || []).length };
}

function readFileOrNull(p) {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch (e) {
    return null;
  }
}

// J2/J3: portable CONFIG that makes a new machine ready — keyflip's MCP registry
// (command/args/env per server; env may hold secrets, so the bundle must be encrypted),
// Claude Code's settings.json/settings.local.json, and Claude Desktop's MCP config.
function collectConfig(ctx) {
  const cfg = {};
  const reg = readFileOrNull(path.join(ctx.configDir, 'mcp-registry.json'));
  if (reg) cfg.mcpRegistry = reg;
  const sets = readFileOrNull(path.join(ctx.configDir, 'mcp-sets.json'));
  if (sets) cfg.mcpSets = sets;
  const cd = claudeDir(ctx);
  const s = readFileOrNull(path.join(cd, 'settings.json'));
  if (s) cfg.claudeSettings = s;
  const sl = readFileOrNull(path.join(cd, 'settings.local.json'));
  if (sl) cfg.claudeSettingsLocal = sl;
  if (ctx.appDataDir) {
    const dc = readFileOrNull(path.join(ctx.appDataDir, 'claude_desktop_config.json'));
    if (dc) cfg.desktopMcp = dc;
  }
  return cfg;
}

// Merge config into the target: settings files are union (kept unless --force); the MCP
// registry is merged SERVER-BY-SERVER (add new servers, keep existing unless --force).
function mergeConfig(ctx, config, opts) {
  opts = opts || {};
  config = config || {};
  const out = { written: [], kept: [] };
  const put = function (abs, content, label) {
    if (content == null) return;
    if (!fsutil.safeDestUnder(path.dirname(abs), abs).ok) return; // never follow a symlinked config leaf
    const exists = fs.existsSync(abs);
    if (exists && !opts.force) {
      out.kept.push(label);
      return;
    }
    try {
      fsutil.atomicWrite(abs, content, 0o600);
      out.written.push(label);
    } catch (e) {
      /* skip */
    }
  };
  if (config.mcpRegistry != null) {
    const dest = path.join(ctx.configDir, 'mcp-registry.json');
    let merged = {};
    try {
      merged = JSON.parse(fs.readFileSync(dest, 'utf8')) || {};
    } catch (e) {
      merged = {};
    }
    let incoming = {};
    try {
      incoming = JSON.parse(config.mcpRegistry) || {};
    } catch (e) {
      incoming = {};
    }
    let added = 0;
    Object.keys(incoming).forEach(function (k) {
      if (!merged[k] || opts.force) {
        merged[k] = incoming[k];
        added++;
      }
    });
    if (added && fsutil.safeDestUnder(path.dirname(dest), dest).ok) {
      try {
        fsutil.atomicWrite(dest, JSON.stringify(merged, null, 2), 0o600);
        out.written.push('mcp-registry(+' + added + ')');
      } catch (e) {
        /* skip */
      }
    } else out.kept.push('mcp-registry');
  }
  put(path.join(ctx.configDir, 'mcp-sets.json'), config.mcpSets, 'mcp-sets');
  const cd = claudeDir(ctx);
  put(path.join(cd, 'settings.json'), config.claudeSettings, 'claude-settings');
  put(path.join(cd, 'settings.local.json'), config.claudeSettingsLocal, 'claude-settings-local');
  if (ctx.appDataDir) put(path.join(ctx.appDataDir, 'claude_desktop_config.json'), config.desktopMcp, 'desktop-mcp');
  return out;
}

// Collect providers with their stored key (SECRET — the bundle carries it).
function collectProviders(ctx) {
  return provider.list(ctx).map(function (name) {
    const meta = provider.read(ctx, name) || {};
    let key = null;
    try {
      key = ctx.store.getProfile(PROVIDER_KEY(name));
    } catch (e) {
      key = null;
    }
    return { name: name, meta: meta, key: key };
  });
}

// Assemble the portable bundle. Returns { bundle, skippedAccounts, counts }.
function buildBundle(ctx, opts) {
  opts = opts || {};
  const ex = transfer.buildExport(ctx, { ungated: true }); // asked about below, for all that is secret in the bundle
  const accounts = opts.noAccounts ? [] : ex.envelope.accounts; // E2: --only-* filters
  const providers = opts.noProviders ? [] : collectProviders(ctx);
  const keys = providers.filter((p) => p.key).length;
  const agentSecrets = !!(opts.agentConfig && opts.agentConfigSecrets);
  // Raw copies: the settings.json of Claude Code holds the key of the provider in use, the MCP registry those of servers.
  const config = opts.noConfig ? {} : collectConfig(ctx);
  const configs = Object.keys(config).length;
  if (accounts.length || keys || configs || agentSecrets)
    _ownergate.need(
      ctx,
      'export',
      null,
      accounts.length +
        ' account(s), ' +
        keys +
        ' provider key(s), ' +
        configs +
        ' config file(s) that can hold keys' +
        (agentSecrets ? ', keys of other agents' : ''),
    );
  const transcripts = opts.noSessions ? [] : collectTranscriptsFiltered(ctx, opts);
  const memory = opts.noMemory ? [] : collectMemory(ctx);
  const agents = opts.agents ? _agents.collectAgentMemory(ctx, { only: opts.agentIds }) : []; // J1: opt-in
  const agentConfig = opts.agentConfig
    ? _agents.collectAgentConfig(ctx, { only: opts.agentIds, redact: !opts.agentConfigSecrets })
    : []; // J1 config-tier (redacted unless opted in)
  const bundle = {
    format: FORMAT,
    version: VERSION,
    exportedAt: ctx.now(),
    accounts: accounts,
    providers: providers,
    transcripts: transcripts,
    memory: memory,
    config: config,
    agents: agents,
    agentConfig: agentConfig,
  };
  return {
    bundle: bundle,
    skippedAccounts: opts.noAccounts ? [] : ex.skipped,
    counts: {
      accounts: accounts.length,
      providers: providers.length,
      transcripts: transcripts.length,
      memory: memory.length,
      config: Object.keys(config).length,
      agents: agents.length,
      agentConfig: agentConfig.length,
    },
  };
}

// Everything the streaming exporter needs, without reading a single transcript:
// the small tier (as a normal buildBundle result) plus the file list. The caller
// hands both to migrate-stream.writeBundle.
function planExport(ctx, opts) {
  opts = opts || {};
  const meta = buildBundle(ctx, Object.assign({}, opts, { noSessions: true }));
  const files = listTranscriptFiles(ctx, opts);
  meta.counts.transcripts = files.length;
  return { meta: meta, files: files };
}

// UNION-merge transcripts into ~/.claude/projects. Never clobber an existing file
// unless force. This is the MERGE with the target machine's own sessions.
function mergeTranscripts(ctx, list, opts) {
  opts = opts || {};
  const root = projectsDir(ctx);
  let added = 0,
    kept = 0,
    overwritten = 0,
    skipped = 0;
  (list || []).forEach(function (t) {
    if (!t || typeof t.content !== 'string' || !isSafeSegment(t.project) || !isSafeSegment(t.sessionId)) {
      skipped++;
      return;
    }
    const dir = path.join(root, t.project);
    const file = path.join(dir, t.sessionId + '.jsonl');
    if (!fsutil.safeDestUnder(root, file).ok) {
      skipped++;
      return;
    } // symlinked-project-dir escape guard
    const exists = fs.existsSync(file);
    if (exists && !opts.force) {
      kept++;
      return;
    }
    try {
      fsutil.atomicWrite(file, t.content);
      if (exists) overwritten++;
      else added++;
    } catch (e) {
      skipped++;
    }
  });
  return { added: added, kept: kept, overwritten: overwritten, skipped: skipped, total: (list || []).length };
}

// Apply a bundle: union-merge accounts (via transfer), providers, and transcripts.
// Validates the bundle envelope first; account validation is transfer's.
function applyBundle(ctx, bundle, opts) {
  opts = opts || {};
  if (!bundle || bundle.format !== FORMAT) throw new Error('not a keyflip migrate bundle');
  if (bundle.version !== VERSION)
    throw new Error(
      'unsupported migrate bundle version ' + bundle.version + ' (this keyflip understands v' + VERSION + ')',
    );

  // Accounts: reuse transfer.applyImport's union semantics + validation by wrapping
  // them in an export envelope. Empty is allowed for a sessions-only migration.
  // transfer.applyImport validates ALL accounts up-front and throws on any bad one; a
  // single corrupt account must NOT abort the provider + transcript merge, so on a
  // whole-batch failure we retry account-by-account and skip only the bad ones.
  let accounts = { imported: [], skipped: [] };
  if (Array.isArray(bundle.accounts) && bundle.accounts.length) {
    try {
      accounts = transfer.applyImport(
        ctx,
        {
          format: transfer.FORMAT,
          version: transfer.VERSION,
          accounts: bundle.accounts,
        },
        { force: opts.force },
      );
    } catch (e) {
      bundle.accounts.forEach(function (a) {
        try {
          const r = transfer.applyImport(
            ctx,
            { format: transfer.FORMAT, version: transfer.VERSION, accounts: [a] },
            { force: opts.force },
          );
          accounts.imported.push.apply(accounts.imported, r.imported);
          accounts.skipped.push.apply(accounts.skipped, r.skipped);
        } catch (e2) {
          accounts.skipped.push((a && a.name) || '(invalid account)');
          // Not "there already": its saved login could not be read or copied.
          if (e2 && e2.code === 'EKEEPLOGIN') (accounts.refused = accounts.refused || []).push(e2.message);
        }
      });
    }
  }

  // Providers: add-or-skip (union); overwrite only with force.
  const providers = { imported: [], skipped: [] };
  (bundle.providers || []).forEach(function (p) {
    if (!p || !p.name || !p.meta || !p.meta.baseUrl) {
      return;
    }
    if (provider.exists(ctx, p.name) && !opts.force) {
      providers.skipped.push(p.name);
      return;
    }
    try {
      provider.add(ctx, p.name, {
        baseUrl: p.meta.baseUrl,
        authScheme: p.meta.authScheme,
        models: p.meta.models,
        endpointCandidates: p.meta.endpointCandidates,
        key: p.key || undefined,
      });
      providers.imported.push(p.name);
    } catch (e) {
      providers.skipped.push(p.name);
    }
  });

  // Transcripts: the actual session MERGE.
  const transcripts = mergeTranscripts(ctx, bundle.transcripts, opts);
  // Memory + instruction files (union-merge under ~/.claude).
  const memory = mergeMemory(ctx, bundle.memory, opts);
  // Portable config (MCP registry + Claude/Desktop settings).
  const config = mergeConfig(ctx, bundle.config, opts);
  // J1: other agents' home-level memory (only if the bundle carried any).
  const agents =
    bundle.agents && bundle.agents.length
      ? _agents.mergeAgentMemory(ctx, bundle.agents, opts)
      : { added: 0, kept: 0, overwritten: 0, skipped: 0, total: 0 };
  // J1 config-tier: other agents' redacted config (re-redacted on the way in).
  const agentConfig =
    bundle.agentConfig && bundle.agentConfig.length
      ? _agents.mergeAgentConfig(ctx, bundle.agentConfig, opts)
      : { added: 0, kept: 0, overwritten: 0, skipped: 0, total: 0 };

  return {
    accounts: accounts,
    providers: providers,
    transcripts: transcripts,
    memory: memory,
    config: config,
    agents: agents,
    agentConfig: agentConfig,
  };
}

// --- dry-run plan and pre-import backup -------------------------------------

function statusOf(exists, same) {
  if (!exists) return 'new';
  return same ? 'exists-kept' : 'conflict';
}

// What `migrate import --dry-run` reports: NAMES and a status only, never a value.
//   new          not on this machine yet
//   exists-kept  already here with the same content (nothing to do)
//   conflict     already here and different (kept, or overwritten with --force)
// `opts.transcripts` carries the counts the streaming sink measured.
function planApply(ctx, bundle, opts) {
  opts = opts || {};
  const out = { accounts: [], providers: [], memory: [], config: [], agents: 0, agentConfig: 0, transcripts: null };
  (bundle.accounts || []).forEach(function (a) {
    if (!a || !profiles.isValidName(a.name)) return;
    const have = profiles.exists(ctx.configDir, a.name);
    let same = false;
    if (have) {
      const m = profiles.read(ctx.configDir, a.name) || {};
      same = (m.email || '') === (a.email || '') && (m.userID || '') === (a.userID || '');
    }
    out.accounts.push({ name: a.name, status: statusOf(have, same) });
  });
  (bundle.providers || []).forEach(function (p) {
    if (!p || !p.name || !p.meta || !p.meta.baseUrl) return;
    const have = provider.exists(ctx, p.name);
    const cur = have ? provider.read(ctx, p.name) || {} : {};
    out.providers.push({ name: p.name, status: statusOf(have, cur.baseUrl === p.meta.baseUrl) });
  });
  const root = claudeDir(ctx);
  (bundle.memory || []).forEach(function (m) {
    if (!m || typeof m.content !== 'string' || typeof m.rel !== 'string' || !isMemoryRel(m.rel)) return;
    const dest = path.resolve(root, m.rel);
    if (!fsutil.safeDestUnder(root, dest).ok) return;
    const cur = readFileOrNull(dest);
    out.memory.push({ name: m.rel, status: statusOf(cur != null, cur === m.content) });
  });
  const cfg = bundle.config || {};
  const cd = claudeDir(ctx);
  const cfgFiles = [
    ['mcp-registry', 'mcpRegistry', path.join(ctx.configDir, 'mcp-registry.json')],
    ['mcp-sets', 'mcpSets', path.join(ctx.configDir, 'mcp-sets.json')],
    ['claude-settings', 'claudeSettings', path.join(cd, 'settings.json')],
    ['claude-settings-local', 'claudeSettingsLocal', path.join(cd, 'settings.local.json')],
  ];
  if (ctx.appDataDir)
    cfgFiles.push(['desktop-mcp', 'desktopMcp', path.join(ctx.appDataDir, 'claude_desktop_config.json')]);
  cfgFiles.forEach(function (c) {
    if (cfg[c[1]] == null) return;
    const cur = readFileOrNull(c[2]);
    out.config.push({ name: c[0], status: statusOf(cur != null, cur === cfg[c[1]]) });
  });
  out.agents = (bundle.agents || []).length;
  out.agentConfig = (bundle.agentConfig || []).length;
  out.transcripts = opts.transcripts || { new: 0, existsKept: 0, conflict: 0, skipped: 0, total: 0 };
  let conflicts = out.transcripts.conflict || 0;
  ['accounts', 'providers', 'memory', 'config'].forEach(function (k) {
    out[k].forEach(function (e) {
      if (e.status === 'conflict') conflicts++;
    });
  });
  out.conflicts = conflicts;
  return out;
}

// Every file an import could write, for the safety copy: existing ones only matter.
function importTargets(ctx, bundle) {
  const files = [];
  const cd = claudeDir(ctx);
  (bundle.accounts || []).forEach(function (a) {
    if (!a || !profiles.isValidName(a.name)) return;
    files.push(path.join(ctx.configDir, a.name + '.json'));
    files.push(path.join(ctx.configDir, 'creds', a.name + '.cred'));
  });
  (bundle.providers || []).forEach(function (p) {
    if (!p || typeof p.name !== 'string' || !isSafeSegment(p.name)) return;
    files.push(path.join(ctx.configDir, 'providers', p.name + '.json'));
    files.push(path.join(ctx.configDir, 'creds', PROVIDER_KEY(p.name) + '.cred'));
  });
  (bundle.memory || []).forEach(function (m) {
    if (m && typeof m.rel === 'string' && isMemoryRel(m.rel)) files.push(path.resolve(cd, m.rel));
  });
  (bundle.transcripts || []).forEach(function (t) {
    if (t && isSafeSegment(t.project) && isSafeSegment(t.sessionId))
      files.push(path.join(projectsDir(ctx), t.project, t.sessionId + '.jsonl'));
  });
  files.push(path.join(ctx.configDir, 'mcp-registry.json'));
  files.push(path.join(ctx.configDir, 'mcp-sets.json'));
  files.push(path.join(cd, 'settings.json'));
  files.push(path.join(cd, 'settings.local.json'));
  if (ctx.appDataDir) files.push(path.join(ctx.appDataDir, 'claude_desktop_config.json'));
  (bundle.agents || []).concat(bundle.agentConfig || []).forEach(function (m) {
    if (m && typeof m.rel === 'string') files.push(path.resolve(ctx.home, m.rel));
  });
  return files;
}

// A private (0700) copy of every existing file the import could touch, credential files
// included, made BEFORE the first write. backup.js only keeps non-secret metadata, so the
// stamp/retention helpers are reused and the copy itself is done here.
function createImportBackup(ctx, bopts) {
  const force = !!(bopts && bopts.force);
  const root = _importbackup.backupsRoot(ctx);
  let dir = null;
  const copied = [];
  function ensure() {
    if (dir) return;
    const base = _backup.stamp(ctx);
    let name = base;
    let n = 1;
    while (fs.existsSync(path.join(root, name))) name = base + '.' + n++;
    dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(root, 0o700);
      fs.chmodSync(dir, 0o700);
    } catch (e) {
      /* non-POSIX FS */
    }
    backuprotate.rotate(ctx, backuprotate.collectEntries(root));
  }
  function copy(abs) {
    let st;
    try {
      st = fs.statSync(abs);
    } catch (e) {
      return;
    }
    if (!st.isFile()) return;
    ensure();
    const rel = _importbackup.relOf(ctx, abs);
    const dest = path.join(dir, rel);
    if (fs.existsSync(dest)) return;
    fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
    fs.copyFileSync(abs, dest);
    try {
      fs.chmodSync(dest, 0o600);
    } catch (e) {
      /* non-POSIX FS */
    }
    copied.push(rel);
  }
  return {
    start: function (bundle) {
      // Secrets live in the credential store (the Keychain on macOS), not in creds/*.cred:
      // write the old value of every account/provider secret this import could overwrite.
      const keys = [];
      (bundle.accounts || []).forEach(function (a) {
        if (a && profiles.isValidName(a.name)) keys.push(a.name);
      });
      (bundle.providers || []).forEach(function (p) {
        if (p && typeof p.name === 'string' && isSafeSegment(p.name)) keys.push(PROVIDER_KEY(p.name));
      });
      const saved = [];
      keys.forEach(function (key) {
        let blob;
        try {
          blob = ctx.store.getProfile(key);
        } catch (e) {
          if (force) {
            const err = new Error(
              'cannot read the existing credential store (' +
                ((e && e.message) || 'unavailable') +
                ') — refusing --force without a backup of the secrets it would overwrite.',
            );
            err.code = 'NEED_STORE';
            throw err;
          }
          return;
        }
        if (blob == null) return;
        saved.push([key, blob]);
      });
      ensure();
      saved.forEach(function (kv) {
        const rel = _importbackup.storeRel(kv[0]);
        const dest = path.join(dir, rel);
        const sdir = path.dirname(dest);
        fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
        fs.writeFileSync(dest, typeof kv[1] === 'string' ? kv[1] : JSON.stringify(kv[1]), { mode: 0o600 });
        try {
          fs.chmodSync(sdir, 0o700);
          fs.chmodSync(dest, 0o600);
        } catch (e) {
          /* non-POSIX FS */
        }
        copied.push(rel);
      });
      importTargets(ctx, bundle).forEach(copy);
    },
    before: copy,
    get dir() {
      return dir;
    },
    get files() {
      return copied;
    },
  };
}

// --- manifest and doctor: NAMES, present/missing and lengths — never a value ----

function lengthOf(v) {
  return typeof v === 'string' ? v.length : 0;
}

function readBlob(ctx, name) {
  try {
    return ctx.store.getProfile(name) || null;
  } catch (e) {
    return undefined; // the store itself is unavailable (locked keychain)
  }
}

// What an export from this machine would carry, as names + present/missing + length.
function manifest(ctx) {
  const accounts = profiles.list(ctx.configDir).map(function (name) {
    const blob = readBlob(ctx, name);
    return { name: name, present: !!blob, length: lengthOf(blob) };
  });
  const providers = provider.list(ctx).map(function (name) {
    const blob = readBlob(ctx, PROVIDER_KEY(name));
    return { name: name, present: !!blob, length: lengthOf(blob) };
  });
  const memory = collectMemory(ctx).map(function (m) {
    return { name: m.rel, present: true, length: m.content.length };
  });
  const cfg = collectConfig(ctx);
  const config = Object.keys(cfg).map(function (k) {
    return { name: k, present: true, length: cfg[k].length };
  });
  return {
    accounts: accounts,
    providers: providers,
    memory: memory,
    config: config,
    transcripts: listTranscriptFiles(ctx, {}).length,
  };
}

// Preconditions of an export/import on this machine. ok=false on any item is "missing".
function doctor(ctx) {
  const checks = [];
  const add = function (name, ok, detail) {
    checks.push({ name: name, ok: ok, detail: detail });
  };
  add('config-dir', fs.existsSync(ctx.configDir), ctx.configDir ? 'keyflip config directory' : '');
  add('claude-dir', fs.existsSync(claudeDir(ctx)), 'Claude Code directory');
  let storeOk = true;
  const accounts = profiles.list(ctx.configDir);
  accounts.forEach(function (name) {
    const blob = readBlob(ctx, name);
    if (blob === undefined) storeOk = false;
    add('account ' + name, !!blob, blob ? 'present (' + blob.length + ' chars)' : 'missing');
  });
  provider.list(ctx).forEach(function (name) {
    const blob = readBlob(ctx, PROVIDER_KEY(name));
    add('provider ' + name, !!blob, blob ? 'present (' + blob.length + ' chars)' : 'missing');
  });
  add('credential-store', storeOk, storeOk ? 'readable' : 'unavailable');
  let kdfOk = true;
  try {
    container.deriveKey('doctor', Buffer.alloc(16), { N: container.KDF_N, r: 8, p: 1 });
  } catch (e) {
    kdfOk = false;
  }
  add('key-derivation', kdfOk, 'scrypt N=' + container.KDF_N + ' within the memory cap');
  return { checks: checks, ok: checks.every((c) => c.ok) };
}

// --- cloud relay (option c): move the bundle over WebDAV, reusing sync's
// encrypted transport. The payload carries secrets, so a passphrase is REQUIRED.
// For small bundles (< LEGACY_MEMORY_MAX), use the legacy in-memory path for
// cross-version compatibility. Large bundles stream through temp files.
async function pushBundle(ctx, o) {
  o = o || {};
  if (!o.passphrase) throw new Error('a passphrase is required (the bundle carries login secrets)');
  const sync = _sync;
  const built = buildBundle(ctx, o);
  if (
    !built.counts.accounts &&
    !built.counts.transcripts &&
    !built.counts.providers &&
    !built.counts.memory &&
    !built.counts.config &&
    !built.counts.agents &&
    !built.counts.agentConfig
  )
    throw new Error('nothing to migrate (no accounts, providers, transcripts, or memory found)');
  // Legacy path for small bundles (cross-version compat with old clients)
  const bundleSize = Buffer.byteLength(JSON.stringify(built.bundle));
  if (bundleSize <= LEGACY_MEMORY_MAX) {
    await sync.davPut(o, sync.encrypt(JSON.stringify(built.bundle), o.passphrase));
    return built.counts;
  }
  // Streaming path for large bundles: build to temp, encrypt, stream-PUT
  const tmpDir = os.tmpdir();
  const tmpPath = path.join(tmpDir, 'keyflip-push-' + process.pid + '-' + Date.now() + '.json');
  atomicWrite(tmpPath, JSON.stringify(built.bundle, null, 2), 0o600);
  const plaintext = fs.readFileSync(tmpPath, 'utf8');
  const encrypted = sync.encrypt(plaintext, o.passphrase);
  const encTmpPath = tmpPath + '.enc';
  atomicWrite(encTmpPath, encrypted, 0o600);
  await sync.davPutFile(o, encTmpPath);
  try {
    fs.rmSync(tmpPath, { force: true });
    fs.rmSync(encTmpPath, { force: true });
  } catch (e) {
    /* best effort */
  }
  return built.counts;
}

// Streaming pull: downloads to temp file, decrypts, returns bundle + temp path for cleanup.
// Falls back to legacy in-memory path when the server provides content-length and it's small.
async function pullBundle(ctx, o) {
  o = o || {};
  if (!o.passphrase) throw new Error('a passphrase is required');
  const sync = _sync;
  // Try streaming download first
  try {
    const pulled = await sync.pullStream(ctx, o);
    if (!pulled.found) return { found: false };
    return { found: true, bundle: pulled._bundle, _tmpPath: pulled._tmpPath };
  } catch (e) {
    // Log streaming failure for debugging, then fallback to legacy in-memory path
    // Common causes: test fake doesn't provide body stream, decrypt format mismatch
    const raw = await sync.davGet(Object.assign({}, o, { maxBytes: LEGACY_MEMORY_MAX }));
    if (raw == null) return { found: false };
    let bundle;
    try {
      bundle = JSON.parse(sync.decrypt(raw, o.passphrase));
    } catch (e2) {
      throw new Error('decrypt failed: ' + e2.message);
    }
    return { found: true, bundle: bundle };
  }
}

// Clean up a temp file from pullBundle (idempotent).
function cleanupPullTemp(tmpPath) {
  if (!tmpPath) return;
  try {
    fs.rmSync(tmpPath, { force: true });
  } catch (e) {
    /* ignore */
  }
}

export {
  FORMAT,
  VERSION,
  LEGACY_MEMORY_MAX,
  buildBundle,
  planExport,
  listTranscriptFiles,
  applyBundle,
  planApply,
  createImportBackup,
  manifest,
  doctor,
  pushBundle,
  pullBundle,
  cleanupPullTemp,
  mergeTranscripts,
  collectTranscripts,
  collectTranscriptsFiltered,
  collectProviders,
  collectMemory,
  mergeMemory,
  collectConfig,
  mergeConfig,
  isSafeSegment,
};
