// Touch ID, or the password of the Mac, before the three things that are hard to take back (FAB-728): a saved login
// leaves this machine (`export`), a saved account is deleted (`remove`), remote access is opened (`remote`).
//
// Off by default: security.touchId (config.js). Off, nothing here asks, waits or starts a program. Switching accounts is
// never asked about, so autoswitch and the other background work do not meet this gate.
//
// Every way to one of the three goes through need(), which the function that does the deed calls before it changes
// anything. It returns, or it throws: a no, a cancel, no answer in time, no way to ask and a gate that fails are all the
// same, the thing is not done. Turning the setting off is asked about too.
//
// macOS asks in its own window (LocalAuthentication, through osascript, which every Mac has). keyflip learns yes or no;
// the password never reaches it. Where that window cannot be shown to the person who gave the command (SSH, a background
// service, a remote MCP client) nothing is asked and nothing is done.
//
// No window is opened while keyflip's lock is held, because a background pass would wait for a person. Inside scope() a
// need() without an answer ends the run with OwnerAsk; the caller lets its lock go, asks (grant) and runs again.
//
// This is a question to the person, not a wall: a program that may write in keyflip's folder can also take the setting
// out of its file.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'fs';
import path from 'path';
import { defaultConfigDir } from './context.js';
import { readJsonForWrite } from './fsutil.js';
import { run as execRun } from './exec.js';
import * as _log from './log.js';

const SETTING = 'security.touchId';
const SETTINGS_FILE = '.config-owner.json'; // config.js keeps the ownerOnly settings there
const ANSWER_SECONDS = 60;
const YES = 'keyflip-owner:yes';

// What the window says after "... is trying to".
const DEEDS = {
  export: 'export saved logins from keyflip',
  remove: 'delete a saved account from keyflip',
  remote: 'open remote access to keyflip',
  off: 'turn off the Touch ID question of keyflip',
};

const WHY = {
  cancelled: 'it was cancelled',
  refused: 'Touch ID or the password was not accepted',
  timeout: 'nobody answered within ' + ANSWER_SECONDS + ' seconds',
  'no-password': 'this Mac user has no password to ask for',
  'no-window': 'macOS could not show its window (is the screen locked?)',
  failed: 'macOS gave no usable answer',
  ssh: 'this is an SSH session, where macOS cannot show its window',
  service: 'keyflip runs as a background service here, with nobody to ask',
  'no-desktop': 'there is no desktop session in which macOS can show its window',
  'remote-mcp': 'the request came over remote MCP; do it on the Mac itself',
  platform: 'that works on macOS only',
  settings: 'its settings file cannot be read, so it is not known whether the question is on',
};

// Policy 2 is deviceOwnerAuthentication: Touch ID, and the password where there is no Touch ID or it fails.
// The reply comes on another thread while the run loop turns. Invalidating the context closes the window.
const SCRIPT = [
  "ObjC.import('Foundation');",
  "ObjC.import('LocalAuthentication');",
  'function run(argv) {',
  '  const NAMES = { "-1": "refused", "-2": "cancelled", "-3": "cancelled", "-4": "cancelled", "-5": "no-password",',
  '    "-8": "refused", "-9": "timeout", "-1004": "no-window" };',
  '  const context = $.LAContext.alloc.init;',
  '  let answer = null;',
  '  context.evaluatePolicyLocalizedReasonReply(2, $(argv[0]), function (ok, error) {',
  '    answer = ok === true ? "yes" : NAMES[String(Number(error.code))] || "failed";',
  '  });',
  '  const end = Date.now() + Number(argv[1]) * 1000;',
  '  while (answer === null && Date.now() < end)',
  '    $.NSRunLoop.currentRunLoop.runUntilDate($.NSDate.dateWithTimeIntervalSinceNow(0.05));',
  '  const said = answer === null ? "timeout" : answer;',
  '  context.invalidate;',
  '  return "keyflip-owner:" + said;',
  '}',
].join('\n');

/** The thing was not done, because the owner did not confirm it. why: a key of WHY. */
class OwnerRefused extends Error {
  constructor(deed, why) {
    super(
      'not done: ' +
        SETTING +
        ' is on, so keyflip asks for Touch ID or the Mac password before it can ' +
        DEEDS[deed] +
        ', and ' +
        (WHY[why] || WHY.failed) +
        '.',
    );
    this.code = 'OWNER_NOT_CONFIRMED';
    this.why = why;
  }
}

/** A run inside scope() needs the owner's word first. Who swallows it has not done the thing either. */
class OwnerAsk extends Error {
  constructor(deed, subject, detail) {
    super('not done: this needs Touch ID or the Mac password, and it could not be asked for at this point.');
    this.code = 'OWNER_ASK';
    this.deed = deed;
    this.subject = subject;
    this.detail = detail;
  }
}
const isAsk = (e) => e instanceof OwnerAsk;

// What the settings file of one folder says: 'off', 'on', or 'broken' when it is there and does not say.
function stateIn(dir) {
  let all;
  try {
    all = readJsonForWrite(path.join(dir, SETTINGS_FILE));
  } catch {
    return 'broken';
  }
  if (!all || typeof all !== 'object' || Array.isArray(all)) return 'broken';
  if (!Object.prototype.hasOwnProperty.call(all, SETTING) || all[SETTING] === false) return 'off';
  return all[SETTING] === true ? 'on' : 'broken';
}

