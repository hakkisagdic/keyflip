// Chat-history retention: which agent apps delete their own conversation files, after how long, and
// the one setting keyflip can safely raise.
//
//   inspect(ctx, {cwd}) -> { apps: [row…], willDelete }    read-only, never writes
//   fix(ctx, {confirm})  -> plan, or (with confirm) backs up and rewrites ONE key in the user's
//                           Claude Code settings.json
//
// keyflip never writes or deletes any app's conversation files here. The only write is
// `cleanupPeriodDays` in ~/.claude/settings.json, only with confirm: true, under the caller's
// `claude-settings` lock, after a backup, changing that one value and no other byte of the file.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';

// Days of history at or above which an app counts as "keeps it" (below this, doctor warns).
const KEEP_DAYS = 365;
// What `fix` writes: about a hundred years, because Claude Code accepts a day count and has no "never".
const FIX_DAYS = 36500;
const SETTING = 'cleanupPeriodDays';
const DESKTOP_SETTING = 'desktopSessionCleanupPeriodDays';
const BACKUP_PREFIX = 'retention-claude-settings-';

// One row per app keyflip reads conversations from. Rows were checked against the vendors' documents
// on 2026-12-03. Only Claude Code documents an automatic-delete setting; every other row says "no
// auto-delete known", has no fix and no URL. Re-check an app's documentation before giving its row
// a setting or a fix, and never guess a key name.
const APPS = [
  {
    id: 'claude-code',
    name: 'Claude Code',
    store: '~/.claude/projects',
    setting: SETTING,
    location: '~/.claude/settings.json',
    projectLocations: ['.claude/settings.json', '.claude/settings.local.json'],
    defaultDays: 30,
    docUrls: [
      'https://code.claude.com/docs/en/settings-reference#cleanupperioddays',
      'https://code.claude.com/docs/en/claude-directory#cleaned-up-automatically',
    ],
    fixable: true,
  },
  { id: 'codex', name: 'Codex', store: '~/.codex/sessions' },
  { id: 'kiro', name: 'Kiro', store: '~/.kiro/sessions' },
  { id: 'cursor', name: 'Cursor', store: 'Cursor state.vscdb and ~/.cursor/chats' },
  { id: 'opencode', name: 'opencode', store: '~/.local/share/opencode/opencode.db' },
  { id: 'gemini', name: 'Gemini CLI', store: '~/.gemini' },
  { id: 'copilot', name: 'Copilot', store: 'VS Code chatSessions and ~/.copilot/session-state' },
  { id: 'qoder', name: 'Qoder', store: '~/.qoder/projects' },
  { id: 'command-code', name: 'Command Code', store: '~/.commandcode/projects' },
];

function isPlainObject(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

// A usable day count: a whole number of at least 1. Claude Code rejects 0 and a string value.
function validDays(v) {
  return typeof v === 'number' && Number.isFinite(v) && v >= 1 && Math.floor(v) === v;
}

// Read one settings file for reporting. Never throws: a missing file is {state:'absent'}, a file
// that does not parse is {state:'unreadable'}.
function readSettings(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return { state: e && e.code === 'ENOENT' ? 'absent' : 'unreadable', data: {} };
  }
  try {
    const data = JSON.parse(raw);
    if (!isPlainObject(data)) return { state: 'unreadable', data: {} };
    return { state: 'ok', data: data };
  } catch (e) {
    return { state: 'unreadable', data: {} };
  }
}

function plural(n) {
  return n + ' day' + (n === 1 ? '' : 's');
}

function noAutoDelete(app) {
  return {
    id: app.id,
    name: app.name,
    store: app.store,
    setting: null,
    location: null,
    defaultDays: null,
    value: null,
    source: null,
    days: null,
    state: 'no-auto-delete-known',
    willDelete: false,
    summary: 'no auto-delete known',
    docUrls: [],
    fixable: false,
    overrides: [],
  };
}

