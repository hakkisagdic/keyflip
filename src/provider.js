// Provider profiles (#1, #14): switch Claude Code to a third-party endpoint
// (relay / gateway / Bedrock / OpenRouter) by patching the `env` block of
// ~/.claude/settings.json, which Claude Code hot-reloads — no restart.
//
// Security: the API key is a secret, so it lives in the OS credential store
// (like OAuth tokens), NOT in the provider's metadata file. It is only ever
// written into settings.json (which Claude itself requires in plaintext to
// authenticate), and never printed.
//
// Key file reference (FAB-5439): `keyFileRef` in the metadata is the PATH of a 0600 file that
// holds the key. keyflip stores the path only and reads the file at every call (profileKey); a
// profile with both a stored key and a file ref uses the file. Such a profile is refused by `use`,
// because Claude Code's settings.json would need a plaintext COPY of the key.
//
// Ownership marker (#8): the exact env keys we injected are recorded in
// providers/.active.json, so switching back to 'official' removes precisely
// those keys (evidence on disk, not an in-memory flag) and the user's own env
// entries survive.
import fs from 'fs';
import path from 'path';
import * as profiles from './profiles.js';
import * as settings from './settings.js';
import * as txn from './txn.js';
import { writeJsonStable } from './fsutil.js';
import { registerSecret } from './redact.js';
import * as keyfile from './keyfile.js';
import * as _ownergate from './ownergate.js';

// env keys keyflip manages for a provider (everything else in env is the user's)
const MODEL_KEYS = {
  default: 'ANTHROPIC_MODEL',
  smallFast: 'ANTHROPIC_SMALL_FAST_MODEL',
  haiku: 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  sonnet: 'ANTHROPIC_DEFAULT_SONNET_MODEL',
  opus: 'ANTHROPIC_DEFAULT_OPUS_MODEL',
};
const BASE_URL_KEY = 'ANTHROPIC_BASE_URL';
const AUTH_KEYS = ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY'];

function providersDir(ctx) {
  return path.join(ctx.configDir, 'providers');
}
function metaPath(ctx, name) {
  return path.join(providersDir(ctx), name + '.json');
}
function activePath(ctx) {
  return path.join(providersDir(ctx), '.active.json');
}
function keyStoreName(name) {
  return 'provider__' + name;
}

function list(ctx) {
  let files;
  try {
    files = fs.readdirSync(providersDir(ctx));
  } catch (e) {
    return [];
  }
  return files
    .filter(function (f) {
      return f.length > 5 && f.slice(-5) === '.json' && f[0] !== '.';
    })
    .map(function (f) {
      return f.slice(0, -5);
    })
    .sort();
}
function read(ctx, name) {
  try {
    return JSON.parse(fs.readFileSync(metaPath(ctx, name), 'utf8'));
  } catch (e) {
    return null;
  }
}
function exists(ctx, name) {
  try {
    return fs.existsSync(metaPath(ctx, name));
  } catch (e) {
    return false;
  }
}

function readActive(ctx) {
  try {
    return JSON.parse(fs.readFileSync(activePath(ctx), 'utf8'));
  } catch (e) {
    return null;
  }
}

// Create/update a provider profile. `key` goes to the credential store; meta
// (secret-free) to disk. authScheme: 'bearer' (ANTHROPIC_AUTH_TOKEN) | 'api-key'.
function add(ctx, name, opts) {
  if (!profiles.isValidName(name)) throw new Error("invalid provider name: '" + name + "'");
  opts = opts || {};
  if (!opts.baseUrl) throw new Error('a provider needs --base-url');
  if (opts.keyFileRef != null && opts.keyFileRef !== '') {
    // The value is not echoed: a key pasted where the path belongs must not reach the terminal.
    if (typeof opts.keyFileRef !== 'string' || !keyfile.isPathShaped(opts.keyFileRef))
      throw new Error('--key-file-ref needs an absolute path (/… or ~/…); nothing was saved');
    if (opts.key) throw new Error('give either a key to store or --key-file-ref, not both');
    const a = readActive(ctx);
    // settings.json of an ACTIVE profile already holds a copy of its old key; a file ref on top
    // would look fixed while that copy stays. Switch it off first (it removes exactly that copy).
    if (a && a.name === name)
      throw new Error("provider '" + name + "' is active; run `keyflip provider off` before giving it --key-file-ref");
  }
  fs.mkdirSync(providersDir(ctx), { recursive: true });
  const meta = {
    name: name,
    baseUrl: opts.baseUrl,
    authScheme: opts.authScheme === 'api-key' ? 'api-key' : 'bearer',
    // 'anthropic' = Claude Code can be pointed at this URL directly. 'openai' is
    // recorded so `use` can warn instead of silently breaking the CLI.
    compat: opts.compat === 'openai' ? 'openai' : 'anthropic',
    models: opts.models || {},
    endpointCandidates:
      opts.endpointCandidates && opts.endpointCandidates.length ? opts.endpointCandidates : [opts.baseUrl],
    savedAt: ctx.now(),
    schemaVersion: 2,
  };
  if (opts.keyFileRef) meta.keyFileRef = opts.keyFileRef;
  writeJsonStable(metaPath(ctx, name), meta, 0o600);
  if (opts.key) ctx.store.setProfile(keyStoreName(name), opts.key);
  return meta;
}

