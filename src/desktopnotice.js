// Pre-restart warning hook for Claude Code sessions (`keyflip hook desktop-notice`)
// and safe settings.json installer (`keyflip hook install|uninstall --desktop-notice`).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import * as _config from './config.js';
import * as _forceafter from './forceafter.js';
import { atomicWrite } from './fsutil.js';
import * as _journal from './kfagent/journal.js';
import * as _selfbin from './selfbin.js';
import * as backuprotate from './backuprotate.js';
import { writeNewBackup } from './backupnames.js';

const HOOK_MARKER = 'keyflip-desktop-notice';
const HOOK_EVENTS = ['PostToolUse', 'UserPromptSubmit'];
const SETTINGS_BACKUP_PREFIX = 'claude-settings-';
const DEFAULT_TURN_WAIT_SECONDS = 600;

function noticeDir(ctx) {
  return path.join(ctx.configDir, 'agent', 'notice');
}

function markerKey(sessionId) {
  const raw = String(sessionId || 'default');
  const stem = raw.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 48) || 'sess';
  const digest = crypto.createHash('sha256').update(raw).digest('hex').slice(0, 12);
  return stem + '-' + digest;
}

function markerPath(ctx, sessionId) {
  return path.join(noticeDir(ctx), markerKey(sessionId) + '.json');
}