function claudeRow(ctx, app, opts) {
  const user = readSettings(ctx.claudeSettingsPath || path.join(ctx.home || '', '.claude', 'settings.json'));
  const row = {
    id: app.id,
    name: app.name,
    store: app.store,
    setting: app.setting,
    location: app.location,
    defaultDays: app.defaultDays,
    value: null,
    source: 'default',
    days: app.defaultDays,
    state: 'deletes',
    willDelete: true,
    summary: '',
    docUrls: app.docUrls.slice(),
    fixable: true,
    overrides: [],
  };
  const has = user.state === 'ok' && Object.prototype.hasOwnProperty.call(user.data, SETTING);
  if (user.state === 'unreadable') {
    row.state = 'unreadable';
    row.willDelete = false;
    row.days = null;
    row.source = null;
    row.fixable = false;
    row.summary = app.location + ' is not valid JSON, so the cleanup setting cannot be read';
  } else if (has) {
    row.value = user.data[SETTING];
    if (validDays(row.value)) {
      row.source = 'user';
      row.days = row.value;
    } else {
      row.state = 'invalid';
      row.days = null;
      row.source = 'user';
      row.willDelete = true;
      row.summary =
        SETTING +
        ' is ' +
        JSON.stringify(row.value) +
        ' in ' +
        app.location +
        ' (Claude Code rejects it: needs a whole number of days, 1 or more)';
    }
  }
  if (row.state === 'deletes') {
    row.willDelete = row.days < KEEP_DAYS;
    row.state = row.willDelete ? 'deletes' : 'keeps';
    row.summary =
      (row.willDelete ? 'deletes after ' : 'keeps ') +
      plural(row.days) +
      (row.source === 'default' ? ' (default)' : ' (set in ' + app.location + ')');
  }
  if (user.state === 'ok' && Object.prototype.hasOwnProperty.call(user.data, DESKTOP_SETTING)) {
    row.desktopValue = user.data[DESKTOP_SETTING];
  }
  // A project-level setting can override the user one. Reported only; keyflip never writes it.
  const cwd = opts && opts.cwd;
  if (cwd) {
    app.projectLocations.forEach(function (rel) {
      const p = readSettings(path.join(cwd, rel));
      if (p.state === 'ok' && Object.prototype.hasOwnProperty.call(p.data, SETTING)) {
        row.overrides.push({ file: rel, scope: 'project', value: p.data[SETTING] });
      }
    });
  }
  return row;
}

function inspect(ctx, opts) {
  const apps = APPS.map(function (app) {
    return app.setting ? claudeRow(ctx, app, opts) : noAutoDelete(app);
  });
  return {
    checked: '2026-12-03',
    keepDays: KEEP_DAYS,
    apps: apps,
    willDelete: apps.some(function (a) {
      return a.willDelete;
    }),
  };
}

// The indent of a JSON text: the whitespace in front of its first indented line, '' when the file
// is a single line, 2 spaces when it cannot tell.
function detectIndent(raw) {
  if (raw.trim().indexOf('\n') === -1) return raw.trim() === '' ? '  ' : '';
  const m = /\n([ \t]+)\S/.exec(raw);
  return m ? m[1] : '  ';
}

// Where a JSON string that starts at `i` ends (the index after its closing quote).
function stringEnd(raw, i) {
  for (i++; raw[i] !== '"'; i++) if (raw[i] === '\\') i++;
  return i + 1;
}

// Set one top-level key in a JSON text and touch nothing else: another program's file keeps its spacing, its
// key order and its number spelling. `raw` has already been parsed, so it is valid JSON and holds an object.
// Returns the new text, or null when there is no member to take the layout from (`{}`).
function setTopLevel(raw, key, value) {
  const skip = function (i) {
    while (/\s/.test(raw[i])) i++;
    return i;
  };
  const open = raw.indexOf('{');
  let i = skip(open + 1);
  if (raw[i] === '}') return null;
  const before = raw.slice(open + 1, i); // the line break and indent in front of a member
  let colon = null;
  let span = null;
  let end = i;
  for (;;) {
    const nameEnd = stringEnd(raw, i);
    const name = JSON.parse(raw.slice(i, nameEnd));
    const from = skip(skip(nameEnd) + 1);
    if (colon === null) colon = raw.slice(nameEnd, from);
    let depth = 0;
    let j = from;
    for (; j < raw.length; j++) {
      const ch = raw[j];
      if (ch === '"') j = stringEnd(raw, j) - 1;
      else if (ch === '{' || ch === '[') depth++;
      else if (depth === 0 && (ch === ',' || ch === '}')) break;
      else if (ch === '}' || ch === ']') depth--;
    }
    end = from + raw.slice(from, j).trimEnd().length;
    if (name === key) span = [from, end]; // of a key written twice the last one counts, as in JSON.parse
    if (raw[j] === '}') break;
    i = skip(j + 1);
  }
  const text = JSON.stringify(value);
  if (span) return raw.slice(0, span[0]) + text + raw.slice(span[1]);
  return raw.slice(0, end) + ',' + before + JSON.stringify(key) + colon + text + raw.slice(end);
}

