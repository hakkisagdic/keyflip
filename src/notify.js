// NOTIFICATIONS / WEBHOOKS on key events (quota breach, account switch, fleet
// reply, job lost) so keyflip isn't purely pull-based. State lives in <configDir>/notify.json
// = { webhook: url|null, events: [...], desktop: bool, command: [absPath, ...]|null }. Delivery is
// best-effort and out-of-band: a POST to the webhook, the signed macOS Keyflip.app desktop banner,
// and/or a local command hook (argv array without shell, event JSON on stdin).
// Both `fetch` and the subprocess runner are injectable so tests need no network/OS.
// SECURITY: a payload is a NON-SECRET summary only. Before anything leaves the
// machine we defensively strip any key that looks like a token/key/credential/
// password (recursively, at every level), and the webhook / --open URLs are restricted to
// http(s). Nothing here ever reads ctx.store or logs a secret.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { atomicWrite, readJsonForWrite } from './fsutil.js';
import * as _exec from './exec.js';
import { active as spawnguardActive, refuseFetch, refuseCommand, GUARDED } from './spawnguard.js';
import { redact } from './redact.js';

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
} catch {
  /* ignore */
}

// The events keyflip knows how to emit; a user may enable arbitrary extra names.
const KNOWN_EVENTS = ['quota', 'switch', 'fleet-reply', 'token-refresh', 'exception', 'runner', 'job-lost'];
// A sane event token: alnum start, then [a-z0-9._-], bounded. Keeps the list tidy
// and render-safe (an event name can reach the notification app or a JSON body).
const EVENT_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
// Any object key whose name CONTAINS one of these (case-insensitive) is dropped
// from a payload before it is sent — defence in depth against a caller that
// accidentally threads a secret through the "summary".
const SECRET_KEY_RE = /(token|key|credential|password|passphrase|secret|bearer|cookie|auth)/i;
// eslint-disable-next-line no-control-regex
const CTRL = /[\x00-\x1f\x7f]/g; // strip control chars (newlines/ANSI ESC) from text we render
// eslint-disable-next-line no-control-regex
const CTRL_TEST = /[\x00-\x1f\x7f]/;
// eslint-disable-next-line no-control-regex
const OPEN_FORBIDDEN_CHARS = /[\x00-\x20\x7f\\]/;

const TITLE_MAX = 200;
const BODY_MAX = 600;
const OPEN_URL_MAX = 2048;
const GROUP_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/;
const GROUP_HELP = 'invalid --group value: use letters, digits and . _ : / - (128 at most), a letter or a digit first';
const DESKTOP_TIMEOUT_MS = 5000;
const DESKTOP_FIRST_RUN_TIMEOUT_MS = 120000;
const BUILD_APP_SCRIPT = fileURLToPath(new URL('../scripts/build-keyflip-app.sh', import.meta.url));

function notifyPath(ctx) {
  return path.join(ctx.configDir, 'notify.json');
}

function notifyLogPath(ctx) {
  return path.join(ctx.configDir, 'notify.log');
}

function notifyAppStatePath(ctx) {
  return path.join(ctx.configDir, 'notify-app-state.json');
}

// Dedupe + validate a user-supplied events array. The dedupe map is null-proto so
// an event literally named '__proto__' can never pollute a prototype (mirrors fleet).
function sanitizeEvents(list) {
  if (!Array.isArray(list)) return KNOWN_EVENTS.slice();
  const seen = Object.create(null);
  const out = [];
  list.forEach(function (e) {
    const s = String(e == null ? '' : e).trim();
    if (!EVENT_RE.test(s) || seen[s]) return;
    seen[s] = true;
    out.push(s);
  });
  return out;
}

// Only http(s) webhooks — never file:/data:/etc. Returns the normalized URL or null.
function sanitizeWebhook(url) {
  if (typeof url !== 'string' || !url) return null;
  let u;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  return u.protocol === 'http:' || u.protocol === 'https:' ? u.href : null;
}