function readMarkerSafe(fp) {
  try {
    const parsed = JSON.parse(fs.readFileSync(fp, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function computeRemainingMinutes(rec, turnWaitSeconds, nowMs) {
  const limitSec =
    typeof turnWaitSeconds === 'number' && Number.isFinite(turnWaitSeconds) && turnWaitSeconds >= 0
      ? turnWaitSeconds
      : DEFAULT_TURN_WAIT_SECONDS;
  if (limitSec === 0) return 0;
  let remainingSec = limitSec;
  if (rec && typeof rec.turnWaitStartedAt === 'number' && Number.isFinite(rec.turnWaitStartedAt)) {
    const elapsedSec = Math.floor(Math.max(0, nowMs - rec.turnWaitStartedAt) / 1000);
    remainingSec = Math.max(0, limitSec - elapsedSec);
  }
  return Math.max(1, Math.ceil(remainingSec / 60));
}

// " to switch from <account> to <account> (<reason>)": profile names only, never an e-mail address.
// Only a flow autoswitch started names a reason; any other flow keeps the short message.
function describeSwitch(rec) {
  if (!rec || !rec.trigger || !rec.target) return '';
  const label = function (name) {
    return _journal.sanitizeText(name);
  };
  const from = rec.previous ? ' from ' + label(rec.previous) : '';
  return ' to switch' + from + ' to ' + label(rec.target) + ' (' + label(rec.trigger) + ')';
}

/**
 * Emit a once-per-session desktop-restart warning when a flow journal is open.
 * Returns immediately with `{ emitted: false, output: null }` when no flow is open.
 */
function emitNotice(ctx, opts) {
  opts = opts || {};
  const open = _journal.listOpen(ctx);
  if (!open.length) {
    return { emitted: false, reason: 'no-open-flow', output: null };
  }
  const rec = open[0];
  // The person chose to wait until the agents are done: there is no countdown to warn about.
  if (_forceafter.kept(ctx, rec.id)) return { emitted: false, reason: 'agents-kept', output: null };
  const payload = opts.stdinPayload && typeof opts.stdinPayload === 'object' ? opts.stdinPayload : null;
  const sessionId =
    opts.sessionId || (payload && (payload.session_id || payload.sessionId)) || process.env.CLAUDE_SESSION_ID || null;

  // No id (stdin timed out, empty or broken JSON): warn, but leave no marker. A `default` marker silenced the
  // next session while the session that really got here first could be warned again under its own id.
  const fp = sessionId ? markerPath(ctx, sessionId) : null;
  if (fp) {
    const existing = readMarkerSafe(fp);
    if (existing && existing.journalId === rec.id) {
      return { emitted: false, reason: 'already-emitted', output: null };
    }
  }

  let turnWaitSeconds = opts.turnWaitSeconds;
  // A flow autoswitch started carries the bound it was given (autoswitch.desktopTurnWaitSeconds).
  if ((turnWaitSeconds === undefined || turnWaitSeconds === null) && typeof rec.turnWaitSeconds === 'number') {
    turnWaitSeconds = rec.turnWaitSeconds;
  }
  if (turnWaitSeconds === undefined || turnWaitSeconds === null) {
    try {
      turnWaitSeconds = _config.get(ctx, 'desktop.turnWaitSeconds');
    } catch {
      turnWaitSeconds = DEFAULT_TURN_WAIT_SECONDS;
    }
  }
  if (turnWaitSeconds === undefined || turnWaitSeconds === null) {
    turnWaitSeconds = DEFAULT_TURN_WAIT_SECONDS;
  }

  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const mins = computeRemainingMinutes(rec, turnWaitSeconds, nowMs);
  const message =
    'Desktop will restart in ' + mins + ' min' + describeSwitch(rec) + '; commit and push your work branch.';
  const eventName = opts.eventName || (payload && payload.hook_event_name) || 'PostToolUse';

  if (fp) {
    atomicWrite(
      fp,
      JSON.stringify({ journalId: rec.id, sessionId: String(sessionId), at: nowMs }, null, 2) + '\n',
      0o600,
    );
  }

  return {
    emitted: true,
    journalId: rec.id,
    minutes: mins,
    message: message,
    output: {
      additionalContext: message,
      hookSpecificOutput: {
        hookEventName: eventName,
        additionalContext: message,
      },
    },
  };
}

function shellQuote(arg) {
  const s = String(arg);
  if (/^[A-Za-z0-9_./:-]+$/.test(s)) return s;
  return "'" + s.replace(/'/g, "'\"'\"'") + "'";
}

function buildHookCommand(opts) {
  opts = opts || {};
  if (typeof opts.command === 'string' && opts.command.trim()) {
    return opts.command.trim();
  }
  const resolved = _selfbin.resolveSelf(opts);
  const full = _selfbin.argvFor(resolved, ['hook', 'desktop-notice', '--marker', HOOK_MARKER]);
  return [full.exec].concat(full.args).map(shellQuote).join(' ');
}

function isOwnHookCommand(cmd) {
  return typeof cmd === 'string' && cmd.indexOf(HOOK_MARKER) !== -1;
}

function isPlainObject(val) {
  return Boolean(val && typeof val === 'object' && !Array.isArray(val));
}

function readSettingsStrict(filePath) {
  let raw;
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { exists: false, data: {}, raw: null, mode: 0o600 };
    throw e;
  }
  let mode;
  try {
    mode = fs.statSync(filePath).mode & 0o777;
  } catch {
    mode = 0o600;
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(filePath + ' exists but is not valid JSON — refusing to overwrite it (fix or remove it first)');
  }
  if (!isPlainObject(parsed)) {
    throw new Error(filePath + ' must contain a JSON object — refusing to overwrite it');
  }
  return { exists: true, data: parsed, raw: raw, mode: mode };
}

function pruneSettingsBackups(ctx, keep, opts) {
  try {
    const bdir = path.join(ctx.configDir, 'backups');
    const entries = backuprotate.collectEntries(bdir, function (n) {
      return n.indexOf(SETTINGS_BACKUP_PREFIX) === 0;
    });
    const rotateOpts = Object.assign({}, opts || {});
    if (keep !== undefined) rotateOpts.keep = keep;
    backuprotate.rotate(ctx, entries, rotateOpts);
  } catch {
    /* best effort */
  }
}

function backupSettingsFile(ctx, raw) {
  if (typeof raw !== 'string') return null;
  const bdir = path.join(ctx.configDir, 'backups');
  const ts = String(typeof ctx.now === 'function' ? ctx.now() : new Date().toISOString()).replace(/[:.]/g, '-');
  const dest = writeNewBackup(bdir, SETTINGS_BACKUP_PREFIX + ts, '.json', raw);
  pruneSettingsBackups(ctx);
  return dest;
}

function stripOwnEntries(list) {
  if (!Array.isArray(list)) return { list: [], removed: 0 };
  let removed = 0;
  const kept = [];
  list.forEach(function (entry) {
    if (!entry || typeof entry !== 'object') {
      kept.push(entry);
      return;
    }
    if (isOwnHookCommand(entry.command)) {
      removed++;
      return;
    }
    if (Array.isArray(entry.hooks)) {
      const nextHooks = entry.hooks.filter(function (h) {
        if (h && typeof h === 'object' && isOwnHookCommand(h.command)) {
          removed++;
          return false;
        }
        return true;
      });
      if (nextHooks.length === 0) return;
      if (nextHooks.length !== entry.hooks.length) {
        kept.push(Object.assign({}, entry, { hooks: nextHooks }));
      } else {
        kept.push(entry);
      }
      return;
    }
    kept.push(entry);
  });
  return { list: kept, removed: removed };
}

/**
 * Install the `desktop-notice` hook entries into `ctx.claudeSettingsPath`,
 * backing up any existing file first and refusing on corrupt JSON.
 */
function installHook(ctx, opts) {
  const file = ctx.claudeSettingsPath;
  const loaded = readSettingsStrict(file);
  const data = Object.assign({}, loaded.data);
  if (data.hooks !== undefined && !isPlainObject(data.hooks)) {
    throw new Error(file + ' has non-object hooks field — refusing to overwrite it');
  }
  const hooks = Object.assign({}, data.hooks || {});
  const cmd = buildHookCommand(opts);

  HOOK_EVENTS.forEach(function (ev) {
    const cleaned = stripOwnEntries(hooks[ev]).list;
    const entry =
      ev === 'PostToolUse'
        ? { matcher: '*', hooks: [{ type: 'command', command: cmd }] }
        : { hooks: [{ type: 'command', command: cmd }] };
    cleaned.push(entry);
    hooks[ev] = cleaned;
  });

  data.hooks = hooks;
  const backup = loaded.exists ? backupSettingsFile(ctx, loaded.raw) : null;
  atomicWrite(file, JSON.stringify(data, null, 2) + '\n', loaded.mode);
  return {
    ok: true,
    installed: true,
    path: file,
    command: cmd,
    events: HOOK_EVENTS.slice(),
    backup: backup,
  };
}

/**
 * Remove only `keyflip-desktop-notice` hook entries from `ctx.claudeSettingsPath`,
 * preserving all other user settings and hooks. Refuses on corrupt JSON.
 */
function uninstallHook(ctx) {
  const file = ctx.claudeSettingsPath;
  const loaded = readSettingsStrict(file);
  if (!loaded.exists || !isPlainObject(loaded.data.hooks)) {
    return { ok: true, removed: 0, installed: false, path: file, backup: null };
  }
  const data = Object.assign({}, loaded.data);
  const hooks = Object.assign({}, data.hooks);
  let removed = 0;

  Object.keys(hooks).forEach(function (ev) {
    const res = stripOwnEntries(hooks[ev]);
    if (res.removed > 0) {
      removed += res.removed;
      if (res.list.length === 0) {
        delete hooks[ev];
      } else {
        hooks[ev] = res.list;
      }
    }
  });

  if (removed === 0) {
    return { ok: true, removed: 0, installed: false, path: file, backup: null };
  }

  if (Object.keys(hooks).length === 0) {
    delete data.hooks;
  } else {
    data.hooks = hooks;
  }
  const backup = backupSettingsFile(ctx, loaded.raw);
  atomicWrite(file, JSON.stringify(data, null, 2) + '\n', loaded.mode);
  return { ok: true, removed: removed, installed: false, path: file, backup: backup };
}

function isHookInstalled(ctx) {
  try {
    const loaded = readSettingsStrict(ctx.claudeSettingsPath);
    if (!loaded.exists || !isPlainObject(loaded.data.hooks)) return false;
    return HOOK_EVENTS.some(function (ev) {
      const list = loaded.data.hooks[ev];
      if (!Array.isArray(list)) return false;
      return list.some(function (entry) {
        if (!entry || typeof entry !== 'object') return false;
        if (isOwnHookCommand(entry.command)) return true;
        return (
          Array.isArray(entry.hooks) &&
          entry.hooks.some(function (h) {
            return h && typeof h === 'object' && isOwnHookCommand(h.command);
          })
        );
      });
    });
  } catch {
    return false;
  }
}

/**
 * Notice seam for `desktopflow.runTick`: records "skipped: hook not installed"
 * when the Claude settings hook is absent, and "done" when installed.
 */
function createNoticeSeam() {
  return async function (ctx) {
    if (!isHookInstalled(ctx)) {
      return { status: 'skipped', skipped: true, detail: 'skipped: hook not installed' };
    }
    return { status: 'done', detail: 'desktop-notice hook installed' };
  };
}

export {
  HOOK_MARKER,
  HOOK_EVENTS,
  noticeDir,
  markerPath,
  computeRemainingMinutes,
  emitNotice,
  buildHookCommand,
  isOwnHookCommand,
  installHook,
  uninstallHook,
  isHookInstalled,
  createNoticeSeam,
};