// Duplicate a provider profile under a new name. Copies metadata (mode 0600)
// and, unless opts.noKey, copies the stored credential from src to dest.
// Never modifies src or .active.json.
function fork(ctx, src, dest, opts) {
  opts = opts || {};
  if (!profiles.isValidName(dest)) throw new Error("invalid provider name: '" + (dest == null ? '' : dest) + "'");
  if (!profiles.isValidName(src) || !exists(ctx, src)) {
    throw new Error("no such provider: '" + (src == null ? '' : src) + "' (see: keyflip provider list)");
  }
  if (exists(ctx, dest)) throw new Error("provider already exists: '" + dest + "'");
  const srcMeta = read(ctx, src);
  if (!srcMeta || typeof srcMeta !== 'object') {
    throw new Error("could not read provider: '" + src + "'");
  }
  let key = null;
  if (!opts.noKey) {
    key = registerSecret(ctx.store.getProfile(keyStoreName(src)));
  }
  const meta = Object.assign({}, srcMeta, {
    name: dest,
    savedAt: ctx.now(),
  });
  fs.mkdirSync(providersDir(ctx), { recursive: true });
  writeJsonStable(metaPath(ctx, dest), meta, 0o600);
  let keyCopied = false;
  if (!opts.noKey && key) {
    try {
      ctx.store.setProfile(keyStoreName(dest), key);
      keyCopied = true;
    } catch (e) {
      try {
        fs.rmSync(metaPath(ctx, dest), { force: true });
      } catch {
        /* ignore */
      }
      throw e;
    }
  }
  return { meta: meta, keyCopied: keyCopied };
}

function remove(ctx, name) {
  _ownergate.need(ctx, 'remove', 'provider/' + name, 'provider: ' + name);
  try {
    fs.rmSync(metaPath(ctx, name), { force: true });
  } catch (e) {
    /* ignore */
  }
  try {
    ctx.store.delProfile(keyStoreName(name));
  } catch (e) {
    /* ignore */
  }
  const a = readActive(ctx);
  if (a && a.name === name) {
    try {
      fs.rmSync(activePath(ctx), { force: true });
    } catch (e) {
      /* ignore */
    }
  }
}

// The key of a provider profile, for ONE call: { key, source:'file'|'store'|null }. A file ref wins
// over a stored key and is read now, every time (never cached); a file that fails its checks throws
// keyfile.KeyFileError (path and reason only) instead of falling back to the stored key.
function profileKey(ctx, nameOrMeta) {
  const meta = nameOrMeta && typeof nameOrMeta === 'object' ? nameOrMeta : read(ctx, nameOrMeta);
  const name = meta && meta.name ? meta.name : nameOrMeta;
  if (meta && meta.keyFileRef) return { key: keyfile.read(meta.keyFileRef), source: 'file' };
  let key = null;
  try {
    key = registerSecret(ctx.store.getProfile(keyStoreName(name)));
  } catch {
    key = null;
  }
  return { key: key || null, source: key ? 'store' : null };
}

// Build the managed env block for a provider (with its key: the file ref, else the stored key).
// opts.models === false omits all ANTHROPIC_*MODEL keys (URL + auth key only).
function envFor(ctx, meta, opts) {
  opts = opts || {};
  const includeModels = opts.models !== false;
  const env = {};
  env[BASE_URL_KEY] = meta.baseUrl;
  const key = profileKey(ctx, meta).key; // a refused key file throws, it never falls back
  if (key) env[meta.authScheme === 'api-key' ? 'ANTHROPIC_API_KEY' : 'ANTHROPIC_AUTH_TOKEN'] = key;
  if (includeModels) {
    Object.keys(MODEL_KEYS).forEach(function (m) {
      if (meta.models && meta.models[m]) env[MODEL_KEYS[m]] = meta.models[m];
    });
  }
  return env;
}

const ALL_MANAGED = [BASE_URL_KEY].concat(AUTH_KEYS).concat(
  Object.keys(MODEL_KEYS).map(function (m) {
    return MODEL_KEYS[m];
  }),
);

