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
import { spawn as defaultSpawn } from 'child_process';
import { fileURLToPath } from 'url';

const DEFAULT_PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_CHECK_INTERVAL_MS = 30000;
const DEFAULT_DELEGATE_TIMEOUT_SEC = 120;
const DELEGATE_TIMEOUT_MSG = 'keyflip could not answer in time with the updated code; retry the call';
const DELEGATE_ERROR_MSG = 'keyflip is being updated on disk; retry the call in a moment';
const CODE_DIRS = ['src', 'bin'];

// Every MCP tool that returns or writes conversation, chunk, message, or keepsake text.
const CONV_TEXT_TOOLS = new Set([
  'keyflip_conv_search',
  'keyflip_conv_show',
  'keyflip_conv_context',
  'keyflip_conv_export',
  'keyflip_conv_writes',
  'keyflip_conv_why',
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
  const nowMs =
    typeof opts.nowMs === 'function'
      ? opts.nowMs
      : function () {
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
  let delegated = 0;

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
    rootDir: rootDir,
    startedAt: startedAt,
    check: check,
    status: status,
    recordDelegation: function () {
      delegated += 1;
      return delegated;
    },
    delegatedCount: function () {
      return delegated;
    },
  };
}

function binPathFor(tracker) {
  return path.join((tracker && tracker.rootDir) || DEFAULT_PACKAGE_ROOT, 'bin', 'keyflip.js');
}

function killChildPid(child, pid, signal, killFn) {
  try {
    if (typeof killFn === 'function') {
      if (pid) killFn(pid, signal);
    } else if (child && typeof child.kill === 'function') {
      child.kill(signal);
    } else if (typeof pid === 'number' && pid > 0) {
      process.kill(pid, signal);
    }
  } catch {
    /* ESRCH / already exited */
  }
}

function parseChildResult(stdout) {
  const trimmed = String(stdout || '').trim();
  if (!trimmed || trimmed.indexOf('\n') !== -1) return null;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.ok !== 'boolean') {
    return null;
  }
  if (parsed.ok === true) {
    return Array.isArray(parsed.content) ? parsed : null;
  }
  return typeof parsed.error === 'string' ? parsed : null;
}

/**
 * Delegate one MCP tool call to a short-lived `keyflip mcp call` child process running the current
 * code on disk. Tool name and arguments travel only via stdin JSON (never argv). `opts.remote`: the call came over HTTP.
 */
function delegateCall(toolName, args, opts) {
  opts = opts || {};
  const spawnFn = opts.spawn || defaultSpawn;
  const nowMs =
    typeof opts.nowMs === 'function'
      ? opts.nowMs
      : function () {
          return Date.now();
        };
  const timeoutMs =
    typeof opts.timeoutMs === 'number' && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_DELEGATE_TIMEOUT_SEC * 1000;
  const graceKillMs = typeof opts.graceKillMs === 'number' && opts.graceKillMs >= 0 ? opts.graceKillMs : 2000;
  const binPath = opts.binPath || binPathFor(null);
  const childEnv = Object.assign({}, opts.env || process.env, { KEYFLIP_MCP_CHILD: '1' });
  const startedMs = nowMs();

  return new Promise(function (resolve) {
    let child;
    try {
      child = spawnFn(process.execPath, [binPath, 'mcp', 'call'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: childEnv,
      });
    } catch {
      resolve({ outcome: 'error', pid: null, durationMs: Math.max(0, nowMs() - startedMs) });
      return;
    }

    const pid = child && typeof child.pid === 'number' && child.pid > 0 ? child.pid : null;
    const activeChildren = opts.activeChildren;
    const entry = activeChildren
      ? {
          pid: pid,
          kill: function (sig) {
            killChildPid(child, pid, sig || 'SIGTERM', opts.kill);
          },
        }
      : null;
    if (activeChildren && entry) activeChildren.add(entry);

    let settled = false;
    let stdout = '';
    let timer = null;
    let graceTimer = null;

    function cleanup() {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      if (graceTimer) {
        clearTimeout(graceTimer);
        graceTimer = null;
      }
      if (activeChildren && entry) activeChildren.delete(entry);
    }

    function finish(res) {
      if (settled) return;
      settled = true;
      resolve(res);
    }

    if (child.stdout) {
      child.stdout.on('data', function (chunk) {
        stdout += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', function () {
        /* drain stderr so child never blocks on pipe buffer */
      });
    }

    timer = setTimeout(function () {
      timer = null;
      if (activeChildren && entry) activeChildren.delete(entry);
      killChildPid(child, pid, 'SIGTERM', opts.kill);
      graceTimer = setTimeout(function () {
        graceTimer = null;
        killChildPid(child, pid, 'SIGKILL', opts.kill);
      }, graceKillMs);
      if (typeof graceTimer.unref === 'function') graceTimer.unref();
      finish({ outcome: 'timeout', pid: pid, durationMs: Math.max(0, nowMs() - startedMs) });
    }, timeoutMs);

    child.on('error', function () {
      cleanup();
      finish({ outcome: 'error', pid: pid, durationMs: Math.max(0, nowMs() - startedMs) });
    });

    child.on('close', function (code) {
      cleanup();
      if (settled) return;
      const durationMs = Math.max(0, nowMs() - startedMs);
      if (code !== 0) {
        finish({ outcome: 'error', pid: pid, durationMs: durationMs });
        return;
      }
      const parsed = parseChildResult(stdout);
      if (!parsed) {
        finish({ outcome: 'error', pid: pid, durationMs: durationMs });
        return;
      }
      finish({ outcome: 'ok', parsed: parsed, pid: pid, durationMs: durationMs });
    });

    if (child.stdin) {
      child.stdin.on('error', function () {
        /* ignore EPIPE if child exited early */
      });
      try {
        const remote = opts.remote ? { remote: true, toolContent: !!opts.toolContent } : {};
        child.stdin.write(JSON.stringify(Object.assign({ tool: toolName, arguments: args || {} }, remote)) + '\n');
        child.stdin.end();
      } catch {
        /* close/error handler will settle */
      }
    }
  });
}

export {
  DEFAULT_PACKAGE_ROOT,
  DEFAULT_CHECK_INTERVAL_MS,
  DEFAULT_DELEGATE_TIMEOUT_SEC,
  DELEGATE_TIMEOUT_MSG,
  DELEGATE_ERROR_MSG,
  CONV_TEXT_TOOLS,
  isConvTextTool,
  fingerprintTree,
  staleNotice,
  createTracker,
  binPathFor,
  killChildPid,
  delegateCall,
};