// Closed-set validation for `keyflip notify send --open <url>`:
// Only http:// or https:// URLs (including http://127.0.0.1:* and http://localhost:*),
// without credentials, whitespace, control characters, backslashes, or malformed dot hosts.
function validateOpenUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    return { ok: false, reason: 'invalid --open URL: must be a non-empty http(s) URL' };
  }
  if (raw.length > OPEN_URL_MAX) {
    return { ok: false, reason: 'invalid --open URL: exceeds maximum length' };
  }
  if (OPEN_FORBIDDEN_CHARS.test(raw)) {
    return { ok: false, reason: 'invalid --open URL: contains forbidden whitespace, control characters, or backslash' };
  }
  if (!/^https?:\/\//i.test(raw)) {
    return { ok: false, reason: 'invalid --open URL: only http:// and https:// URLs are allowed' };
  }
  let u;
  try {
    u = new URL(raw);
  } catch {
    return { ok: false, reason: 'invalid --open URL: malformed URL' };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, reason: 'invalid --open URL: only http:// and https:// schemes are allowed' };
  }
  if (u.username !== '' || u.password !== '') {
    return { ok: false, reason: 'invalid --open URL: embedded credentials are not allowed' };
  }
  const host = u.hostname;
  if (!host || host === '.' || host === '..' || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    return { ok: false, reason: 'invalid --open URL: invalid hostname' };
  }
  if (u.port !== '') {
    const portNum = Number(u.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      return { ok: false, reason: 'invalid --open URL: invalid port' };
    }
  }
  return { ok: true, url: u.href };
}

function validateGroup(raw) {
  if (typeof raw !== 'string' || !GROUP_RE.test(raw)) return null;
  return raw;
}

function cutText(raw, max) {
  const limit = max || BODY_MAX;
  const cleaned = redact(String(raw == null ? '' : raw)).replace(CTRL, ' ');
  const bounded = cleaned.slice(0, limit * 2);
  const chars = Array.from(bounded);
  return chars.length <= limit ? bounded : chars.slice(0, limit).join('');
}

// Local hook command: 1-8 strings, first item an absolute path, no control characters anywhere.
function sanitizeCommand(cmd) {
  if (!Array.isArray(cmd) || cmd.length < 1 || cmd.length > 8) return null;
  const out = [];
  for (let i = 0; i < cmd.length; i++) {
    const el = cmd[i];
    if (typeof el !== 'string' || CTRL_TEST.test(el)) return null;
    if (i === 0 && !path.isAbsolute(el)) return null;
    out.push(el);
  }
  return out;
}

// Coerce any raw disk object into the canonical config shape (never throws).
function normalize(raw) {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return {
    webhook: sanitizeWebhook(r.webhook),
    events: sanitizeEvents(r.events),
    desktop: r.desktop === true,
    command: sanitizeCommand(r.command),
  };
}

// Read-only, never throws — safe on the hot path (send).
function getConfig(ctx) {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(notifyPath(ctx), 'utf8'));
  } catch {
    raw = null;
  }
  return normalize(raw);
}

// Merge a patch into the on-disk config and persist (0600). Recognized keys:
//   webhook (string | null to clear), events (array), desktop (bool), command (array | null to clear).
// Uses readJsonForWrite so a CORRUPT file THROWS instead of being silently
// clobbered (a merge must never destroy real config it failed to parse).
function setConfig(ctx, patch) {
  patch = patch || {};
  const cur = normalize(readJsonForWrite(notifyPath(ctx)));
  if ('webhook' in patch) cur.webhook = patch.webhook == null ? null : sanitizeWebhook(patch.webhook);
  if ('events' in patch) cur.events = sanitizeEvents(patch.events);
  if ('desktop' in patch) cur.desktop = patch.desktop === true;
  if ('command' in patch) cur.command = patch.command == null ? null : sanitizeCommand(patch.command);
  atomicWrite(notifyPath(ctx), JSON.stringify(cur, null, 2), 0o600);
  return cur;
}

function isEnabled(cfg, event) {
  return cfg.events.indexOf(event) !== -1;
}