// The config folder and every folder around it. A backup lies in the config folder and has no such settings, yet it
// names the same accounts in the same Keychain: with KEYFLIP_CONFIG_DIR on it, what the real folder says counts.
// A caller that names no folder is asked about as the default one says: no name is not "off".
function foldersOf(ctx) {
  const own = ctx.configDir || defaultConfigDir(ctx);
  const starts = [path.resolve(own)];
  try {
    starts.push(fs.realpathSync(own));
  } catch {
    /* not there yet */
  }
  const out = new Set();
  starts.forEach(function (dir) {
    for (let d = dir; !out.has(d); d = path.dirname(d)) out.add(d);
  });
  return [...out];
}

// The strictest answer of them. Broken never counts as off; a folder further up that has no such file says nothing.
function state(ctx) {
  const all = foldersOf(ctx)
    .filter((dir, i) => !i || fs.existsSync(path.join(dir, SETTINGS_FILE)))
    .map(stateIn);
  return all.includes('broken') ? 'broken' : all.includes('on') ? 'on' : 'off';
}

// Why macOS cannot ask the person who gave this command, or null when it can.
function noWindow(ctx, run) {
  if ((ctx.platform || process.platform) !== 'darwin') return 'platform';
  const env = ctx.env || process.env;
  if (env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY) return 'ssh';
  // launchd names the job there. A program of the desktop has "application.<bundle>...", a terminal often "0".
  const job = env.XPC_SERVICE_NAME;
  if (job && job !== '0' && !job.startsWith('application.')) return 'service';
  const session = run('/bin/launchctl', ['managername'], undefined, { timeoutMs: 5000 });
  return session && session.code === 0 && String(session.stdout).trim() === 'Aqua' ? null : 'no-desktop';
}

// One line without control characters: a name in it comes from a file or from a command line.
const plain = (s) => String(s).replace(/\p{C}/gu, ' ').slice(0, 160);

// -> 'yes', or why not. Only the one exact line is a yes.
function ask(ctx, deed, detail) {
  const run = ctx.run || execRun;
  const closed = noWindow(ctx, run);
  if (closed) return closed;
  const text = DEEDS[deed] + (detail ? ' (' + plain(detail) + ')' : '');
  const r = run('/usr/bin/osascript', ['-l', 'JavaScript', '-e', SCRIPT, text, String(ANSWER_SECONDS)], undefined, {
    timeoutMs: (ANSWER_SECONDS + 15) * 1000,
  });
  if (!r || r.timedOut) return r ? 'timeout' : 'failed';
  if (r.code !== 0 || r.error) return 'failed';
  const said = String(r.stdout).trim();
  if (said === YES) return 'yes';
  const why = said.replace(/^keyflip-owner:/, '');
  return Object.prototype.hasOwnProperty.call(WHY, why) ? why : 'failed';
}

function confirmed(ctx, deed, detail) {
  let answer = 'failed';
  try {
    answer = state(ctx) === 'broken' ? 'settings' : ask(ctx, deed, detail);
  } catch {
    /* a gate that fails is a no */
  }
  _log.log('owner gate: ' + deed + ' ' + (answer === 'yes' ? 'confirmed' : 'not done (' + answer + ')'));
  if (answer !== 'yes') throw new OwnerRefused(deed, answer);
}

const scopes = new AsyncLocalStorage();
const keyOf = (deed, subject) => JSON.stringify([deed, subject == null ? null : String(subject)]);

/**
 * The one gate. Called before the deed by the function that does it; returns when it may go on, throws when not.
 * subject: whose account or what, a yes counts for that only. detail: what the window says about it.
 */
function need(ctx, deed, subject, detail) {
  if (!Object.prototype.hasOwnProperty.call(DEEDS, deed)) throw new Error('unknown owner gate: ' + deed);
  if (state(ctx) === 'off') return;
  const scope = scopes.getStore();
  if (!scope) return confirmed(ctx, deed, detail);
  if (scope.granted.has(keyOf(deed, subject))) {
    if (scope.onGranted) scope.onGranted();
    return;
  }
  if (scope.remote) throw new OwnerRefused(deed, 'remote-mcp');
  throw new OwnerAsk(deed, subject, detail);
}

/** What a run may do without being asked again. onGranted: called when a yes of it is used. remote: nothing is asked. */
function scope(opts) {
  const s = { granted: new Set(), remote: !!(opts && opts.remote), onGranted: (opts && opts.onGranted) || null };
  return {
    run: (fn) => scopes.run(s, fn),
    /** Asks for what `e` (OwnerAsk) needs; throws OwnerRefused when the answer is not a yes. */
    grant: function (ctx, e) {
      confirmed(ctx, e.deed, e.detail);
      s.granted.add(keyOf(e.deed, e.subject));
    },
  };
}

/** Runs fn, which takes and releases its own lock; asks between two runs of it. */
async function guarded(ctx, fn, opts) {
  const s = scope(opts);
  for (;;) {
    try {
      return await s.run(fn);
    } catch (e) {
      if (!isAsk(e)) throw e;
      s.grant(ctx, e);
    }
  }
}

/** config.js, before it writes one of the owner's settings. value: the new one, undefined when it is taken out. */
function beforeSetting(ctx, key, value) {
  const now = state(ctx);
  // Writing the file anew would drop a value that is not understood, and with it the gate.
  if (now === 'broken') throw new OwnerRefused('off', 'settings');
  if (key !== SETTING) return;
  if (value === true) {
    if ((ctx.platform || process.platform) !== 'darwin')
      throw new Error(SETTING + ' works on macOS only: it asks for Touch ID or the password of the Mac');
    return;
  }
  if (now === 'off') return;
  if (stateIn(ctx.configDir) !== 'on')
    throw new Error(SETTING + ' is on in the config folder that ' + ctx.configDir + ' lies in; turn it off there');
  need(ctx, 'off');
}

export { SETTING, ANSWER_SECONDS, need, scope, guarded, isAsk, beforeSetting, state, OwnerRefused, OwnerAsk };
