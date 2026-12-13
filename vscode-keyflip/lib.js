'use strict';
// Pure, VS Code-INDEPENDENT core for the keyflip extension: output parsing + view-model
// shaping. Kept import-free (no `require('vscode')`) so it is unit-tested in keyflip's own
// `node --test` harness. The thin glue in extension.js wires these into the VS Code API and
// is intentionally not unit-tested.

// `keyflip --json` prints ONE JSON object to stdout (human text goes to stderr). Parse
// defensively: the whole trimmed body first, then fall back to the last JSON-parseable line.
function parseJson(stdout) {
  const s = String(stdout == null ? '' : stdout).trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch (e) { /* fall through to line scan */ }
  const lines = s.split('\n').map(function (l) { return l.trim(); }).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try { return JSON.parse(lines[i]); } catch (e) { /* keep scanning upward */ }
  }
  return null;
}

// Short quota label from a list-account's usage window (utilization %), or '' when the
// account is expired/throttled/unknown or usage is unavailable. Mirrors `usage.fmt`.
function quotaLabel(usage, status) {
  if (status && status !== 'ok') return '';
  if (!usage) return '';
  if (usage.fiveHour && typeof usage.fiveHour.pct === 'number') return '5h ' + Math.round(usage.fiveHour.pct) + '%';
  if (usage.sevenDay && typeof usage.sevenDay.pct === 'number') return '7d ' + Math.round(usage.sevenDay.pct) + '%';
  return '';
}

// Status-bar view-model from `keyflip status --json` (network-free — CLI email + app + provider).
function statusView(status) {
  const cliEmail = (status && status.cli && status.cli.email) || null;
  const short = cliEmail ? cliEmail.split('@')[0] : 'not logged in';
  const lines = ['Claude account (keyflip)', 'CLI: ' + (cliEmail || '—')];
  if (status && status.app) lines.push('Desktop app: ' + (status.app.email || status.app.name || 'unknown'));
  if (status && status.provider) lines.push('Provider: ' + status.provider + ' (overrides the account for API calls)');
  lines.push('', 'Click to switch');
  return { text: '$(account) ' + short, tooltip: lines.join('\n') };
}

// QuickPick items from `keyflip list --json` (carries per-account capture + quota).
function accountItems(list) {
  const accounts = (list && list.accounts) || [];
  return accounts.map(function (a) {
    const q = quotaLabel(a.usage, a.usageStatus);
    return {
      label: (a.activeCli ? '$(check) ' : '') + (a.email || a.name),
      description: '[cli ' + (a.cliCaptured ? '✓' : '—') + ' | app ' + (a.appCaptured ? '✓' : '—') + ']'
        + (q ? '  ' + q : '') + (a.activeCli ? '  (active)' : ''),
      name: a.name,
      active: !!a.activeCli,
    };
  });
}

// Tree-view rows from `keyflip list --json` — one per account, active flagged, quota in the label.
function accountTreeItems(list) {
  const accounts = (list && list.accounts) || [];
  return accounts.map(function (a) {
    const q = quotaLabel(a.usage, a.usageStatus);
    return {
      name: a.name,
      label: a.email || a.name,
      active: !!a.activeCli,
      description: (a.activeCli ? 'active' : '') + (q ? (a.activeCli ? ' · ' : '') + q : ''),
      tooltip: (a.email || a.name) + '\ncli ' + (a.cliCaptured ? '✓' : '—') + ' · app ' + (a.appCaptured ? '✓' : '—'),
    };
  });
}

// True when the desktop app and the CLI are on DIFFERENT accounts (both known) — the "user mismatch"
// the status bar should warn about (a switch may not have carried the app/browser along).
function mismatch(status) {
  const cli = status && status.cli && status.cli.email;
  const app = status && status.app && status.app.email;
  return !!(cli && app && cli !== app);
}

