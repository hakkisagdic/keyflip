// Who sends the message to the Desktop sessions in the resume record (resumerecord.js)? A scheduled task of the Claude
// app does (docs/desktop-resume-task.md), and keyflip cannot make it: the documented file holds the instructions only.
// "Schedule, folder, and enabled state are not in this file: change them through the Edit form or ask Claude"
// (code.claude.com/docs/en/desktop-scheduled-tasks). The app keeps those in a file of its own, for every account apart,
// without a documented form; writing it would also hand out the task's permissions, so keyflip only reads it.
// Where the task is not set up, this says so in plain words. Nothing here writes a file.
import fs from 'fs';
import path from 'path';
import * as _appauth from './appauth.js';
import * as _config from './config.js';
import * as _profiles from './profiles.js';

const TASK = 'keyflip-desktop-resume';
const SETTING = 'desktop.resumeAtLimit';
const RECORD = 'desktop.resumeAfterSwitch'; // keeps the list that SETTING adds to (resumerecord.js)

// The app's list for one account, or null when there is none or it has another form than the known ones.
function listedTasks(ctx, name) {
  const own = (_profiles.read(ctx.configDir, name) || {}).oauthAccount || {};
  if (!ctx.appDataDir || !own.accountUuid || !own.organizationUuid) return null;
  const dir = path.join(ctx.appDataDir, 'claude-code-sessions', own.accountUuid, own.organizationUuid);
  let j;
  try {
    j = JSON.parse(fs.readFileSync(path.join(dir, 'scheduled-tasks.json'), 'utf8'));
  } catch {
    return null;
  }
  const list = Array.isArray(j) ? j : j && (j.scheduledTasks || j.tasks);
  return Array.isArray(list) && list.every((x) => x && typeof x.id === 'string') ? list : null;
}

/**
 * Is the task there for the account the app is on after a switch?
 * 'missing'        its instructions are not on this Mac: no account has it
 * 'other-account'  the app's list for this account has no such task
 * 'paused'         it is there, switched off
 * 'ready'          it is there, switched on (whether its runs are allowed to send is not in the file)
 * 'unknown'        the app's list cannot be read
 */
function taskState(ctx, name) {
  const root = ctx.claudeDir || path.join(ctx.home, '.claude');
  if (!fs.existsSync(path.join(root, 'scheduled-tasks', TASK, 'SKILL.md'))) return 'missing';
  const list = listedTasks(ctx, name);
  if (!list) return 'unknown';
  const task = list.find((x) => x.id === TASK);
  if (!task) return 'other-account';
  return task.enabled === true ? 'ready' : 'paused';
}

/** What to tell the person about these accounts, or null when the task is ready for all of them. */
function taskNote(ctx, names) {
  const by = {};
  names.forEach(function (n) {
    const s = taskState(ctx, n);
    (by[s] = by[s] || []).push(n);
  });
  const how = ' keyflip cannot set it up; Claude does when you ask it in a session of the desktop app: ' + DOC;
  const stay = 'Desktop sessions that stand at a usage limit will not go on by themselves after a switch: ';
  if (by.missing) return stay + 'Claude has no scheduled task "' + TASK + '".' + how;
  const said = [];
  if (by['other-account']) said.push('it is not set up for ' + by['other-account'].join(', '));
  if (by.paused) said.push('it is paused for ' + by.paused.join(', '));
  if (said.length) return stay + 'the scheduled task "' + TASK + '" is there, but ' + said.join(' and ') + '.' + how;
  if (by.unknown)
    return (
      'keyflip cannot tell whether the scheduled task "' +
      TASK +
      '" is switched on for ' +
      by.unknown.join(', ') +
      '. Without it, Desktop sessions that stand at a usage limit will not go on by themselves after a switch. See ' +
      DOC
    );
  return null;
}
const DOC = 'docs/desktop-resume-task.md';

/** For whoever sets a setting: what has to be said when this one is switched on, or null. */
function noteOnSet(ctx, key, value) {
  const on = (k) => _config.get(ctx, k) === true;
  if ((key === SETTING || key === RECORD) && on(SETTING) && !on(RECORD))
    return (
      SETTING +
      ' does nothing while ' +
      RECORD +
      ' is off: no session is written down then. keyflip config set ' +
      RECORD +
      ' true'
    );
  if ((key !== SETTING && key !== RECORD) || value !== true || !on(SETTING)) return null;
  return taskNote(
    ctx,
    _profiles.list(ctx.configDir).filter((n) => _appauth.hasProfile(ctx, n)),
  );
}

/** One line after a switch to `target` that left `ids` waiting for a message, or null. */
function noteAfterSwitch(ctx, target, ids) {
  const n = new Set(ids || []).size;
  if (!n || _config.get(ctx, SETTING) !== true) return null;
  const note = taskNote(ctx, [target]);
  return note && n + ' Desktop session(s) wait for a message after the switch to ' + target + '. ' + note;
}

export { TASK, taskState, taskNote, noteOnSet, noteAfterSwitch };