function backupSettings(ctx, raw) {
  const bdir = path.join(ctx.configDir, 'backups');
  const ts = String(typeof ctx.now === 'function' ? ctx.now() : new Date().toISOString()).replace(/[:.]/g, '-');
  let dest = path.join(bdir, BACKUP_PREFIX + ts + '.json');
  let n = 1;
  while (fs.existsSync(dest)) dest = path.join(bdir, BACKUP_PREFIX + ts + '.' + n++ + '.json');
  atomicWrite(dest, raw, 0o600);
  return dest;
}

// Plan, or apply, the Claude Code fix. The caller holds the `claude-settings` lock when confirm is
// true. Returns {ok, app, plan, applied, changed, backup?, error?}; never throws for an expected
// refusal (settings.json is not valid JSON).
function fix(ctx, opts) {
  const confirm = !!(opts && opts.confirm === true);
  const file = ctx.claudeSettingsPath || path.join(ctx.home || '', '.claude', 'settings.json');
  const app = APPS[0];
  const out = { ok: true, app: app.id, setting: SETTING, target: FIX_DAYS, applied: false, changed: false };

  let raw = null;
  let mode = 0o600;
  try {
    raw = fs.readFileSync(file, 'utf8');
    mode = fs.statSync(file).mode & 0o777;
  } catch (e) {
    if (!e || e.code !== 'ENOENT')
      return Object.assign(out, { ok: false, error: 'cannot read ' + app.location + ': ' + e.message });
  }
  let data = {};
  if (raw !== null) {
    try {
      data = JSON.parse(raw);
    } catch (e) {
      return Object.assign(out, {
        ok: false,
        error: app.location + ' is not valid JSON; refusing to touch it (fix or remove it first)',
      });
    }
    if (!isPlainObject(data)) {
      return Object.assign(out, { ok: false, error: app.location + ' is not a JSON object; refusing to touch it' });
    }
  }

  const before = Object.prototype.hasOwnProperty.call(data, SETTING) ? data[SETTING] : undefined;
  out.before = before === undefined ? null : before;
  // Only ever raise: a value that already keeps a year or more is the user's own choice.
  if (validDays(before) && before >= KEEP_DAYS) {
    out.plan = SETTING + ' is already ' + before + ' in ' + app.location + '; nothing to change';
    return out;
  }
  out.changed = true;
  out.plan =
    'set ' +
    SETTING +
    ' to ' +
    FIX_DAYS +
    ' in ' +
    app.location +
    (before === undefined
      ? ' (now unset: Claude Code deletes after ' + plural(app.defaultDays) + ')'
      : ' (now ' + JSON.stringify(before) + ')') +
    '; every other key stays; a copy of the file goes to the backups folder first';
  if (!confirm) return out;

  // Resolve a symlinked settings.json so the rename replaces the target, not the link.
  let target = file;
  try {
    target = fs.realpathSync(file);
  } catch (e) {
    /* absent: create it at the plain path */
  }
  if (raw !== null) out.backup = backupSettings(ctx, raw);
  data[SETTING] = FIX_DAYS;
  const edited = raw === null ? null : setTopLevel(raw, SETTING, FIX_DAYS);
  const indent = raw === null ? '  ' : detectIndent(raw);
  let text = JSON.stringify(data, null, indent === '' ? undefined : indent);
  const crlf = raw !== null && raw.indexOf('\r\n') !== -1;
  if (crlf) text = text.replace(/\n/g, '\r\n');
  if (raw === null || /\n$/.test(raw)) text += crlf ? '\r\n' : '\n';
  // The re-written text is only for a file with no layout to keep (missing, or `{}`).
  atomicWrite(target, edited === null ? text : edited, mode);

  // Read it back: the file must parse and carry the new value.
  const back = readSettings(file);
  if (back.state !== 'ok' || back.data[SETTING] !== FIX_DAYS) {
    return Object.assign(out, {
      ok: false,
      error: 'read-back failed after writing ' + app.location + '; restore from ' + out.backup,
    });
  }
  out.applied = true;
  return out;
}

export { APPS, KEEP_DAYS, FIX_DAYS, SETTING, inspect, fix };