// Strip HTML/XML tags, Markdown links/emphasis/headings, newlines, and control chars so a
// session title renders safely as a single plain line in the VS Code tree.
function sanitizeLabel(text) {
  if (typeof text !== 'string') return '';
  let s = text
    .replace(/<[^>]*>/g, ' ')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/[`*_~]+/g, function (m, offset, str) {
      if (
        m === '_' &&
        offset > 0 &&
        offset + 1 < str.length &&
        /\w/.test(str[offset - 1]) &&
        /\w/.test(str[offset + 1])
      ) {
        return '_';
      }
      return '';
    })
    .replace(/^\s*#+\s*/gm, '');
  let clean = '';
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    clean += code < 32 || code === 127 ? ' ' : s[i];
  }
  s = clean.replace(/\s+/g, ' ').trim();
  return s.length > 120 ? s.slice(0, 119) + '…' : s;
}

function relativeTime(iso, nowMs) {
  if (typeof iso !== 'string' || !iso) return '';
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return '';
  const now = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const diffSec = Math.max(0, Math.floor((now - ms) / 1000));
  if (diffSec < 60) return 'just now';
  if (diffSec < 3600) return Math.floor(diffSec / 60) + 'm ago';
  if (diffSec < 86400) return Math.floor(diffSec / 3600) + 'h ago';
  if (diffSec < 86400 * 30) return Math.floor(diffSec / 86400) + 'd ago';
  if (diffSec < 86400 * 365) return Math.floor(diffSec / (86400 * 30)) + 'mo ago';
  return Math.floor(diffSec / (86400 * 365)) + 'y ago';
}

function formatSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return Math.round(bytes) + ' B';
  if (bytes < 1024 * 1024) {
    return (bytes < 10 * 1024 ? (bytes / 1024).toFixed(1) : String(Math.round(bytes / 1024))) + ' KB';
  }
  return (bytes / (1024 * 1024)).toFixed(1) + ' MB';
}

// Tree-view rows from `keyflip sessions --here --json` — metadata only (never conversation preview).
function sessionTreeItems(data, nowMs) {
  if (!data || !Array.isArray(data.sessions)) return [];
  return data.sessions
    .filter(function (s) {
      return !!(s && typeof s === 'object');
    })
    .map(function (s) {
      const id = typeof s.sessionId === 'string' ? s.sessionId.trim() : '';
      const shortId = id ? id.slice(0, 8) : '(unknown)';
      const cleanTitle = sanitizeLabel(s.title);
      const label = cleanTitle || shortId;
      const rel = relativeTime(s.mtime, nowMs);
      const size = formatSize(s.sizeBytes);
      const descParts = [];
      if (rel) descParts.push(rel);
      if (size) descParts.push(size);
      const description = descParts.join(' · ');
      const tooltipLines = [];
      if (cleanTitle) {
        tooltipLines.push(cleanTitle);
        if (id) tooltipLines.push('Session: ' + id);
      } else {
        tooltipLines.push('Session: ' + (id || '(unknown)'));
      }
      if (typeof s.cwd === 'string' && s.cwd) tooltipLines.push('Folder: ' + s.cwd);
      if (typeof s.mtime === 'string' && s.mtime) {
        tooltipLines.push('Updated: ' + s.mtime + (rel ? ' (' + rel + ')' : ''));
      }
      if (size) tooltipLines.push('Size: ' + size);
      if (s.orphan) tooltipLines.push('Status: folder missing (use Rebind to this folder)');
      else if (s.staleCwd) tooltipLines.push('Status: live (stale folder path)');
      else if (s.live) tooltipLines.push('Status: live' + (s.liveReason ? ' (' + s.liveReason + ')' : ''));
      return {
        id: id,
        label: label,
        description: description,
        tooltip: tooltipLines.join('\n'),
        orphan: !!s.orphan,
        live: !!s.live,
      };
    });
}

module.exports = {
  parseJson: parseJson,
  quotaLabel: quotaLabel,
  statusView: statusView,
  accountItems: accountItems,
  accountTreeItems: accountTreeItems,
  mismatch: mismatch,
  sessionTreeItems: sessionTreeItems,
};