// Deep-clone `value` into a plain, JSON-safe object with every secret-looking key
// removed at EVERY level. Scalars pass through; functions/undefined are dropped.
// Depth- and width-bounded so a hostile/huge payload can't blow the stack or the
// request body. __proto__/prototype/constructor keys are never carried.
function stripSecrets(value, depth) {
  depth = depth || 0;
  if (value === null) return null;
  const t = typeof value;
  if (t === 'string') return redact(value);
  if (t === 'number' || t === 'boolean') return value;
  if (t !== 'object') return undefined; // function / undefined / symbol
  if (depth >= 6) return Array.isArray(value) ? [] : {};
  if (Array.isArray(value)) {
    const arr = [];
    value.slice(0, 1000).forEach(function (v) {
      arr.push(stripSecrets(v, depth + 1));
    });
    return arr;
  }
  const out = {};
  Object.keys(value).forEach(function (k) {
    if (k === '__proto__' || k === 'prototype' || k === 'constructor') return;
    if (SECRET_KEY_RE.test(k)) return; // drop token/key/credential/password/…
    const c = stripSecrets(value[k], depth + 1);
    if (c !== undefined) out[k] = c;
  });
  return out;
}

function appendNotifyLog(ctx, entry) {
  if (!ctx || !ctx.configDir) return;
  try {
    const logFile = notifyLogPath(ctx);
    fs.mkdirSync(ctx.configDir, { recursive: true });
    const ts = String(typeof ctx.now === 'function' ? ctx.now() : new Date().toISOString()).replace(CTRL, ' ');
    const status = redact(String((entry && entry.status) || 'error'))
      .replace(CTRL, ' ')
      .slice(0, 64);
    const exitCode = entry && typeof entry.exitCode === 'number' ? entry.exitCode : 1;
    const group = entry && entry.group ? redact(String(entry.group)).replace(CTRL, ' ').slice(0, 128) : '-';
    const detail = redact(String((entry && entry.detail) || ''))
      .replace(CTRL, ' ')
      .slice(0, 200);
    const line = ts + ' status=' + status + ' exit=' + exitCode + ' group=' + group + ' detail=' + detail + '\n';
    fs.appendFileSync(logFile, line, { mode: 0o600 });
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(logFile, 0o600);
      } catch {
        /* best effort */
      }
    }
  } catch {
    /* logging must never break or invert a notification outcome */
  }
}

function isInsideTempDir(targetPath) {
  try {
    const tmp = fs.realpathSync(os.tmpdir());
    const real = fs.realpathSync(targetPath);
    return real === tmp || real.startsWith(tmp + path.sep);
  } catch {
    return false;
  }
}

function refuseDesktopApp(bin, argv) {
  const target = String(bin || 'Keyflip');
  const base = path.basename(target).toLowerCase();
  const added = !GUARDED.has(base);
  if (added) GUARDED.add(base);
  try {
    const refusal = refuseCommand(target, argv);
    if (refusal) return refusal;
  } finally {
    if (added) GUARDED.delete(base);
  }
  const fallbackAdded = !GUARDED.has('keyflip');
  if (fallbackAdded) GUARDED.add('keyflip');
  try {
    const fallbackRefusal = refuseCommand('Keyflip', argv);
    if (fallbackRefusal) return fallbackRefusal;
  } finally {
    if (fallbackAdded) GUARDED.delete('keyflip');
  }
  const err = new Error('keyflip test guard: refused to run Keyflip during a test run');
  err.code = 'KEYFLIP_TEST_GUARD';
  return { code: 1, stdout: '', stderr: err.message, error: err, timedOut: false, refused: true };
}