// Switch Claude Code to provider <name>: inject the managed env keys into
// settings.json (preserving every other key), record what we injected.
// opts.models === false injects only ANTHROPIC_BASE_URL + the auth key and
// strips every managed model key.
function use(ctx, name, opts) {
  opts = opts || {};
  const meta = read(ctx, name);
  if (!meta) throw new Error("no such provider: '" + name + "' (see: keyflip provider list)");
  if (meta.keyFileRef)
    throw new Error(
      "provider '" +
        name +
        "' reads its key from a file (--key-file-ref); `keyflip use` would write a copy of that key into " +
        "Claude Code's settings.json, so it is refused. Use the profile through the keyflip agent or a " +
        'fallback job, or save a separate profile with --key-file.',
    );
  const file = ctx.claudeSettingsPath;
  return txn.withRollback([file, activePath(ctx)], function () {
    const cfg = settings.read(file); // throws (rolled back) if settings.json is corrupt
    const prevEnv = cfg.env && typeof cfg.env === 'object' ? cfg.env : {};
    // Start from the user's env minus ALL previously-managed keys (clean slate
    // for the managed set), then layer this provider's managed env on top.
    const userEnv = {};
    Object.keys(prevEnv).forEach(function (k) {
      if (ALL_MANAGED.indexOf(k) === -1) userEnv[k] = prevEnv[k];
    });
    const managed = envFor(ctx, meta, { models: opts.models });
    cfg.env = Object.assign(userEnv, managed);
    writeJsonStable(file, cfg, 0o600);
    writeJsonStable(activePath(ctx), { name: name, envKeys: Object.keys(managed), at: ctx.now() }, 0o600);
    return { name: name, baseUrl: meta.baseUrl, injected: Object.keys(managed) };
  });
}

// Back to the built-in Anthropic OAuth login: remove exactly the env keys we
// injected (so the OAuth credential applies again). No restart needed.
function useOfficial(ctx) {
  const active = readActive(ctx);
  const file = ctx.claudeSettingsPath;
  return txn.withRollback([file, activePath(ctx)], function () {
    const cfg = settings.read(file);
    if (cfg.env && typeof cfg.env === 'object') {
      // Remove our recorded keys; fall back to the full managed set if no record.
      const toRemove = active && active.envKeys ? active.envKeys : ALL_MANAGED;
      toRemove.forEach(function (k) {
        delete cfg.env[k];
      });
      if (!Object.keys(cfg.env).length) delete cfg.env;
      writeJsonStable(file, cfg, 0o600);
    }
    try {
      fs.rmSync(activePath(ctx), { force: true });
    } catch (e) {
      /* ignore */
    }
    return { name: 'official' };
  });
}

// #14 speedtest: time an HTTPS request to each candidate; set the fastest as the
// active baseUrl. Buckets: <500 good / <1000 fair / else slow. Injectable clock+fetch.
async function speedtest(ctx, name, opts) {
  opts = opts || {};
  const meta = read(ctx, name);
  if (!meta) throw new Error("no such provider: '" + name + "'");
  const candidates =
    meta.endpointCandidates && meta.endpointCandidates.length ? meta.endpointCandidates : [meta.baseUrl];
  const doFetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
  const clock =
    opts.clock ||
    function () {
      return Date.now();
    };
  const results = [];
  for (let i = 0; i < candidates.length; i++) {
    const url = candidates[i];
    let ms = null,
      ok = false;
    if (doFetch) {
      const t0 = clock();
      try {
        // ANY HTTP response = reachable (even 401/404); only network errors fail.
        await doFetch(url, {
          method: 'GET',
          signal:
            typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(opts.timeoutMs || 8000)
              : undefined,
        });
        ms = clock() - t0;
        ok = true;
      } catch (e) {
        ms = null;
        ok = false;
      }
    }
    results.push({
      url: url,
      ms: ms,
      ok: ok,
      bucket: ms == null ? 'unreachable' : ms < 500 ? 'good' : ms < 1000 ? 'fair' : 'slow',
    });
  }
  const reachable = results
    .filter(function (r) {
      return r.ok;
    })
    .sort(function (a, b) {
      return a.ms - b.ms;
    });
  const fastest = reachable.length ? reachable[0].url : null;
  let chosen = null,
    persisted = false;
  // opts.noPersist = rank only, never mutate meta.baseUrl (the read-only MCP diagnostic uses this).
  // The measured time stays on the provider: `keyflip route explain --strategy composite|latency` ranks by it.
  if (reachable.length && !opts.noPersist) meta.latencyMs = Math.max(0, reachable[0].ms);
  if (reachable.length && fastest !== meta.baseUrl && !opts.noPersist) {
    meta.baseUrl = fastest;
    writeJsonStable(metaPath(ctx, name), meta, 0o600);
    chosen = fastest;
    persisted = true;
    // if this provider is active, re-apply so the new base_url takes effect
    const active = readActive(ctx);
    if (active && active.name === name) use(ctx, name);
  } else if (reachable.length) {
    chosen = fastest;
    if (!opts.noPersist) writeJsonStable(metaPath(ctx, name), meta, 0o600);
  }
  return { results: results, chosen: chosen, fastest: fastest, persisted: persisted };
}

export {
  providersDir,
  metaPath,
  activePath,
  // chains.js must derive the SAME credential-store name this module writes — a second copy of
  // that rule would silently report a provider key as missing whenever the naming changes.
  keyStoreName,
  list,
  read,
  exists,
  readActive,
  add,
  fork,
  remove,
  use,
  useOfficial,
  envFor,
  profileKey,
  speedtest,
  MODEL_KEYS,
  ALL_MANAGED,
};
