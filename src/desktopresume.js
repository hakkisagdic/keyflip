// Post-restart Claude Desktop session snapshot, closed-app consolidation,
// and guarded UI session resumption (`resume` seam of `desktopflow.runTick`).
import fs from 'fs';
import path from 'path';
import * as _appsessions from './appsessions.js';
import * as _guard from './kfagent/guard.js';
import * as _journal from './kfagent/journal.js';

const RESUME_TEXT_KEY = 'resume_prompt';
const ALLOWED_KEYS = ['sessionId', 'cliSessionId', 'title', 'cwd'];
const DEFAULT_POLL_TIMEOUT_MS = 120000;
const DEFAULT_POLL_INTERVAL_MS = 2000;

function pickAllowedSanitized(raw, home) {
  const san = _journal.sanitizeSession(raw, home);
  if (!san) return null;
  const out = {};
  ALLOWED_KEYS.forEach(function (k) {
    if (typeof san[k] === 'string' && san[k].trim()) {
      out[k] = san[k].trim();
    }
  });
  if (!out.sessionId && !out.cliSessionId && !out.title) return null;
  return out;
}

function listDirSafe(dir) {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

function parseActivityMs(raw) {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  if (typeof raw === 'string' && raw.trim()) {
    if (/^\d+$/.test(raw.trim())) return parseInt(raw.trim(), 10);
    const ms = Date.parse(raw);
    if (Number.isFinite(ms)) return ms;
  }
  return 0;
}

function readStoreEntries(ctx, opts) {
  if (typeof opts.readStore === 'function') {
    const custom = opts.readStore(ctx);
    return Array.isArray(custom) ? custom : [];
  }
  if (!ctx || !ctx.appDataDir) return [];
  const storeNames =
    opts.includeCowork === false ? ['claude-code-sessions'] : ['claude-code-sessions', 'local-agent-mode-sessions'];
  const entries = [];
  storeNames.forEach(function (storeName) {
    const storeRoot = path.join(ctx.appDataDir, storeName);
    listDirSafe(storeRoot)
      .filter(_appsessions.isAccountDirName)
      .forEach(function (acct) {
        const acctDir = path.join(storeRoot, acct);
        listDirSafe(acctDir)
          .filter(_appsessions.isAccountDirName)
          .forEach(function (org) {
            const orgDir = path.join(acctDir, org);
            listDirSafe(orgDir).forEach(function (file) {
              if (!file.startsWith('local_') || !file.endsWith('.json')) return;
              const stem = file.slice('local_'.length, -'.json'.length);
              if (fs.existsSync(path.join(orgDir, 'deleted_' + stem))) return;
              try {
                const parsed = JSON.parse(fs.readFileSync(path.join(orgDir, file), 'utf8'));
                if (!parsed || typeof parsed !== 'object' || parsed.isArchived === true) return;
                entries.push(parsed);
              } catch {
                /* ignore corrupt index entry */
              }
            });
          });
      });
  });
  return entries;
}

/**
 * Snapshot Desktop session pointers before quit: returns only sanitized
 * `{ sessionId, cliSessionId, title, cwd }` objects (no transcript content).
 */
function snapshotSessions(ctx, opts) {
  opts = opts || {};
  const home = ctx && ctx.home;
  const rawList = readStoreEntries(ctx, opts).slice();
  if (Array.isArray(opts.liveSessions)) {
    opts.liveSessions.forEach(function (ls) {
      if (ls && typeof ls === 'object') rawList.push(ls);
    });
  }
  rawList.sort(function (a, b) {
    return parseActivityMs(b.lastActivityAt || b.createdAt) - parseActivityMs(a.lastActivityAt || a.createdAt);
  });

  const seen = new Set();
  const out = [];
  rawList.forEach(function (raw) {
    const clean = pickAllowedSanitized(raw, home);
    if (!clean) return;
    const dedupeKey = clean.cliSessionId || clean.sessionId || clean.title;
    if (!dedupeKey || seen.has(dedupeKey)) return;
    seen.add(dedupeKey);
    out.push(clean);
  });
  return out;
}

/**
 * Consolidate Desktop session indexes for the target account only while closed.
 */
async function consolidateForTarget(ctx, opts) {
  opts = opts || {};
  const isRunning =
    typeof opts.isRunning === 'function'
      ? opts.isRunning
      : function () {
          return false;
        };
  if (isRunning()) {
    return { ok: false, merged: 0, reason: 'desktop-running' };
  }
  const fn =
    typeof opts.consolidate === 'function'
      ? opts.consolidate
      : function (c, o) {
          return _appsessions.consolidate(c, o);
        };
  return fn(ctx, { target: opts.target });
}

function findSidebarNode(tree, title) {
  if (!tree || !Array.isArray(tree.nodes) || !title) return null;
  const needle = String(title).trim().toLowerCase();
  if (!needle) return null;
  const candidates = tree.nodes.filter(function (n) {
    if (!n || !n.ref || n.secure || _guard.isSecureRole(n)) return false;
    return typeof n.name === 'string' && n.name.trim().length > 0;
  });
  const exact = candidates.find(function (n) {
    return n.name.trim().toLowerCase() === needle;
  });
  if (exact) return exact;
  return (
    candidates.find(function (n) {
      const role = typeof n.role === 'string' ? n.role.toLowerCase() : '';
      if (role === 'axtextarea' || role === 'axtextfield') return false;
      return n.name.trim().toLowerCase().indexOf(needle) !== -1;
    }) || null
  );
}

function findPromptInputNode(tree) {
  if (!tree || !Array.isArray(tree.nodes)) return null;
  const inputs = tree.nodes.filter(function (n) {
    if (!n || !n.ref || n.secure || _guard.isSecureRole(n)) return false;
    const role = typeof n.role === 'string' ? n.role.trim().toLowerCase() : '';
    return role === 'axtextarea' || role === 'axtextfield' || role === 'axcombobox';
  });
  if (!inputs.length) return null;
  return (
    inputs.find(function (n) {
      return (
        String(n.role || '')
          .trim()
          .toLowerCase() === 'axtextarea'
      );
    }) || inputs[0]
  );
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM');
  }
}

