// Append-only exception log for agents (<configDir>/agent/exceptions.jsonl, mode 0600).
// Records open/closed exceptions with deduplicated notifications while open and sanitized text.
import fs from 'fs';
import path from 'path';
import * as _journal from './kfagent/journal.js';
import * as _notify from './notify.js';

const EXCEPTION_TYPES = [
  'needs-relogin',
  'desktop-pending-long',
  'ui-only-quota',
  'all-exhausted',
  'lane-move',
  'cli-writeback',
  'reader-auth-error',
  'pool-expiring-unused',
  'pool-burning-fast',
  'api-promo-expiring',
  'api-purchased-dropped',
];
const DESKTOP_PENDING_THRESHOLD_MS = 2 * 60 * 60 * 1000; // 2 hours
// eslint-disable-next-line no-control-regex
const CTRL = /[\u0000-\u001f\u007f]/g;

function exceptionsPath(ctx) {
  return path.join(ctx.configDir, 'agent', 'exceptions.jsonl');
}

function resolveNowMs(ctx, opts) {
  const tryVal = function (v) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
    if (typeof v === 'string') {
      const ms = Date.parse(v);
      if (Number.isFinite(ms)) return ms;
    }
    return null;
  };
  if (opts && opts.nowMs !== undefined) {
    const ms = tryVal(opts.nowMs);
    if (ms !== null) return ms;
  }
  if (opts && opts.now !== undefined) {
    const v = typeof opts.now === 'function' ? opts.now() : opts.now;
    const ms = tryVal(v);
    if (ms !== null) return ms;
  }
  if (ctx && ctx.nowMs !== undefined) {
    const ms = tryVal(ctx.nowMs);
    if (ms !== null) return ms;
  }
  if (ctx && typeof ctx.now === 'function') {
    const ms = tryVal(ctx.now());
    if (ms !== null) return ms;
  }
  return Date.now();
}

function validateType(type) {
  if (typeof type !== 'string' || EXCEPTION_TYPES.indexOf(type) === -1) {
    throw new Error(
      'invalid exception type: ' + String(type) + ' (expected one of: ' + EXCEPTION_TYPES.join(', ') + ')',
    );
  }
  return type;
}

function sanitizeTarget(target, ctx) {
  if (target === null || target === undefined) {
    throw new Error('exception target must be a non-empty string');
  }
  const stripped = String(target).replace(CTRL, ' ').trim();
  const clean = _journal.sanitizeText(stripped, ctx && ctx.home).trim();
  if (!clean) {
    throw new Error('exception target must be a non-empty string');
  }
  return clean;
}

function sanitizeDetail(detail, ctx) {
  if (detail === null || detail === undefined) return '';
  return _journal.sanitizeText(String(detail).replace(CTRL, ' '), ctx && ctx.home).trim();
}

function cloneRow(r) {
  return {
    type: r.type,
    target: r.target,
    detail: r.detail,
    firstSeen: r.firstSeen,
    lastSeen: r.lastSeen,
    closed: r.closed,
    closedAt: r.closedAt,
    notified: r.notified,
  };
}

