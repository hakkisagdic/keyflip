// SURFACE (E1): a universal credential-surface registry — one place that knows how to DETECT
// (and, later, SWITCH) the active account for EACH supported AI tool, so keyflip can manage more
// than Claude. v1 ships SAFE, READ-first adapters for the tools keyflip already understands via
// agents.js CONFIG_REGISTRY (cursor, gemini, codex, copilot, opencode, aider, grok, qwen, kimi,
// hermes, droid, amp, kilocode): detect presence and, where the identity lives in a plain
// NON-SECRET file, read the active account — never decrypting, reading, or moving a secret.
// Opaque/keychain/secret stores report present + 'switch not supported yet'. Command Code, Grok,
// Qwen, Kimi, Hermes, Droid, Amp, and Kilo Code have dedicated file-credential adapters
// (`keyflip commandcode|grok|qwen|kimi|hermes|droid|amp|kilocode`), so their rows point there
// instead of claiming "not supported". Claude itself stays handled by keyflip core; switch() here
// is a detection-only seam.
import fs from 'fs';
import path from 'path';

function safe(fn, d) {
  try {
    return fn();
  } catch (e) {
    return d;
  }
}
function pathExists(ctx, rel) {
  try {
    return fs.existsSync(path.join(ctx.home, rel));
  } catch (e) {
    return false;
  }
}
function tildify(rel) {
  return '~/' + String(rel).replace(/\\/g, '/');
}

// ---- per-tool identity readers (READ-first: only ever parse a NON-SECRET, plain-text file) ----
// Gemini CLI records the signed-in Google account in ~/.gemini/google_accounts.json — a small,
// world-readable (mode 644) file that holds ONLY identity ({ active, old:[…] }), never the token
// (that lives in the 0600 oauth_creds.json, which we never touch). So this is the one surface where
// a safe active-account read is possible in v1. Every field is type-checked before use so a
// hostile/corrupt file can never throw, spoof a non-string account, reach a prototype, OR inject
// terminal escapes: the account string is a semi-trusted file value that reaches a terminal render
// (cmdSurfaces) and an MCP result, so control chars are stripped and length is capped (like fleet/tui).
// eslint-disable-next-line no-control-regex
const CTRL = /[\x00-\x1f\x7f]/g;
function scrubId(s) {
  return typeof s === 'string' && s ? s.replace(CTRL, '').slice(0, 200) || null : null;
}
function geminiIdentity(ctx) {
  const obj = safe(function () {
    return JSON.parse(fs.readFileSync(path.join(ctx.home, '.gemini', 'google_accounts.json'), 'utf8'));
  }, null);
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const active = scrubId(obj.active);
  const old = Array.isArray(obj.old) ? obj.old.map(scrubId).filter(Boolean) : [];
  const accounts = [];
  if (active) accounts.push(active);
  old.forEach(function (e) {
    if (accounts.indexOf(e) === -1) accounts.push(e);
  });
  return { active: active, accounts: accounts };
}

