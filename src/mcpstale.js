// Stale-code detection for the long-lived `keyflip mcp` stdio server (FAB-3829).
//
// Node loads modules once at process start, so later fixes on disk do not reach an already-running
// MCP server. At startup this module fingerprints every file under the package's `src/` and `bin/`
// directories using stat metadata only (no file reads), and on `tools/call` (at most once per
// interval) checks whether the on-disk fingerprint has drifted. Once stale, the server stays stale
// for the rest of its process lifetime, prepends a one-line notice to every tool result, and refuses
// conversation-text tools unless `mcp.staleCode` is `warn`.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHECK_INTERVAL_MS = 30000;
const CODE_DIRS = ['src', 'bin'];

// Every MCP tool that returns or writes conversation, chunk, message, or keepsake text.
const CONV_TEXT_TOOLS = new Set([
  'keyflip_conv_search',
  'keyflip_conv_show',
  'keyflip_conv_context',
  'keyflip_conv_export',
  'keyflip_conv_writes',
  'keyflip_sessions',
  'keyflip_sessions_export',
  'keyflip_foreign_export',
  'keyflip_chat',
  'keyflip_threads',
  'keyflip_thread_mirror',
  'keyflip_recall',
  'keyflip_memory',
]);

function isConvTextTool(name) {
  return CONV_TEXT_TOOLS.has(name);
}

/**
 * Compute a SHA-256 fingerprint over all regular files under `src/` and `bin/` of `rootDir`
 * using only directory listing and `statSync` (no file contents are read).
 */
function fingerprintTree(rootDir, opts) {
  const root = rootDir || DEFAULT_PACKAGE_ROOT;
  const fsApi = (opts && opts.fs) || fs;
  const hash = crypto.createHash('sha256');

  function walk(absDir, relPrefix) {
    let entries;
    try {
      entries = fsApi.readdirSync(absDir, { withFileTypes: true });
    } catch (e) {
      if (e && (e.code === 'ENOENT' || e.code === 'ENOTDIR')) return;
      throw e;
    }
    entries.sort(function (a, b) {
      return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
    });
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const fullPath = path.join(absDir, entry.name);
      const relPosix = relPrefix ? relPrefix + '/' + entry.name : entry.name;
      if (entry.isDirectory()) {
        walk(fullPath, relPosix);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        let st;
        try {
          st = fsApi.statSync(fullPath);
        } catch (e) {
          if (e && e.code === 'ENOENT') continue;
          throw e;
        }
        if (st && st.isFile()) {
          hash.update(relPosix + '\0' + st.size + '\0' + st.mtimeMs + '\n');
        }
      }
    }
  }

  for (let i = 0; i < CODE_DIRS.length; i++) {
    const sub = CODE_DIRS[i];
    walk(path.join(root, sub), sub);
  }
  return hash.digest('hex');
}

function staleNotice(startedAt) {
  return (
    'keyflip MCP server runs older code than the installed keyflip (code changed after this server started at ' +
    startedAt +
    '). Ask the user to reconnect the keyflip MCP server; until then use the keyflip CLI.'
  );
}

/**
 * Create a per-server stale-code tracker with injectable root, clock, interval, and fs.
 */
function createTracker(opts) {
  opts = opts || {};
  const rootDir = opts.rootDir || DEFAULT_PACKAGE_ROOT;
  const nowMs = typeof opts.nowMs === 'function' ? opts.nowMs : function () {
    return Date.now();
  };
  const intervalMs =
    typeof opts.intervalMs === 'number' && opts.intervalMs >= 0 ? opts.intervalMs : DEFAULT_CHECK_INTERVAL_MS;
  const fsApi = opts.fs || fs;
  const startedAtMs = typeof opts.startedAtMs === 'number' ? opts.startedAtMs : nowMs();
  const startedAt = new Date(startedAtMs).toISOString();

  let lastCheckedAtMs = startedAtMs;
  let startFingerprint = opts.disabled ? null : fingerprintTree(rootDir, { fs: fsApi });
  let stale = false;
  let staleSince = null;

  function check(mode) {
    if (mode === 'off') {
      return { stale: false, startedAt: startedAt, staleSince: null, checked: false };
    }
    if (stale) {
      return { stale: true, startedAt: startedAt, staleSince: staleSince, checked: false };
    }
    const now = nowMs();
    if (startFingerprint === null) {
      startFingerprint = fingerprintTree(rootDir, { fs: fsApi });
      lastCheckedAtMs = now;
      return { stale: false, startedAt: startedAt, staleSince: null, checked: true };
    }
    if (now - lastCheckedAtMs < intervalMs) {
      return { stale: false, startedAt: startedAt, staleSince: null, checked: false };
    }
    lastCheckedAtMs = now;
    const current = fingerprintTree(rootDir, { fs: fsApi });
    if (current !== startFingerprint) {
      stale = true;
      staleSince = new Date(now).toISOString();
    }
    return { stale: stale, startedAt: startedAt, staleSince: staleSince, checked: true };
  }

  function status(mode) {
    if (mode === 'off') {
      return { startedAt: startedAt, stale: false, staleSince: null };
    }
    return { startedAt: startedAt, stale: stale, staleSince: staleSince };
  }

  return {
    startedAt: startedAt,
    check: check,
    status: status,
  };
}

export {
  DEFAULT_PACKAGE_ROOT,
  DEFAULT_CHECK_INTERVAL_MS,
  CONV_TEXT_TOOLS,
  isConvTextTool,
  fingerprintTree,
  staleNotice,
  createTracker,
};