function defaultReadSessionStatus(ctx, session) {
  if (!ctx || !ctx.home || !session) return 'unknown';
  const dir = path.join(ctx.home, '.claude', 'sessions');
  const files = listDirSafe(dir);
  for (let i = 0; i < files.length; i++) {
    if (!/^[0-9]+\.json$/.test(files[i])) continue;
    let rec;
    try {
      rec = JSON.parse(fs.readFileSync(path.join(dir, files[i]), 'utf8'));
    } catch {
      continue;
    }
    if (!rec || rec.entrypoint !== 'claude-desktop' || !rec.pid || !pidAlive(rec.pid)) continue;
    const matches =
      (session.sessionId && rec.sessionId === session.sessionId) ||
      (session.cliSessionId && rec.cliSessionId === session.cliSessionId);
    if (!matches) continue;
    return typeof rec.status === 'string' && rec.status.trim() ? rec.status.trim() : 'unknown';
  }
  return 'unknown';
}

function defaultSleep(ms) {
  return new Promise(function (resolve) {
    setTimeout(resolve, ms);
  });
}

function formatFailedResumeNotice(failed, target, home) {
  const titles = failed.map(function (f) {
    return f.title || f.sessionId || 'untitled';
  });
  const cmds = failed
    .map(function (f) {
      return f.suggestion;
    })
    .filter(Boolean);
  let msg =
    'Desktop' +
    (target ? ' switched to ' + target : '') +
    ': could not resume ' +
    failed.length +
    ' session(s): ' +
    titles.join(', ') +
    '.';
  if (cmds.length) {
    msg += ' Headless fallback: ' + cmds.join('; ');
  }
  return _journal.sanitizeText(msg, home);
}

async function pollForBusy(ctx, session, opts) {
  const readStatus = typeof opts.readSessionStatus === 'function' ? opts.readSessionStatus : defaultReadSessionStatus;
  const sleep = typeof opts.sleep === 'function' ? opts.sleep : defaultSleep;
  const timeoutMs = opts.pollTimeoutMs !== undefined ? opts.pollTimeoutMs : DEFAULT_POLL_TIMEOUT_MS;
  const intervalMs = opts.pollIntervalMs !== undefined ? opts.pollIntervalMs : DEFAULT_POLL_INTERVAL_MS;

  let elapsed = 0;
  let lastStatus = await readStatus(ctx, session);
  if (lastStatus === 'busy') return { busy: true, status: 'busy' };
  if (lastStatus === 'unknown') return { busy: false, status: 'unknown' };

  while (elapsed < timeoutMs) {
    await sleep(intervalMs);
    elapsed += intervalMs;
    lastStatus = await readStatus(ctx, session);
    if (lastStatus === 'busy') return { busy: true, status: 'busy' };
    if (lastStatus === 'unknown') return { busy: false, status: 'unknown' };
  }
  return { busy: false, status: lastStatus || 'unknown' };
}