function resolveAppPath(ctx, opts) {
  opts = opts || {};
  const env = opts.env || process.env;
  const home = (ctx && ctx.home) || os.homedir();
  const hasExplicitOpt = opts.appPath !== undefined;
  const hasExplicitEnv = env.KEYFLIP_NOTIFY_APP !== undefined;
  const raw = hasExplicitOpt
    ? opts.appPath
    : hasExplicitEnv
      ? env.KEYFLIP_NOTIFY_APP
      : path.join(home, 'Applications', 'Keyflip.app');

  if (typeof raw !== 'string' || !raw.trim() || CTRL_TEST.test(raw)) {
    return { ok: false, bin: '', reason: 'app-missing' };
  }

  let expanded = raw.trim();
  if (expanded === '~') expanded = home;
  else if (expanded.startsWith('~/')) expanded = path.join(home, expanded.slice(2));
  const resolved = path.resolve(expanded);

  let bin = resolved;
  if (resolved.endsWith('.app')) {
    bin = path.join(resolved, 'Contents', 'MacOS', 'Keyflip');
  } else if (opts.verifyOnDisk) {
    try {
      const st = fs.statSync(resolved);
      if (st.isDirectory()) bin = path.join(resolved, 'Contents', 'MacOS', 'Keyflip');
      else if (!st.isFile()) return { ok: false, bin: '', reason: 'app-missing' };
    } catch {
      return { ok: false, bin: '', reason: 'app-missing' };
    }
  }

  let mtimeMs = null;
  if (opts.verifyOnDisk) {
    try {
      const binSt = fs.statSync(bin);
      if (!binSt.isFile()) return { ok: false, bin: '', reason: 'app-missing' };
      fs.accessSync(bin, fs.constants.X_OK);
      mtimeMs = Number.isFinite(binSt.mtimeMs) ? binSt.mtimeMs : null;
    } catch {
      return { ok: false, bin: '', reason: 'app-missing' };
    }
  }

  return { ok: true, bin: bin, mtimeMs: mtimeMs };
}