// ---- surface specs (one per tool keyflip already understands) --------------------------------
// presence[]  : home-relative paths (file OR dir) whose existence proves the tool is installed here.
// store       : where the ACTUAL credential lives — `path` (a single known file, existence-probed
//               with stat only, NEVER read) or free-text `location` for opaque/keychain/env stores.
// readIdentity: a reader for a NON-SECRET identity file, or null when identity is only in a secret/
//               opaque store (then we report present + switch-not-supported rather than guessing).
const SPECS = [
  {
    id: 'cursor',
    label: 'Cursor',
    kind: 'keychain',
    presence: ['.cursor', '.cursor/mcp.json'],
    store: { kind: 'keychain', secret: true, location: 'OS keychain / Cursor app state (opaque)' },
    readIdentity: null,
  },
  {
    id: 'gemini',
    label: 'Gemini CLI',
    kind: 'file',
    presence: ['.gemini', '.gemini/settings.json', '.gemini/google_accounts.json', '.gemini/oauth_creds.json'],
    store: { kind: 'file', secret: true, path: '.gemini/oauth_creds.json' },
    readIdentity: geminiIdentity,
    switchVia: 'keyflip antigravity',
    captureDir: 'antigravity',
  },
  {
    id: 'codex',
    label: 'Codex CLI',
    kind: 'file',
    presence: ['.codex', '.codex/config.toml', '.codex/auth.json'],
    // identity is inside the 0600 auth.json (a JWT id_token / OPENAI_API_KEY) — a secret; never read.
    store: { kind: 'file', secret: true, path: '.codex/auth.json' },
    readIdentity: null,
    switchVia: 'keyflip chatgpt',
    captureDir: 'codex',
  },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    kind: 'file',
    presence: [
      '.copilot',
      '.copilot/config.json',
      '.config/github-copilot',
      '.config/github-copilot/hosts.json',
      '.config/github-copilot/apps.json',
    ],
    store: {
      kind: 'file',
      secret: true,
      location: '~/.copilot/config.json or ~/.config/github-copilot/hosts.json (opaque/secret)',
    },
    readIdentity: null,
  },
  {
    id: 'opencode',
    label: 'opencode',
    kind: 'file',
    presence: [
      '.config/opencode',
      '.config/opencode/opencode.json',
      '.local/share/opencode',
      '.local/share/opencode/auth.json',
    ],
    store: { kind: 'file', secret: true, path: '.local/share/opencode/auth.json' },
    readIdentity: null,
  },
  {
    id: 'aider',
    label: 'Aider',
    kind: 'env',
    presence: ['.aider.conf.yml', '.aider.conf.yaml', '.aider'],
    store: { kind: 'env', secret: true, location: 'environment (OPENAI_API_KEY / ANTHROPIC_API_KEY / …) or .env' },
    readIdentity: null,
  },
  {
    // One 0600 auth.json is every local Command Code surface (the CLI and the shipped VS Code
    // extension read the same file). It holds keys, so this registry never reads it; the real
    // identity/capture/switch lives in src/commandcode.js.
    id: 'command-code',
    label: 'Command Code',
    kind: 'file',
    presence: ['.commandcode', '.commandcode/auth.json'],
    store: { kind: 'file', secret: true, path: '.commandcode/auth.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip commandcode status | switch <name>',
    captureDir: 'command-code',
  },
  {
    id: 'grok',
    label: 'Grok CLI',
    kind: 'file',
    presence: ['.grok', '.grok/settings.json', '.config/grok'],
    store: { kind: 'file', secret: true, path: '.grok/settings.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip grok status | switch <name>',
    captureDir: 'grok',
  },
  {
    id: 'qwen',
    label: 'Qwen Code',
    kind: 'file',
    presence: ['.qwen', '.qwen/settings.json', '.qwen/oauth_creds.json'],
    store: { kind: 'file', secret: true, path: '.qwen/oauth_creds.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip qwen status | switch <name>',
    captureDir: 'qwen',
  },
  {
    id: 'kimi',
    label: 'Kimi CLI',
    kind: 'file',
    presence: ['.kimi', '.kimi/config.toml', '.kimi/credentials.json'],
    store: { kind: 'file', secret: true, path: '.kimi/credentials.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip kimi status | switch <name>',
    captureDir: 'kimi',
  },
  {
    id: 'hermes',
    label: 'Hermes Agent',
    kind: 'file',
    presence: ['.hermes', '.hermes/config.yaml', '.hermes/auth.json'],
    store: { kind: 'file', secret: true, path: '.hermes/auth.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip hermes status | switch <name>',
    captureDir: 'hermes',
  },
  {
    id: 'droid',
    label: 'Factory Droid',
    kind: 'file',
    presence: ['.factory', '.factory/config.json', '.factory/auth.json'],
    store: { kind: 'file', secret: true, path: '.factory/auth.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip droid status | switch <name>',
    captureDir: 'droid',
  },
  {
    id: 'amp',
    label: 'Sourcegraph Amp',
    kind: 'file',
    presence: ['.config/amp', '.config/amp/settings.json', '.local/share/amp/secrets.json'],
    store: { kind: 'file', secret: true, path: '.local/share/amp/secrets.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip amp status | switch <name>',
    captureDir: 'amp',
  },
  {
    id: 'kilocode',
    label: 'Kilo Code',
    kind: 'file',
    presence: ['.kilocode', '.config/kilocode', '.kilocode/config.json'],
    store: { kind: 'file', secret: true, path: '.kilocode/config.json' },
    readIdentity: null,
    switchable: true,
    switchHint: 'keyflip kilocode status | switch <name>',
    captureDir: 'kilocode',
  },
];

function resolveStore(ctx, spec) {
  const s = spec.store || {};
  const out = { kind: s.kind || spec.kind, secret: !!s.secret };
  if (s.path) {
    out.location = tildify(s.path);
    out.exists = pathExists(ctx, s.path);
  } // stat only — never read
  else {
    out.location = s.location || null;
    out.exists = null;
  }
  return out;
}

function countCaptures(ctx, captureDir) {
  if (!captureDir || !ctx || !ctx.configDir) return 0;
  const base = path.join(ctx.configDir, 'surfaces', captureDir);
  return safe(function () {
    const ents = fs.readdirSync(base, { withFileTypes: true });
    let count = 0;
    for (let i = 0; i < ents.length; i++) {
      const e = ents[i];
      if (!e.isDirectory() || e.name === '.backups') continue;
      if (fs.existsSync(path.join(base, e.name, 'meta.json'))) count += 1;
    }
    return count;
  }, 0);
}

// Detect one surface -> { id, label, kind, present, activeAccount|null, accounts, switchable, switchVia, captures, store, note }.
function detectSpec(ctx, spec, opts) {
  const present = spec.presence.some(function (rel) {
    return pathExists(ctx, rel);
  });
  let activeAccount = null,
    accounts = [];
  if (present && typeof spec.readIdentity === 'function') {
    const ident = safe(function () {
      return spec.readIdentity(ctx);
    }, null);
    if (ident) {
      activeAccount = ident.active || null;
      accounts = Array.isArray(ident.accounts) ? ident.accounts : [];
    }
  }
  const switchable = !!spec.switchable;
  const switchVia = spec.switchVia || null;
  const captures = countCaptures(ctx, spec.captureDir);
  let note;
  if (!present) note = 'not detected';
  else if (switchable) note = 'switchable' + (spec.switchHint ? ': ' + spec.switchHint : '');
  else if (switchVia) note = 'switch with: ' + switchVia + ' switch <name>';
  else if (activeAccount) note = 'active account detected (switch not supported yet)';
  else note = 'present; account is in an opaque/secret store — switch not supported yet';
  return {
    id: spec.id,
    label: spec.label,
    kind: spec.kind,
    present: present,
    activeAccount: activeAccount,
    accounts: accounts,
    switchable: switchable,
    switchHint: switchable ? spec.switchHint || null : null,
    switchVia: switchVia,
    captures: captures,
    store: resolveStore(ctx, spec),
    note: note,
  };
}

function makeSurface(spec) {
  return {
    id: spec.id,
    label: spec.label,
    kind: spec.kind,
    store: spec.store,
    switchable: !!spec.switchable,
    switchHint: spec.switchHint || null,
    switchVia: spec.switchVia || null,
    detect: function (ctx, opts) {
      return detectSpec(ctx, spec, opts);
    },
    list: function (ctx) {
      return detectSpec(ctx, spec).accounts;
    },
  };
}

const SURFACES = SPECS.map(makeSurface);
// id -> surface. NULL-PROTOTYPE map so a lookup key like '__proto__'/'constructor' can never reach
// or shadow an inherited property (the ids are our own constants, but keep the invariant anyway).
const BY_ID = Object.create(null);
SURFACES.forEach(function (s) {
  BY_ID[s.id] = s;
});

function get(id) {
  return typeof id === 'string' && BY_ID[id] ? BY_ID[id] : null;
}
function detectAll(ctx, opts) {
  return SURFACES.map(function (s) {
    return s.detect(ctx, opts);
  });
}
function detectOne(ctx, id, opts) {
  const s = get(id);
  return s ? s.detect(ctx, opts) : null;
}

// The SWITCH SEAM. Detection only: non-Claude surfaces with dedicated adapters own their write
// paths (`keyflip commandcode|grok|qwen|kimi|hermes|droid|amp|kilocode`). Claude itself is switched by keyflip core.
function switchSurface(ctx, surfaceId, account, opts) {
  if (!get(surfaceId)) throw new Error("unknown surface: '" + surfaceId + "' (see: keyflip surfaces)");
  if (surfaceId === 'command-code') {
    throw new Error('switch Command Code with: keyflip commandcode switch <name> (this registry is read-only)');
  }
  if (
    surfaceId === 'grok' ||
    surfaceId === 'qwen' ||
    surfaceId === 'kimi' ||
    surfaceId === 'hermes' ||
    surfaceId === 'droid' ||
    surfaceId === 'amp' ||
    surfaceId === 'kilocode'
  ) {
    throw new Error(
      'switch ' +
        BY_ID[surfaceId].label +
        ' with: keyflip ' +
        surfaceId +
        ' switch <name> (this registry is read-only)',
    );
  }
  throw new Error('switch not supported for ' + surfaceId + ' (v1 is detection-only)');
}

// ---- MCP tool (read-only): expose detection to agents. No secret ever crosses this seam — only
// presence, a NON-SECRET active-account identity where readable, and a store LOCATION (never contents).
const RO = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const mcpTools = [
  {
    name: 'keyflip_surfaces',
    title: "Detect other AI tools' accounts",
    description:
      'Detect which other AI coding tools (Cursor, Gemini CLI, Codex CLI, GitHub Copilot, opencode, Aider, Command Code, Grok CLI, Qwen Code, Kimi CLI, Hermes Agent, Factory Droid, Sourcegraph Amp, Kilo Code) are present on this machine and, where the identity is in a readable NON-SECRET file, which account is active. Read-only: never reads, decrypts, or moves any secret/token. Command Code, Grok, Qwen, Kimi, Hermes, Droid, Amp, and Kilo Code accounts are switched with their dedicated tools; other non-Claude tools are detection-only (Claude itself is managed by the other keyflip tools).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    annotations: RO,
    run: async function (ctx) {
      return { surfaces: detectAll(ctx) };
    },
  },
];

export { SURFACES, get, detectOne, detectAll, switchSurface as switch, mcpTools };