// Pure read-only fold over <configDir>/agent/exceptions.jsonl. Never creates dirs or files.
function readRecords(ctx) {
  const out = { rows: [], openByKey: Object.create(null) };
  if (!ctx || !ctx.configDir) return out;
  const p = exceptionsPath(ctx);
  let raw;
  try {
    raw = fs.readFileSync(p, 'utf8');
  } catch {
    return out;
  }
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let ev;
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (!ev || typeof ev !== 'object' || Array.isArray(ev)) continue;
    if (EXCEPTION_TYPES.indexOf(ev.type) === -1) continue;
    if (typeof ev.target !== 'string' || !ev.target) continue;
    const key = ev.type + '\0' + ev.target;
    const existing = out.openByKey[key];
    if (ev.closed === true) {
      if (existing) {
        existing.closed = true;
        existing.closedAt = ev.closedAt || ev.lastSeen || existing.lastSeen || null;
        existing.lastSeen = ev.lastSeen || existing.closedAt || existing.lastSeen;
        if (typeof ev.detail === 'string' && ev.detail) existing.detail = ev.detail;
        existing.notified = existing.notified || !!ev.notified;
        delete out.openByKey[key];
      } else {
        out.rows.push({
          type: ev.type,
          target: ev.target,
          detail: typeof ev.detail === 'string' ? ev.detail : '',
          firstSeen: ev.firstSeen || ev.lastSeen || ev.closedAt || null,
          lastSeen: ev.lastSeen || ev.closedAt || ev.firstSeen || null,
          closed: true,
          closedAt: ev.closedAt || ev.lastSeen || null,
          notified: !!ev.notified,
        });
      }
    } else if (existing) {
      existing.lastSeen = ev.lastSeen || existing.lastSeen;
      if (typeof ev.detail === 'string' && ev.detail) existing.detail = ev.detail;
      existing.notified = existing.notified || !!ev.notified;
    } else {
      const row = {
        type: ev.type,
        target: ev.target,
        detail: typeof ev.detail === 'string' ? ev.detail : '',
        firstSeen: ev.firstSeen || ev.lastSeen || null,
        lastSeen: ev.lastSeen || ev.firstSeen || null,
        closed: false,
        closedAt: null,
        notified: !!ev.notified,
      };
      out.rows.push(row);
      out.openByKey[key] = row;
    }
  }
  return out;
}

function appendLine(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.appendFileSync(filePath, JSON.stringify(obj) + '\n', { mode: 0o600 });
  try {
    fs.chmodSync(filePath, 0o600);
  } catch {
    /* best effort on non-POSIX */
  }
}

async function record(ctx, entry, opts) {
  opts = opts || {};
  entry = entry || {};
  const type = validateType(entry.type);
  const cleanTarget = sanitizeTarget(entry.target, ctx);
  const cleanDetail = sanitizeDetail(entry.detail, ctx);
  const nowMs = resolveNowMs(ctx, opts);
  const nowIso = new Date(nowMs).toISOString();

  const { openByKey } = readRecords(ctx);
  const key = type + '\0' + cleanTarget;
  const existing = openByKey[key];

  if (existing) {
    const updated = {
      type: type,
      target: cleanTarget,
      detail: cleanDetail || existing.detail,
      firstSeen: existing.firstSeen,
      lastSeen: nowIso,
      closed: false,
      closedAt: null,
      notified: existing.notified,
    };
    appendLine(exceptionsPath(ctx), updated);
    return cloneRow(updated);
  }

  let notified = false;
  if (opts.notify !== false) {
    const notifier = typeof opts.notify === 'function' ? opts.notify : _notify.send;
    try {
      const msg = 'keyflip exception [' + type + '] ' + cleanTarget + (cleanDetail ? ': ' + cleanDetail : '');
      const nres = await notifier(
        ctx,
        'exception',
        {
          type: type,
          target: cleanTarget,
          detail: cleanDetail,
          message: msg,
        },
        opts.notifyOpts || {},
      );
      if (nres && typeof nres === 'object' && 'sent' in nres) notified = !!nres.sent;
      else if (nres === undefined) notified = true;
      else notified = !!nres;
    } catch {
      notified = false;
    }
  }

  const row = {
    type: type,
    target: cleanTarget,
    detail: cleanDetail,
    firstSeen: nowIso,
    lastSeen: nowIso,
    closed: false,
    closedAt: null,
    notified: notified,
  };
  appendLine(exceptionsPath(ctx), row);
  return cloneRow(row);
}