// The command that builds (or brings back) the notification app, ready to paste.
function buildAppCommand() {
  const p = BUILD_APP_SCRIPT;
  return 'bash ' + (/^[A-Za-z0-9_./:@=-]+$/.test(p) ? p : "'" + p.replace(/'/g, "'\\''") + "'");
}

function missingMessage() {
  return 'Keyflip notification app is missing (build it: ' + buildAppCommand() + ')';
}

// Is the notification app there, and does this machine use it? Banners are on, or an earlier send got an answer
// from the app. null off macOS.
function appStatus(ctx, opts) {
  if (((ctx && ctx.platform) || process.platform) !== 'darwin') return null;
  const resolved = resolveAppPath(ctx, Object.assign({}, opts, { verifyOnDisk: true }));
  return {
    installed: resolved.ok,
    used: getConfig(ctx).desktop || fs.existsSync(notifyAppStatePath(ctx)),
    fix: buildAppCommand(),
  };
}

function isDesktopPermissionKnown(ctx, resolved) {
  if (!ctx || !ctx.configDir || !resolved || !resolved.bin) return false;
  try {
    const raw = JSON.parse(fs.readFileSync(notifyAppStatePath(ctx), 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
    if (raw.permissionKnown !== true) return false;
    if (raw.appPath !== resolved.bin) return false;
    if (resolved.mtimeMs !== null && raw.appMtimeMs !== resolved.mtimeMs) return false;
    return true;
  } catch {
    return false;
  }
}

function recordDesktopPermissionKnown(ctx, resolved, status) {
  if (!ctx || !ctx.configDir || !resolved || !resolved.bin) return;
  try {
    fs.mkdirSync(ctx.configDir, { recursive: true });
    const data = {
      permissionKnown: true,
      status: status === 'granted' ? 'granted' : 'denied',
      appPath: resolved.bin,
      appMtimeMs: resolved.mtimeMs !== undefined ? resolved.mtimeMs : null,
      updatedAt: String(typeof ctx.now === 'function' ? ctx.now() : new Date().toISOString()),
    };
    atomicWrite(notifyAppStatePath(ctx), JSON.stringify(data, null, 2), 0o600);
  } catch {
    /* state persistence must never break or invert a notification outcome */
  }
}

// Send a desktop notification through the signed Keyflip.app bundle (no AppleScript fallback).
// Returns { ok, code, reason?, message?, title?, body?, group?, open? }.
// Exit codes: 0 = sent, 1 = app error/timeout, 2 = invalid args/open URL, 3 = app missing, 4 = permission denied.
async function sendDesktop(ctx, params, opts) {
  params = params && typeof params === 'object' ? params : {};
  opts = opts || {};
  // A refused call goes to the log too: a script that ignores the exit code would otherwise lose every banner unseen.
  const refuse = function (reason, message) {
    appendNotifyLog(ctx, { status: reason, exitCode: 2, detail: message });
    return { ok: false, code: 2, reason: reason, message: message };
  };

  if (typeof params.title !== 'string') {
    return refuse('invalid-title', 'notification --title is required');
  }
  const title = cutText(params.title, TITLE_MAX);
  if (!title.trim()) {
    return refuse('invalid-title', 'notification --title is required');
  }

  if (typeof params.body !== 'string') {
    return refuse('invalid-body', 'notification --body is required');
  }
  const body = cutText(params.body, BODY_MAX);
  if (!body.trim()) {
    return refuse('invalid-body', 'notification --body is required');
  }

  let openUrl = null;
  if (params.open !== undefined) {
    const v = validateOpenUrl(params.open);
    if (!v.ok) {
      return refuse('invalid-open-url', v.reason);
    }
    openUrl = v.url;
  }

  let group = null;
  if (params.group !== undefined) {
    group = validateGroup(params.group);
    if (!group) {
      return refuse('invalid-group', GROUP_HELP);
    }
  }

  const platform = (ctx && ctx.platform) || process.platform;
  if (platform !== 'darwin') {
    appendNotifyLog(ctx, {
      status: 'not-macos',
      exitCode: 3,
      group: group,
      detail: 'desktop notifications require macOS',
    });
    return { ok: false, code: 3, reason: 'not-macos', message: 'desktop notifications require macOS' };
  }

  const argv = ['--title', title, '--body', body];
  if (group) argv.push('--group', group);
  if (openUrl) argv.push('--open', openUrl);

  const injectedRunner = opts.run || (ctx && ctx.run) || null;
  const env = opts.env || process.env;
  const hasExplicitSeam = opts.appPath !== undefined || env.KEYFLIP_NOTIFY_APP !== undefined;
  const guardActive = !injectedRunner && spawnguardActive();

  let r;
  let resolved = null;
  if (guardActive && !hasExplicitSeam) {
    const defaultResolved = resolveAppPath(ctx, Object.assign({}, opts, { verifyOnDisk: false }));
    const targetBin =
      (defaultResolved && defaultResolved.bin) ||
      path.join((ctx && ctx.home) || os.homedir(), 'Applications', 'Keyflip.app', 'Contents', 'MacOS', 'Keyflip');
    r = refuseDesktopApp(targetBin, argv);
  } else {
    const verifyOnDisk = !injectedRunner || !!opts.checkAppExists;
    resolved = resolveAppPath(ctx, Object.assign({}, opts, { verifyOnDisk: verifyOnDisk }));
    if (!resolved.ok) {
      appendNotifyLog(ctx, {
        status: 'app-missing',
        exitCode: 3,
        group: group,
        detail: 'Keyflip notification app not found',
      });
      return {
        ok: false,
        code: 3,
        reason: 'app-missing',
        message: missingMessage(),
      };
    }

    if (guardActive && !isInsideTempDir(resolved.bin)) {
      r = refuseDesktopApp(resolved.bin, argv);
    } else {
      const hasExplicitTimeout =
        typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
      const timeoutMs = hasExplicitTimeout
        ? opts.timeoutMs
        : isDesktopPermissionKnown(ctx, resolved)
          ? DESKTOP_TIMEOUT_MS
          : DESKTOP_FIRST_RUN_TIMEOUT_MS;

      const runner = injectedRunner || _exec.runAsync;
      try {
        r = await runner(resolved.bin, argv, undefined, {
          timeoutMs: timeoutMs,
          env: opts.env,
        });
      } catch (e) {
        const isMissing = !!(e && e.code === 'ENOENT');
        const code = isMissing ? 3 : 1;
        const reason = isMissing ? 'app-missing' : 'app-error';
        const detail = isMissing ? 'app executable missing (ENOENT)' : (e && e.message) || 'app-error';
        appendNotifyLog(ctx, { status: reason, exitCode: code, group: group, detail: detail });
        return {
          ok: false,
          code: code,
          reason: reason,
          message: isMissing ? missingMessage() : 'Keyflip notification app failed (' + redact(detail) + ')',
        };
      }
    }
  }

  if (!r || typeof r !== 'object' || (typeof r.code !== 'number' && !r.timedOut && !r.error)) {
    appendNotifyLog(ctx, {
      status: 'app-unknown-result',
      exitCode: 1,
      group: group,
      detail: 'empty or unknown app result',
    });
    return {
      ok: false,
      code: 1,
      reason: 'app-unknown-result',
      message: 'Keyflip notification app returned an unknown result',
    };
  }

  if (r.timedOut) {
    appendNotifyLog(ctx, {
      status: 'app-timeout',
      exitCode: 1,
      group: group,
      detail: 'notification app timed out',
    });
    return {
      ok: false,
      code: 1,
      reason: 'app-timeout',
      message: 'Keyflip notification app timed out',
    };
  }

  if (r.error && r.error.code === 'ENOENT') {
    appendNotifyLog(ctx, {
      status: 'app-missing',
      exitCode: 3,
      group: group,
      detail: 'app executable missing (ENOENT)',
    });
    return {
      ok: false,
      code: 3,
      reason: 'app-missing',
      message: missingMessage(),
    };
  }

  if (r.code === 4) {
    recordDesktopPermissionKnown(ctx, resolved, 'denied');
    appendNotifyLog(ctx, {
      status: 'not-allowed',
      exitCode: 4,
      group: group,
      detail: 'notification permission not granted',
    });
    return {
      ok: false,
      code: 4,
      reason: 'not-allowed',
      message: 'notification permission not granted (System Settings > Notifications > Keyflip)',
    };
  }

  if (r.code === 0 && !r.error && !r.refused) {
    recordDesktopPermissionKnown(ctx, resolved, 'granted');
    return {
      ok: true,
      code: 0,
      title: title,
      body: body,
      group: group,
      open: openUrl,
    };
  }

  const reason = r.refused
    ? 'test-refused'
    : r.error && r.error.message
      ? redact(r.error.message)
      : 'app-exit-' + r.code;
  appendNotifyLog(ctx, {
    status: 'app-failed',
    exitCode: 1,
    group: group,
    detail: (r.stderr && r.stderr.trim()) || reason,
  });
  return {
    ok: false,
    code: 1,
    reason: reason,
    message: 'Keyflip notification app failed (' + reason + ')',
  };
}

// A short human line for the desktop banner, from the ALREADY secret-stripped payload.
function summarize(event, payload) {
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (typeof payload.message === 'string' && payload.message) return payload.message;
    if (event === 'token-refresh' && payload.account) {
      if (payload.status === 'recovered' || payload.result === 'recovered') {
        return 'keyflip: ' + payload.account + ' token refresh recovered';
      }
      const detail =
        payload.result === 'dead' || payload.kind === 'dead'
          ? 'refresh token rejected'
          : payload.result === 'persist-failed'
            ? 'could not save refreshed token'
            : payload.reason || payload.error || 'transient error';
      return (
        'keyflip: ' +
        payload.account +
        ' token could not be refreshed (' +
        detail +
        ') — run: keyflip login ' +
        payload.account
      );
    }
    const parts = [];
    Object.keys(payload).forEach(function (k) {
      const v = payload[k];
      if (v == null || typeof v === 'object') return;
      parts.push(k + ': ' + v);
    });
    if (parts.length) return parts.join(', ');
  } else if (payload != null && typeof payload !== 'object') {
    return String(payload);
  }
  return event || 'notification';
}

// Fire a notification for `event` with a non-secret `payload`. Channels tried
// (each best-effort, independent):
//   - webhook: POST { event, payload, at } as JSON via opts.fetch || global fetch
//   - desktop: the signed Keyflip.app banner via sendDesktop (no AppleScript fallback) — ONLY when
//     the user's desktop setting is on; no caller can force a banner past it
// Returns { sent, event, at, channels[, reason] }. `sent` is true if ANY channel
// delivered. opts.force bypasses the enabled-list check (used by test()).
// opts.forceDesktop lets the desktop channel fire although the event is not in the enabled list; it
// never overrides cfg.desktop = off.
async function send(ctx, event, payload, opts) {
  opts = opts || {};
  event = String(event == null ? '' : event);
  const cfg = getConfig(ctx);
  const eventOn = Boolean(opts.force || isEnabled(cfg, event));
  if (!eventOn && !opts.forceDesktop) return { sent: false, event: event, reason: 'event-disabled', channels: [] };
  const at = ctx.now();
  const safe = stripSecrets(payload); // NEVER send the raw payload past this point
  const channels = [];

  // --- webhook ---
  if (eventOn && cfg.webhook) {
    const injected = opts.fetch || ctx.fetch;
    const doFetch = injected || (typeof fetch !== 'undefined' ? fetch : null);
    if (refuseFetch(!!injected, cfg.webhook)) channels.push({ channel: 'webhook', ok: false, reason: 'test-offline' });
    else if (!doFetch) channels.push({ channel: 'webhook', ok: false, reason: 'no-fetch' });
    else {
      try {
        const res = await doFetch(cfg.webhook, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'user-agent': 'keyflip/' + VERSION },
          body: JSON.stringify({ event: event, payload: safe === undefined ? null : safe, at: at }),
          signal:
            typeof AbortSignal !== 'undefined' && AbortSignal.timeout
              ? AbortSignal.timeout(opts.timeoutMs || 5000)
              : undefined,
        });
        const status = res && typeof res.status === 'number' ? res.status : null;
        const ok = !!(res && (res.ok || (status != null && status < 400)));
        channels.push({
          channel: 'webhook',
          ok: ok,
          httpStatus: status,
          reason: ok ? undefined : status != null ? 'http-' + status : 'no-response',
        });
      } catch (e) {
        channels.push({ channel: 'webhook', ok: false, reason: (e && e.message) || 'network-error' });
      }
    }
  }

  // --- desktop (macOS only, via Keyflip.app) ---
  if ((eventOn || opts.forceDesktop) && cfg.desktop) {
    const title = event ? 'Keyflip: ' + event : 'Keyflip';
    const body = summarize(event, safe);
    const group = validateGroup(event) || undefined;
    const open = safe && typeof safe.open === 'string' && validateOpenUrl(safe.open).ok ? safe.open : undefined;
    const dr = await sendDesktop(ctx, { title: title, body: body, group: group, open: open }, opts);
    channels.push({
      channel: 'desktop',
      ok: dr.ok,
      code: dr.code,
      reason: dr.ok ? undefined : dr.reason,
    });
  }

  // --- command (argv array, no shell; non-secret JSON on stdin) ---
  if (eventOn && cfg.command) {
    const runner = opts.run || ctx.run || _exec.runAsync;
    try {
      const body = JSON.stringify({ event: event, payload: safe === undefined ? null : safe, at: at });
      const r = await runner(cfg.command[0], cfg.command.slice(1), body, { timeoutMs: opts.timeoutMs || 5000 });
      const ok = !!(r && r.code === 0);
      channels.push({
        channel: 'command',
        ok: ok,
        reason: ok
          ? undefined
          : (r && (r.timedOut ? 'timeout' : (r.stderr && r.stderr.trim()) || (r.error && r.error.message))) ||
            'exit-' + (r && typeof r.code === 'number' ? r.code : 1),
      });
    } catch (e) {
      channels.push({ channel: 'command', ok: false, reason: (e && e.message) || 'command-error' });
    }
  }

  const sent = channels.some(function (c) {
    return c.ok;
  });
  const out = { sent: sent, event: event, at: at, channels: channels };
  if (!sent) out.reason = channels.length ? 'delivery-failed' : 'no-sink';
  return out;
}

// Fire a synthetic 'test' event so the user can verify webhook/desktop wiring.
// Forced (bypasses the enabled list) but still honours the configured sinks.
async function test(ctx, opts) {
  return send(ctx, 'test', { message: 'keyflip test notification' }, Object.assign({}, opts, { force: true }));
}

export {
  getConfig,
  setConfig,
  send,
  sendDesktop,
  test,
  summarize,
  isEnabled,
  stripSecrets,
  sanitizeWebhook,
  sanitizeCommand,
  sanitizeEvents,
  validateOpenUrl,
  validateGroup,
  cutText,
  resolveAppPath,
  appStatus,
  buildAppCommand,
  KNOWN_EVENTS,
  TITLE_MAX,
  BODY_MAX,
  DESKTOP_TIMEOUT_MS,
  DESKTOP_FIRST_RUN_TIMEOUT_MS,
  notifyPath,
  notifyLogPath,
  notifyAppStatePath,
};