async function tryUiResumeOne(ui, appName, session) {
  if (
    !ui ||
    !ui.available ||
    typeof ui.snapshot !== 'function' ||
    typeof ui.click !== 'function' ||
    typeof ui.typeFixed !== 'function'
  ) {
    return { ok: false, reason: 'ui-unavailable' };
  }
  if (!session || !session.title) {
    return { ok: false, reason: 'missing-title' };
  }
  const snap1 = await ui.snapshot(appName);
  if (!snap1 || !snap1.ok || !snap1.tree) {
    return { ok: false, reason: (snap1 && snap1.reason) || 'snapshot-failed' };
  }
  const row = findSidebarNode(snap1.tree, session.title);
  if (!row) {
    return { ok: false, reason: 'session-not-found-in-sidebar' };
  }
  const clicked = await ui.click(row.ref, {
    app: appName,
    label: row.name,
    role: row.role,
    tree: snap1.tree,
  });
  if (!clicked || !clicked.ok) {
    return { ok: false, reason: (clicked && clicked.reason) || 'click-failed' };
  }
  const snap2 = await ui.snapshot(appName);
  if (!snap2 || !snap2.ok || !snap2.tree) {
    return { ok: false, reason: (snap2 && snap2.reason) || 'post-click-snapshot-failed' };
  }
  const input = findPromptInputNode(snap2.tree);
  if (!input) {
    return { ok: false, reason: 'prompt-input-not-found' };
  }
  const typed = await ui.typeFixed(input.ref, RESUME_TEXT_KEY, {
    app: appName,
    role: input.role,
    targetNode: input,
    tree: snap2.tree,
  });
  if (!typed || !typed.ok) {
    return { ok: false, reason: (typed && typed.reason) || 'type-failed' };
  }
  return { ok: true };
}

/**
 * Resume saved Desktop sessions after reopening the app.
 * Uses guarded `ui.typeFixed(ref, 'resume_prompt')`, polls for `busy`,
 * falls back in order (`claude://` only when `allowDeepLink === true`, then
 * `claude --resume <cliSessionId>` suggestion), and sends ONE notification
 * naming any sessions that could not be opened.
 */
async function resumeSessions(ctx, sessions, opts) {
  opts = opts || {};
  const list = Array.isArray(sessions) ? sessions : [];
  if (!list.length) {
    return {
      ok: true,
      resumed: [],
      unverified: [],
      failed: [],
      fallbacks: [],
      notified: false,
      noticeMessage: null,
    };
  }

  const appName = opts.appName || 'Claude';
  const allowDeepLink = opts.allowDeepLink === true;
  const resumed = [];
  const unverified = [];
  const failed = [];
  const fallbacks = [];

  for (let i = 0; i < list.length; i++) {
    const s = list[i];
    const uiRes = await tryUiResumeOne(opts.ui, appName, s);
    if (uiRes.ok) {
      const poll = await pollForBusy(ctx, s, opts);
      if (poll.busy) {
        resumed.push({
          sessionId: s.sessionId || null,
          cliSessionId: s.cliSessionId || null,
          title: s.title || null,
          status: 'busy',
        });
      } else {
        unverified.push({
          sessionId: s.sessionId || null,
          cliSessionId: s.cliSessionId || null,
          title: s.title || null,
          status: poll.status,
          reason: poll.status === 'unknown' ? 'session-status-unavailable' : 'did-not-become-busy',
        });
      }
      continue;
    }

    if (allowDeepLink && typeof opts.openDeepLink === 'function' && (s.sessionId || s.cliSessionId)) {
      const linkTarget = encodeURIComponent(s.sessionId || s.cliSessionId);
      const dlRes = await opts.openDeepLink('claude://session/' + linkTarget);
      if (dlRes && dlRes.ok) {
        unverified.push({
          sessionId: s.sessionId || null,
          cliSessionId: s.cliSessionId || null,
          title: s.title || null,
          via: 'deep-link',
          status: 'unverified',
        });
        continue;
      }
    }

    const suggestion = s.cliSessionId ? 'claude --resume ' + s.cliSessionId : null;
    if (suggestion) {
      fallbacks.push({
        sessionId: s.sessionId || null,
        cliSessionId: s.cliSessionId,
        title: s.title || null,
        command: suggestion,
      });
    }
    failed.push({
      sessionId: s.sessionId || null,
      cliSessionId: s.cliSessionId || null,
      title: s.title || s.sessionId || 'untitled',
      reason: uiRes.reason,
      suggestion: suggestion,
    });
  }

  let notified = false;
  let noticeMessage = null;
  if (failed.length > 0) {
    noticeMessage = formatFailedResumeNotice(failed, opts.target, ctx && ctx.home);
    if (typeof opts.notify === 'function') {
      await opts.notify('desktop-restart', noticeMessage);
      notified = true;
    }
  }

  return {
    ok: failed.length === 0,
    resumed: resumed,
    unverified: unverified,
    failed: failed,
    fallbacks: fallbacks,
    notified: notified,
    noticeMessage: noticeMessage,
  };
}

/**
 * Resume seam factory for `desktopflow.runTick`.
 */
function createResumeSeam(opts) {
  opts = opts || {};
  return async function (ctx, sessions) {
    return resumeSessions(ctx, sessions, opts);
  };
}

export {
  RESUME_TEXT_KEY,
  ALLOWED_KEYS,
  DEFAULT_POLL_TIMEOUT_MS,
  DEFAULT_POLL_INTERVAL_MS,
  pickAllowedSanitized,
  snapshotSessions,
  consolidateForTarget,
  findSidebarNode,
  findPromptInputNode,
  defaultReadSessionStatus,
  formatFailedResumeNotice,
  resumeSessions,
  createResumeSeam,
};