function close(ctx, type, target, opts) {
  opts = opts || {};
  const validType = validateType(type);
  const cleanTarget = sanitizeTarget(target, ctx);
  const cleanDetail = sanitizeDetail(opts.detail, ctx);
  const nowMs = resolveNowMs(ctx, opts);
  const nowIso = new Date(nowMs).toISOString();

  const { openByKey } = readRecords(ctx);
  const key = validType + '\0' + cleanTarget;
  const existing = openByKey[key];
  if (!existing) return null;

  const closedRow = {
    type: validType,
    target: cleanTarget,
    detail: cleanDetail || existing.detail,
    firstSeen: existing.firstSeen,
    lastSeen: nowIso,
    closed: true,
    closedAt: nowIso,
    notified: existing.notified,
  };
  appendLine(exceptionsPath(ctx), closedRow);
  return cloneRow(closedRow);
}

function list(ctx, opts) {
  opts = opts || {};
  const { rows } = readRecords(ctx);
  const filtered = opts.open === true ? rows.filter((r) => !r.closed) : rows;
  return filtered.map(cloneRow);
}

async function sweepDesktopPending(ctx, opts) {
  opts = opts || {};
  const nowMs = resolveNowMs(ctx, opts);
  const thresholdMs =
    typeof opts.thresholdMs === 'number' && opts.thresholdMs > 0 ? opts.thresholdMs : DESKTOP_PENDING_THRESHOLD_MS;
  const listOpenFn = typeof opts.listOpen === 'function' ? opts.listOpen : _journal.listOpen;
  let openFlows;
  try {
    openFlows = listOpenFn(ctx) || [];
  } catch {
    openFlows = [];
  }

  const staleTargets = Object.create(null);
  for (let i = 0; i < openFlows.length; i++) {
    const flow = openFlows[i];
    if (!flow || typeof flow !== 'object') continue;
    const rawStart = flow.createdAt !== undefined ? flow.createdAt : flow.updatedAt;
    const startedMs =
      typeof rawStart === 'number' && Number.isFinite(rawStart) ? rawStart : Date.parse(String(rawStart || ''));
    if (!Number.isFinite(startedMs)) continue;
    const ageMs = nowMs - startedMs;
    if (ageMs > thresholdMs) {
      const target = sanitizeTarget(flow.target || flow.id || 'desktop', ctx);
      staleTargets[target] = true;
      const mins = Math.round(ageMs / 60000);
      await record(
        ctx,
        {
          type: 'desktop-pending-long',
          target: target,
          detail: 'desktop flow ' + (flow.id || 'open') + ' open for ' + mins + 'm',
        },
        opts,
      );
    }
  }

  const openExceptions = list(ctx, { open: true }).filter((r) => r.type === 'desktop-pending-long');
  for (let i = 0; i < openExceptions.length; i++) {
    const ex = openExceptions[i];
    if (!staleTargets[ex.target]) {
      close(ctx, 'desktop-pending-long', ex.target, opts);
    }
  }
}

function renderText(rows, opts) {
  opts = opts || {};
  const items = Array.isArray(rows) ? rows : [];
  if (!items.length) {
    return opts.open ? 'No open exceptions.' : 'No exceptions recorded.';
  }
  return items
    .map(function (r) {
      const state = r.closed ? 'closed ' + (r.closedAt || '') : 'open';
      const detail = r.detail ? ' — ' + r.detail : '';
      return (
        '[' +
        state +
        '] ' +
        r.type +
        '  ' +
        r.target +
        '  first=' +
        (r.firstSeen || '?') +
        '  last=' +
        (r.lastSeen || '?') +
        detail
      );
    })
    .join('\n');
}

async function runCli(ctx, rest, io) {
  rest = Array.isArray(rest) ? rest : [];
  const openOnly = rest.indexOf('--open') !== -1;
  const items = list(ctx, { open: openOnly });
  if (io && io.JSON_MODE) {
    io.jsonOut({ exceptions: items });
    return;
  }
  const out = renderText(items, { open: openOnly });
  if (io && typeof io.print === 'function') io.print(out);
  else process.stdout.write(out + '\n');
}

export {
  EXCEPTION_TYPES,
  DESKTOP_PENDING_THRESHOLD_MS,
  exceptionsPath,
  record,
  close,
  list,
  sweepDesktopPending,
  renderText,
  runCli,
};
