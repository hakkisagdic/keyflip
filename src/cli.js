// Argument parsing + command dispatch. Thin wrapper over core/menu.
import fs from 'fs';
import path from 'path';
import { AsyncLocalStorage } from 'async_hooks';
import { createContext } from './context.js';
import * as core from './core.js';
import * as _dupcred from './dupcred.js';
import * as instances from './instances.js';
import * as profiles from './profiles.js';
import * as appctl from './platform.js';
import * as appsessions from './appsessions.js';
import * as appauth from './appauth.js';
import * as lock from './lock.js';
import * as logmod from './log.js';
import * as oauth from './oauth.js';
import * as update from './update.js';
import * as transfer from './transfer.js';
import * as usagemod from './usage.js';
import * as verifymod from './verify.js';
import * as _switchplan from './switchplan.js';
import * as _switchfacts from './switchfacts.js';
import * as session from './session.js';
import * as links from './links.js';
import * as autosw from './autoswitch.js';
import * as provider from './provider.js';
import * as _catalog from './catalog.js';
import * as doctor from './doctor.js';
import * as history from './history.js';
import * as backup from './backup.js';
import * as share from './share.js';
import * as skill from './skill.js';
import * as mcpreg from './mcpreg.js';
import * as _mcpregcli from './cmd/mcpreg.js';
import * as _mcprun from './mcprun.js';
import * as desktopgw from './desktopgw.js';
import * as importcreds from './importcreds.js';
import * as auditview from './auditview.js';
import * as cost from './cost.js';
import * as prices from './prices.js';
import * as router from './router.js';
import * as proxycache from './proxycache.js';
import * as sync from './sync.js';
import * as sessions from './sessions.js';
import * as mcp from './mcp.js';
import * as _mcpargs from './mcpargs.js';
import * as _mcpexpose from './mcpexpose.js';
import * as _mcphttp from './mcphttp.js';
import * as _mcpauth from './mcpauth.js';
import * as proxy from './proxy.js';
import * as proxyroutes from './proxyroutes.js';
import * as tiers from './tiers.js';
import * as uninstallmod from './uninstall.js';
import * as exec from './exec.js';
import { run } from './exec.js';
import * as _keychainwait from './keychainwait.js';
import dgram from 'dgram';

// Transport auto-detection for fleet (LAN → Tailscale → shared folder)
function detectTransport() {
  // Priority 1: LAN multicast (zero-dep, fastest)
  try {
    const socket = dgram.createSocket('udp4');
    socket.bind(0);
    socket.setBroadcast(true);
    const canMulticast = true;
    socket.close();
    if (canMulticast) {
      return { type: 'lan', reason: 'Local network detected (multicast available)' };
    }
  } catch (_) {
    // Multicast not available
  }

  // Priority 2: Tailscale VPN (optional, requires user install)
  try {
    const result = run('tailscale', ['status', '--json']);
    if (result.code === 0 && result.stdout) {
      const status = JSON.parse(result.stdout);
      if (status.Self && status.Self.Online) {
        return { type: 'tailscale', reason: 'Tailscale VPN detected and online' };
      }
    }
  } catch (_) {
    // Tailscale not installed or not running - that's fine
  }

  // Priority 3: Shared folder (universal fallback)
  return { type: 'shared_folder', reason: 'Using Dropbox/iCloud/WebDAV sync (universal fallback)' };
}

import * as loginmod from './login.js';
import * as longtoken from './longtoken.js';
import * as _styleModule from './style.js';
import * as _browser from './browser.js';
import * as _browserswitch from './browserswitch.js';
import * as _browserplan from './browserplan.js';
import * as _kiro from './kiro.js';
import * as _kiroapikey from './kiroapikey.js';
import * as _kiroexec from './kiroexec.js';
import * as _loginhealth from './loginhealth.js';
import * as _capturekeep from './capturekeep.js';
import * as _loginwrite from './loginwrite.js';
import * as _antigravity from './antigravity.js';
import * as _qoder from './qoder.js';
import * as _commandcode from './commandcode.js';
import * as _clisurfaces from './clisurfaces.js';
import * as _codex from './codex.js';
import * as _cfg from './config.js';
import * as _svc from './autoswitchservice.js';
import * as _asplan from './autoswitchplan.js';
import * as _accountdir from './accountdir.js';
import * as _selfbin from './selfbin.js';
import * as _resetread from './resetread.js';
import * as _identity from './identity.js';
import * as _failover from './failover.js';
import * as _fosurface from './fosurface.js';
import * as _limitsignal from './limitsignal.js';
import * as _desktoprestart from './desktoprestart.js';
import * as _desktopnotice from './desktopnotice.js';
import * as _handover from './handover.js';
import * as _kfjournal from './kfagent/journal.js';
import * as _kfrehearse from './kfagent/rehearse.js';
import * as _kfreplay from './kfagent/replay.js';
import { redact, registerSecret } from './redact.js';
import * as _groups from './groups.js';
import * as _budget from './budget.js';
import * as budgetkeys from './budgetkeys.js';
import * as _shellhook from './shellhook.js';
import * as _notify from './notify.js';
import * as _orchestrator from './orchestrator.js';
import * as _teampool from './teampool.js';
import * as _policy from './policy.js';
import * as _vault from './vault.js';
import * as _integrations from './integrations.js';
import * as _swarm from './swarm.js';
import * as _fleet from './fleet.js';
import * as _lic from './license.js';
import * as _tui from './tui.js';
import * as _brain from './brain.js';
import * as _codexbar from './codexbar.js';
import * as _surface from './surface.js';
import * as _agents from './agents.js';
import * as _migrate from './migrate.js';
import * as _migrateStream from './migrate-stream.js';
import * as _qr from './qr.js';
import * as _lan from './lantransfer.js';
import { makeCmdFleet } from './cmd/fleet.js';
import { makeCmdConvWrites, CONV_WRITES_USAGE } from './cmd/convwrites.js';
import { makeCmdConvWhy, CONV_WHY_USAGE } from './cmd/convwhy.js';
import { makeCmdRetention } from './cmd/retention.js';
import * as _relayserver from './relayserver.js';
import * as _rt from './relaytransfer.js';
import * as _panel from './panel.js';
import * as _menubar from './menubar.js';
import * as _launcher from './launcher.js';
import * as _cowork from './cowork.js';
import * as _chat from './chat.js';
import * as _chatsession from './chatsession.js';
import * as _skillsync from './skillsync.js';
import * as _archive from './archive.js';
import * as _convverify from './convverify.js';
import * as _convbackup from './convbackup.js';
import * as _claudequit from './claudequit.js';
import * as _sessionmap from './sessionmap.js';
import * as attrib from './attrib.js';
import * as _threads from './threads.js';
import * as _schedule from './schedule.js';
import * as _sessionage from './sessionage.js';
import * as _appsignin from './appsignin.js';
import * as _settingsmod from './settings.js';
import * as _apicredits from './apicredits.js';
import * as _recall from './recall.js';
import * as _llm from './llm.js';
import * as _keyfile from './keyfile.js';
import * as _resumetask from './resumetask.js';
import * as _leakscan from './leakscan.js';
import * as _secretpolicy from './secretpolicy.js';
import * as _chains from './chains.js';
import * as _memory from './memory.js';
import * as _memdir from './memdir.js';
import * as _foreign from './foreign.js';
import * as _transcript from './transcript.js';
import * as _images from './convimages.js';
import * as _ctxsync from './ctxsync.js';
import * as _projctx from './projctx.js';
import * as _rules from './rulesmodel.js';
import * as _checkpoint from './checkpoint.js';
import * as _handoffmod from './handoff.js';
import * as _conversations from './conversations.js';
import * as _convindex from './convindex.js';
import * as _convrerank from './convrerank.js';
import * as _convquery from './convquery.js';
import * as _convforget from './convforget.js';
import { embedUrlFailureText } from './embedlink.js';
import * as _convaccounts from './convaccounts.js';
import * as _convexport from './convexport.js';
import * as _convfeed from './convfeed.js';
import * as _cloudchats from './cloudchats.js';
import * as _warpcopy from './warpcopy.js';
import * as _convmask from './convmask.js';
import * as _convscrub from './convscrub.js';
import * as _profanity from './profanity.js';
import * as _profanityModel from './profanity-model.js';
import * as _profanityModelInstall from './profanity-model-install.js';
import * as _pii from './pii.js';
import * as _onboard from './onboard.js';
import * as _vcs from './vcs.js';
import * as _fsutil from './fsutil.js';
import _readline from 'readline';
import * as _provusage from './provusage.js';
import * as _quotatable from './quotatable.js';
import * as _pools from './pools.js';
import * as _commands from './commands.js';
import * as _desktopsurface from './desktopsurface.js';
import * as _exceptions from './exceptions.js';
import * as _runnercli from './runnercli.js';
import * as _callcount from './callcount.js';
import * as _kfstate from './kfstate.js';
import { fmtLoopStats } from './runnerloopstats.js';
import * as _forceafter from './forceafter.js';
import * as _switchgate from './switchgate.js';
import * as _desktophold from './desktophold.js';
import * as _guard from './desktopguard.js';
import * as _pacecli from './pacecli.js';
import * as _limitcli from './limitcli.js';
import * as _daemoncli from './daemoncli.js';
import * as _sessionedit from './sessionedit.js';
import _child_process from 'child_process';
import * as _migrations from './migrations.js';
import * as _menu from './menu.js';
import { fileURLToPath } from 'url';
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
let style = _styleModule.make(process.stdout); // may be re-made in main() once config ui.color is known

// H3 + FAB-5439 + FAB-5737: the message of the auto-version commit. Closed set: the command plus
// only known subcommands actually dispatched for that command (level 1, and level 2 where a real
// second subcommand exists). Any positional that is not in the closed list (a user-chosen name,
// config key path, flag value, path, URL, or pasted key) stops the walk and is dropped along with
// everything after it.
const VCS_WORD = /^[A-Za-z0-9][A-Za-z0-9._@+:-]{0,63}$/;
const VCS_CLI_SURFACE_SUBS = new Set([
  'status',
  'show',
  'list',
  'capture',
  'save',
  'switch',
  'use',
  'backups',
  'restore',
  'remove',
  'rm',
]);
const VCS_SIMPLE_SURFACE_SUBS = new Set(['status', 'show', 'list', 'capture', 'save', 'switch', 'use', 'remove', 'rm']);
const VCS_CHATGPT_SUBS = new Set([
  'status',
  'show',
  'list',
  'capture',
  'save',
  'switch',
  'use',
  'refresh',
  'backups',
  'backup',
  'remove',
  'rm',
]);
const VCS_CONV_SUBS = new Set([
  'list',
  'search',
  'show',
  'get',
  'index',
  'context',
  'export',
  'transfer',
  'forget',
  'image',
  'images',
  'profanity-model',
  'capabilities',
  'status',
  'verify',
  'feed',
  'pull',
  'backup',
  'restore',
  'writes',
  'file',
  'why',
  'score',
]);
const VCS_CONTEXT_SUBS = new Set(['init', 'status', 'show', 'decision', 'task', 'sync']);
const VCS_GROUP_SUBS = new Set(['list', 'members', 'tag', 'untag']);
const VCS_CHECKPOINT_SUBS = new Set(['list', 'create', 'save', 'latest', 'show', 'get']);
const VCS_INSTANCE_SUBS = new Set([
  'list',
  'ls',
  'create',
  'launch',
  'start',
  'open',
  'focus',
  'bring',
  'kill',
  'stop',
  'close',
  'harden',
  'enable-all',
]);
const VCS_CLAUDE_PROFILES_SUBS = new Set([
  'list',
  'ls',
  'create',
  'launch',
  'start',
  'open',
  'focus',
  'bring',
  'kill',
  'stop',
  'close',
  'enable-all',
]);
const VCS_SUBCOMMANDS = {
  provider: new Set(['add', 'fork', 'list', 'catalog', 'presets', 'models', 'use', 'off', 'official', 'remove', 'rm']),
  secrets: new Set(['list', 'tolerate', 'untolerate']),
  pools: new Set(['usable', 'pick', 'record', 'parked', 'park', 'unpark', 'watch', 'history', 'sample']),
  quota: new Set(['record', 'sources']),
  backup: new Set(['now', 'create', 'list', 'restore', 'prune']),
  mcpreg: new Set(['add', 'list', 'surfaces', 'enable', 'disable', 'remove', 'rm', 'import', 'set']),
  gateway: new Set(['use', 'off', 'restore', 'status']),
  desktop: new Set(['resume-pending', 'gateway-experimental']),
  sync: new Set(['test', 'push', 'pull']),
  group: VCS_GROUP_SUBS,
  groups: VCS_GROUP_SUBS,
  budget: new Set(['status', 'set', 'clear', 'key']),
  api: new Set(['add', 'set', 'orgs', 'status', 'list', 'remove', 'test']),
  llm: new Set(['status', 'set', 'off', 'reset', 'test']),
  notify: new Set(['status', 'set', 'off', 'send', 'test']),
  jobs: new Set(['list', 'run', 'clear']),
  cost: new Set(['status', 'predict', 'by-project', 'rates', 'prices']),
  team: new Set(['list', 'publish', 'pull', 'members', 'add-member', 'remove-member']),
  policy: new Set(['list', 'allow', 'deny', 'remove', 'rm', 'default', 'check']),
  vault: new Set(['status', 'use', 'off']),
  route: new Set(['list', 'set', 'clear', 'arbitrage', 'explain']),
  cache: new Set(['status', 'purge']),
  swarm: new Set(['run', 'ping', 'drain', 'results', 'trust', 'untrust', 'trusted']),
  license: new Set(['status', 'trial', 'usage', 'activate', 'deactivate']),
  config: new Set(['list', 'get', 'set', 'unset']),
  versioning: new Set(['on', 'enable', 'off', 'disable']),
  pace: new Set(['hook', 'clear', 'note', 'run', 'install', 'uninstall', 'supervisor']),
  limit: new Set(['detect', 'switch', 'next', 'watch', 'status']),
  daemon: new Set(['run', 'start', 'stop', 'status', 'logs', 'ui', 'notices', 'clear']),
  memory: new Set(['check-dir', 'show', 'get', 'cat', 'remove', 'rm', 'audit']),
  dream: new Set(['schedule', 'unschedule', 'status']),
  conv: VCS_CONV_SUBS,
  conversations: VCS_CONV_SUBS,
  settings: new Set(['show', 'get', 'set', 'unset']),
  retention: new Set(['show', 'status', 'fix']),
  statusline: new Set(['install', 'uninstall', 'remove']),
  launcher: new Set(['alfred']),
  context: VCS_CONTEXT_SUBS,
  ctx: VCS_CONTEXT_SUBS,
  rules: new Set(['show', 'import', 'emit']),
  checkpoint: VCS_CHECKPOINT_SUBS,
  checkpoints: VCS_CHECKPOINT_SUBS,
  fleet: new Set([
    'init',
    'discover',
    'announce',
    'invite',
    'join',
    'push',
    'status',
    'switch',
    'send-account',
    'keys',
    'trust',
    'collect',
    'panel',
  ]),
  sessions: new Set([
    'share',
    'rebind',
    'backups',
    'empty',
    'archive',
    'unarchive',
    'archived',
    'distill',
    'compact',
    'assign',
    'unassign',
    'attribute',
    'export',
    'delete',
    'rm',
    'scrub',
    'edit',
  ]),
  threads: new Set([
    'list',
    'create',
    'add',
    'remove',
    'rm',
    'show',
    'get',
    'open',
    'continue',
    'where',
    'suggest',
    'mirror',
    'unmirror',
    'drop',
    'delete',
  ]),
  cowork: new Set(['resume']),
  chat: new Set(['get', 'search']),
  browser: new Set(['status', 'logout', 'capture', 'sync']),
  kiro: new Set([
    'apikey',
    'status',
    'show',
    'list',
    'capture',
    'save',
    'switch',
    'use',
    'usage',
    'import',
    'remove',
    'rm',
  ]),
  commandcode: VCS_CLI_SURFACE_SUBS,
  'command-code': VCS_CLI_SURFACE_SUBS,
  grok: VCS_CLI_SURFACE_SUBS,
  qwen: VCS_CLI_SURFACE_SUBS,
  kimi: VCS_CLI_SURFACE_SUBS,
  hermes: VCS_CLI_SURFACE_SUBS,
  droid: VCS_CLI_SURFACE_SUBS,
  amp: VCS_CLI_SURFACE_SUBS,
  kilocode: VCS_CLI_SURFACE_SUBS,
  qoder: VCS_SIMPLE_SURFACE_SUBS,
  antigravity: VCS_SIMPLE_SURFACE_SUBS,
  agy: VCS_SIMPLE_SURFACE_SUBS,
  chatgpt: VCS_CHATGPT_SUBS,
  codex: VCS_CHATGPT_SUBS,
  instance: VCS_INSTANCE_SUBS,
  inst: VCS_INSTANCE_SUBS,
  'claude-profiles': VCS_CLAUDE_PROFILES_SUBS,
  clp: VCS_CLAUDE_PROFILES_SUBS,
  skill: new Set(['agents', 'targets', 'add', 'sync', 'list', 'remove', 'rm']),
  proxy: new Set(['start', 'stop', 'status', 'stats', 'routes', 'explain']),
  cooldown: new Set(['clear', 'reset']),
  hook: new Set(['desktop-notice', 'install', 'uninstall', 'remove']),
  agent: new Set(['status', 'rehearse', 'abort', 'wait', 'ab']),
  mcp: new Set(['call', 'passwd', 'token']),
  autoswitch: new Set(['plan', 'service', 'install', 'uninstall', 'status']),
  failover: new Set(['setup', 'status', 'on', 'off', 'run', 'resume', 'verify']),
  run: new Set([
    'start',
    'list',
    'status',
    'logs',
    'wait',
    'stop',
    'light',
    'unlight',
    'prio',
    'critical',
    'heavy-wait',
    'orphans-at-risk',
    'serve',
    'install',
    'uninstall',
    'service',
  ]),
  ledger: new Set(['query', 'calls']),
  migrate: new Set(['export', 'import', 'manifest', 'doctor', 'push', 'pull']),
  transfer: new Set(['serve', 'push', 'pull', 'relay']),
};
const VCS_CTX_DECISION_SUBS = new Set(['add']);
const VCS_CTX_TASK_SUBS = new Set(['add', 'set']);
const VCS_CTX_SYNC_SUBS = new Set(['status', 'mode', 'export', 'check']);
const VCS_CONV_PROFANITY_SUBS = new Set(['status', 'list', 'install', 'remove']);
const VCS_CONV_WRITES_SUBS = new Set(['search', 'paths', 'status']);
const VCS_BACKUPS_RESTORE_SUBS = new Set(['restore']);
const VCS_ENTER_LEAVE_SUBS = new Set(['enter', 'leave']);
const VCS_SUBCOMMANDS_L2 = {
  'kiro apikey': new Set(['list', 'add', 'remove', 'rm', 'test', 'exec']),
  'autoswitch service': new Set(['install', 'refresh', 'status', 'uninstall']),
  'mcp token': new Set(['new', 'list', 'revoke']),
  'context decision': VCS_CTX_DECISION_SUBS,
  'ctx decision': VCS_CTX_DECISION_SUBS,
  'context task': VCS_CTX_TASK_SUBS,
  'ctx task': VCS_CTX_TASK_SUBS,
  'context sync': VCS_CTX_SYNC_SUBS,
  'ctx sync': VCS_CTX_SYNC_SUBS,
  'conv profanity-model': VCS_CONV_PROFANITY_SUBS,
  'conversations profanity-model': VCS_CONV_PROFANITY_SUBS,
  'conv writes': VCS_CONV_WRITES_SUBS,
  'conversations writes': VCS_CONV_WRITES_SUBS,
  'chatgpt backups': VCS_BACKUPS_RESTORE_SUBS,
  'chatgpt backup': VCS_BACKUPS_RESTORE_SUBS,
  'codex backups': VCS_BACKUPS_RESTORE_SUBS,
  'codex backup': VCS_BACKUPS_RESTORE_SUBS,
  'proxy routes': new Set(['init']),
  'run critical': VCS_ENTER_LEAVE_SUBS,
  'run heavy-wait': VCS_ENTER_LEAVE_SUBS,
};
function vcsLabel(cmd, rest) {
  const head = typeof cmd === 'string' && VCS_WORD.test(cmd) ? cmd : '';
  if (!head) return 'update';
  const words = [head];
  const args = Array.isArray(rest) ? rest : [];
  const l1 = Object.hasOwn(VCS_SUBCOMMANDS, head) ? VCS_SUBCOMMANDS[head] : null;
  if (!l1 || !args.length) return head;
  const sub1 = args[0];
  if (typeof sub1 !== 'string' || !sub1 || sub1[0] === '-' || !l1.has(sub1)) return head;
  words.push(sub1);
  const key2 = head + ' ' + sub1;
  const l2 = Object.hasOwn(VCS_SUBCOMMANDS_L2, key2) ? VCS_SUBCOMMANDS_L2[key2] : null;
  if (l2 && args.length > 1) {
    const sub2 = args[1];
    if (typeof sub2 === 'string' && sub2 && sub2[0] !== '-' && l2.has(sub2)) words.push(sub2);
  }
  return words.join(' ');
}

// Serialize every mutation across processes (double-fired alias, launcher app
// racing a terminal, two menus) so a switch can never interleave with another.
async function withLock(ctx, fn, resource) {
  if (resource) return await locked(ctx, fn, resource);
  ctx.askedAt = Date.now(); // when this command was given: it can wait long for the lock (desktopguard.js)
  ctx.afterLock = null;
  const r = await locked(ctx, fn);
  // What waits for a person runs without the lock: it can take minutes, and no other keyflip could work meanwhile.
  const later = ctx.afterLock;
  ctx.afterLock = null;
  if (later) await later();
  return r;
}

// The lock is held by a switch of the desktop app: say why this command does not start yet. On stderr, because the
// output of the command itself may be read by a program.
function sayLockWait(what) {
  process.stderr.write('⏳ ' + lock.waitLine(what) + '\n');
}

// The command that holds a lock now. held: its locks; said: the lines it printed, hidden: not shown yet (showHidden);
// yes: the answer it already has { key, agreed, inputs }; agreed: what a yes to its question covers (turnsAgreed);
// inputs: what it read (readInput, keyForRun); over: it ended.
const lockScope = new AsyncLocalStorage();
function heldScope() {
  const s = lockScope.getStore();
  return s && !s.over ? s : null;
}

// A command that holds a lock has a question for a person (confirm).
class AskFirst extends Error {
  constructor(question, key, scope) {
    super('a question is not asked under the lock');
    this.question = question;
    this.yes = { key: key, agreed: scope.agreed, inputs: scope.inputs };
  }
}

// No other keyflip waits for a person's answer: a question ends the run under the lock, before it changed anything. It is
// asked without the lock, and after a yes the command starts again under it and reads everything anew. The yes counts
// only for the very question, after the very same lines, that the person saw.
async function locked(ctx, fn, resource) {
  if (heldScope()) return await lockedOnce(ctx, fn, resource, null); // the outer one asks
  let yes = null;
  for (;;) {
    try {
      return await lockedOnce(ctx, fn, resource, yes);
    } catch (e) {
      if (!(e instanceof AskFirst)) throw e;
      if (!(await askYes(e.question))) {
        print('Cancelled — nothing was changed.');
        return undefined;
      }
      yes = e.yes;
    }
  }
}

// The text of a file, or of stdin for '-'. A pipe or a terminal gives its text only once, so the run after a question
// (locked) gets what the first one read.
function readInput(src) {
  const scope = heldScope();
  if (scope && scope.inputs.has(src)) return scope.inputs.get(src);
  const text = fs.readFileSync(src === '-' ? 0 : src, 'utf8');
  if (scope) scope.inputs.set(src, text);
  return text;
}

// Where this command keeps the Keychain key of the desktop app (safeStorageMemo), in memory only: the run after a
// question opens no second Keychain window.
const APP_KEY = Symbol('app key');
function keyForRun() {
  const scope = heldScope();
  if (!scope) return {};
  if (!scope.inputs.has(APP_KEY)) scope.inputs.set(APP_KEY, {});
  return scope.inputs.get(APP_KEY);
}

// A dry run writes nothing, so no entry in the history either (lockedOnce).
function onlyPlans() {
  const scope = heldScope();
  if (scope) scope.dryRun = true;
}

// The lines a second run said again before the question: shown after all when it takes another way.
function showHidden(scope) {
  if (!scope || !scope.hidden) return;
  scope.hidden = false;
  scope.said.forEach(writeLine);
}

// Run fn, which waits for a person or for a quiet moment, without the locks this command holds, and take them again. What
// was read before it can be old after it.
async function unlocked(fn) {
  const scope = heldScope();
  if (!scope) return await fn();
  showHidden(scope);
  const free = function () {
    return lockScope.exit(fn);
  };
  return await scope.held.reduce(function (inner, l) {
    return function () {
      return l.pause(inner);
    };
  }, free)();
}

// An entry in the change history for what this command did. It never breaks the command; but a history that stands still
// is said, once per run: undo and restore would not find this change.
let _missedSaid = false;
function keepHistory(ctx, label, opts) {
  try {
    _vcs.autoCommit(ctx, label, opts);
    const gap = _missedSaid ? null : _vcs.missed(ctx);
    if (!gap) return;
    _missedSaid = true;
    process.stderr.write('warning: this change is not in the change history (keyflip history): ' + gap.why + '\n');
  } catch {
    /* never break a mutation on versioning */
  }
}

async function lockedOnce(ctx, fn, resource, yes) {
  const l = await lock.acquire(ctx.configDir, { resource: resource, onWait: sayLockWait });
  const outer = heldScope();
  const inputs = yes ? yes.inputs : new Map();
  const scope = outer || { held: [], said: [], hidden: !!yes, yes: yes, agreed: null, inputs: inputs, over: false };
  scope.held.push(l);
  let ok = false;
  // A command refuses through fail() (exit code set, no throw). FAB-5439: a refused command writes
  // no history, so the exit code is watched for THIS call only and the caller's own is kept.
  const exitBefore = process.exitCode;
  process.exitCode = undefined;
  try {
    const r = outer ? await fn() : await lockScope.run(scope, fn);
    ok = true;
    return r;
  } finally {
    const refused = !!process.exitCode;
    if (!refused) process.exitCode = exitBefore;
    scope.held.pop();
    if (!outer) {
      showHidden(scope);
      scope.over = true;
    }
    // H3: version every successful mutation (best-effort, secrets git-ignored). Single
    // funnel point — the command label is stashed on ctx by main(). Before the lock goes: an `undo` that waits for it
    // would find no entry of this change yet and take back the one before.
    if (ok && !refused && !scope.dryRun) keepHistory(ctx, ctx._vcsLabel || resource || 'update');
    l.release();
  }
}

let VERSION = '0.0.0';
try {
  VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
} catch (e) {
  /* ignore */
}

// --json mode: stdout carries exactly one JSON object; human text goes to stderr.
let JSON_MODE = false;
const JSON_SCHEMA_VERSION = 1;

function writeLine(s) {
  (JSON_MODE ? process.stderr : process.stdout).write((s == null ? '' : s) + '\n');
}
function print(s) {
  const scope = heldScope();
  if (scope) scope.said.push(s);
  if (!scope || !scope.hidden) writeLine(s);
}
function jsonOut(obj) {
  if (!JSON_MODE) return;
  showHidden(heldScope());
  // A Keychain read that timed out or was skipped makes the answer incomplete: say which items were not read
  // (FAB-5184). The answer itself is still delivered, with the same exit code.
  const kc = _keychainwait.report(KEYCHAIN_MARK);
  let body =
    kc && obj && typeof obj === 'object' && !Array.isArray(obj) && obj.keychain === undefined
      ? Object.assign({}, obj, { keychain: kc })
      : obj;
  // The copies of desktop logins that this run replaced, whatever became of the command.
  const made = _desktoprestart.asidesOfRun;
  if (made.length) body = Object.assign({}, body, { asides: [...new Set((body.asides || []).concat(made))] });
  process.stdout.write(JSON.stringify(Object.assign({ schemaVersion: JSON_SCHEMA_VERSION }, body)) + '\n');
}
// Where this run's Keychain records start (main() sets it; an in-process caller may run main() more than once).
let KEYCHAIN_MARK = 0;
let keychainExitLine = false;
function sayUnreadKeychainOnExit() {
  if (keychainExitLine) return;
  keychainExitLine = true;
  process.once('exit', function () {
    const kc = _keychainwait.report(0);
    if (!kc) return;
    try {
      // writeSync: an async stderr write to a pipe can be lost at exit on macOS.
      fs.writeSync(
        2,
        'keyflip: the Keychain did not answer, so these items were not read: ' +
          kc.unread.join(', ') +
          '. This answer is incomplete.\n',
      );
    } catch {
      /* stderr is closed: the JSON field still says it */
    }
  });
}
function fail(msg, extra) {
  const safe = redact(String(msg == null ? '' : msg));
  logmod.log('error: ' + safe);
  showHidden(heldScope());
  if (JSON_MODE) jsonOut({ error: Object.assign({ message: safe }, extra || {}) });
  process.stderr.write(style.err('❌ ') + safe + '\n');
  process.exitCode = 1;
}
function failUsage(msg) {
  fail(msg);
  process.exitCode = 2;
}

// Accounts of a bundle that stay as they are because their saved login could not be read or copied (migrate.js).
function sayRefused(accounts) {
  (accounts.refused || []).forEach(function (m) {
    print('  ' + style.warn('⚠') + ' ' + m);
    process.exitCode = 1;
  });
}

// True/false when readable; null when the keychain is locked/unavailable.
function capturedCliSafe(ctx, name) {
  try {
    return !!ctx.store.getProfile(name);
  } catch (e) {
    return null;
  }
}

function usage() {
  print('keyflip ' + VERSION + ' — switch between Anthropic / Claude Code accounts (macOS, Linux, Windows)');
  print('');
  print('  keyflip                       interactive menu (↑/↓ + Enter; [t] shows threads — read-only)');
  print('  keyflip onboard [--manual] [--sso] [--console]   full first-run: sign in per account →');
  print('                                 capture + point CLI + browser at it + sync chats, then ask for');
  print('                                 the next ("p" = add an API-key provider; --sso = enterprise SSO)');
  print('  keyflip setup                 lighter wizard: log in in Claude, keyflip auto-detects &');
  print('                                 captures each account (no browser drive)');
  print('  keyflip login [name] [--email x] [--fresh|--manual] [--sso] [--console]   sign in via the');
  print('                                 official flow and capture it (isolated — current login NOT');
  print('                                 disturbed; a saved name takes only its own account; --fresh clears');
  print(
    '                                 the browser first; --manual pastes the code/URL; --sso = enterprise SSO; --console = Console acct)',
  );
  print('  keyflip login <name> --long-lived   one browser click for a ONE-YEAR CLI token (setup-token');
  print('                                 flow); switches use it when the normal login is dead.');
  print('                                 Inference-only: Remote Control / Claude in Chrome need a full login');
  print('  keyflip logout [--browser] [--desktop] [--close]   sign OUT of the live session(s) — saved accounts kept');
  print('  keyflip add [name] [--app]    save the account(s) you are logged into — Claude Code');
  print('                                 AND the desktop app, auto-detected. Once per account.');
  print('                                 (--app: desktop app only; name it if undetected;');
  print('                                  --dry-run: show what WOULD be saved and touch nothing, not even the');
  print('                                  Keychain: which account the app is on needs --read-keychain on a Mac;');
  print('                                  --as <slot>: save the app login into a slot that holds another email)');
  print('  keyflip <name|number>         switch EVERY surface to that account: CLI, desktop app');
  print("                                 and the browser's claude.ai session (asks before closing");
  print('                                 Claude; --restart = no prompt, --force = swap without closing,');
  print('                                 --force-after[=<seconds>] = wait for a working agent this long');
  print('                                 (60), then ask whether to cut it; no answer in 1 min = yes,');
  print('                                 --only cli|app|browser = just those surfaces; a browser that');
  print('                                 would lose its tabs is skipped unless --only browser/--browser,');
  print('                                 --instance tool/slug = restore the app login into an isolated');
  print('                                 clone instead of the base app, --dry-run = show the plan and');
  print('                                 touch NOTHING; the switch then reads itself back (--no-verify');
  print('                                 skips that, and --rollback-on-fail puts the previous account back)');
  print('  keyflip next [--strategy best|next-available|soonest-reset]');
  print('                                 rotate to the next account — or pick by remaining quota');
  print('  keyflip provider add <id|name> [--base-url <url>] [--key-file <f|-> | --key-file-ref <path>]');
  print('                                 save a 3rd-party endpoint; a catalog id (zai, kimi, deepseek,');
  print('                                 openrouter, ollama…) needs only the key — bare add = picker');
  print('  keyflip provider catalog       the preset endpoints (id, URL, models, docs)');
  print('  keyflip provider models <id>   ask the endpoint what models it serves (GET /v1/models)');
  print('  keyflip provider fork <src> <new> [--no-key]');
  print('                                 duplicate a provider config (copies its stored key unless --no-key)');
  print('  keyflip use <name>             route Claude Code to that provider (no restart);');
  print('                                 keyflip provider off = back to your subscription');
  print("  keyflip speedtest [name]       time a provider's endpoints, pick the fastest");
  print('  keyflip doctor [--history]    diagnose config, login and endpoint reachability');
  print('                                 (--history also scans every blob keyflip ever committed)');
  print('  keyflip freshness [--json]     how old every saved login is: CLI token + claude.ai sign-ins (28-day,');
  print('                                 human-only) and any "Sign in again" refusal (alias: age)');
  print("  keyflip test <provider> | --all   fire one real request to check one or all providers' auth");
  print(
    '  keyflip chains [account] [--tighten [--apply]]   what each login is made of, who can renew each part, and what is stale/shared/world-readable',
  );
  print('  keyflip usage --history        per-account usage trend + autoswitch/failover events');
  print(
    '  keyflip usage --providers      usage/limits across OTHER AI tools (Codex/Gemini/Cursor/Copilot/OpenRouter…) — the multi-provider monitor',
  );
  print('  keyflip quota [--json]         unified quota table across tools & pools (used first)');
  print(
    '  keyflip quota record <tool> <acct> <pool> --used N [--left N] [--resets ISO] --source ui|manual   record a manual/UI quota reading',
  );
  print('  keyflip pools [--fresh] [--json]   every quota pool on the machine in one reading (incl. Copilot, parked);');
  print('                                 a slow source answers from its last reading; --fresh waits for all of them');
  print(
    '  keyflip pools --burn-risk [--json]   only the resetting pools that are on course to reset unused (pace alarm)',
  );
  print(
    "  keyflip pools --compute [--line] [--json]   computing power only: Kaggle, Colab, this Mac's GPU and Neural Engine; --line = one line for a report",
  );
  print(
    '  keyflip pools usable <source>[:<account>] [--json]   answer from saved readings whether a pool can take a job now (no readers, no network)',
  );
  print('  keyflip pools pick <source> [--json]   the account that can take the next job (exit 0 its name, 1 none and');
  print('                                 why, 2 unknown source); kiro: the login, then the API key accounts');
  print('  keyflip pools parked [--json]  read only parked.json (no readers, no network)');
  print(
    '  keyflip pools park <key> (--until <iso> | --detect) [--reason <text>] --by <who>   mark an exhausted pool parked',
  );
  print('  keyflip pools unpark <key> --by <who>   clear a parked pool manually');
  print('  keyflip exceptions [--open] [--json]   list recorded agent exceptions');
  print(
    '  keyflip api <add|set|orgs|status|remove|test>   the monthly Claude Console API credit a Max/Team plan grants its linked org (Admin key reads usage; individual orgs track the balance by hand: `api set`)',
  );
  print('  keyflip backup [now|list|restore <n>|prune]   snapshot keyflip metadata (no secrets)');
  print('  keyflip history | undo | restore <ref>   git-versioned config: see/undo/roll back changes');
  print('  keyflip versioning [on|off]   toggle auto-versioning (ON by default; secrets never committed)');
  print(
    '  keyflip scrub-history [--apply] [--include-tracked]   find (and remove) secrets still reachable in the state-repo history',
  );
  print(
    '  keyflip secrets [list|tolerate <path> [--kind K]|untolerate <path>]   which of those findings are EXPECTED (silences the alarm, never the clean-up)',
  );
  print('  keyflip share <name> [--no-secrets]   make a keyflip:// link; import with `keyflip import`');
  print(
    '  keyflip mcpreg [add [--surfaces <ids|all>]|list [--json]|surfaces|enable|disable|import]   one MCP registry, projected into every agent keyflip can write',
  );
  print('                                 add <name> --url <url> [--transport http|sse] [--headers-helper <cmd>]:');
  print('                                 a remote server; enable <name> --local|--project [--dir D]: one project');
  print('  keyflip mcpreg set [<set> <server...> | list | show <set> | remove <set>]   named MCP sets for run --mcp');
  print('  keyflip gateway status | off   is the Claude DESKTOP app on a provider gateway; take it back off');
  print('                                 (experimental: keyflip desktop gateway-experimental <provider>)');
  print('  keyflip sync [push|pull|test] --url <webdav> --passphrase-file <f> [--allow-partial]');
  print('                                 encrypted cross-device sync');
  print('  keyflip migrate manifest | doctor [--json]   what an export would carry (names, present/missing, lengths)');
  print('  keyflip migrate import <file> --dry-run | --require-encrypted | --expect-bundle-id <id>   safe import');
  print('  keyflip migrate export/import <file> [--passphrase-file <f>]   move ALL accounts+providers+');
  print('                                 session transcripts to a new machine and MERGE (also: push/pull --url)');
  print(
    '                                 add --agents (memory) / --agent-config (MCP+settings, redacted) for other AI agents',
  );
  print("  keyflip agents                 list other agents' memory + config keyflip can carry (Cursor/Gemini/Codex)");
  print(
    '  keyflip fleet init --dir <shared-folder> | discover | invite | join | announce on|off | push | status | switch <machine> <acct> | send-account <acct> --to <machine> [--from <machine>] | collect | keys | trust <machine> | panel',
  );
  print('                                 discover = find machines on this LAN (announce ON by default)');
  print('                                 invite/join = pair a new machine with a one-time code (no silent trust)');
  print(
    '                                 manage ALL your machines from one screen (encrypted shared folder): remote switch, collect/distribute accounts, chat status, signed origin-auth',
  );
  print(
    '  keyflip transfer serve [--receive] | pull [<host>] --code X | push <host> --code X   LIVE device-to-device over the LAN',
  );
  print('                                 add --qr to `serve` to show a scannable QR of the pairing code');
  print(
    '  keyflip handover <account> [--close-old] [--wait <s>]  open a SECOND Claude window on that account without closing the first (macOS)',
  );
  print(
    '                                 reports what moves and what stays; --close-old closes the old app only once it is idle',
  );
  print(
    "  keyflip consolidate [--dry-run] [--watch] [--no-instances]  sync every account's chat index so each shows ALL conversations",
  );
  print(
    '                                 (base app + keyflip clone User Data stores; --dry-run prints the plan, --no-instances skips clones)',
  );
  print(
    '  keyflip sessions share [--dry-run]   the same sync; titles and archive state merge newest-rename-wins, archive sticky',
  );
  print('  keyflip sessions [--search T] [--here]   browse Claude Code conversations (all accounts)');
  print("  keyflip sessions rebind <old-path> <new-path>   re-link a project's chat history after you");
  print('                                 renamed/moved its folder (transcripts + desktop-app records)');
  print('  keyflip sessions archive <id|--older-than 30d> | unarchive <id> | archived');
  print(
    '                                 move old transcripts into keyflip (gzipped) and back — declutter, reversible',
  );
  print("  keyflip sessions backups [--apply]      find rebind's .keyflip-bak duplicates; --apply removes only");
  print('                                 ones proven byte-identical AND re-landed under another project key');
  print('  keyflip sessions empty [--apply]        list project folders holding no files at all (--apply prunes;');
  print('                                 memory-only / sidecar-only keys are reported, never removed');
  print(
    '  keyflip sessions export <id> [--format md|html|json|jsonl] [--out <file>]   export a chat as a clean, shareable doc',
  );
  print(
    "  keyflip foreign --list | <session-file> [--format md|html|json]   find/normalize ANOTHER agent's session (Cursor/opencode/Gemini/Qoder/Aider)",
  );
  print(
    '  keyflip sessions assign <id> <account>   continue a session AS another account (resume --run) — no profile switch',
  );
  print('  keyflip sessions attribute [--apply] [--min-confidence high|medium]  guess unassigned sessions from');
  print(
    "                                 keyflip's own switch timeline; --apply fills gaps only, never a stated assign",
  );
  print('  keyflip threads                  ONE name for the sessions that are the same task, across accounts');
  print('                                 (a thread stores POINTERS — ids/uuids — never a copy of your chat)');
  print('  keyflip threads create <slug> [--title "…"] | add <slug> <id> [--chat] [--account <name>]');
  print('  keyflip threads show <slug> [--timeline] [--md] [--mirror]   the whole thread as one merged view');
  print('  keyflip threads open <slug> [--run]   resume where the thread last stopped, as the account that owns it');
  print('  keyflip threads suggest            find work that is ALREADY split over 2+ accounts (no guessing ids)');
  print('  keyflip threads where <id> | remove <slug> <id> | drop <slug>   locate / unlink / forget the name');
  print('  keyflip sessions distill <id> [--to-claude]   summarize a chat into a durable keepsake (via `claude -p`)');
  print(
    '  keyflip sessions compact <id> [--apply]   shrink a transcript (elide bulky tool output; dry-run by default)',
  );
  print(
    "  keyflip memory [show <key>|audit [--apply|--drop-copies]|check-dir <dir> [--near 0.5]]    browse keyflip's distilled keepsakes or audit a memory directory",
  );
  print(
    '  keyflip recall "<query>" [--semantic] [--answer]   search your chats (BM25; --semantic = embeddings; --answer = `claude -p` synthesis)',
  );
  print("  keyflip conv [list|search|show|index|context|export|transfer|status]   EVERY local tool's chats in one");
  print('                                 shape: browse, search (BM25 + optional embeddings), build a RAG context');
  print('                                 block, export to Obsidian/MD/HTML/JSON, hand off to another AI tool');
  print(
    '  keyflip settings [show | get <k> | set <k> <v>]   view/edit ~/.claude/settings.json (rides `migrate` to other machines)',
  );
  print(
    '  keyflip retention [fix --confirm]   which apps delete their own chat history, and after how long; fix Claude Code',
  );
  print('  keyflip statusline install     show the active account + quota in the Claude Code prompt (status line)');
  print(
    '  keyflip panel [--open]         open a local web dashboard: accounts, quotas, providers, sessions, keepsakes',
  );
  print(
    '  keyflip menubar [--install]    menu-bar/tray plugin (macOS xbar/SwiftBar · Linux GNOME Argos/KDE kargos): glanceable account+quota, click-to-switch',
  );
  print(
    '  keyflip launcher alfred [--query <text> | --run <name> | --next]   Alfred Script Filter JSON and in-place switch/rotate (never closes apps)',
  );
  print('  keyflip dream [--older-than 30d] [--archive] [--apply]   consolidate old chats: distill (+ archive) them');
  print('  keyflip dream schedule [--at 03:00] | unschedule | status   run the dream nightly (launchd/cron)');
  print(
    '  keyflip resume <n|id> [--run] [--as <account>]   resume a session (in its dir; --as runs it under another account)',
  );
  print(
    '  keyflip send <id> "<message>" [--as <account>] [--fork]   inject a message into a session (steer/continue it headlessly)',
  );
  print('  keyflip cowork [--search T]    browse Claude desktop Cowork sessions (all accounts)');
  print('  keyflip chat [--as <acct>] [--limit N]        list claude.ai Chat (experimental)');
  print(
    '  keyflip chat get <short-id|title> [--as <acct>]  read one cloud conversation  (--flush: close/reopen the app to get a fresh cookie)',
  );
  print('  keyflip chat search "<words>" [--as <acct>]      find a cloud chat by title');
  print('  keyflip browser [status|logout|capture|sync]  BROWSER claude.ai account: capture saves it under an');
  print('                                 account (so `keyflip chat --as` can read it), sync restores one;');
  print('                                 logout clears it — the Claude extension follows this session by itself');
  print('  keyflip kiro apikey [add|list|test|remove]  Kiro API key (KIRO_API_KEY) references in the Keychain;');
  print(
    '                                 add --keychain-service <name> | --key-file -; --length to read bytes (off by default)',
  );
  print('                                 `kiro apikey exec <name> -- <cmd>` runs a command as that account');
  print('  keyflip kiro [status|list|capture|switch|check|usage]  KIRO CLI (Keychain) + IDE (~/.aws/sso/cache):');
  print('                                 capture both surfaces, switch with --dry-run/--force, read IDE');
  print('                                 usage; `kiro import <slug>` migrates keyflip:surface:kiro:* captures');
  print(
    '  keyflip qoder [status|list|capture|switch]  QODER slot: `keyflip qoder capture <name>` saves the signed-in account',
  );
  print('  keyflip antigravity [status|list|capture|switch|remove]  ANTIGRAVITY CLI (Keychain gemini/antigravity):');
  print('                                 capture/save current login, switch accounts, list saved ones');
  print('  keyflip chatgpt [status|list|capture|switch|refresh|backups]  CHATGPT.app + CODEX CLI share ONE');
  print('                                 login (~/.codex/auth.json): capture/switch/remove it, refresh in place');
  print('  keyflip commandcode [status|list|capture|switch|backups|restore|remove]  COMMAND CODE (`cmd`) — CLI +');
  print('                                 VS Code extension share ~/.commandcode/auth.json: capture, switch,');
  print('                                 undo a switch from its backups; the web dashboard is a separate login');
  print('  keyflip skill add <owner/repo|./dir|file.tgz>   install a skill into every agent here');
  print('                                 (`skill agents` lists targets, `skill sync|list|remove` follow up)');
  print('  keyflip proxy start [--wire] | stop | status | stats');
  print('                                 command-started failover proxy (429/5xx → next account; honors');
  print('                                 Retry-After, parks failing accounts, x-keyflip-* debug headers)');
  print('                                 `config set proxy.guard report|mask|block` checks requests for');
  print('                                 personal data and secrets before they leave (default: off);');
  print('                                 `config set proxy.translate true` lets OpenAI-style clients and');
  print('                                 providers work with Anthropic-style ones (not over a subscription);');
  print('                                 `config set proxy.cache true` answers a repeated request from disk');
  print('  keyflip cooldown [clear <acct>|--all]   per-account cooldown readout / reset');
  print('  keyflip tier [<acct> <tier|auto>]       subscription tier per account (Free≠Opus): what the');
  print('                                 proxy may route to, and a manual override when detection is wrong');
  print('  keyflip status                which account each surface is on (CLI + desktop app)');
  print('  keyflip verify [acct] [--usage|--live]  would switching there WORK right now? reads each');
  print('                                 surface back the way its own app does (token/cookie expiry, capture age)');
  print('  keyflip health [--json]       every login of every provider: kind, expiry, last renewal, renews');
  print('                                 without you or not, and the one next action (unknowns say why)');
  print('  keyflip state [--json]        what is going on now: accounts per tool, runner jobs + critical sections,');
  print('                                 a pending switch and why it waits, last 20 ledger events, health snapshot');
  print('  keyflip daemon start|stop|status|logs|ui   keyflipd: one launchd agent (dev.keyflip.daemon) runs the');
  print('                                 refresh daemon, the runner, the agent loop and the usage readers; its');
  print('                                 own model comes from keysmith/Ollama/a Claude API key, never a subscription');
  print('  keyflip ledger [--since 2h] [--tool T] [--kind K] [--owner X] [--account A]   query what keyflip did');
  print('  keyflip ledger calls [--days 30]       how often each command and MCP tool was used');
  print('  keyflip renew --long-lived <acct>      one click for a one-year CLI token (no more sign-ins)');
  print('  keyflip restore-capture <acct> --surface app|cli|browser [--from <date>] | --list');
  print('                                 put back a saved login from its dated backup (last 5 kept)');
  print('  keyflip refresh [acct|--all] [--due]   revive stored OAuth tokens while no Claude is holding them');
  print('                                 (--due is accepted; --all only contacts the token endpoint for accounts');
  print('                                 that are due within refresh.leadMinutes, default 60m)');
  print('  keyflip refresh --schedule | --unschedule | --schedule-status');
  print('                                 put `refresh --all --due` on a 15-min timer (launchd/cron): tokens');
  print('                                 expire (~8 h) on the calendar, not on the day you happen to switch');
  print('  keyflip refresh --daemon-start | --daemon-stop | --daemon-status');
  print('                                 run a continuous background daemon that checks expiry every 5 min;');
  print(
    '                                 proactively refreshes Antigravity and the live ChatGPT/Codex auth; Kiro uses reactive hash-check only',
  );
  print('  keyflip refresh --metrics      show refresh daemon statistics (checks, refreshes, failures per account)');
  print('  keyflip claude-profiles <list|create|launch|focus|kill|enable-all>');
  print('                                 manage isolated Claude Desktop instances per account (solves cookie expiry)');
  print('  keyflip list [--usage]        saved accounts; --usage adds 5h/7d quota per account');
  print('  keyflip remove <name|number>  delete a saved account');
  print('  keyflip autoswitch            watch usage; auto-swap the CLI account at a threshold');
  print('                                 (--threshold 95 --interval 60 --strategy next-available)');
  print(
    '  keyflip autoswitch install [--interval 300] [--copy-dir <dir>]   run it UNATTENDED (launchd/cron) — no terminal to keep open',
  );
  print('  keyflip failover setup|status|on|off   when EVERY account is over the threshold, keep working on the API');
  print('                                 through keysmith (surfaces: cli-launcher default, cli-settings opt-in;');
  print('                                 desktop & chrome never use the gateway)');
  print('  keyflip failover run [--force-gateway] [--print-command] [--] [claude args…]');
  print(
    '                                 launch Claude Code with gateway env in child process only (never settings.json)',
  );
  print('  keyflip failover resume <session-id|--last> [--desktop] [--yes] [--force-gateway] [--print-command]');
  print(
    '                                 resume a session in its cwd on the gateway (exits 3 if session pid is alive)',
  );
  print('  keyflip failover verify [--no-spend] [--deep] [--json]');
  print(
    '                                 read-only check of gateway, legs, modelIds, probes, leftovers, processes & tools',
  );
  print(
    '                                 keyflip autoswitch <status|uninstall|--once>   check/stop the service; --once = one tick',
  );
  print(
    '                                 keyflip autoswitch service <install|refresh|status|uninstall> [--copy-dir <dir>]   manage fixed service copy',
  );
  print(
    '                                 keyflip autoswitch plan [--assume name=pct[@ISO]]   what it would decide now and at the threshold (read-only)',
  );
  print('  keyflip link [name|--remove]  map this directory to an account for `run`');
  print(
    '  keyflip shell-init <bash|zsh|fish>   print a shell hook so `cd` auto-activates the pinned account (eval "$(keyflip shell-init zsh)")',
  );
  print(
    '  keyflip group [list|members <g>|tag <acct> <g…>|untag <acct> <g>]   tag accounts into pools; `next --group <g>` rotates within one',
  );
  print('  keyflip budget [status|set <acct> --5h N --7d N|clear <acct>]   usage ceilings + breach/near-breach alerts');
  print('  keyflip budget key [list|create <label> [--usd N|--try N] [--rpm N]|revoke <label>|');
  print(
    '                                 boost <label> --usd N|--try N --minutes N|--hours N]   virtual keys for the proxy:',
  );
  print(
    '                                 spend cap, request limit, temporary raise (API-key and local providers only)',
  );
  print(
    '  keyflip llm [status|set --provider claude|ollama|openai [--model M] [--base-url U] [--key-env NAME]|test [--timeout ms]|off]   what runs dream/distill/recall, and whose quota it burns (keys are named, never stored)',
  );
  print(
    '  keyflip notify [status|set --webhook URL --events a,b,c [--command PATH] [--no-command]|send --title T --body B [--open ADDR] [--group G]|test|off]   push alerts on quota/switch/fleet-reply/job-lost',
  );
  print(
    '  keyflip import-env [<file>] [--dry-run] [--env]   import provider endpoints from a .env file / the environment',
  );
  print('  keyflip log [--tail N] [--grep S] [--since ISO]   view the action/audit log');
  print(style.dim('  — orchestration / strategic layer —'));
  print(
    '  keyflip run-job "<prompt>" [--group g] [--strategy best]   run a prompt HEADLESS on the best-headroom account (isolated)',
  );
  print(
    '  keyflip jobs [list|run|clear] · keyflip fanout "<prompt>" --accounts a,b,c   job queue + same prompt across N accounts',
  );
  print(
    '  keyflip cost [status|predict <acct>|by-project|rates]  spend/utilization, time-to-limit, per-repo attribution, rate cards',
  );
  print(
    '  keyflip team <publish|pull|members|add-member|remove-member> --dir <shared> --pool <n> --passphrase-file <f>   encrypted team pool (roles)',
  );
  print(
    '  keyflip policy <list|allow|deny|remove|default|check> [--cwd D --account A]   constrain which account a directory may use',
  );
  print('  keyflip vault <status|use op|bw|vault|off>   store credentials in 1Password / Bitwarden / HashiCorp Vault');
  print(
    '  keyflip route <list|explain <model> [--strategy cost|latency|composite]|set <model> <provider>|clear|arbitrage on|off> · keyflip cache <status|purge>   model routing/arbitrage + response cache',
  );
  print('  keyflip post --to <webhook> [--status]   post status/events to a Slack/Discord/generic webhook');
  print(
    '  keyflip swarm <run|ping|drain --allow-exec|results|trust <machine>>   run a command across YOUR OWN enrolled fleet machines',
  );
  print('  keyflip config <get <key>|set <key> <val>|list|unset <key>>   centralized settings');
  print(
    '  keyflip surfaces [list]   detect which AI tools (Cursor/Gemini/Codex/Copilot/opencode/Aider) are present + their active account',
  );
  print(style.dim('  — context layer (portable project memory in .keyflip/) —'));
  print(
    '  keyflip context <init|status|show|decision add|task add|task set <id> <status>>   tool-independent project memory that travels with the repo',
  );
  print(
    '  keyflip context sync <status|mode <local|git|encrypted|company>|export|check>   what MAY leave the machine for a shared .keyflip/ package',
  );
  print(
    "  keyflip rules <show|import|emit --to claude|cursor|agents|gemini [--write]>   normalize this project's AI rule files into one model, re-emit per tool",
  );
  print('  keyflip checkpoint <list|create --summary "…"|latest|show <id>>   git-bound session-boundary snapshots');
  print(
    '  keyflip handoff [--to <claude|cursor|kiro|opencode|windsurf|generic>]   print a CONTINUE-PROMPT so a NEW tool can resume this project',
  );
  print(
    '  keyflip ui                    full-screen TUI: accounts, provider usage (u), fleet (f), + a command PALETTE (p) — no commands to memorize',
  );
  print(
    '  keyflip codexbar              bridge to a locally-installed CodexBar usage monitor (aligns tracked providers; reads no secrets)',
  );
  print(
    '  keyflip brain "<intent>"      OPT-IN: plain-language intent → a proposed plan of keyflip steps you approve one-by-one',
  );
  print(
    '                                 (needs KEYFLIP_BRAIN=1 + GEMINI_API_KEY; only PROPOSES — never runs anything on its own)',
  );
  print('  keyflip license <status|trial|usage|activate <file>>   offline license (open-core; paid tiers)');
  print(
    '  keyflip agent <status [--json]|rehearse [--to <acct>] [--dry-run]|abort|ab>   Desktop switch agent control, rehearsal & A/B replay',
  );
  print(
    '  keyflip hook <desktop-notice|install --desktop-notice|uninstall --desktop-notice>   Claude Code pre-restart warning hook',
  );
  print('  keyflip run <name> [-- args]  PARALLEL session: run Claude as that account in THIS');
  print('                                 terminal only (asks first; --no-share = bare profile)');
  print('  keyflip run [<name>] --mcp <set> [-- args]   Claude with only the MCP servers of that set (no name and no');
  print('                                 linked directory: the current login); also run --owner … and run-job');
  print(
    '  keyflip run --owner <tool>:<name> [--critical-lock P] [--critical] [--cwd D] [--log F] [--label L] -- <cmd>',
  );
  print('                                 a long job under the keyflip runner, OUTSIDE every agent app (survives a');
  print('                                 switch quitting the app); run list|status|logs|wait|stop|critical <id>,');
  print('                                 run orphans-at-risk [--tool T], run install|service (launchd agent)');
  print('  keyflip add <name> --token <file|->   headless import of a raw credential (asks first;');
  print('                                 --force for scripts; NEVER pass the token as an argument)');
  print('  keyflip export [file|-]       back up saved accounts to a file (contains secrets!)');
  print('  keyflip import <file|->       restore accounts from an export (--force overwrites)');
  print('  keyflip mcp [--setup|--register]  MCP server over stdio for agents (--register wires it');
  print('                                 into Claude Code + Desktop with absolute paths)');
  print('  keyflip mcp --http [--port N] [--tools readonly|all|<names>] [--public-url URL]');
  print('                                 remote MCP (Streamable HTTP, OAuth login, 127.0.0.1 only;');
  print('                                 --tool-content also sends what tools were given and printed)');
  print('  keyflip mcp passwd | token new|list|revoke   remote MCP login password / static bearer tokens');
  print('  keyflip install-skill         install the keyflip skill into every agent on this machine');
  print('  keyflip upgrade               update keyflip itself (auto-detects install method)');
  print('  keyflip reset [--soft] [--logout [--no-desktop]]   FACTORY reset: DELETE all keyflip data');
  print('                                 (--soft keeps accounts, clears only runtime state;');
  print('                                 --logout signs out CLI+browser+desktop, --no-desktop keeps desktop)');
  print('  keyflip uninstall [--purge]   remove keyflip from this machine (auto-detects install;');
  print('                                 --purge also deletes saved data + Keychain items)');
  print('');
  print('Global flags: --json (machine-readable stdout)   --debug (verbose log to stderr + file)');
  print('Tokens stay in the OS credential store; ~/.claude/projects history is account-independent.');
}

// Read a secret from the TTY without echoing it (prompt on stderr).
function promptHidden(question) {
  return new Promise(function (resolve) {
    const rl = _readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    let muted = false;
    const realWrite = rl._writeToOutput ? rl._writeToOutput.bind(rl) : null;
    rl._writeToOutput = function (s) {
      if (muted) {
        process.stderr.write('*');
      } else if (realWrite) {
        realWrite(s);
      }
    };
    process.stderr.write(question);
    muted = true;
    rl.question('', function (a) {
      muted = false;
      process.stderr.write('\n');
      rl.close();
      resolve(a || '');
    });
  });
}

// `about`: what the question is about when its text does not say it (the account a switch goes to). A command under a lock
// asks at most one question, before it changes anything (see locked).
async function confirm(question, about) {
  const scope = heldScope();
  if (!scope) return await askYes(question);
  const key = JSON.stringify([scope.said, question, about || null]);
  if (scope.yes && scope.yes.key === key) {
    scope.said = [];
    scope.hidden = false;
    scope.yes = null;
    return true;
  }
  showHidden(scope);
  throw new AskFirst(question, key, scope);
}

function askYes(question) {
  return new Promise(function (resolve) {
    // Prompt goes to stderr so it never pollutes stdout (keeps the --json contract:
    // stdout carries only the single JSON object).
    const rl = _readline.createInterface({ input: process.stdin, output: process.stderr });
    rl.question(question, function (a) {
      rl.close();
      resolve(/^y(es)?$/i.test((a || '').trim()));
    });
  });
}

// Read one line with the echo muted, reusing an EXISTING readline interface — so we
// never open a second reader on the same stdin (which would fight the caller's rl).
// Needs a terminal; callers (the onboard wizard) already guard on process.stdin.isTTY.
function askHidden(rl, question) {
  return new Promise(function (resolve) {
    const realWrite = rl._writeToOutput ? rl._writeToOutput.bind(rl) : null;
    let muted = false;
    rl._writeToOutput = function (s) {
      if (muted) {
        process.stderr.write('*');
      } else if (realWrite) {
        realWrite(s);
      }
    };
    process.stderr.write(question);
    muted = true;
    rl.question('', function (a) {
      muted = false;
      rl._writeToOutput = realWrite;
      process.stderr.write('\n');
      resolve(a || '');
    });
  });
}

// ---- #38 SWITCH PREFLIGHT ---------------------------------------------------------------------
// The facts live in src/switchfacts.js (shared with the MCP switch tool, so an agent and a terminal
// read the same machine); everything below is the rendering and the recovery, which belong to the CLI.
const SWITCH_MODE_LABEL = {
  'already-active': 'already active — the CLI and desktop app are on this account; nothing to move there',
  'app-only': 'the CLI is already on this account; only the desktop app login would move',
  'browser-only': "only the browser's claude.ai session would move",
  restart: 'full switch: Claude is quit, the logins move, Claude reopens',
  'in-place': 'full switch WITHOUT closing Claude (--force) — the app can still fight it',
  plain: 'full switch while Claude is closed',
  refuse: 'BLOCKED — this switch would not run as things stand',
};

// The first line of the plan. `mode` alone does not say why a surface stays: with --only it was left out, and the
// app's account can be a guess.
function switchModeLabel(plan, f, surfaces) {
  const sf = surfaces && surfaces.only ? surfaces : { cli: true, app: true };
  const cliOn = !!(f.email && f.email === f.activeCliEmail);
  const cliStays = cliOn
    ? 'the CLI is already on this account'
    : (f.activeCliEmail ? 'the CLI stays on ' + f.activeCliEmail : 'the CLI stays logged out') +
      ' (left out by --only)';
  if (sf.app && !sf.cli) {
    if (plan.mode === 'app-only') return 'the desktop app login would move; ' + cliStays;
    if (plan.mode === 'already-active')
      return 'already active — the desktop app is on this account; nothing to move there; ' + cliStays;
  }
  if (sf.cli && !sf.app && plan.mode === 'in-place')
    return 'the CLI login would move in place; the desktop app is not touched (left out by --only)';
  if (plan.mode === 'already-active' && !(sf.cli && sf.app && f.appActiveProfile === f.target && !f.appUnconfirmed))
    return (
      'already active — the CLI is on this account; ' +
      (sf.app && f.appCaptured && f.appUnconfirmed ? 'the desktop app was not checked' : 'nothing to move there')
    );
  return SWITCH_MODE_LABEL[plan.mode] || plan.mode;
}

// Render the plan. The labels are literal ("write:" / "skip:" / "warn:" / "block:") so `--dry-run`
// output is greppable and testable, and because a plan you have to interpret is a plan you distrust.
async function dryRunReport(ctx, name, em, opts) {
  const f = await _switchfacts.collect(ctx, name, opts);
  const plan = _switchplan.build(f, opts);
  print(
    style.bold('dry run') +
      ' — ' +
      style.dim('nothing was changed') +
      '  target: ' +
      style.bold(em || name) +
      '  ' +
      style.dim('(profile: ' + name + ')'),
  );
  print('  ' + switchModeLabel(plan, f, opts.surfaces));
  if (f.targetState)
    print(
      '  ' +
        style.dim('target reads as') +
        ': ' +
        (f.targetState === 'ok'
          ? style.ok(verifymod.HEADLINE[f.targetState])
          : f.targetState === 'warn'
            ? style.warn(verifymod.HEADLINE[f.targetState])
            : f.targetState === 'fail'
              ? style.err(verifymod.HEADLINE[f.targetState])
              : style.dim(verifymod.HEADLINE[f.targetState])) +
        (f.targetDetail ? ' — ' + f.targetDetail : ''),
    );
  plan.writes.forEach(function (w) {
    print('  ' + style.ok('write:') + ' ' + w);
  });
  plan.skips.forEach(function (s) {
    print('  ' + style.dim('skip:') + '  ' + s);
  });
  plan.warns.forEach(function (w) {
    print('  ' + style.warn('warn:') + '  ' + w);
  });
  plan.blockers.forEach(function (b) {
    print('  ' + style.err('block:') + '  ' + b);
  });
  // The switch gate (switchgate.js): a switch that quits Claude Desktop first waits for its critical jobs.
  let gatePlan = null;
  const touchesApp = !(opts.surfaces && opts.surfaces.only) || !!(opts.surfaces && opts.surfaces.app);
  if (touchesApp) {
    try {
      gatePlan = _switchgate.plan(ctx, 'claude-desktop');
      print('  ' + (gatePlan.decision === 'wait' ? style.warn('gate:') : style.dim('gate:')) + '  ' + gatePlan.text);
    } catch (e) {
      gatePlan = null;
    }
  }
  if (plan.needsConfirm)
    print(
      '  ' +
        style.dim(
          'note:  this switch closes Claude, so the real run asks you to confirm first (--restart answers it).',
        ),
    );
  if (JSON_MODE)
    jsonOut({
      dryRun: true,
      target: name,
      email: em || null,
      mode: plan.mode,
      verify: { state: f.targetState, detail: f.targetDetail, checks: f.targetChecks },
      plan: {
        writes: plan.writes,
        skips: plan.skips,
        warns: plan.warns,
        blockers: plan.blockers,
        wouldQuit: plan.wouldQuit,
      },
      gate: gatePlan
        ? {
            decision: gatePlan.decision,
            text: gatePlan.text,
            limitSeconds: gatePlan.limitSeconds,
            blocking: gatePlan.blocking.map(function (b) {
              return { id: b.id, owner: b.owner, lock: b.lockLabel, reasons: b.reasons };
            }),
            atRisk: gatePlan.atRisk,
          }
        : null,
    });
  else print(style.dim('  ↳ run the same command without --dry-run to actually switch.'));
  return plan.mode === 'refuse' ? 1 : 0;
}

// Put the machine back as far as keyflip CAN. `keyflip undo` does not apply here: it reverts the
// metadata git repo and never touches a credential store, so the only recovery is to switch back the
// way a switch works. Restoring the app login needs Claude closed, so it is quit and reopened — only
// on a platform where keyflip can do that; otherwise the CLI is restored and the user is told exactly
// what is left.
// openedAt: when the app was opened with the login that is taken back. asked: { force, sw } of a switch that asks about
// working agents.
async function rollbackToPrevious(ctx, scope, targetName, openedAt, asked) {
  const done = { cli: null, app: null, notes: [] };
  if (scope.cli) {
    const emPrev = profiles.email(ctx.configDir, scope.cli);
    const did = core.performSwitch(ctx, scope.cli);
    done.cli = scope.cli;
    if (did && did.note) done.notes.push(did.note);
    print(
      '  ↳ rolled the CLI back to ' +
        (emPrev || scope.cli) +
        (did && did.cli ? '' : ' (no captured login for it — best effort)'),
    );
  }
  if (scope.app) {
    let quitForThis = false;
    if (appctl.isDesktopAppUp(ctx.platform) && appctl.canManageApp(ctx.platform)) {
      const a = asked || { sw: { target: targetName } };
      const mayCut = async function () {
        const r = await _forceafter.cut(ctx, a.force, a.sw, () => _desktoprestart.workingSessions(ctx));
        if (r.again) return _forceafter.KEPT;
        print('Quitting Claude to restore its login...');
        return null;
      };
      const quitRes = await quitClaudeApp(ctx, { target: scope.app }, mayCut);
      if (quitRes && quitRes.inTurn) {
        done.notes.push(
          "the desktop app is still on '" +
            targetName +
            "': a Claude session works there and was not cut. When it is done: keyflip " +
            scope.app +
            ' --restart',
        );
        return done;
      }
      if (quitRes && quitRes.held) done.notes.push(quitRes.message);
      else {
        await waitForQuit(ctx);
        quitForThis = true;
      }
    }
    if (appctl.isDesktopAppUp(ctx.platform)) {
      done.notes.push(
        "the desktop app is still on '" + targetName + "' — quit Claude and run: keyflip " + scope.app + ' --restart',
      );
    } else if (openedAt && _appsignin.isNew(ctx, { since: openedAt })) {
      // Quitting wrote the app's cookies: a person signed in there meanwhile, and that sign-in is saved nowhere yet.
      done.notes.push('you signed in in Claude meanwhile, so its login was left as it is');
    } else {
      const a = await switchDesktopLogin(ctx, scope.app, { rollback: true });
      if (a && a.ok) {
        done.app = scope.app;
        print('  ↳ rolled the desktop app login back to ' + scope.app + '.');
      } else done.notes.push('the desktop app login could not be restored (' + ((a && a.reason) || 'failed') + ')');
    }
    if (quitForThis) appctl.openClaude(ctx.platform);
  }
  return done;
}

// held: a further run of a switch with --force-after, once the working agents are done or may be cut:
// { appKey, sw: the switch its question belongs to, owners: whose jobs the gate waited for, cut: [sessions cut so far] }
async function cmdSwitch(ctx, rest, held) {
  const args = rest;
  const forceAfter = _forceafter.parse(rest);
  if (forceAfter.error) return fail(forceAfter.error);
  rest = forceAfter.rest;
  const arg = rest[0];
  if (!arg)
    return fail(
      'usage: keyflip <name|number> [--restart|--force|--force-after[=<seconds>]] [--only cli|app|browser] [--browser] [--instance tool/slug] [--dry-run] [--no-verify] [--rollback-on-fail]',
    );
  const force = rest.indexOf('--force') !== -1;
  // --force-after: Claude is closed, and a working agent is waited for only so long. The question whether to cut it
  // is the one that matters, so there is no other one before it.
  const waitFor = forceAfter.seconds;
  if (waitFor !== null && force)
    return fail('--force leaves Claude open and --force-after closes it: give only one of them.');
  const autoYes =
    waitFor !== null || rest.indexOf('--restart') !== -1 || rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;
  const agents =
    waitFor === null
      ? undefined
      : _forceafter.create(ctx, {
          seconds: waitFor,
          // The question is written to stderr: without a terminal there nobody would see it.
          terminal:
            process.stdin.isTTY && process.stderr.isTTY && !JSON_MODE
              ? { input: process.stdin, output: process.stderr, createInterface: _readline.createInterface }
              : null,
          notify: async function (message) {
            print('  ↳ ' + message);
            const r = await _desktoprestart.notifyLoud(ctx, 'desktop-restart', message);
            // The line above is seen on a terminal; in a log or in a pipe nobody may read it in time.
            const seen = (JSON_MODE ? process.stderr : process.stdout).isTTY;
            return { sent: !!seen || !!(r && r.sent) };
          },
        });
  // A switch moves EVERY surface by default (CLI login, desktop-app login, browser claude.ai
  // session); `--only` narrows it on purpose. `--browser` predates that default and now means "the
  // browser too, even if closing it loses its tabs" — the explicit consent the default leg lacks.
  const surfaces = parseSurfaces(rest);
  if (surfaces.error) return fail("--only takes cli, app or browser (comma-separated), not '" + surfaces.error + "'");
  const explicitBrowser = rest.indexOf('--browser') !== -1 || (surfaces.only && surfaces.browser);
  const syncBrowser = surfaces.browser;
  // #38: --dry-run plans without touching anything; --no-verify skips the read-back that every switch
  // does by default; --rollback-on-fail opts into putting the previous account back when that
  // read-back says the switch did not produce a usable machine. (NOT --force, which already means
  // "swap in place without closing the app".)
  const dryRun = rest.indexOf('--dry-run') !== -1 || rest.indexOf('--plan') !== -1;
  if (dryRun) onlyPlans();
  const noVerify = rest.indexOf('--no-verify') !== -1;
  const rollbackOnFail = rest.indexOf('--rollback-on-fail') !== -1;

  // Parse --instance <tool>/<slug> or --instance=<tool>/<slug>
  let instanceTarget = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--instance') {
      instanceTarget = rest[i + 1] || '';
      break;
    } else if (String(rest[i]).indexOf('--instance=') === 0) {
      instanceTarget = String(rest[i]).slice(11);
      break;
    }
  }
  let instanceUserDataDir = null;
  if (instanceTarget) {
    const parts = instanceTarget.split('/');
    if (parts.length !== 2)
      return fail("--instance must be tool/slug (e.g. claude/work), got '" + instanceTarget + "'");
    const [tool, slug] = parts;
    const inst = instances.getInstance(tool, slug, ctx.instancesBase);
    if (!inst) return fail("no such instance: '" + instanceTarget + "' (see: keyflip instance list)");
    instanceUserDataDir = inst.userDataDir;
  }

  const name = core.resolveProfile(ctx, arg);
  if (!name) return fail("no such profile: '" + arg + "' (see: keyflip list)");
  const em = profiles.email(ctx.configDir, name);
  const sw = (held && held.sw) || _forceafter.newRun(name); // what a question about working agents belongs to
  let cutAgents = (held && held.cut) || [];
  // What a switch that stops here has done.
  const unchanged = () =>
    cutAgents.length
      ? 'no login was changed, but ' + cutAgents.length + ' working session(s) had been cut'
      : 'nothing was changed';
  // P2: learn whose login is live (profile endpoint, once per token) BEFORE the outgoing token is
  // preserved — so it is saved under the account it belongs to, not under the label.
  if (!dryRun) await core.prepareSwitch(ctx);

  // What was live BEFORE anything is written. This snapshot is the only recovery path there is —
  // `keyflip undo` reverts the metadata git repo, never a credential store — so it has to be taken
  // first, and it is what --rollback-on-fail works from.
  let prevCli = null;
  function readPrevCli() {
    prevCli = null;
    try {
      const curEmail = core.currentEmail(ctx);
      if (curEmail)
        profiles.list(ctx.configDir).forEach(function (n) {
          if (!prevCli && profiles.email(ctx.configDir, n) === curEmail) prevCli = n;
        });
    } catch (e) {
      /* best-effort: a rollback simply won't be offered */
    }
  }
  readPrevCli();

  if (dryRun)
    return await dryRunReport(ctx, name, em, {
      autoYes: autoYes,
      force: force,
      browser: syncBrowser,
      explicitBrowser: explicitBrowser,
      surfaces: surfaces,
    });

  // This command waited for the lock, and the person chose another account for the app after they gave it.
  const other =
    surfaces.app && !instanceUserDataDir ? _guard.newerChoice(ctx, { target: name, asked: ctx.askedAt }) : null;
  if (other) return fail(other.reason + ', so ' + unchanged() + '. To switch anyway, run the command again.');

  // Which account the app is on, read once for the whole switch (a dry run asks for no Keychain access). Unless it
  // is confirmed it is a guess: good enough to go and switch, never to say that the app is already there.
  const appKey = held ? held.appKey : keyForRun(); // the Keychain key of this switch: one answered dialog is enough
  const appRead = liveAppLogin(ctx, appKey);
  const prevApp = appRead.profile;
  const appIsOn = function (n) {
    return appRead.confirmed && appRead.profile === n && !appauth.switchUnfinished(ctx);
  };
  // "Already there" is a choice too when a person at a terminal says it: a switch of the app to another account that is
  // under way gives way to it. A script that asks every hour would hold the app here for ever.
  const personAsks = !!process.stdin.isTTY && !JSON_MODE;
  const staysHere = function () {
    if (personAsks && appIsOn(name) && !instanceUserDataDir)
      _desktophold.recordManual(ctx, name, { by: 'cli', asked: ctx.askedAt });
  };

  // The browser leg, shared by every branch below (see browserswitch.js).
  async function browserLeg() {
    const br = ctx.browser || _browser;
    const supported =
      br && typeof br.supported === 'function' ? br.supported(ctx.platform) : _browser.supported(ctx.platform);
    if (!supported) return null;
    try {
      const res = await _browserswitch.align(ctx, name, {
        explicit: explicitBrowser,
        browser: ctx.browser,
        verify: ctx.verifyBrowser !== undefined ? ctx.verifyBrowser : ctx.verify,
        fetch: ctx.fetch,
        run: ctx.run,
        sleep: ctx.sleep,
        restoresTabs: ctx.restoresTabs,
      });
      if (!JSON_MODE) printBrowserLeg(name, em, res);
      if (hasBrowserAuthFailure(res) && !process.exitCode) process.exitCode = 1;
      return res;
    } catch (e) {
      return null; // best-effort — never fail a switch on the browser leg
    }
  }
  const browserJson = function (res) {
    return res
      ? {
          synced: res.synced,
          already: res.already,
          skipped: res.skipped,
          unverified: res.unverified || [],
          asides: res.asides || [],
        }
      : undefined;
  };

  // --only browser: nothing but the browser's claude.ai session moves.
  if (surfaces.only && !surfaces.cli && !surfaces.app) {
    const res = await browserLeg();
    const verified = res ? (res.synced || []).concat(res.already || []) : [];
    const unverified = res && Array.isArray(res.unverified) ? res.unverified : [];
    const authFailed = hasBrowserAuthFailure(res);
    const br = ctx.browser || _browser;
    const supported =
      br && typeof br.supported === 'function' ? br.supported(ctx.platform) : _browser.supported(ctx.platform);
    if (!res || (!verified.length && !unverified.length)) {
      if (!supported) return fail('browser session switching is supported on macOS and Windows only for now.');
      if (res && !res.skipped.length)
        print('No Chromium browser with a claude.ai cookie jar was found — nothing to switch.');
      jsonOut({ switched: null, browser: browserJson(res) });
      process.exitCode = 1;
      return 1;
    }
    if (verified.length)
      print(
        style.ok('✅') + ' Browser claude.ai is on: ' + emailDomainLabel(name, em) + ' (' + verified.join(', ') + ')',
      );
    jsonOut({
      switched: verified.length ? { name: name, domain: emailDomain(em) || null } : null,
      cliSwitched: false,
      appSwitched: false,
      browser: browserJson(res),
    });
    if (authFailed) {
      if (!process.exitCode) process.exitCode = 1;
      return 1;
    }
    return;
  }

  // Did THIS switch reopen the desktop app? Only then is it worth waiting to see whether
  // the app came back signed in (see verifyAppRelogin). Holds the reopen time (epoch ms) — the
  // stale-sign-in watch reads only log lines written after it.
  let appReopened = 0;

  // Did claude.ai accept the saved desktop sign-in after the app was opened with it? null = not checked. A switch
  // is only called one once this is known.
  let signedIn = null;
  // The account was live already, and its saved login took the place of the live one (stayCli).
  let cliTook = false;
  async function checkSignIn(appl) {
    if (!appReopened || !appl || !appl.ok || instanceUserDataDir) return;
    if (!(await waitForOpen(ctx))) {
      // Its cookies lie there untouched, which says nothing about the sign-in.
      appReopened = 0;
      print('  ' + style.warn('⚠') + ' Claude did not open again. Open it yourself.');
      return;
    }
    print('  ↳ ' + style.dim('checking that Claude accepts the saved sign-in (about half a minute)...'));
    signedIn = await verifyAppRelogin(ctx, { since: appReopened });
    _appsignin.noteVerdict(ctx, name, signedIn);
  }

  // The app shows its sign-in screen. The person at the terminal signs in there, and keyflip saves it: the
  // Keychain key this switch already asked for is used again, so no further window opens.
  const signInWait = ctx.signInWaitMs !== undefined ? ctx.signInWaitMs : process.stdin.isTTY && !JSON_MODE ? 300000 : 0;
  // Runs after the switch is over and its lock is released (withLock). `mine`: only the refused sign-in made this
  // switch exit 1.
  async function saveManualSignIn(mine) {
    print('     Waiting until you are signed in there, then keyflip saves it (Ctrl+C stops waiting).');
    const got = await _appsignin.waitAndSave(ctx, {
      keyMemo: appKey,
      since: appReopened,
      timeoutMs: signInWait,
      stepMs: ctx.signInStepMs,
      guard: async function (save) {
        const l = await lock.acquire(ctx.configDir);
        try {
          return save();
        } finally {
          l.release();
        }
      },
    });
    if (got.result === 'refreshed') {
      _desktoprestart.writeDesktopAccountCache(ctx, got.account);
      if (mine && got.account === name) process.exitCode = 0;
      print(
        style.ok('✅') +
          ' Signed in, and saved: the desktop app is on ' +
          emailDomainLabel(got.account, profiles.email(ctx.configDir, got.account)),
      );
    } else if (got.result === 'not-saved')
      print(
        '  ' +
          style.warn('⚠') +
          ' You signed in to an account keyflip has not saved. To save it: ' +
          style.bold('keyflip add <new name> --app'),
      );
    else print('     Not saved yet. Once you are signed in: ' + style.bold('keyflip add ' + name + ' --app'));
  }

  // The success line of a move that left the CLI out: which surface moved, and where the CLI still is.
  function printAppMoved() {
    if (signedIn === false) return;
    const cliNow = core.currentEmail(ctx);
    const stays = em && cliNow && cliNow.toLowerCase() !== em.toLowerCase() ? ' (the CLI stays on ' + cliNow + ')' : '';
    print(style.ok('✅') + ' Switched the desktop app to: ' + (em || name) + stays);
  }

  // `first`: what has to be done for the CLI once the questions are answered; false stops the switch.
  async function switchAppViaAgent(first) {
    const appRunning = appctl.isDesktopAppRunning(ctx.platform);
    if (appRunning) {
      if (!appctl.canManageApp(ctx.platform))
        return fail('Claude is open — close it first (it cannot be auto-closed on this OS), or --force.');
      if (!autoYes) {
        if (!process.stdin.isTTY)
          return fail('Claude is open. Re-run with --restart to close & reopen it, or quit it yourself first.');
        const ok = await confirm('Claude is open and will be closed to switch its login. Continue? [y/N] ', name);
        if (!ok) {
          print('Cancelled — nothing was changed.');
          return;
        }
      }
    }
    if (first && !(await first())) return;
    if (appRunning)
      print('Switching the desktop app through the agent (waits for a quiet moment, then quits Claude)...');
    const out = await unlocked(function () {
      return _desktoprestart.switchViaAgent(ctx, name, {
        keyMemo: appKey,
        force: agents,
        asked: ctx.askedAt,
        person: personAsks,
        onDeferred: function (why) {
          print('  ↳ ' + why);
        },
        onAside: printAside,
      });
    });
    if (out.alreadyOn) {
      print("The desktop app is already on '" + (em || name) + "'.");
      const res = surfaces.browser ? await browserLeg() : null;
      jsonOut({ alreadyActive: { name: name, email: em }, browser: browserJson(res) });
      return;
    }
    if (out.state === 'restarted' || out.state === 'applied' || out.state === 'sign-in-needed') {
      if (out.state !== 'applied') {
        appReopened = Date.now() - (_appsignin.WATCH_STEPS + 5) * 1000; // the agent watched the sign-in since then
        signedIn = out.state === 'restarted';
      }
      if (out.reason && signedIn !== false) print('  ' + style.warn('⚠') + ' ' + out.reason);
      if (signedIn !== false)
        print(
          '  ↳ switched the Claude desktop-app login' +
            (out.state === 'restarted' ? ' (agent: quit, swap, reopen, verify)' : '') +
            '.',
        );
      printAppMoved();
      await emitSwitched({ cli: false }, { ok: true }, null);
      return;
    }
    const why = out.reason || out.state;
    const wereCut = out.cutSessions ? out.cutSessions + ' working session(s) had been cut.' : '';
    const none = cliTook
      ? ' Only the CLI login was changed'
      : wereCut
        ? ' No login was changed'
        : ' Nothing was changed';
    const unchanged = none + (wereCut ? ', but ' + wereCut : '.');
    if (out.state === 'deferred')
      return fail(
        'The desktop switch is still waiting (' +
          why +
          '). It stays recorded as pending; see: keyflip agent status.' +
          unchanged,
      );
    // The login was swapped in both: only what came after it did not go well.
    if (out.state === 'unverified')
      return fail(
        'The desktop app was restarted on the login of ' +
          (em || name) +
          ', but the account it is on now could not be checked (unverified: ' +
          why +
          '). Look at the account shown in Claude.',
      );
    if (out.state === 'open-failed')
      return fail(
        'The login of ' +
          (em || name) +
          ' was put in place, but Claude did not open again (' +
          why +
          '). Open it yourself.',
      );
    return fail(
      'The desktop app was not switched (' +
        out.state +
        (out.reason ? ': ' + why : '') +
        ').' +
        (out.state === 'quit-failed' || out.state === 'critical-timeout' ? unchanged : wereCut && ' ' + wereCut),
    );
  }

  // An old saved sign-in is told before Claude is closed for it, while the switch can still be left.
  function warnOldAppSignIn() {
    if (!surfaces.app || instanceUserDataDir || !appauth.hasProfile(ctx, name) || appIsOn(name)) return;
    const text = _switchplan.oldSignInText(name, targetAppSignIn(ctx, name));
    if (text) print('  ' + style.warn('⚠') + ' ' + text);
  }

  // The desktop-app-only move (the CLI is left where it is). Used when the CLI is already on the
  // target, and for `--only app`.
  async function switchAppOnly(first) {
    warnOldAppSignIn();
    // The main app goes through the journaled desktop agent (notice -> turn edge -> quit -> swap -> open ->
    // verify -> resume), whose quit answers Claude's own confirmation. A clone (`--instance`) is a separate
    // app with its own files and keeps the direct path below.
    if (!instanceUserDataDir) return await switchAppViaAgent(first);
    // Closing Claude for a login that is refused afterwards interrupts work for nothing.
    const unusable = appauth.savedLoginProblem(ctx, name);
    if (unusable) return fail('the desktop app was not switched, nothing was changed: ' + unusable + '.');
    const appRunning = appctl.isDesktopAppUp(ctx.platform);
    let gq = null;
    if (appRunning) {
      if (!appctl.canManageApp(ctx.platform))
        return fail('Claude is open — close it first (it cannot be auto-closed on this OS), or --force.');
      const agreed = await turnsAgreed(ctx, autoYes);
      if (!autoYes) {
        if (!process.stdin.isTTY)
          return fail('Claude is open. Re-run with --restart to close & reopen it, or quit it yourself first.');
        const ok = await confirm('Claude is open and will be closed to switch its login. Continue? [y/N] ', name);
        if (!ok) {
          print('Cancelled — nothing was changed.');
          return;
        }
      }
      if (first && !(await first())) return;
      gq = await gateBeforeQuit(ctx, 'claude-desktop', name);
      if (!gq.ok) return fail('the desktop app was not switched: ' + gq.reason);
      // This path has no question, so nothing may be cut on it.
      const mayCut = async function () {
        const r = await _forceafter.cut(ctx, agents, sw, () => _desktoprestart.workingSessions(ctx));
        if (r.again) return _forceafter.KEPT;
        print('Quitting Claude...');
        return null;
      };
      const quitRes = await quitClaudeApp(ctx, agreed, mayCut);
      if (quitRes && quitRes.kept)
        return fail(
          agents
            ? 'a Claude session is still working, and --force-after cannot ask about it for an --instance: nothing ' +
                'was changed. Wait until it is done, or use --restart.'
            : 'the desktop app was not switched: ' + _forceafter.KEPT + '.',
        );
      if (quitRes && quitRes.held) return fail(quitRes.message + '. Nothing was changed; run it again.');
      await waitForQuit(ctx);
      // waitForQuit can time out while the desktop app is still up. If the app itself is
      // still alive, its login files are locked — say so instead of failing with a bare
      // "(failed)".
      if (appctl.isDesktopAppRunning(ctx.platform)) {
        return fail('Claude Desktop did not close, so nothing was changed — quit it with Cmd+Q and re-run.');
      }
    } else if (first && !(await first())) return;
    const kept = preserveOutgoingAppLogin(ctx, appKey);
    const lagApp = await switchDesktopLogin(ctx, name, { instanceUserDataDir: instanceUserDataDir, kept: !!kept });
    const lagCons = consolidateAndReport(ctx);
    if (appRunning) {
      print('Reopening Claude...');
      appctl.openClaude(ctx.platform);
      appReopened = Date.now();
      wakeAfterReopen(ctx, gq);
    }
    if (!lagApp.ok) {
      return fail("the desktop app's login could not be switched (" + (lagApp.reason || 'failed') + ').');
    }
    await checkSignIn(lagApp);
    printAppMoved();
    await emitSwitched({ cli: false }, lagApp, lagCons);
  }

  // --only app (optionally with browser): leave the CLI alone.
  if (surfaces.only && surfaces.app && !surfaces.cli) {
    if (!appauth.hasProfile(ctx, name))
      return fail(
        "no saved desktop-app login for '" +
          name +
          "' — sign in once in Claude, then `keyflip add " +
          name +
          ' --app`.',
      );
    if (appIsOn(name) && !instanceUserDataDir) {
      staysHere();
      print("The desktop app is already on '" + (em || name) + "'.");
      const res = surfaces.browser ? await browserLeg() : null;
      jsonOut({ alreadyActive: { name: name, email: em }, browser: browserJson(res) });
      return;
    }
    return await switchAppOnly();
  }

  function moveCli() {
    const did = core.performSwitch(ctx, name);
    if (did.note) print('  ' + style.warn('⚠') + ' ' + did.note);
    return did;
  }
  // Policy engine: block a switch this directory isn't allowed to use (no-op until rules exist).
  // -> true: it is blocked, and that is said
  function policyStops() {
    if (force) return false;
    try {
      _policy.enforce(ctx, { cwd: process.cwd(), account: name });
      return false;
    } catch (e) {
      if (!e || e.code !== 'POLICY_DENIED') throw e;
      fail(e.message + '  (override with --force)');
      return true;
    }
  }
  // The CLI is on this account already: of its two logins, the live and the saved one, the switch keeps the better one.
  // -> false: it failed, that is said, and nothing else is switched
  async function stayCli() {
    if (policyStops()) return false;
    try {
      if (core.savedTakesOver(ctx, name)) await refreshIfNeeded();
      const did = moveCli();
      cliTook = did.cli && !did.already;
      if (cliTook) print('  ↳ the CLI uses the saved login of this account now.');
      return true;
    } catch (e) {
      fail('the CLI login was left as it is, and nothing else was switched: ' + ((e && e.message) || e));
      return false;
    }
  }

  // --only cli (optionally with browser): the CLI credential moves in place; the desktop app is
  // neither closed nor re-logged.
  const onlyCli = !!(surfaces.only && surfaces.cli && !surfaces.app);
  const stays = core.isActive(ctx, name); // asked once: the CLI login moves once in a run
  if (onlyCli && stays) {
    if (!(await stayCli())) return;
    print("The CLI is already on '" + em + "'.");
    const res = surfaces.browser ? await browserLeg() : null;
    jsonOut({
      alreadyActive: { name: name, email: em },
      cliSwitched: cliTook || undefined,
      browser: browserJson(res),
    });
    return;
  }
  if (stays) {
    // "Already active" has to mean EVERY surface. The desktop app keeps its own
    // independent login, so a hand sign-in inside the app moves only the app while
    // the CLI still reads as active — that is a real pending switch, not a no-op. Same for the
    // browser: it is checked (and moved) even when the CLI and app need nothing.
    const appNow = appRead.profile;
    const appSaved = appauth.hasProfile(ctx, name);
    const unconfirmed = appRead.note;
    const half = appNow === name && appauth.switchUnfinished(ctx);
    if (!instanceUserDataDir && (appNow === null || (appNow === name && !half) || !appSaved)) {
      if (!(await stayCli())) return;
      const both = appIsOn(name);
      staysHere();
      print("'" + em + "' is already active" + (both ? ' (CLI + desktop app).' : ' (CLI).'));
      // The app could be moved, but nobody knows where it is: that is not "already active".
      const unknown = !!unconfirmed && appSaved;
      if (unknown)
        print(
          '  ' +
            style.warn('⚠') +
            ' the desktop app was left alone: which account it is on is ' +
            unconfirmed +
            '. To move it: ' +
            style.bold('keyflip ' + name + ' --only app'),
        );
      const res = surfaces.browser ? await browserLeg() : null;
      jsonOut({
        alreadyActive: { name: name, email: em },
        cliSwitched: cliTook || undefined,
        desktopApp: unknown ? 'unknown, left alone: ' + unconfirmed : undefined,
        browser: browserJson(res),
      });
      if (unknown && !process.exitCode) process.exitCode = 1;
      return;
    }
    print(
      instanceUserDataDir
        ? '  ↳ the CLI is already on this account — switching the login of ' + instanceTarget + '.'
        : half
          ? '  ↳ the CLI is already on this account, but the last switch of the desktop app did not finish — switching the app login again.'
          : '  ↳ the CLI is already on this account, but the desktop app is on ' +
            (appNow || "another account keyflip hasn't saved") +
            (unconfirmed ? ' (' + unconfirmed + ')' : '') +
            ' — switching the app login.',
    );
    return await switchAppOnly(stayCli);
  }
  if (policyStops()) return;
  if (!held) {
    logmod.log('switch requested -> ' + name);
    warnOldAppSignIn();
  }

  const running = appctl.isDesktopAppUp(ctx.platform);
  const manage = appctl.canManageApp(ctx.platform);

  // --force-after: wait for the working agents with the lock released, or no other keyflip could work meanwhile. Then the
  // switch starts again from the top, as the command it was: an account chosen during the wait is the newer choice.
  function waitForAgents(owners) {
    const askedAt = ctx.askedAt;
    ctx.afterLock = async function () {
      try {
        const end = await _forceafter.hold(ctx, agents, sw, {
          sessions: () => _desktoprestart.workingSessions(ctx),
          onWait: (why) => print('  ↳ ' + why),
        });
        if (end === 'unasked') return fail('the switch was stopped, ' + unchanged() + ': ' + _forceafter.UNASKED);
        await withLock(ctx, function () {
          ctx.askedAt = askedAt;
          return cmdSwitch(ctx, args, { appKey: appKey, sw: sw, owners: owners, cut: cutAgents });
        });
      } finally {
        _forceafter.forget(ctx, sw.id);
      }
    };
  }
  if (running && manage && agents && !held && _desktoprestart.workingSessions(ctx).length) return waitForAgents([]);

  async function refreshIfNeeded() {
    const r = await oauth.refreshAccount(ctx, name, {
      lockHeld: true,
      forSwitch: true,
      asked: true,
    });
    if (r.status === 'refreshed') print('  ↳ refreshed the saved OAuth token (was expiring).');
    else if (r.status === 'long-lived' && !r.notRefreshable)
      print("  ↳ the saved login is dead — handing the CLI this account's one-year token instead (inference-only).");
    else if (r.status === 'dead' || r.status === 'transient' || r.status === 'refresh-failed')
      print('  ⚠️ the saved token is expiring and could not be refreshed — you may be asked to log in.');
    else if (r.status === 'persist-failed') {
      print('  ⚠️ token refreshed but could NOT be saved — the stored refresh token is now STALE.');
      if (r.kept)
        print('     The new login is kept in the backups: keyflip restore-capture ' + name + ' --surface cli');
      else print("     Log into this account once and run 'keyflip add' to repair it.");
    }
    logmod.log('oauth refresh: ' + r.status);
  }

  // The success line, by what really moved. A saved account without a login for a surface moves nothing there.
  function printMoved(did, appl, tail) {
    const app = !!(appl && appl.ok);
    if (!did.cli && !app) {
      print(style.warn('⚠') + ' Neither the CLI nor the desktop app was switched to: ' + (em || name) + '.');
      return;
    }
    if (!did.cli) return printAppMoved();
    // Without `appl` Claude was left open, so its login was not touched (--force, or an OS where it cannot be closed).
    const left = !app && appauth.hasProfile(ctx, name) && (!!appl || !appIsOn(name));
    const what = left || signedIn === false ? 'the CLI ' : '';
    print(style.ok('✅') + ' Switched ' + what + 'to: ' + (em || name) + (tail || ''));
    if (left && !appl)
      print(
        '  ' +
          style.warn('⚠') +
          ' the desktop app was not switched: Claude is open. Close it, then: ' +
          style.bold('keyflip ' + name + ' --only app'),
      );
  }

  async function emitSwitched(did, appl, cons) {
    // By default the browser's claude.ai session (and with it the Claude Chrome extension) moves
    // with the account, from a saved snapshot (browserswitch.js says when it can't and why). When
    // `--only` left the browser out, just WARN on a mismatch — the extension's native-messaging
    // bridge won't connect across accounts.
    let browserRes = null;
    if (surfaces.browser) browserRes = await browserLeg();
    else if (
      !JSON_MODE &&
      _browser.supported(ctx.platform) &&
      (ctx.platform !== 'darwin' || process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1')
    ) {
      try {
        {
          const browser = _browser;
          const meta = profiles.read(ctx.configDir, name) || {};
          const wantOrg = meta.oauthAccount && meta.oauthAccount.organizationUuid;
          if (wantOrg)
            browser.installed(ctx.home, { platform: ctx.platform }).forEach(function (b) {
              const ck = browser.readClaudeCookies(b, {});
              if (_browserswitch.signedIn(ck) && ck.org && ck.org !== wantOrg) {
                print(
                  '  ' +
                    style.warn('⚠') +
                    ' ' +
                    b.name +
                    " claude.ai is a different account — the Claude browser extension won't connect here.",
                );
                print(
                  '     Fix: ' +
                    style.bold('keyflip ' + name + ' --only browser') +
                    ' to switch it too, or ' +
                    style.bold('keyflip browser logout') +
                    ' and sign in as ' +
                    (em || name) +
                    '.',
                );
              }
            });
        }
      } catch (e) {
        /* best-effort — never block a switch on this */
      }
    }
    // Did the app come back signed in? A saved session cookie the server has since
    // rotated leaves Claude on its sign-in screen after a switch that looked clean.
    let relogin = signedIn;
    if (relogin === null && appReopened && appl && appl.ok)
      relogin = await verifyAppRelogin(ctx, { since: appReopened });
    const appOn = !!(appl && appl.ok) && relogin !== false;
    logmod.log(
      'switched -> ' +
        name +
        ' (cli=' +
        !!(did && did.cli) +
        ', app=' +
        appOn +
        (relogin === false ? ', sign-in refused' : '') +
        ')',
    );
    let signInOnly = false; // is the refused sign-in all that went wrong?
    if (relogin === false) {
      const age = targetAppSignIn(ctx, name);
      // Remembered as an age the server refused, unless it was so young that something else must be the reason.
      if (age && age.ageDays >= 7)
        _sessionage.recordStale(ctx.configDir, {
          at: new Date(appReopened).toISOString(),
          profile: name,
          ageDays: age.ageDays,
        });
      print(
        style.err('✗') +
          ' Sign-in needed: Claude opened on its SIGN-IN screen, because claude.ai no longer accepts the saved ' +
          "desktop sign-in for '" +
          name +
          "'" +
          (age ? ' (' + Math.round(age.ageDays) + ' day(s) old)' : '') +
          '.',
      );
      print('     Sign in once in Claude as ' + (em || name) + '. What else was switched stays switched.');
      if (!signInWait) print('     Once you are signed in, save it: ' + style.bold('keyflip add ' + name + ' --app'));
      signInOnly = !process.exitCode;
      if (signInOnly) process.exitCode = 1;
    }
    // The server's OWN verdict on the restored sign-in. A session can be accepted (the jar keeps its
    // cookie) and still be refused as too old for the app's full scope — the "Sign in again" banner,
    // logged as session_stale_relogin within seconds of launch. Catch it, and remember the sign-in age
    // it happened at so the next warning (doctor, freshness, the plan) comes BEFORE the banner.
    let staleVerdict = null;
    let staleObs = null;
    if (appReopened && appl && appl.ok && relogin !== false) {
      try {
        staleVerdict = await watchStaleRelogin(ctx, Math.floor(appReopened / 1000) * 1000);
        if (staleVerdict && staleVerdict.stale)
          staleObs = _sessionage.noteStale(
            ctx,
            Object.assign({}, staleVerdict, {
              profile: _sessionage.profileForOrg(ctx.configDir, staleVerdict.org) || name,
            }),
          );
      } catch (e) {
        staleVerdict = null; // advisory — never fail a switch that already landed
      }
    }
    if (staleVerdict && staleVerdict.stale) {
      print(
        '  ' +
          style.warn('⚠') +
          " claude.ai called the saved sign-in for '" +
          name +
          '\' too old for the desktop app (the "Sign in again" banner)' +
          (staleObs ? ' — it was ' + staleObs.ageDays + ' day(s) old.' : '.'),
      );
      print(
        '     Fix: sign in once in Claude as ' +
          (em || name) +
          ' (a claude.ai cookie cannot be refreshed without you), then ' +
          style.bold('keyflip add ' + name + ' --app') +
          '. keyflip now warns when a capture reaches that age.',
      );
    } else if (appl && appl.ok && !JSON_MODE) {
      // No refusal (yet) — but say so when the restored sign-in is close to its hard 28-day end.
      const age = targetAppSignIn(ctx, name);
      if (age && age.state !== 'fresh')
        print(
          '  ' +
            style.warn('·') +
            ' the saved app sign-in for ' +
            name +
            ' is ' +
            age.state +
            ' (' +
            _sessionage.fmt(age) +
            ') — sign in again in Claude soon, then ' +
            style.bold('keyflip add ' + name + ' --app') +
            '.',
        );
    }
    // ---- #38 read-back: prove the switch landed, instead of trusting that the writes returned ok.
    // Re-read the account we just moved to the way its own tools do (verify.js), and compare the CLI
    // credential on disk against the email it should now be. Observation only unless the user asked
    // for --rollback-on-fail.
    let vb = null;
    let cliNow = null;
    const cliMoved = !!(did && did.cli);
    let cliElsewhere = false;
    if (!noVerify) {
      try {
        cliNow = core.currentEmail(ctx) || null;
      } catch (e) {
        cliNow = null;
      }
      cliElsewhere = !!(em && cliNow && cliNow.toLowerCase() !== em.toLowerCase());
      try {
        const r = await verifymod.verifyAccount(ctx, name, {
          // The live CLI login is this account's when the CLI moved (or was on it already), not when it was left alone.
          liveAccount: cliMoved || !cliElsewhere ? name : null,
          currentEmail: function (c) {
            return core.currentEmail(c);
          },
        });
        vb = verifymod.brief(r);
        vb.checks = r.checks;
      } catch (e) {
        vb = null; // a broken verifier must never fail a switch that already worked
      }
    }
    // Only a CLI login this switch wrote can have failed to land.
    const cliMismatch = cliMoved && cliElsewhere;
    if (!JSON_MODE && vb) {
      if (vb.state === 'ok' && !cliMismatch)
        print(
          '  ' +
            style.ok('✓') +
            ' ' +
            style.dim('verified: ' + vb.headline + (cliNow && !cliElsewhere ? ' — the CLI reads as ' + cliNow : '')),
        );
      else {
        print(
          '  ' +
            (vb.state === 'warn' ? style.warn('·') : style.err('✗')) +
            ' read-back: ' +
            vb.headline +
            (vb.detail ? ' — ' + vb.detail : ''),
        );
        (vb.checks || [])
          .filter(function (c) {
            return c.state === 'fail' || c.state === 'warn';
          })
          .slice(0, 3)
          .forEach(function (c) {
            print(
              '      ' +
                (c.state === 'fail' ? style.err('✗') : style.warn('·')) +
                ' ' +
                c.name +
                (c.detail ? ' — ' + c.detail : ''),
            );
          });
      }
      if (cliMismatch)
        print(
          '  ' +
            style.err('✗') +
            ' the CLI credential on disk is ' +
            cliNow +
            ', not ' +
            em +
            ' — the switch did not land.',
        );
    }
    const scope = _switchplan.rollbackScope(
      {
        cli: prevCli,
        app: prevApp,
        target: name,
        appCaptured: !!prevApp && appauth.hasProfile(ctx, prevApp),
      },
      { cli: !!(did && did.cli), app: !!(appl && appl.ok) },
    );
    const dec = _switchplan.shouldRollback(
      { scope: scope, state: vb && vb.state, detail: vb && vb.detail, appSignedIn: relogin, cliMismatch: cliMismatch },
      { rollbackOnFail: rollbackOnFail },
    );
    let rolledBack = null;
    if (dec.do) {
      print('  ' + style.warn('↩') + ' rolling back: ' + dec.reason + '.');
      rolledBack = await rollbackToPrevious(ctx, scope, name, appReopened, { force: agents, sw: sw });
      rolledBack.notes.forEach(function (n) {
        print('  ' + style.warn('⚠') + ' ' + n);
      });
      if (!rolledBack.cli && !rolledBack.app) print('  ' + style.err('✗') + ' nothing could be restored.');
      else print('  ' + style.dim('the switch was reverted as far as keyflip can — see the lines above.'));
    } else if (rollbackOnFail && dec.reason) print('  ' + style.warn('⚠') + ' not rolled back: ' + dec.reason + '.');
    // After a rollback the app is back on the account before: there is nothing to wait for.
    if (relogin === false && signInWait && !(rolledBack && rolledBack.app))
      ctx.afterLock = function () {
        return saveManualSignIn(signInOnly);
      };
    // Nothing moved at all (no saved login for any surface): that is not a switch, whatever was tried.
    const browserMoved = !!(browserRes && (browserRes.synced || []).concat(browserRes.already || []).length);
    const landed = !!((did && did.cli) || appOn || browserMoved);
    if (!landed && !process.exitCode) process.exitCode = 1;
    jsonOut({
      switched: landed ? { name: name, email: em || null } : null,
      cliSwitched: !!(did && did.cli),
      appSwitched: appOn,
      signInNeeded: relogin === false || undefined,
      appSignedIn: relogin === null ? undefined : relogin,
      appStaleRelogin:
        staleVerdict && staleVerdict.stale
          ? { at: staleVerdict.at, ageDays: staleObs ? staleObs.ageDays : null }
          : undefined,
      browser: browserJson(browserRes),
      sessionsShared: (cons && cons.merged) || 0,
      verified: vb ? { state: vb.state, headline: vb.headline, detail: vb.detail || null } : null,
      cliEmailAfterSwitch: cliNow || undefined,
      rolledBackTo: rolledBack ? { cli: rolledBack.cli, app: rolledBack.app, notes: rolledBack.notes } : undefined,
    });
    // Opt-in switch notification — a no-op unless the user configured notify for the 'switch'
    // event (and a sink). Guarded + secret-stripped inside send(); never block a switch on it.
    if (!landed) return;
    try {
      await _notify.send(ctx, 'switch', { to: name, cli: !!(did && did.cli), app: appOn });
    } catch (e) {
      /* notify must never affect the switch */
    }
  }

  // --force: swap in place without closing the app. `--only cli` is the same move, on purpose.
  if ((running && force) || onlyCli) {
    if (onlyCli && !ctx.store.getProfile(name))
      return fail("no saved CLI login for '" + name + "' — log in with Claude Code, then `keyflip add " + name + '`.');
    await refreshIfNeeded();
    const did = moveCli();
    if (!did.cli) print("  ↳ CLI login for this profile isn't captured — nothing to swap for the CLI.");
    if (onlyCli) print(style.ok('✅') + ' Switched the CLI to: ' + (em || name) + '.');
    else printMoved(did, null, '. Restart Claude to apply.');
    // #8: the running desktop app can rewrite the shared login and silently undo an
    // in-place CLI swap. Warn (and point to --restart) when it's on a different account.
    const tug = desktopTugRisk(ctx, name);
    if (tug.risk) {
      print(
        '  ' +
          style.warn('⚠') +
          ' Claude Desktop is running on a different account (' +
          tug.appLabel +
          ') and may rewrite this CLI login back to it.',
      );
      print(
        '     To make the switch stick: ' +
          style.bold('keyflip ' + name + ' --restart') +
          '  (moves the app too), or quit Claude Desktop.',
      );
    }
    // #4: keep chats in sync across accounts. If only the CLI is up (desktop app
    // closed) this syncs now; if the app is open its store is locked, so defer.
    const cons = consolidateAndReport(ctx);
    if (cons && cons.reason)
      print(
        '  ↳ ' +
          style.dim('chats will sync across accounts once Claude Desktop is closed (or run `keyflip consolidate`).'),
      );
    await emitSwitched(did, null, null);
    return;
  }
  // App is open and we can close it: confirm, then close -> switch -> reopen.
  if (running && manage) {
    // Closing it for a login that is refused afterwards interrupts work for nothing.
    const unusable = appauth.hasProfile(ctx, name) && appauth.savedLoginProblem(ctx, name);
    if (unusable)
      return fail(
        'the switch was stopped, ' + unchanged() + ': ' + unusable + '. The CLI alone: keyflip ' + name + ' --only cli',
      );
    const agreed = await turnsAgreed(ctx, autoYes);
    if (!autoYes) {
      if (!process.stdin.isTTY) {
        return fail(
          'Claude / Claude Code is open. Re-run with --restart to close & reopen it, ' +
            '--force to switch without closing, or quit it yourself first.',
        );
      }
      const ok = await confirm('Claude / Claude Code is open and will be closed to switch. Continue? [y/N] ', name);
      if (!ok) {
        print('Cancelled — nothing was changed.');
        return;
      }
    }
    const gq = await gateBeforeQuit(ctx, 'claude-desktop', name);
    if (!gq.ok) return fail('the switch was stopped, ' + unchanged() + ': ' + gq.reason);
    // While the gate waited, without the lock, another keyflip may have moved the CLI.
    if (gq.gate && gq.gate.waitedMs) {
      await core.prepareSwitch(ctx);
      readPrevCli();
    }
    if (held) gq.gate = Object.assign({}, gq.gate, { owners: _switchgate.mergeOwners(held.owners, gq.gate.owners) });
    // On record at once with the account the app is still on (to), and with the new one when the app has moved.
    const record = (list, to) =>
      _desktoprestart.writeResumeRecord(ctx, {
        sessions: list.map((s) => s.hostSessionId).filter(Boolean),
        skipped: list.filter((s) => !s.hostSessionId).length,
        from: appRead.profile,
        to: to,
      });
    let ended = []; // not reached by a signal: the quit ends them
    const mayCut = async function () {
      const r = await _forceafter.cut(ctx, agents, sw, () => _desktoprestart.workingSessions(ctx));
      if (r.cut.length) {
        cutAgents = cutAgents.concat(r.cut);
        record(r.cut, appRead.profile);
      }
      ended = r.all.filter((s) => r.cut.indexOf(s) === -1);
      if (r.all.length)
        print(
          '  ↳ cut ' + r.stopped + ' working session(s)' + (r.left ? '; the quit ends ' + r.left + ' more' : '') + '.',
        );
      if (r.again) return _forceafter.KEPT;
      print('Quitting Claude...');
      return null;
    };
    const quitRes = await quitClaudeApp(
      ctx,
      Object.assign(instanceUserDataDir ? {} : { target: name }, agreed),
      mayCut,
    );
    if (quitRes && quitRes.kept && agents) return waitForAgents(gq.gate.owners);
    if (quitRes && quitRes.kept) return fail('the switch was stopped, nothing was changed: ' + _forceafter.KEPT + '.');
    if (quitRes && quitRes.held) return fail(quitRes.message + ', and ' + unchanged() + '. Run it again.');
    await waitForQuit(ctx);
    // The quit said it failed and the desktop app is still up: its login is locked, and moving the CLI
    // alone would contradict the "nothing was changed" just printed. Stop before touching anything.
    if (quitRes && quitRes.result && quitRes.result !== 'closed' && appctl.isDesktopAppRunning(ctx.platform)) {
      return fail('Claude Desktop did not close, so ' + unchanged() + ' — quit it with Cmd+Q and re-run.');
    }
    let did;
    try {
      await refreshIfNeeded();
      did = moveCli();
    } catch (e) {
      print('Reopening Claude...');
      appctl.openClaude(ctx.platform); // it was closed for a switch that did not happen
      wakeAfterReopen(ctx, gq);
      throw e;
    }
    if (!did.cli) print("  ↳ CLI login for this profile isn't captured — this switch is for the desktop app only.");
    const kept = preserveOutgoingAppLogin(ctx, appKey);
    const appl = await switchDesktopLogin(ctx, name, { instanceUserDataDir: instanceUserDataDir, kept: !!kept });
    if (cutAgents.length || ended.length) record(ended, appl && appl.ok ? name : appRead.profile);
    const cons = consolidateAndReport(ctx);
    print('Reopening Claude...');
    appctl.openClaude(ctx.platform);
    appReopened = Date.now();
    wakeAfterReopen(ctx, gq);
    await checkSignIn(appl);
    printMoved(did, appl);
    await emitSwitched(did, appl, cons);
    return;
  }
  // App is open but we cannot auto-close it (Linux/Windows).
  if (running && !manage) {
    if (autoYes) {
      await refreshIfNeeded();
      const did = moveCli();
      printMoved(did, null, '. Restart Claude Code to apply.');
      await emitSwitched(did, null, null);
      return;
    }
    return fail(
      'Claude / Claude Code is open — close it first (it cannot be auto-closed on this OS), or re-run with --force.',
    );
  }
  // Not running: just swap.
  await refreshIfNeeded();
  const did = moveCli();
  if (!did.cli) print("  ↳ CLI login for this profile isn't captured — this switch is for the desktop app only.");
  const kept = preserveOutgoingAppLogin(ctx, appKey);
  const appl = await switchDesktopLogin(ctx, name, { instanceUserDataDir: instanceUserDataDir, kept: !!kept });
  const cons = consolidateAndReport(ctx);
  printMoved(did, appl, manage ? '' : '. Restart Claude Code to apply.');
  await emitSwitched(did, appl, cons);
}

// Rotate to the next saved account after the currently active one (wraps around).
async function cmdNext(ctx, rest) {
  await core.prepareSwitch(ctx); // P2: the active account (and the token to preserve) by the token
  const list = core.listProfiles(ctx);
  if (list.length < 2) return fail('need at least 2 saved accounts to rotate (see: keyflip add)');
  let idx = -1;
  list.forEach(function (e, i) {
    if (e.active) idx = i;
  });
  // candidates in rotation order, starting right after the active account
  const candidates = [];
  for (let k = 1; k <= list.length; k++) {
    const e = list[(idx + k) % list.length];
    if (!e.active) candidates.push(e);
  }
  // --group <g>: scope rotation to a pool (keyflip group tag …). Preserves rotation order.
  const gi = rest.indexOf('--group');
  if (gi !== -1 && rest[gi + 1]) {
    const grp = rest[gi + 1];
    const scoped = _groups.filterProfiles(ctx, candidates, grp);
    if (!scoped.length)
      return fail(
        "no other account in group '" + grp + "' to rotate to (tag one: keyflip group tag <account> " + grp + ')',
      );
    candidates.length = 0;
    Array.prototype.push.apply(candidates, scoped);
  }
  if (!candidates.length) return fail('no other account to rotate to');
  // Never to a login that the server refused to renew: Claude Code would only ask for a sign-in there.
  // `--only app` or `--only browser` does not hand that login over.
  const cliStays = parseSurfaces(rest).cli === false;
  const usable = candidates.filter(function (e) {
    return cliStays || _accountdir.deadLogin(ctx, e.name) === null;
  });
  if (!usable.length)
    return fail(
      'no other account to rotate to: ' + candidates.map((e) => _accountdir.deadLogin(ctx, e.name)).join('; '),
    );
  candidates.forEach(function (e) {
    if (usable.indexOf(e) === -1) print(style.warn('·') + ' skipped ' + _accountdir.deadLogin(ctx, e.name));
  });
  candidates.splice(0, candidates.length, ...usable);

  const si = rest.indexOf('--strategy');
  const strategy = si !== -1 ? rest[si + 1] : null;
  let target = candidates[0];
  if (strategy) {
    if (_cfg.STRATEGIES.indexOf(strategy) === -1) {
      return fail("unknown strategy '" + strategy + "' — use: " + _cfg.STRATEGIES.join(' | '));
    }
    const infos = await usagemod.usageForProfiles(
      ctx,
      candidates.map(function (e) {
        return e.name;
      }),
      {},
    );
    // soonest-reset: a reading without its weekly reset gets one from the reset reader (cache, page, seed).
    if (strategy === 'soonest-reset') {
      for (const c of candidates) {
        const info = infos[c.name];
        if (!info) continue;
        const r = await _resetread.readReset(ctx, c.name, { info: info }).catch(function () {
          return null;
        });
        if (r) info.reset = r;
      }
    }
    const picked = usagemod.pickByStrategy(candidates, infos, strategy);
    if (!picked) return fail("no account matches strategy '" + strategy + "' (usage unknown or all rate-limited)");
    target = picked;
    const info = infos[target.name];
    print(
      'Rotating to: ' +
        (target.email || target.name) +
        (info && typeof info.headroom === 'number'
          ? '  (' + usagemod.fmt(info.usage) + ', headroom ' + Math.round(info.headroom) + '%)'
          : ''),
    );
  } else {
    print('Rotating to: ' + (target.email || target.name));
  }
  // Forward the switch-relevant flags (incl. single-dash -y) so `next -y` doesn't
  // re-prompt; drop --strategy (already consumed here).
  const SWITCH_FLAGS = ['-y', '--yes', '--restart', '--force'];
  const forward = rest.filter(function (a, i) {
    if (rest[i - 1] === '--group') return false; // the group NAME value, not a flag
    if (rest[i - 1] === '--force-after' && /^\d+$/.test(a)) return true;
    return SWITCH_FLAGS.indexOf(a) !== -1 || (a.indexOf('--') === 0 && a !== '--strategy' && a !== '--group');
  });
  return cmdSwitch(ctx, [target.name].concat(forward));
}

// Backup / machine migration: a versioned envelope of saved accounts.
function cmdExport(ctx, rest) {
  const target =
    rest.filter(function (a) {
      return a.indexOf('--') !== 0;
    })[0] || 'keyflip-export.json';
  const r = transfer.buildExport(ctx);
  if (!r.envelope.accounts.length) {
    return fail(
      'nothing to export' + (r.skipped.length ? ' (credentials unreadable for: ' + r.skipped.join(', ') + ')' : ''),
    );
  }
  const json = JSON.stringify(r.envelope, null, 2);
  if (target === '-') process.stdout.write(json + '\n');
  else {
    fs.writeFileSync(target, json + '\n', { mode: 0o600 });
    // writeFileSync's mode does NOT tighten a pre-existing file — chmod explicitly
    // so an export never inherits a looser (world/group-readable) prior mode.
    try {
      fs.chmodSync(target, 0o600);
    } catch (e) {
      /* non-POSIX FS */
    }
    print('💾 exported ' + r.envelope.accounts.length + " account(s) to '" + target + "'.");
  }
  r.skipped.forEach(function (n) {
    print('  ⚠️ skipped (credentials unreadable): ' + n);
  });
  print(
    style.warn('⚠️  The export CONTAINS LOGIN SECRETS') +
      ' — store it safely (or pipe through gpg) and delete it after importing.',
  );
  print('   Desktop-app logins are machine-bound and not included — run keyflip add on the new machine.');
  logmod.log('export: ' + r.envelope.accounts.length + ' account(s)');
}

async function cmdImport(ctx, rest) {
  const target = rest.filter(function (a) {
    return a.indexOf('--') !== 0;
  })[0];
  if (!target) return fail('usage: keyflip import <file|-|keyflip://…> [--force]');
  // #11: a keyflip:// share link — decode, PREVIEW, confirm, apply.
  if (/^keyflip:\/\//.test(target)) {
    let parsed;
    try {
      parsed = share.parse(target);
    } catch (e) {
      return fail(e.message);
    }
    print('This link will import:');
    print('  ' + share.preview(parsed).replace(/\n/g, '\n  '));
    if (rest.indexOf('--force') === -1) {
      if (!process.stdin.isTTY) return fail('importing a share link non-interactively requires --force');
      const ok = await confirm('Import it? [y/N] ');
      if (!ok) {
        print('Cancelled.');
        return;
      }
    }
    const r = share.apply(ctx, parsed);
    print(style.ok('✅') + ' imported ' + r.resource + ' "' + r.name + '"' + (r.note ? '\n  ↳ ' + r.note : ''));
    jsonOut({ imported: r });
    return;
  }
  let raw;
  try {
    raw = target === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(target, 'utf8');
  } catch (e) {
    return fail('cannot read ' + target + ': ' + e.message);
  }
  let env;
  try {
    env = JSON.parse(raw);
  } catch (e) {
    return fail('that file is not valid JSON');
  }
  const r = transfer.applyImport(ctx, env, { force: rest.indexOf('--force') !== -1 });
  print(style.ok('✅') + ' imported: ' + (r.imported.join(', ') || '(none)'));
  if (r.skipped.length) print('  ↳ already present, skipped (use --force to overwrite): ' + r.skipped.join(', '));
  logmod.log('import: ' + r.imported.length + ' account(s)');
}

// The P4 API failover as the autoswitch tick and CLI see it: { enabled, state, engage, release, check }.
// Always returns an adapter (Fact 3): `failover.enabled` gates only a new engage, so `off`, `state()`,
// and health checks always work even when `failover.enabled=false`.
function failoverAdapter(ctx) {
  // Moving onto (or off) a PAID API is never silent: the configured sinks, else a macOS banner.
  function note(ev, msg) {
    return _desktoprestart.notifyLoud(ctx, ev, msg).catch(function () {});
  }
  return {
    enabled: _failover.plan(ctx).enabled,
    state: function () {
      return _failover.state(ctx);
    },
    notify: note,
    markLost: function (at) {
      return _failover.markLost(ctx, at);
    },
    clearLost: function () {
      return _failover.clearLost(ctx);
    },
    // Per-tick health while engaged: is the gateway still serving the alias? (The cap was proven at engage.)
    check: function () {
      return _failover.gatewayReady(ctx, { fetch: ctx.fetch, capCheck: false });
    },
    engage: function (info) {
      return withLock(ctx, function () {
        return _failover.engage(ctx, info, {
          fetch: ctx.fetch,
          keysmithConfig: ctx.keysmithConfig,
          nowMs: ctx.nowMs,
          spawn: ctx.spawn,
          run: ctx.run,
          notify: note,
        });
      });
    },
    release: function (info) {
      return withLock(ctx, function () {
        return _failover.release(ctx, info, {
          nowMs: ctx.nowMs,
          listProcesses: ctx.listProcesses,
          lsof: ctx.lsof,
          run: ctx.run,
          notify: note,
        });
      });
    },
  };
}

// `keyflip autoswitch plan` for people: the policy, each account, the decision now and at the threshold.
function printAutoswitchPlan(p) {
  const pol = p.policy;
  print(
    style.bold('Autoswitch plan') +
      ' — ' +
      pol.strategy +
      ', switch at ' +
      pol.threshold +
      '%' +
      (pol.strategy === 'soonest-reset' && pol.soonestMarginHours > 0
        ? ', early move when another account resets ' + pol.soonestMarginHours + '+ h sooner'
        : '') +
      (pol.warnPoints > 0 ? ', warning at ' + (pol.threshold - pol.warnPoints) + '%' : '') +
      ', paid API failover ' +
      (pol.failoverEnabled ? style.warn('ON') : 'off'),
  );
  if (p.service)
    print(
      'Service: ' +
        (!p.service.installed
          ? style.warn('not installed') + ' (keyflip autoswitch install)'
          : p.service.healthy
            ? style.ok('running')
            : style.err('installed but broken')) +
        (p.service.installed
          ? style.dim(
              ' · threshold ' +
                p.service.threshold +
                '% · ' +
                p.service.strategy +
                ' (' +
                (p.service.policySource === 'config'
                  ? 'from keyflip config'
                  : 'written into the job: reinstall to change') +
                ')',
            )
          : ''),
    );
  print(
    'Claude Code: ' +
      (p.active || '—') +
      (p.desktop ? ' · Claude Desktop: ' + p.desktop : '') +
      (p.primary ? style.dim(' · left ' + p.primary + ' at the threshold') : ''),
  );
  const w = p.accounts.reduce(function (m, a) {
    return Math.max(m, a.name.length);
  }, 4);
  p.accounts.forEach(function (a) {
    const used = a.used === null ? '   —' : (Math.round(a.used) + '%').padStart(4);
    print(
      '  ' +
        a.name.padEnd(w) +
        '  ' +
        used +
        ' used' +
        (a.resetsAt ? '  resets ' + a.resetsAt.slice(0, 16) + 'Z' : '') +
        (a.active ? style.ok('  (active)') : '') +
        (a.status === 'assumed' ? style.warn('  (assumed)') : '') +
        (a.why ? style.dim('  — ' + a.why) : ''),
    );
  });
  const d = p.decision;
  const verb = {
    wait: 'wait',
    return: 'move back to ' + d.target,
    early: 'move early to ' + d.target,
    stay: 'stay on ' + p.active,
    switch: 'move to ' + d.target,
    'no-candidate': 'stay (no target)',
  }[d.action];
  print(
    'Now: ' + style.bold(verb) + ' — ' + d.reason + (d.target ? style.dim(' (Claude Desktop follows when idle)') : ''),
  );
  if (d.returnHeld) print(style.dim('  ' + d.returnHeld));
  if (d.waitsForTurn) print(style.dim('  waits until ' + d.waitsForTurn.until + ' at most: ' + d.waitsForTurn.reason));
  if (d.action === 'stay' || d.action === 'wait')
    print(
      'At ' +
        pol.threshold +
        '%: ' +
        (d.next
          ? 'Claude Code → ' + d.next + ' (Claude Desktop follows when idle)'
          : style.warn('no other live account has room')),
    );
  if (p.assumed && p.assumed.length)
    print(style.dim('  (what-if: ' + p.assumed.join(', ') + ' assumed; nothing changed)'));
}

function formatAutoswitchTickLine(r, opts) {
  opts = opts || {};
  const at =
    typeof opts.at === 'string' && opts.at
      ? opts.at
      : autosw.formatLocalIso(opts.at !== undefined ? opts.at : opts.nowMs, {
          timeZone: opts.timeZone,
          offsetMinutes: opts.offsetMinutes,
        });
  const threshold = opts.threshold !== undefined ? opts.threshold : 95;
  if (r && r.limitHit) {
    const head = _limitsignal.formatLimitHitHeadline(r.limitHit, { timeZone: opts.timeZone });
    if (r.state === 'failover-engaged') {
      return '[' + at + '] ' + head + ' — no account with headroom — API failover engaged';
    }
    if (r.state === 'switched' && r.switchedTo) {
      return '[' + at + '] ' + head + ' — switched to ' + (r.switchedTo.name || r.switchedTo.email);
    }
    if (r.state === 'no-candidate') {
      return (
        '[' +
        at +
        '] ' +
        head +
        ' — no account with headroom' +
        (r.failoverError ? ' — API failover not available: ' + r.failoverError : '')
      );
    }
  }
  if (!r) return '';
  if (r.state === 'failover-engaged') {
    return '[' + at + '] ⇄ every account is over ' + threshold + '% — now on the API failover (keysmith)';
  }
  if (r.state === 'switched' && r.switchedTo) {
    return (
      '[' +
      at +
      '] ⇄ switched: ' +
      ((r.active && (r.active.email || r.active.name)) || '') +
      ' → ' +
      (r.switchedTo.email || r.switchedTo.name) +
      ' (usage crossed ' +
      threshold +
      '%)'
    );
  }
  return '';
}

// `keyflip failover setup [--dry-run] | status | on | off | run | resume | verify` — the keysmith API failover (P4).
async function cmdFailover(ctx, rest) {
  const sub = rest[0] || 'status';
  if (sub === 'setup') {
    const dry = rest.indexOf('--dry-run') !== -1;
    const r = await withLock(ctx, function () {
      return _failover.setup(ctx, { run: ctx.run, keysmithConfig: ctx.keysmithConfig, dryRun: dry });
    });
    if (JSON_MODE) {
      jsonOut({ failoverSetup: { ok: r.ok, steps: r.steps, restartGateway: r.restartGateway } });
      if (!r.ok) process.exitCode = 1;
      return;
    }
    print(
      (dry ? 'Failover setup (dry run — nothing changed):' : 'Failover setup:') +
        ' keysmith alias ' +
        r.plan.alias +
        (r.plan.legs ? ' = ' + r.plan.legs.join(' → ') : ''),
    );
    r.steps.forEach(function (s) {
      print('  ' + (s.ok ? style.ok('✓') : style.err('✗')) + ' ' + s.step + ': ' + s.detail);
    });
    if (r.restartGateway)
      print(
        style.dim(
          '  keysmith reads aliases and spend caps at start — restart it: launchctl kickstart -k gui/$UID/dev.keysmith.gateway',
        ),
      );
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (sub === 'status') {
    const p = _failover.resolvePlan(ctx, { keysmithConfig: ctx.keysmithConfig });
    const st = _failover.state(ctx);
    const ready = await _failover.gatewayReady(ctx, { plan: p, fetch: ctx.fetch });
    const exh = _failover.exhausted(ctx);
    const cleanupPending = _failover.cleanupPending(ctx);
    const readKeychain = Array.isArray(rest) && rest.indexOf('--read-keychain') !== -1;
    const bsSt = _browserswitch.status(ctx, {
      run: ctx.run,
      readKeychain: readKeychain,
      noKeychainPrompt: !readKeychain,
    });
    let cliTarget = 'launcher';
    try {
      cliTarget = _cfg.get(ctx, 'failover.cliTarget') || 'launcher';
    } catch {
      cliTarget = 'launcher';
    }
    const cliSurf = st ? st.surface || 'cli-launcher' : cliTarget === 'settings' ? 'cli-settings' : 'cli-launcher';
    const chromeSummary =
      bsSt && bsSt.chrome
        ? (bsSt.chrome.keychainSkipped
            ? 'unknown (keychain skipped)'
            : bsSt.chrome.signedIn
              ? emailDomainLabel(bsSt.chrome.account, bsSt.chrome.email)
              : bsSt.chrome.label) + ' — not rotated; not on the gateway (cannot use it)'
        : 'not rotated; not on the gateway (cannot use it)';
    const surfaces = {
      cli: cliSurf,
      desktop: 'not on the gateway (cannot use it)',
      chrome: chromeSummary,
    };
    if (JSON_MODE) {
      jsonOut({
        failover: {
          enabled: p.enabled,
          engaged: !!st,
          surface: (st && st.surface) || null,
          exhausted: exh,
          cleanupPending: cleanupPending,
          surfaces: surfaces,
          state: st,
          gateway: ready,
          plan: p,
        },
      });
      return;
    }
    print(
      'API failover: ' +
        (!p.enabled
          ? style.warn('disabled')
          : st
            ? style.warn(
                'ENGAGED (' +
                  (st.manual ? 'manual' : 'automatic: ' + (st.reason || 'every Claude account is over the threshold')) +
                  ')',
              ) +
              ' since ' +
              new Date(st.at).toISOString() +
              (st.recoverAt ? ' (recoverAt ' + st.recoverAt + ')' : '')
            : style.ok('standing by')),
    );
    if (cleanupPending)
      print(
        '  ' +
          style.warn(cleanupPending.message) +
          style.dim(' — fix the file (or its permissions), then run: keyflip failover off'),
      );
    print(
      '  chain:    ' +
        p.alias +
        (p.legs ? ' = ' + p.legs.join(' → ') : ' — ' + style.warn(p.aliasError || 'unknown')) +
        style.dim("   (keysmith's alias; the failover accepts a cap of at most $" + p.capUsd + ' on the paid leg)'),
    );
    print('  gateway:  ' + p.gatewayUrl + ' — ' + (ready.ok ? style.ok('ready') : style.warn(ready.reason)));
    print(
      '  surfaces: cli = ' + cliSurf + ' · desktop = not on the gateway (cannot use it) · chrome = ' + chromeSummary,
    );
    if (ready.cap)
      print(
        '  cap:      ' +
          _failover.capText(ready.cap) +
          ' on ' +
          ready.cap.kind +
          ' ' +
          ready.cap.target +
          (typeof ready.cap.spent === 'number' ? ', spent through this key $' + ready.cap.spent : '') +
          (ready.cap.exceeded
            ? style.warn(
                ready.cap.windowStatus && ready.cap.windowStatus !== 'exceeded'
                  ? '  (window ' + ready.cap.windowStatus + ': the paid leg is skipped)'
                  : '  (reached: the paid leg is skipped)',
              )
            : '') +
          style.dim('  (reported by the running gateway)'),
      );
    if (st && st.recoverAt) print('  back on Claude by ' + st.recoverAt + style.dim(' at the latest (window reset)'));
    return;
  }
  if (sub === 'on' || sub === 'off') {
    const fa = failoverAdapter(ctx);
    const r =
      sub === 'on'
        ? await fa.engage({ manual: true, reason: 'turned on by hand' })
        : await fa.release({ by: 'cli', reason: 'turned off by hand' });
    if (JSON_MODE) {
      if (sub === 'off') jsonOut({ failover: r, stillCarrying: r.stillCarrying || [] });
      else jsonOut({ failover: r });
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (sub === 'on') {
      if (!r.ok) {
        if (r.disabled) return fail('the API failover is disabled — keyflip config set failover.enabled true');
        return fail('could not engage the failover: ' + r.reason);
      }
      const surf = r.surface || (r.state && r.state.surface) || 'cli-launcher';
      print(
        style.ok('✅') +
          ' API failover ' +
          (r.already
            ? 'was already on.'
            : surf === 'cli-launcher'
              ? 'on (cli-launcher) - start work through it with: keyflip failover run (or keyflip failover resume --last)'
              : 'on (' + surf + ') — Claude Code now uses the gateway.'),
      );
      return;
    }
    if (Array.isArray(r.cleaned) && r.cleaned.length) {
      print('  cleaned: ' + r.cleaned.join(', '));
    }
    if (Array.isArray(r.stillCarrying) && r.stillCarrying.length) {
      _fosurface.formatProcessReport(r.stillCarrying).forEach(function (line) {
        print(line);
      });
    }
    if (!r.ok) return fail('could not release every failover surface: ' + r.reason);
    print(style.ok('✅') + ' API failover ' + (r.already ? 'was already off.' : 'off — back on your Claude account.'));
    return;
  }
  if (sub === 'run') {
    const tail = rest.slice(1);
    let forceGateway = false;
    let printCommand = false;
    const claudeArgs = [];
    let afterDashDash = false;
    for (let i = 0; i < tail.length; i++) {
      const a = tail[i];
      if (!afterDashDash && a === '--') {
        afterDashDash = true;
        continue;
      }
      if (!afterDashDash && a === '--force-gateway') {
        forceGateway = true;
        continue;
      }
      if (!afterDashDash && a === '--print-command') {
        printCommand = true;
        continue;
      }
      claudeArgs.push(a);
    }
    const r = _failover.run(ctx, claudeArgs, {
      forceGateway: forceGateway,
      printCommand: printCommand,
      spawnSync: ctx.spawnSync,
      claudeBin: ctx.claudeBin,
      env: ctx.env,
    });
    if (r.printed) {
      if (JSON_MODE) jsonOut({ command: r.command, args: r.args, cwd: r.cwd });
      else process.stdout.write(r.command + '\n');
      return;
    }
    if (r.error) return fail(r.error);
    if (r.exitCode !== 0) process.exitCode = r.exitCode;
    return;
  }
  if (sub === 'resume') {
    const tail = rest.slice(1);
    let sessionId = null;
    let last = false;
    let desktop = false;
    let yes = false;
    let forceGateway = false;
    let printCommand = false;
    const extraArgs = [];
    let afterDashDash = false;
    for (let i = 0; i < tail.length; i++) {
      const a = tail[i];
      if (!afterDashDash && a === '--') {
        afterDashDash = true;
        continue;
      }
      if (afterDashDash) {
        extraArgs.push(a);
        continue;
      }
      if (a === '--last') {
        last = true;
      } else if (a === '--desktop') {
        desktop = true;
      } else if (a === '--yes' || a === '-y') {
        yes = true;
      } else if (a === '--force-gateway') {
        forceGateway = true;
      } else if (a === '--print-command') {
        printCommand = true;
      } else if (a[0] === '-') {
        return fail(
          'usage: keyflip failover resume <session-id|--last> [--desktop] [--yes] [--force-gateway] [--print-command]',
        );
      } else if (!sessionId) {
        sessionId = a;
      } else {
        extraArgs.push(a);
      }
    }
    if ((!last && !sessionId) || (last && sessionId)) {
      return fail(
        'usage: keyflip failover resume <session-id|--last> [--desktop] [--yes] [--force-gateway] [--print-command]',
      );
    }
    const r = _failover.resume(ctx, {
      id: sessionId,
      last: last,
      desktop: desktop,
      yes: yes,
      forceGateway: forceGateway,
      printCommand: printCommand,
      extraArgs: extraArgs,
      pidAlive: ctx.pidAlive,
      listProcesses: ctx.listProcesses,
      run: ctx.run,
      spawnSync: ctx.spawnSync,
      claudeBin: ctx.claudeBin,
      env: ctx.env,
    });
    if (r.printed) {
      if (JSON_MODE) {
        jsonOut({ command: r.command, sessionId: r.sessionId, cwd: r.cwd, args: r.args });
      } else {
        process.stdout.write(r.command + '\n');
      }
      return;
    }
    if (r.busy && r.exitCode === 3) {
      const msg = redact(r.error || 'stop this session in Desktop first (one writer per transcript)');
      if (JSON_MODE) jsonOut({ error: { message: msg, pid: r.pid || null, sessionId: r.sessionId || null } });
      process.stderr.write(style.err('❌ ') + msg + '\n');
      process.exitCode = 3;
      return;
    }
    if (r.error) return fail(r.error);
    if (r.missingCwd && !JSON_MODE) {
      print(style.warn('⚠️  original directory is gone: ' + r.missingCwd + ' — launching in ' + r.cwd));
    }
    if (r.exitCode !== 0) process.exitCode = r.exitCode;
    return;
  }
  if (sub === 'verify') {
    const noSpend = rest.indexOf('--no-spend') !== -1;
    const deep = rest.indexOf('--deep') !== -1;
    const r = await _failover.verify(ctx, {
      noSpend: noSpend,
      deep: deep,
      fetch: ctx.fetch,
      spawn: ctx.spawn,
      run: ctx.run,
      listProcesses: ctx.listProcesses,
      lsof: ctx.lsof,
      keysmithConfig: ctx.keysmithConfig,
      nowMs: ctx.nowMs,
    });
    if (r.exitCode !== 0) process.exitCode = r.exitCode;
    if (JSON_MODE) {
      jsonOut({ checks: r.checks, spentUsd: r.spentUsd });
      return;
    }
    print('Failover verify:');
    r.checks.forEach(function (c) {
      const mark = c.state === 'fail' ? style.err('✗') : c.state === 'warn' ? style.warn('⚠') : style.ok('✓');
      print('  ' + mark + ' ' + c.id + ' — ' + c.reason);
    });
    print('  spent: $' + r.spentUsd + (noSpend ? style.dim(' (--no-spend)') : style.dim(' (metered cap delta)')));
    return;
  }
  return fail(
    'usage: keyflip failover setup [--dry-run] | status | on | off | run [--force-gateway] [--print-command] [-- <args…>] | resume <id|--last> [--desktop] [--yes] [--force-gateway] [--print-command] | verify [--no-spend] [--deep] [--json]',
  );
}

// Watch the active account and auto-switch the CLI credential at a usage
// threshold (claude-swap PR #76 / issues #38, #50). Claude Code picks the new
// credential up on its next request; Claude Desktop follows through an idle-only
// restart (P5); every account known out -> the capped API failover (P4).
async function cmdAutoswitch(ctx, rest) {
  function numFlag(flag, dflt) {
    const i = rest.indexOf(flag);
    const v = i !== -1 ? parseInt(rest[i + 1], 10) : NaN;
    return isNaN(v) ? dflt : v;
  }
  // Defaults come from the stored config when a flag isn't given, so these settings aren't
  // advertised-but-inert: `keyflip config set autoswitch.<threshold|strategy|group> …`.
  const cfg = _cfg;
  const threshold = Math.min(100, Math.max(50, numFlag('--threshold', cfg.get(ctx, 'autoswitch.threshold'))));
  const interval = Math.max(30, numFlag('--interval', 60));
  const si = rest.indexOf('--strategy');
  const strategy = si !== -1 ? rest[si + 1] : cfg.get(ctx, 'autoswitch.strategy') || 'next-available';
  if (_cfg.STRATEGIES.indexOf(strategy) === -1) return fail('unknown strategy — use: ' + _cfg.STRATEGIES.join(' | '));
  const gi = rest.indexOf('--group');
  const group = gi !== -1 && rest[gi + 1] ? rest[gi + 1] : cfg.get(ctx, 'autoswitch.group') || '';

  function nowIso(ms) {
    return autosw.formatLocalIso(ms !== undefined ? ms : ctx.nowMs !== undefined ? ctx.nowMs : Date.now(), {
      timeZone: ctx.timeZone,
      offsetMinutes: ctx.offsetMinutes,
    });
  }

  // One tick's print + opt-in notify, shared by the foreground loop and the scheduled `--once` run.
  function reportTick(r) {
    const at = nowIso();
    if (r && r.identityRepair)
      print(
        '[' +
          at +
          '] ' +
          style.warn('identity: ') +
          'the live token is ' +
          (r.identityRepair.email || r.identityRepair.to) +
          ' — repaired the ~/.claude.json label (was ' +
          (r.identityRepair.from || 'none') +
          ')',
      );
    if (r && r.gatewayBack) {
      print('[' + at + '] ' + style.ok('gateway back'));
      logmod.log('autoswitch: gateway back');
    }
    if (r && r.limitSignalIgnored) {
      print('[' + at + '] ' + r.limitSignalIgnored);
    }
    if (r.state === 'switched') {
      if (r.limitHit) {
        print(formatAutoswitchTickLine(r, { at: at, threshold: threshold, timeZone: ctx.timeZone }));
      } else if (r.early) {
        print(
          '[' +
            at +
            '] ' +
            style.ok('⇄ switched early: ') +
            (r.active.email || r.active.name) +
            ' → ' +
            (r.switchedTo.email || r.switchedTo.name) +
            ' (' +
            r.reason +
            ')',
        );
      } else {
        print(
          '[' +
            at +
            '] ' +
            style.ok('⇄ switched: ') +
            (r.active.email || r.active.name) +
            ' → ' +
            (r.switchedTo.email || r.switchedTo.name) +
            (r.basis === 'active-token-expired' ? ' (active login expired)' : ' (usage crossed ' + threshold + '%)'),
        );
      }
      logmod.log('autoswitch: ' + r.active.name + ' -> ' + r.switchedTo.name);
      _notify
        .send(ctx, 'switch', {
          message:
            'keyflip: Claude Code ' +
            r.active.name +
            ' → ' +
            r.switchedTo.name +
            (r.early ? ' (soonest reset first)' : ' (' + threshold + '% reached)') +
            '; Claude Desktop follows when idle',
          from: r.active.name,
          to: r.switchedTo.name,
          reason: r.early ? 'autoswitch-early' : 'autoswitch',
          threshold: threshold,
        })
        .catch(function () {});
    } else if (r.state === 'switched-back' && r.switchedTo) {
      print(
        '[' +
          at +
          '] ' +
          style.ok('⇄ back: ') +
          (r.active.email || r.active.name) +
          ' → ' +
          (r.switchedTo.email || r.switchedTo.name) +
          ' (it has room again)',
      );
      logmod.log('autoswitch: back ' + r.active.name + ' -> ' + r.switchedTo.name);
      _notify
        .send(ctx, 'switch', {
          message:
            'keyflip: Claude Code back on ' +
            r.switchedTo.name +
            ' (it has room again; left ' +
            r.active.name +
            '); Claude Desktop follows when idle',
          from: r.active.name,
          to: r.switchedTo.name,
          reason: 'autoswitch-return',
          threshold: threshold,
        })
        .catch(function () {});
    } else if (r.state === 'below') {
      print('[' + at + '] ' + (r.active.email || r.active.name) + ': ' + Math.round(100 - r.headroom) + '% used — ok');
      if (r.returnHeld) print('[' + at + '] ' + style.dim(r.returnHeld));
      if (r.approaching) {
        const ap = r.approaching;
        const soonMsg =
          ap.account +
          ' is at ' +
          ap.used +
          '% — at ' +
          ap.threshold +
          '% autoswitch moves Claude Code' +
          (ap.target ? ' (and Claude Desktop, when idle) to ' + ap.target : ', but no other account has room');
        print('[' + at + '] ' + style.warn('switch coming: ') + soonMsg);
        logmod.log('autoswitch: switch coming: ' + soonMsg);
        _notify
          .send(ctx, 'switch', {
            message: 'keyflip: ' + soonMsg,
            phase: 'soon',
            from: ap.account,
            to: ap.target,
            threshold: ap.threshold,
          })
          .catch(function () {});
      }
    } else if (r.state === 'deferred' && !r.waitUntil) {
      print('[' + at + '] ' + r.active.name + ' → ' + r.target + ' not made: ' + r.reason);
      logmod.log('autoswitch: ' + r.active.name + ' -> ' + r.target + ' not made: ' + r.reason);
    } else if (r.state === 'deferred') {
      print(
        '[' +
          at +
          '] ' +
          r.active.name +
          ' → ' +
          r.target +
          ' waits: ' +
          r.reason +
          '; it moves when the turn ends, at 100% used, or at ' +
          nowIso(Date.parse(r.waitUntil)),
      );
      logmod.log('autoswitch: ' + r.active.name + ' -> ' + r.target + ' waits for a turn on a warm prompt cache');
    } else if (r.state === 'failover-engaged') {
      if (r.limitHit) {
        print(formatAutoswitchTickLine(r, { at: at, threshold: threshold, timeZone: ctx.timeZone }));
      } else {
        print(
          '[' +
            at +
            '] ' +
            style.warn('⇄ every account is over ' + threshold + '% — now on the API failover (keysmith)'),
        );
      }
      logmod.log('autoswitch: failover engaged (from ' + r.active.name + ')');
    } else if (r.state === 'failover') {
      print('[' + at + '] on the API failover — waiting for a Claude account to recover');
    } else if (r.state === 'failover-degraded') {
      print(
        '[' +
          at +
          '] ' +
          style.warn('failover gateway not answering — holding the failover (' + (r.reason || 'degraded') + ')'),
      );
      logmod.log('autoswitch: failover degraded (' + (r.reason || 'no answer') + ')');
    } else if (r.state === 'failover-lost') {
      print(
        '[' +
          at +
          '] ' +
          style.err(
            'failover gateway lost — released back to ' + ((r.active && (r.active.email || r.active.name)) || 'Claude'),
          ),
      );
      logmod.log('autoswitch: failover lost (' + (r.reason || 'no answer') + ')');
    } else if (r.state === 'failback') {
      print('[' + at + '] ' + style.ok('⇄ back on Claude: ') + (r.active.email || r.active.name) + ' recovered');
      logmod.log('autoswitch: failover released (' + r.active.name + ' recovered)');
    } else if (r.state === 'no-candidate') {
      if (r.limitHit) {
        print(formatAutoswitchTickLine(r, { at: at, threshold: threshold, timeZone: ctx.timeZone }));
      } else {
        print(
          '[' +
            at +
            '] ' +
            style.warn(
              r.basis === 'active-token-expired'
                ? 'active login expired, no candidate'
                : r.reason && r.reason.indexOf('no readable target') === 0
                  ? r.reason
                  : 'threshold crossed but no other account is available',
            ) +
            (r.failoverError ? style.dim(' — API failover not available: ' + r.failoverError) : ''),
        );
      }
      if (r.ownerNotified === undefined) {
        _notify
          .send(ctx, 'quota', {
            account: (r.active && r.active.name) || null,
            threshold: threshold,
            state: 'no-candidate',
          })
          .catch(function () {});
      }
    } else if (r.state === 'unknown') {
      // The usage endpoint's quiet window is shared machine-wide: nobody asks again before retryAt.
      print(
        '[' +
          at +
          '] usage unknown (' +
          (r.usageStatus === 'throttled'
            ? 'usage endpoint throttled' + (r.retryAt ? ', next check after ' + nowIso(r.retryAt) : '')
            : r.usageStatus === 'pending'
              ? 'another keyflip is reading usage right now'
              : r.usageStatus === 'expired'
                ? r.refreshAttempted || (typeof r.activeBlind === 'number' && r.activeBlind < 2)
                  ? 'active login expired, refreshing'
                  : 'active login expired, no candidate'
                : 'endpoint offline or unreadable') +
          ') — waiting',
      );
    } else if (r.state === 'no-active') {
      print('[' + at + '] no active CLI account — waiting');
    } else if (r.state === 'error') {
      print('[' + at + '] ' + style.warn('tick failed: ' + r.error));
    }
  }
  function oneTick(onStep) {
    return autosw
      .tick(ctx, {
        threshold: threshold,
        strategy: strategy,
        group: group || undefined,
        fetch: ctx.fetch,
        run: ctx.run,
        nowMs: ctx.nowMs,
        timeZone: ctx.timeZone,
        onStep: onStep,
        performSwitch: function (name, from) {
          return withLock(ctx, function () {
            return autosw.switchFrom(ctx, name, from);
          });
        },
        repairLabel: function () {
          return withLock(ctx, function () {
            return _identity.repairIfMismatched(ctx);
          });
        },
        failover: failoverAdapter(ctx),
      })
      .catch(function (e) {
        return { state: 'error', error: (e && e.message) || String(e) };
      });
  }

  // P5: Claude Desktop follows a CLI switch, and any pending restart (account / gateway) is retried
  // every tick — taken only while Desktop is idle, always with a notification.
  async function followDesktop(r) {
    if (!ctx.appDataDir) return null;
    // The desktop app's own account: what the tick found, and (agent off) that nothing quits Desktop yet.
    const dk = r && r.desktop;
    const dkNow = ctx.nowMs !== undefined ? ctx.nowMs : Date.now();
    if (dk && dk.line && dk.state !== 'below' && _desktoprestart.quotaLineAllowed(ctx, dk, dkNow)) {
      const dkAt = nowIso();
      print(
        '[' +
          dkAt +
          '] ' +
          (dk.state === 'no-target' || dk.state === 'cooldown' || dk.state === 'unchecked'
            ? style.warn(dk.line)
            : dk.line),
      );
      logmod.log('autoswitch: ' + dk.line);
    }
    const to = r && r.switchedTo;
    // An early (soonest-reset) switch already wrote its own request inside the tick.
    if (
      (r.state === 'switched' || r.state === 'switched-back') &&
      to &&
      !r.desktopRequested &&
      appauth.hasProfile(ctx, to.name)
    )
      _desktoprestart.request(ctx, { kind: 'account', target: to.name, email: to.email || null, reason: 'autoswitch' });
    let d = null;
    try {
      const pendingDeps = {};
      if (ctx.nowMs !== undefined) pendingDeps.nowMs = ctx.nowMs;
      if (typeof ctx.notify === 'function') pendingDeps.notify = ctx.notify;
      d = await _desktoprestart.processPending(ctx, pendingDeps);
    } catch (e) {
      d = { state: 'error', reason: (e && e.message) || String(e) };
    }
    if (d && d.state !== 'none' && !d.quiet) {
      const at = nowIso();
      print('[' + at + '] desktop: ' + d.state + (d.reason ? ' — ' + d.reason : ''));
      logmod.log('autoswitch: desktop ' + d.state + (d.reason ? ' (' + d.reason + ')' : ''));
    }
    return d;
  }

  // ---- the plan: what the service would decide now, and at the threshold (read-only) ----
  if (rest[0] === 'plan') {
    const assumeList = [];
    rest.forEach(function (a, i) {
      if (a === '--assume' && rest[i + 1]) assumeList.push(rest[i + 1]);
    });
    let assume;
    try {
      assume = _asplan.parseAssume(assumeList);
    } catch (e) {
      return fail(e.message);
    }
    let p;
    try {
      p = await _asplan.plan(ctx, {
        assume: assume,
        fetch: ctx.fetch,
        nowMs: ctx.nowMs,
        run: ctx.run,
        threshold: rest.indexOf('--threshold') !== -1 ? threshold : undefined,
        strategy: si !== -1 ? strategy : undefined,
        desktopAccount: ctx.appDataDir
          ? function (c) {
              return _desktoprestart.desktopAccountNow(c);
            }
          : undefined,
      });
    } catch (e) {
      return fail(e && e.message ? e.message : String(e));
    }
    if (JSON_MODE) {
      jsonOut({ autoswitchPlan: p });
      return;
    }
    printAutoswitchPlan(p);
    return;
  }

  function strFlag(flag) {
    const i = rest.indexOf(flag);
    return i !== -1 && i + 1 < rest.length ? rest[i + 1] : undefined;
  }

  // ---- unattended background SERVICE (launchd StartInterval / cron */N) ----
  const isServiceNs = rest[0] === 'service';
  const svcSub = isServiceNs ? rest[1] || 'status' : rest[0];
  if (isServiceNs || svcSub === 'install' || svcSub === 'uninstall' || svcSub === 'status') {
    const svc = _svc;
    if (svcSub === 'refresh') {
      const doFetch = rest.indexOf('--fetch') !== -1;
      const r = svc.refresh(ctx, {
        home: ctx.home,
        run: ctx.run,
        copyDir: strFlag('--copy-dir'),
        repoDir: strFlag('--repo'),
        ref: strFlag('--ref'),
        fetch: doFetch,
        nowMs: ctx.nowMs,
      });
      if (JSON_MODE) {
        jsonOut({ autoswitchServiceRefresh: r });
        if (!r.ok) process.exitCode = 1;
        return;
      }
      if (!r.ok) {
        return fail('could not refresh autoswitch service copy' + (r.detail ? ': ' + r.detail : ''));
      }
      print(
        style.ok('✅') +
          ' autoswitch service copy refreshed: ' +
          r.copyDir +
          ' @ ' +
          r.commit.slice(0, 12) +
          (r.fetched ? ' (origin/main, fetched)' : ' (local tracking ref origin/main — not fetched)'),
      );
      return;
    }
    if (svcSub === 'status') {
      const st = svc.status(ctx, {
        home: ctx.home,
        run: ctx.run,
        copyDir: strFlag('--copy-dir'),
        repoDir: strFlag('--repo'),
      });
      if (JSON_MODE) {
        jsonOut({
          autoswitchService: st,
          desktopRestartPending: _desktoprestart.readPending(ctx),
          failover: _failover.state(ctx),
        });
        if (st.installed && !st.healthy) process.exitCode = 1;
        return;
      }
      // "installed" is not "working": a job that exits 127 every run used to read as installed.
      print(
        'Autoswitch service: ' +
          (!st.installed
            ? style.warn('not installed')
            : st.healthy
              ? style.ok('running') + ' (' + st.kind + (st.path ? ', ' + st.path : '') + ')'
              : style.err('installed but BROKEN') + ' (' + st.kind + (st.path ? ', ' + st.path : '') + ')'),
      );
      if (st.installed && st.kind === 'launchd') {
        print(
          style.dim(
            '  last exit: ' +
              (st.lastExit === null ? 'not run yet' : st.lastExit + ' — ' + st.lastExitMeaning) +
              (st.threshold ? ' · threshold ' + st.threshold + '%' : '') +
              (st.log ? ' · log ' + st.log : ''),
          ),
        );
        (st.problems || []).forEach(function (p) {
          print('  ' + style.warn('✗') + ' ' + p);
        });
        if (st.fix) print('  fix: ' + style.bold(st.fix));
      }
      if (st.installed && st.copyCommit) {
        const matchText =
          st.matchesOriginMain === true
            ? style.ok('matches local origin/main') +
              style.dim(' (local tracking ref — run git fetch origin to check remote)')
            : st.matchesOriginMain === false
              ? style.warn('differs from local origin/main (' + st.originMainCommit.slice(0, 12) + ')')
              : style.dim('local origin/main unknown');
        print(style.dim('  copy: ' + st.copyDir + ' @ ' + st.copyCommit.slice(0, 12) + ' · ') + matchText);
        if (st.copyWarning) print('  ' + style.warn('⚠ ' + st.copyWarning));
      }
      const pend = _desktoprestart.readPending(ctx);
      if (pend)
        print(
          '  Claude Desktop restart pending since ' +
            nowIso(pend.since) +
            ': ' +
            pend.actions
              .map(function (a) {
                return a.kind + (a.target ? ' ' + a.target : '');
              })
              .join(', ') +
            style.dim(' (taken when Desktop is idle)'),
        );
      const fst = _failover.state(ctx);
      if (fst) print('  ' + style.warn('API failover ENGAGED') + ' since ' + new Date(fst.at).toISOString());
      if (!st.installed)
        print(
          style.dim(
            '  Install: keyflip autoswitch install [--interval 300] [--threshold N] [--strategy best|next-available|soonest-reset] [--group G]',
          ),
        );
      if (st.installed && !st.healthy) process.exitCode = 1;
      return;
    }
    if (svcSub === 'uninstall') {
      const r = svc.uninstall(ctx, { home: ctx.home, run: ctx.run });
      if (JSON_MODE) {
        jsonOut({ autoswitchService: r });
        return;
      }
      if (r.kind === 'unsupported') return fail('the autoswitch service is macOS/Linux-only for now');
      print(style.ok('✅') + ' autoswitch service ' + (r.existed === false ? 'was not installed.' : 'uninstalled.'));
      return;
    }
    if (svcSub !== 'install') {
      return fail('usage: keyflip autoswitch service <install|refresh|status|uninstall> [--copy-dir <dir>]');
    }
    // install
    const svcInterval = Math.min(21600, Math.max(60, numFlag('--interval', 300)));
    const copyDirArg = strFlag('--copy-dir');
    const resolvedCopyDir = isServiceNs ? copyDirArg || svc.defaultCopyDir(ctx.home) : copyDirArg;
    // Only a flag given here is written into the job; everything else is read from `keyflip config` on
    // every check, so one `keyflip config set autoswitch.<key>` changes the running policy.
    const r = svc.install(ctx, {
      home: ctx.home,
      run: ctx.run,
      interval: svcInterval,
      threshold: rest.indexOf('--threshold') !== -1 ? threshold : undefined,
      strategy: si !== -1 ? strategy : undefined,
      group: gi !== -1 && group ? group : undefined,
      copyDir: resolvedCopyDir,
      repoDir: strFlag('--repo'),
      ref: strFlag('--ref'),
      fetch: rest.indexOf('--fetch') !== -1,
      nowMs: ctx.nowMs,
    });
    if (JSON_MODE) {
      jsonOut({ autoswitchService: r });
      return;
    }
    if (r.kind === 'unsupported') return fail('the autoswitch service is macOS/Linux-only for now');
    if (!r.ok)
      return fail(
        'could not install the autoswitch service' +
          (r.reason === 'unrunnable' ? ' — the command it would run cannot run unattended' : '') +
          (r.detail ? ': ' + r.detail : ''),
      );
    print(
      style.ok('✅') +
        ' autoswitch runs unattended now — every ' +
        (r.intervalSec || svcInterval) +
        's it checks the active account and, at ' +
        threshold +
        '% usage, rotates to the next (' +
        strategy +
        (group ? ', group ' + group : '') +
        ').',
    );
    if (rest.indexOf('--threshold') === -1 || si === -1)
      print(
        style.dim(
          '  Policy read from keyflip config on every check: keyflip config set autoswitch.threshold|strategy|soonestMarginHours|warnPoints …; see it with: keyflip autoswitch plan',
        ),
      );
    print(
      style.dim(
        '  Claude Code picks a swap up on its next request; Claude Desktop is restarted to follow it only while idle, with a notification (keyflip config set desktop.autoRestart false to stop that). Stop it all: keyflip autoswitch uninstall.',
      ),
    );
    if (r.exec) print(style.dim('  runs: ' + [r.exec].concat(r.args || []).join(' ')));
    if (r.pathCopy)
      print(
        '  ' +
          style.warn('⚠ the `keyflip` on your PATH is another copy') +
          ' (' +
          r.pathCopy.root +
          (r.pathCopy.version ? ', ' + r.pathCopy.version : '') +
          ') — the service runs this one instead. Update the PATH copy so manual commands match: ' +
          style.bold('npm i -g ' + path.resolve(path.dirname(r.args[0]), '..')),
      );
    if (r.log) print(style.dim('  log:  ' + r.log + '   (health: keyflip autoswitch status)'));
    if (r.copyDir && r.commit) {
      print(style.dim('  copy: ' + r.copyDir + ' @ ' + r.commit.slice(0, 12)));
    }
    logmod.log(
      'autoswitch service installed (interval=' + (r.intervalSec || svcInterval) + ', threshold=' + threshold + ')',
    );
    return;
  }

  function selfSpawnSpec() {
    const exec = process.execPath;
    const arg1 = process.argv[1];
    if (!arg1 || path.resolve(arg1) === path.resolve(exec)) {
      return { exec: exec, args: process.argv.slice(2) };
    }
    return { exec: exec, args: process.execArgv.concat(process.argv.slice(1)) };
  }

  // ---- one-shot tick (what the scheduled service runs): check once, act, exit ----
  if (rest.indexOf('--once') !== -1) {
    const supervised = process.env.KEYFLIP_AUTOSWITCH_SUPERVISED === '1';
    const maxSec = autosw.tickMaxSecondsOf(ctx, { tickMaxSeconds: ctx.tickMaxSeconds });
    if (ctx._cliEntry === true && !supervised && maxSec > 0) {
      const sup = await autosw.superviseTickProcess(ctx, selfSpawnSpec(), {
        tickMaxSeconds: maxSec,
        now: typeof ctx.nowMsFn === 'function' ? ctx.nowMsFn : undefined,
        pidAlive: ctx.pidAlive,
        pidMatchesLock: ctx.pidMatchesLock,
        pid: ctx.pid,
        run: ctx.run,
      });
      if (sup.skipped) {
        print('[' + nowIso() + '] ' + sup.line);
        logmod.log('autoswitch: ' + sup.line);
        process.exit(0);
        return;
      }
      if (sup.timedOut) {
        print('[' + nowIso() + '] ' + sup.line);
        logmod.log('autoswitch: ' + sup.line);
        process.exit(sup.exitCode || 124);
        return;
      }
      if (sup.state === 'error') {
        print('[' + nowIso() + '] ' + style.warn('tick failed: ' + sup.error));
        logmod.log('autoswitch: tick failed: ' + sup.error);
        process.exit(sup.exitCode || 1);
        return;
      }
      process.exit(sup.exitCode || 0);
      return;
    }

    const bounded = await autosw.runBoundedTick(
      ctx,
      async function (setStep) {
        setStep('tick');
        const r = await oneTick(setStep);
        setStep('report');
        reportTick(r);
        setStep('desktop-follow');
        await followDesktop(r);
        return r;
      },
      {
        skipLock: supervised,
        tickMaxSeconds: supervised ? 0 : ctx.tickMaxSeconds,
        stepFile: supervised ? process.env.KEYFLIP_AUTOSWITCH_STEP_FILE : undefined,
        now: typeof ctx.nowMsFn === 'function' ? ctx.nowMsFn : undefined,
        setTimer: ctx.setTimer,
        clearTimer: ctx.clearTimer,
        pidAlive: ctx.pidAlive,
        pidMatchesLock: ctx.pidMatchesLock,
        pid: ctx.pid,
        run: ctx.run,
      },
    );
    if (bounded.skipped) {
      print('[' + nowIso() + '] ' + bounded.line);
      logmod.log('autoswitch: ' + bounded.line);
      return;
    }
    if (bounded.timedOut) {
      print('[' + nowIso() + '] ' + bounded.line);
      logmod.log('autoswitch: ' + bounded.line);
      process.exitCode = bounded.exitCode || 124;
      if (typeof ctx.exit === 'function') {
        ctx.exit(bounded.exitCode || 124);
      } else if (ctx._cliEntry === true) {
        process.exit(bounded.exitCode || 124);
      }
      return;
    }
    const r = bounded.value;
    // Unattended: a failed tick must show up as a non-zero exit in `launchctl list`, not vanish.
    if (r && r.state === 'error') process.exitCode = 1;
    return;
  }

  const autoYes = rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;
  if (!autoYes) {
    if (!process.stdin.isTTY)
      return fail('autoswitch swaps accounts WITHOUT asking each time — re-run with -y to confirm.');
    print('Autoswitch will monitor the active account every ' + interval + 's and, at ' + threshold + '% usage,');
    print(
      style.warn('swap the CLI credential automatically WITHOUT asking') +
        ' (strategy: ' +
        strategy +
        (group ? ', group: ' + group : '') +
        ').',
    );
    print(
      'Claude Desktop follows a swap through a restart taken only while it is idle, with a notification' +
        (_cfg.get(ctx, 'desktop.autoRestart') === false ? ' (off: desktop.autoRestart=false)' : '') +
        '.',
    );
    if (_failover.plan(ctx).enabled && _failover.state(ctx) === null)
      print(
        style.warn('If every account is known to be over the threshold') +
          ' and `keyflip failover setup` was done, Claude Code moves onto the PAID API failover (capped).',
      );
    print('Stop anytime with Ctrl-C.');
    const ok = await confirm('Start? [y/N] ');
    if (!ok) {
      print('Cancelled.');
      return;
    }
  }
  logmod.log(
    'autoswitch started (threshold=' + threshold + ', strategy=' + strategy + (group ? ', group=' + group : '') + ')',
  );
  print(
    style.dim(
      '  Tip: run it unattended instead — ' +
        style.bold('keyflip autoswitch install') +
        ' (launchd/cron, no terminal needed).',
    ),
  );
  for (;;) {
    const r = await oneTick();
    reportTick(r);
    await followDesktop(r);
    await sleep(interval * 1000);
  }
}

// Map the current directory (tree) to an account for `keyflip run`.
function cmdLink(ctx, rest) {
  if (rest.indexOf('--remove') !== -1) {
    if (links.remove(ctx, process.cwd())) print('🗑  unlinked ' + process.cwd());
    else print('this directory has no link.');
    return;
  }
  const arg = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  })[0];
  if (!arg) {
    const hit = links.lookup(ctx, process.cwd());
    // --porcelain: emit ONLY the pinned account name (or nothing) on stdout, for the shell hook
    // (`keyflip shell-init`) to eval safely. No decoration, so the hook can charset-validate it.
    if (rest.indexOf('--porcelain') !== -1) {
      if (hit) process.stdout.write(hit.name + '\n');
      return;
    }
    if (hit) print('linked: ' + hit.name + '  (via ' + hit.dir + ')');
    else print('this directory is not linked — link it with: keyflip link <name>');
    return;
  }
  const name = core.resolveProfile(ctx, arg);
  if (!name) return fail("no such account: '" + arg + "'");
  links.set(ctx, process.cwd(), name);
  print(style.ok('✅') + ' linked ' + process.cwd() + ' → ' + name + "  (used by 'keyflip run' here)");
}

// Account groups/tags: scope rotation/failover to a pool.
//   keyflip group [list] | members <g> | tag <account> <g...> | untag <account> <g>
function cmdGroup(ctx, rest) {
  const groups = _groups;
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case undefined:
    case 'list': {
      const g = groups.listGroups(ctx);
      const names = Object.keys(g).sort();
      if (JSON_MODE) {
        jsonOut({ groups: g });
        return;
      }
      if (!names.length) {
        print('no groups yet — tag an account: keyflip group tag <account> <group>');
        return;
      }
      names.forEach(function (name) {
        print(style.bold(name) + '  ' + g[name].join(', '));
      });
      return;
    }
    case 'members': {
      const grp = args[0];
      if (!grp) return fail('usage: keyflip group members <group>');
      const m = groups.membersOf(ctx, grp);
      if (JSON_MODE) {
        jsonOut({ group: grp, members: m });
        return;
      }
      if (!m.length) print('no accounts in group: ' + grp);
      else
        m.forEach(function (n) {
          print(n);
        });
      return;
    }
    case 'tag': {
      const acct = args[0];
      const tags = args.slice(1).filter(function (a) {
        return a.indexOf('-') !== 0;
      });
      if (!acct || !tags.length) return fail('usage: keyflip group tag <account> <group...>');
      const name = core.resolveProfile(ctx, acct);
      if (!name) return fail("no such account: '" + acct + "'");
      let cur = groups.tagsFor(ctx, name);
      try {
        tags.forEach(function (t) {
          cur = groups.addTag(ctx, name, t);
        });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ account: name, tags: cur });
        return;
      }
      print(style.ok('✅') + ' ' + name + ' → ' + cur.join(', '));
      return;
    }
    case 'untag': {
      const acct = args[0],
        grp = args[1];
      if (!acct || !grp) return fail('usage: keyflip group untag <account> <group>');
      const name = core.resolveProfile(ctx, acct);
      if (!name) return fail("no such account: '" + acct + "'");
      let cur;
      try {
        cur = groups.removeTag(ctx, name, grp);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ account: name, tags: cur });
        return;
      }
      print(style.ok('✅') + ' ' + name + (cur.length ? ' → ' + cur.join(', ') : ' (no groups)'));
      return;
    }
    default:
      return fail(
        'unknown: keyflip group ' + sub + ' (use: list | members <g> | tag <account> <g...> | untag <account> <g>)',
      );
  }
}

// SPEND/QUOTA BUDGETS: per-account (or '*' default) usage ceilings + breach/near-breach alerts.
// Reads the usage cache (populated by `keyflip list --usage`) — never fetches.
function cmdBudget(ctx, rest) {
  const budget = _budget;
  const sub = rest[0] || 'status';
  const args = rest.slice(1);
  function fmtPct(v) {
    return v == null ? '?' : Math.round(v) + '%';
  }
  function fmtLimits(l) {
    const p = [];
    if (l && l.fiveHourPct != null) p.push('5h ' + l.fiveHourPct + '%');
    if (l && l.sevenDayPct != null) p.push('7d ' + l.sevenDayPct + '%');
    return p.length ? p.join(' · ') : '(none)';
  }
  function target(name) {
    return name === '*' || name === 'default' || name === 'defaults' ? '*' : core.resolveProfile(ctx, name) || name;
  }
  function intFlag() {
    for (let i = 0; i < arguments.length; i++) {
      const j = args.indexOf(arguments[i]);
      if (j !== -1) return parseInt(args[j + 1], 10);
    }
    return undefined;
  }
  switch (sub) {
    case 'status': {
      const s = budget.status(ctx);
      if (JSON_MODE) {
        jsonOut({ budget: s });
        return;
      }
      if (s.defaults && (s.defaults.fiveHourPct != null || s.defaults.sevenDayPct != null))
        print('defaults  ' + fmtLimits(s.defaults));
      if (!s.accounts.length) {
        print('No account budgets set — add one:  keyflip budget set <account> --5h 80 --7d 90');
        return;
      }
      s.accounts.forEach(function (a) {
        print(
          style.bold(a.name) +
            '  limits ' +
            fmtLimits(a.limits) +
            '  usage 5h ' +
            fmtPct(a.usage.fiveHour) +
            ' / 7d ' +
            fmtPct(a.usage.sevenDay),
        );
        a.alerts.forEach(function (al) {
          print(
            '   ' +
              (al.breached ? style.err('BREACH') : style.warn('warn  ')) +
              '  ' +
              al.metric +
              '  ' +
              Math.round(al.pct) +
              '% vs limit ' +
              al.limit +
              '%',
          );
        });
      });
      return;
    }
    case 'set': {
      const who = args.filter(function (a) {
        return a.indexOf('-') !== 0;
      })[0];
      if (!who) return fail('usage: keyflip budget set <account> --5h N --7d N   (account may be "*" for defaults)');
      const five = intFlag('--5h', '--five-hour'),
        seven = intFlag('--7d', '--seven-day');
      if (five === undefined && seven === undefined) return fail('give at least one ceiling: --5h N and/or --7d N');
      const limits = {};
      if (five !== undefined) limits.fiveHourPct = five;
      if (seven !== undefined) limits.sevenDayPct = seven;
      const name = target(who);
      let entry;
      try {
        entry = budget.setLimit(ctx, name, limits);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ set: { account: name, limits: entry } });
        return;
      }
      print(style.ok('✅') + ' budget for ' + name + ': ' + fmtLimits(entry || {}));
      return;
    }
    case 'clear': {
      const who = args.filter(function (a) {
        return a.indexOf('-') !== 0;
      })[0];
      if (!who) return fail('usage: keyflip budget clear <account>   (account may be "*" for defaults)');
      const name = target(who);
      let existed;
      try {
        existed = budget.clear(ctx, name);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ cleared: existed ? name : null });
        return;
      }
      print(existed ? '🗑  cleared budget for ' + name : 'no budget set for ' + name);
      return;
    }
    case 'key':
      return budgetkeys.run(ctx, args, { json: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail, style: style });
    default:
      return fail('unknown: keyflip budget ' + sub + ' (use: status | set | clear | key)');
  }
}

// keyflip import-env [<file>] [--dry-run] [--env] — import provider endpoints from a .env file
// (default ./.env) or the process environment (--env). --dry-run lists candidates, keys REDACTED.
async function cmdImportEnv(ctx, rest) {
  const dry = rest.indexOf('--dry-run') !== -1;
  if (dry) onlyPlans();
  const useEnv = rest.indexOf('--env') !== -1;
  const file =
    rest.filter(function (a) {
      return a.indexOf('-') !== 0;
    })[0] || '.env';
  let res;
  try {
    res = useEnv ? importcreds.fromEnv(ctx, process.env) : importcreds.fromFile(ctx, file);
  } catch (e) {
    return fail(e.message);
  }
  const cands = res.candidates;
  if (!cands.length) {
    if (JSON_MODE) {
      jsonOut({ candidates: [] });
      return;
    }
    print('No importable credentials found' + (useEnv ? ' in the environment.' : ' in ' + res.path + '.'));
    return;
  }
  if (dry) {
    const sum = importcreds.summarize(cands);
    if (JSON_MODE) {
      jsonOut({ dryRun: true, candidates: sum });
      return;
    }
    print('Would import ' + cands.length + ' provider(s) (keys redacted):');
    sum.forEach(function (s) {
      print('  ' + s.name + '  ' + s.baseUrl + '  [' + s.authScheme + ']  key=' + s.key);
    });
    return;
  }
  const imported = [];
  cands.forEach(function (c) {
    provider.add(ctx, c.name, { baseUrl: c.baseUrl, authScheme: c.authScheme, key: c.key });
    logmod.log('import-env provider add ' + c.name);
    imported.push(importcreds.summarize([c])[0]);
  });
  if (JSON_MODE) {
    jsonOut({ imported: imported });
    return;
  }
  print(style.ok('✅') + ' imported ' + imported.length + ' provider(s):');
  imported.forEach(function (s) {
    print('  ' + s.name + '  ' + s.baseUrl + '  (key ' + s.key + ')');
  });
  print('Activate one with:  keyflip use <name>   (back to your subscription:  keyflip provider off)');
}

// Print the shell auto-activation hook (direnv-style for account pins). Clean stdout only.
function cmdShellInit(rest) {
  const shellhook = _shellhook;
  const shell = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  })[0];
  if (!shell) return fail('usage: keyflip shell-init <bash|zsh|fish>');
  if (!shellhook.isSupported(shell))
    return fail("unsupported shell: '" + shell + "' (supported: " + shellhook.supported().join(', ') + ')');
  process.stdout.write(shellhook.hook(shell));
}

// keyflip log — VIEW the action/audit log (<configDir>/logs/keyflip.log).
function cmdAuditLog(ctx, rest) {
  const ti = rest.indexOf('--tail');
  const limit = ti !== -1 ? parseInt(rest[ti + 1], 10) || 50 : 50;
  const gi = rest.indexOf('--grep');
  const grep = gi !== -1 ? rest[gi + 1] : null;
  const si = rest.indexOf('--since');
  const since = si !== -1 ? rest[si + 1] : null;
  const seen = auditview.view(ctx, { limit: limit, grep: grep, since: since });
  const entries = seen.entries;
  if (JSON_MODE) {
    jsonOut({ log: auditview.path(ctx), entries: entries, truncated: seen.truncated });
    return;
  }
  if (!entries.length) print('(no matching log entries — ' + auditview.path(ctx) + ')');
  entries.forEach(function (e) {
    print(e.ts + '  ' + e.msg);
  });
  if (seen.truncated) print(style.dim('(the log is longer than what was read; older entries may match too)'));
}

// Notifications / webhooks on key events (quota / switch / fleet-reply / job-lost).
async function cmdNotify(ctx, rest) {
  const notify = _notify;
  const sub = rest[0];
  const args = rest.slice(1);
  if (sub === 'status' || sub === undefined) {
    const cfg = notify.getConfig(ctx);
    if (JSON_MODE) {
      jsonOut({ notify: cfg });
      return;
    }
    print('Notifications:');
    print('  webhook: ' + (cfg.webhook || style.dim('(none)')));
    print(
      '  desktop: ' +
        (cfg.desktop ? 'on' + (ctx.platform === 'darwin' ? '' : style.dim(' (macOS only — inactive here)')) : 'off'),
    );
    const app = notify.appStatus(ctx);
    if (app && app.used && !app.installed)
      print(style.warn('⚠ ') + 'the notification app is missing, no banner is shown. Build it: ' + app.fix);
    print(
      '  command: ' +
        (cfg.command
          ? cfg.command[0] + style.dim(' (' + cfg.command.length + (cfg.command.length === 1 ? ' item)' : ' items)'))
          : style.dim('(none)')),
    );
    print('  events:  ' + (cfg.events.length ? cfg.events.join(', ') : style.dim('(none)')));
    return;
  }
  if (sub === 'set') {
    const patch = {};
    let hasCmd = false;
    let cmdPath = null;
    const cmdArgs = [];
    let sawCmdArg = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--webhook' || a.indexOf('--webhook=') === 0) {
        const v = a === '--webhook' ? args[++i] : a.slice('--webhook='.length);
        patch.webhook = v || null;
      } else if (a === '--events' || a.indexOf('--events=') === 0) {
        const v = a === '--events' ? args[++i] : a.slice('--events='.length);
        patch.events = String(v || '')
          .split(',')
          .map(function (s) {
            return s.trim();
          })
          .filter(Boolean);
      } else if (a === '--desktop') {
        patch.desktop = true;
      } else if (a === '--no-desktop') {
        patch.desktop = false;
      } else if (a === '--command' || a.indexOf('--command=') === 0) {
        const v = a === '--command' ? args[++i] : a.slice('--command='.length);
        if (v === undefined) return fail('--command requires an absolute path');
        hasCmd = true;
        cmdPath = v;
        delete patch.command;
      } else if (a === '--command-arg' || a.indexOf('--command-arg=') === 0) {
        const v = a === '--command-arg' ? args[++i] : a.slice('--command-arg='.length);
        if (v === undefined) return fail('--command-arg requires a value');
        sawCmdArg = true;
        cmdArgs.push(v);
      } else if (a === '--no-command') {
        hasCmd = false;
        cmdPath = null;
        cmdArgs.length = 0;
        sawCmdArg = false;
        patch.command = null;
      }
    }
    if (sawCmdArg && !hasCmd) return fail('--command-arg requires --command <absolute-path>');
    if (hasCmd) patch.command = [cmdPath].concat(cmdArgs);
    if (!Object.keys(patch).length)
      return fail(
        'nothing to set (use --webhook URL | --events a,b,c | --desktop | --no-desktop | --command PATH [--command-arg ARG]... | --no-command)',
      );
    const cfg = notify.setConfig(ctx, patch);
    if (patch.webhook && !cfg.webhook) print(style.warn('⚠ ') + 'webhook ignored — must be an http(s) URL');
    if (patch.command && !cfg.command)
      print(style.warn('⚠ ') + 'command ignored — must be an absolute path (1-8 items, no control chars)');
    if (JSON_MODE) {
      jsonOut({ notify: cfg });
      return;
    }
    print(style.ok('✅') + ' notifications updated.');
    return cmdNotify(ctx, ['status']);
  }
  if (sub === 'off') {
    const cfg = notify.setConfig(ctx, { webhook: null, desktop: false, command: null });
    if (JSON_MODE) {
      jsonOut({ notify: cfg });
      return;
    }
    print(style.ok('✅') + ' notifications off (webhook cleared, desktop disabled, command cleared).');
    return;
  }
  if (sub === 'send') {
    let title;
    let body;
    let open;
    let group;
    const seen = { title: false, body: false, open: false, group: false };
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      let flag = null;
      let val;
      if (a === '--title' || a === '--body' || a === '--open' || a === '--group') {
        if (i + 1 >= args.length) {
          fail(a + ' requires a value', { code: 'invalid-args' });
          process.exitCode = 2;
          return;
        }
        flag = a.slice(2);
        val = args[++i];
      } else if (
        a.indexOf('--title=') === 0 ||
        a.indexOf('--body=') === 0 ||
        a.indexOf('--open=') === 0 ||
        a.indexOf('--group=') === 0
      ) {
        const eq = a.indexOf('=');
        flag = a.slice(2, eq);
        val = a.slice(eq + 1);
      } else {
        fail('unexpected argument: ' + a, { code: 'invalid-args' });
        process.exitCode = 2;
        return;
      }
      if (seen[flag]) {
        fail('duplicate --' + flag, { code: 'invalid-args' });
        process.exitCode = 2;
        return;
      }
      seen[flag] = true;
      if (flag === 'title') title = val;
      else if (flag === 'body') body = val;
      else if (flag === 'open') open = val;
      else if (flag === 'group') group = val;
    }
    const r = await notify.sendDesktop(ctx, {
      title: title,
      body: body,
      open: seen.open ? open : undefined,
      group: seen.group ? group : undefined,
    });
    if (r.ok) {
      if (JSON_MODE) {
        jsonOut(r);
        return;
      }
      print(style.ok('✅') + ' notification sent.');
      return;
    }
    const safeMsg = redact(r.message || r.reason || 'notification failed');
    if (JSON_MODE) {
      jsonOut(Object.assign({ error: { code: r.reason || 'notify-failed', message: safeMsg } }, r));
    } else {
      process.stderr.write(style.err('❌ ') + safeMsg + '\n');
    }
    process.exitCode = r.code || 1;
    return;
  }
  if (sub === 'test') {
    const r = await notify.test(ctx);
    if (JSON_MODE) {
      jsonOut(r);
      return;
    }
    if (r.sent)
      print(
        style.ok('✅') +
          ' test notification sent (' +
          r.channels
            .filter(function (c) {
              return c.ok;
            })
            .map(function (c) {
              return c.channel;
            })
            .join(', ') +
          ')',
      );
    else {
      print(
        style.err('✗') +
          ' not sent: ' +
          (r.reason || 'unknown') +
          (r.channels.length
            ? '  [' +
              r.channels
                .map(function (c) {
                  return c.channel + ':' + (c.ok ? 'ok' : c.reason);
                })
                .join(', ') +
              ']'
            : ''),
      );
      process.exitCode = 1;
    }
    return;
  }
  return fail(
    'usage: keyflip notify [status | set --webhook URL --events a,b,c [--desktop|--no-desktop] [--command PATH [--command-arg ARG]...|--no-command] | send --title T --body B [--open ADDR] [--group G] | test | off]',
  );
}

// ===== Wave-2 (strategic): orchestrator / cost / team / policy / vault / integrations / router =====

// Headless job queue: run a prompt on the best available account, isolated.
async function cmdRunJob(ctx, rest) {
  const orchestrator = _orchestrator;
  const fv = function (n) {
    const i = rest.indexOf(n);
    return i !== -1 ? rest[i + 1] : undefined;
  };
  const mcpFlag = _mcprun.takeFlag(rest);
  if (mcpFlag.error) return fail(mcpFlag.error);
  rest = mcpFlag.rest;
  const group = fv('--group');
  const strategy = fv('--strategy') || 'best';
  const prompt = rest
    .filter(function (a, i) {
      return a.indexOf('-') !== 0 && rest[i - 1] !== '--group' && rest[i - 1] !== '--strategy';
    })
    .join(' ')
    .trim();
  if (!prompt)
    return fail('usage: keyflip run-job "<prompt>" [--group <g>] [--strategy best|next-available] [--mcp <set>]');
  let job;
  try {
    job = orchestrator.enqueue(ctx, { prompt: prompt, cwd: process.cwd(), group: group, mcp: mcpFlag.set });
  } catch (e) {
    return fail(e.message);
  }
  const done = await orchestrator.runJob(ctx, job, { strategy: strategy });
  if (!JSON_MODE) saySessionNote(done.note);
  if (JSON_MODE) {
    jsonOut({ job: done });
    return;
  }
  if (done.status === 'done') {
    print(style.ok('✅') + ' ran on ' + done.account);
    print(done.result || '');
  } else fail('job failed' + (done.account ? ' on ' + done.account : '') + ': ' + (done.error || 'unknown'));
}
async function cmdJobs(ctx, rest) {
  const orchestrator = _orchestrator;
  const sub = rest[0] || 'list';
  const fv = function (n) {
    const i = rest.indexOf(n);
    return i !== -1 ? rest[i + 1] : undefined;
  };
  if (sub === 'list') {
    const jobs = orchestrator.list(ctx);
    if (JSON_MODE) {
      jsonOut({ jobs: jobs });
      return;
    }
    if (!jobs.length) {
      print('no jobs — queue one:  keyflip run-job "<prompt>"');
      return;
    }
    jobs.forEach(function (j) {
      print(
        style.bold(j.id.slice(0, 8)) +
          '  ' +
          String(j.status).padEnd(7) +
          '  ' +
          (j.account || '-') +
          '  ' +
          String(j.prompt).replace(/\s+/g, ' ').slice(0, 60),
      );
    });
    return;
  }
  if (sub === 'run') {
    const done = await orchestrator.runNext(ctx, { strategy: fv('--strategy') || 'best' });
    if (JSON_MODE) {
      jsonOut({ job: done });
      return;
    }
    if (!done) {
      print('no queued jobs.');
      return;
    }
    saySessionNote(done.note);
    if (done.status === 'done') {
      print(style.ok('✅') + ' ran ' + done.id.slice(0, 8) + ' on ' + done.account);
      print(done.result || '');
    } else fail('job ' + done.id.slice(0, 8) + ' failed: ' + (done.error || 'unknown'));
    return;
  }
  if (sub === 'clear') {
    let n;
    try {
      n = orchestrator.clear(ctx, { status: fv('--status') });
    } catch (e) {
      return fail(e.message);
    }
    if (JSON_MODE) {
      jsonOut({ cleared: n });
      return;
    }
    print('🗑  cleared ' + n + ' job' + (n === 1 ? '' : 's'));
    return;
  }
  return fail('unknown: keyflip jobs ' + sub + ' (use: list | run | clear)');
}
async function cmdFanout(ctx, rest) {
  const orchestrator = _orchestrator;
  const i = rest.indexOf('--accounts');
  const accountsArg = i !== -1 ? rest[i + 1] : undefined;
  const prompt = rest
    .filter(function (a, idx) {
      return a.indexOf('-') !== 0 && rest[idx - 1] !== '--accounts';
    })
    .join(' ')
    .trim();
  if (!prompt || !accountsArg) return fail('usage: keyflip fanout "<prompt>" --accounts a,b,c');
  const names = accountsArg
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean)
    .map(function (a) {
      return core.resolveProfile(ctx, a) || a;
    });
  const results = await orchestrator.fanOut(ctx, prompt, names, { cwd: process.cwd() });
  if (JSON_MODE) {
    jsonOut({ results: results });
    return;
  }
  results.forEach(function (r) {
    print(style.bold('── ' + r.account + ' ──'));
    print(r.error ? style.err('error: ' + r.error) : r.result || '');
    saySessionNote(r.note);
  });
}

// COST intelligence: unified spend, prediction, per-project attribution.
async function cmdCost(ctx, rest) {
  const sub = rest[0] || 'status';
  const args = rest.slice(1);
  // The live price overlay (prices.js) wins per model id over the bundled
  // snapshot; null when no cache is present. Hot-reloaded, so a refresh made in
  // another terminal applies to the next command without a restart.
  const table = prices.overlay(ctx);
  if (sub === 'status') {
    const u = cost.unified(ctx);
    if (JSON_MODE) {
      jsonOut(u);
      return;
    }
    (u.accounts || []).forEach(function (a) {
      const usd = a.measured ? '  ' + cost.fmtUsd(a.costUSD) : '';
      print(
        style.bold(String(a.name).padEnd(16)) +
          ' 5h ' +
          (a.fiveHourPct == null ? '?' : Math.round(a.fiveHourPct) + '%') +
          ' · 7d ' +
          (a.sevenDayPct == null ? '?' : Math.round(a.sevenDayPct) + '%') +
          usd,
      );
    });
    if (u.totals)
      print(
        style.dim(
          'totals: ' +
            (u.totals.accounts || 0) +
            ' account(s)' +
            (u.totals.costUSD != null ? ' · ' + cost.fmtUsd(u.totals.costUSD) : ''),
        ),
      );
    if (u.note) print(style.dim(u.note));
    return;
  }
  if (sub === 'predict') {
    const acct = args.filter(function (a) {
      return a.indexOf('-') !== 0;
    })[0];
    if (!acct) return fail('usage: keyflip cost predict <account>');
    const name = core.resolveProfile(ctx, acct);
    if (!name) return fail("no such account: '" + acct + "'");
    const p = cost.predict(ctx, name);
    if (JSON_MODE) {
      jsonOut(p);
      return;
    }
    (p.windows || []).forEach(function (w) {
      print(
        style.bold(w.metric) +
          '  ' +
          Math.round(w.pct || 0) +
          '%  rate ' +
          (w.ratePerHour == null ? '?' : w.ratePerHour + '%/h') +
          '  eta ' +
          cost.fmtEta(w.etaMinutes),
      );
    });
    return;
  }
  if (sub === 'by-project') {
    const li = args.indexOf('--limit');
    const r = cost.attribute(ctx, {
      maxSessions: li !== -1 ? parseInt(args[li + 1], 10) : undefined,
      prices: table,
    });
    if (JSON_MODE) {
      jsonOut(r);
      return;
    }
    (r.byCwd || []).forEach(function (b) {
      print(
        style.bold(
          String(b.cwd || '?')
            .slice(-40)
            .padEnd(40),
        ) +
          '  ' +
          b.sessions +
          ' sess · ' +
          ((b.tokens && b.tokens.total) || 0) +
          ' tok' +
          (b.costUSD != null ? '  ' + cost.fmtUsd(b.costUSD) + (b.estimate ? ' (est)' : '') : ''),
      );
    });
    if (r.note) print(style.dim(r.note));
    return;
  }
  if (sub === 'rates') {
    const model = args.filter(function (a) {
      return a.indexOf('-') !== 0;
    })[0];
    const money = function (n) {
      const cents = (Math.round(n * 100) / 100).toFixed(2);
      return '$' + (Math.abs(Number(cents) - n) < 1e-9 ? cents : String(Number(n.toFixed(4))));
    };
    const describe = function (id) {
      const c = cost.rateCard(id, table);
      const lc = c.longContext;
      print(
        style.bold(id) +
          (c.fallback ? style.dim(' (unknown model -> fallback card)') : '') +
          '  in ' +
          money(c.inputPerMTok) +
          '/MTok · out ' +
          money(c.outputPerMTok) +
          '/MTok',
      );
      print(
        '  cache  read ' +
          c.cache.read +
          'x ' +
          money(c.inputPerMTok * c.cache.read) +
          ' · 5m write 1.25x ' +
          money(c.inputPerMTok * c.cache.write5m) +
          ' · 1h write 2x ' +
          money(c.inputPerMTok * c.cache.write1h),
      );
      print(
        '  long context  ' +
          (lc
            ? lc.threshold / 1000 +
              'K+ prompt -> in ' +
              lc.inputMult +
              'x ' +
              money(c.inputPerMTok * lc.inputMult) +
              ' · out ' +
              lc.outputMult +
              'x ' +
              money(c.outputPerMTok * lc.outputMult)
            : 'no premium'),
      );
      print('  fast mode     ' + (c.fast ? c.fast + 'x on every rate' : 'not offered'));
    };
    if (model) {
      if (JSON_MODE) {
        jsonOut(cost.rateCard(model, table));
        return;
      }
      describe(model);
      return;
    }
    const ids = Object.keys(cost.PRICING);
    if (table) {
      Object.keys(table).forEach(function (id) {
        if (ids.indexOf(id) === -1) ids.push(id);
      });
    }
    if (JSON_MODE) {
      jsonOut({
        asOf: cost.PRICING_AS_OF,
        live: !!table,
        models: ids.map(function (id) {
          return cost.rateCard(id, table);
        }),
      });
      return;
    }
    print('Rate card (USD per MTok), as of ' + cost.PRICING_AS_OF + ':');
    if (table) print(style.dim('live price cache in effect — keyflip cost prices shows its age and digest'));
    ids.forEach(describe);
    print(style.dim('Estimates: list prices drift, and unknown models get a conservative fallback card.'));
    return;
  }
  if (sub === 'prices') {
    const wantRefresh = args.indexOf('--refresh') !== -1;
    const wantClear = args.indexOf('--clear') !== -1;
    const pi = args.indexOf('--pin');
    let pin = null;
    if (pi !== -1) {
      const raw = args[pi + 1];
      if (!raw || raw.indexOf('--') === 0) {
        return fail('--pin needs a 64-character sha-256 hex digest');
      }
      pin = raw;
    }
    const cfgPin = _cfg.get(ctx, 'cost.pricesSha256') || '';
    const cfgUrl = _cfg.get(ctx, 'cost.pricesUrl') || '';
    const url = process.env.KEYFLIP_PRICES_URL || cfgUrl || prices.DEFAULT_URL;
    if (wantClear) {
      const gone = prices.clear(ctx);
      if (JSON_MODE) {
        jsonOut({ cleared: gone });
        return;
      }
      print(gone ? 'Price cache cleared; the bundled snapshot is in use again.' : 'No price cache to clear.');
      return;
    }
    if (wantRefresh) {
      const res = await prices.refresh(ctx, { url: url, pin: pin || cfgPin || null });
      if (!res.ok) {
        if (JSON_MODE) {
          jsonOut(res);
          process.exitCode = 1;
          return;
        }
        return fail('price refresh failed: ' + res.error);
      }
      if (JSON_MODE) {
        jsonOut(res);
        return;
      }
      print(
        'Price table refreshed: ' +
          res.models +
          ' models (' +
          res.newModels +
          ' new, ' +
          res.repriced +
          ' repriced, ' +
          res.dropped +
          ' dropped)',
      );
      print('  sha256 ' + res.digest);
      print('  cached ' + res.fetchedAt + ' · ' + res.url);
      if (res.pinMatches) print('  pin matches the configured cost.pricesSha256');
      return;
    }
    const st = prices.describe(ctx, { pin: pin || cfgPin || null, url: url });
    if (JSON_MODE) {
      jsonOut(st);
      return;
    }
    if (st.source === 'cache') {
      print(
        'Price table: live cache (' + st.models + ' models, fetched ' + st.fetchedAt + ', ' + st.ageHours + 'h ago)',
      );
      print('  bundled as-of ' + st.bundledAsOf + ' · ' + st.shadowed + ' ids repriced · ' + st.added + ' new');
      print('  sha256 ' + st.digest);
      print('  source ' + st.url);
      if (st.pin) {
        print(
          st.pinMatches
            ? '  pin (cost.pricesSha256) matches'
            : '  pin (cost.pricesSha256) does NOT match — refresh refused earlier',
        );
      } else {
        print(style.dim('  unpinned — pin it with: keyflip config set cost.pricesSha256 ' + st.digest));
      }
      return;
    }
    print('Price table: bundled snapshot (' + st.bundledAsOf + ', ' + st.bundledModels + ' models)');
    print('  no live cache — keyflip cost prices --refresh fetches the LiteLLM price list');
    print('  source ' + st.url);
    return;
  }
  return fail(
    'unknown: keyflip cost ' +
      sub +
      ' (use: status | predict <acct> | by-project | rates [model] | prices [--refresh|--clear|--pin <sha256>])',
  );
}

// TEAM POOL: a shared, encrypted credential pool with role-scoped visibility.
const TEAM_VALUE_FLAGS = ['--dir', '--pool', '--passphrase-file', '--role', '--as', '--owner', '--account'];
function collectAccountFlags(rest) {
  const map = {};
  let any = false;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--account' && rest[i + 1]) {
      any = true;
      const spec = rest[i + 1];
      const c = spec.lastIndexOf(':');
      if (c > 0) map[spec.slice(0, c)] = spec.slice(c + 1);
      else map[spec] = 'member';
      i++;
    }
  }
  return any ? map : null;
}
async function cmdTeam(ctx, rest) {
  const teampool = _teampool;
  const sub = rest[0];
  if (sub === 'list' || sub === undefined) {
    const pools = teampool.list(ctx);
    if (JSON_MODE) {
      jsonOut({ pools: pools });
      return;
    }
    if (!pools.length) {
      print(
        style.dim(
          'No team pools yet. Publish one: keyflip team publish --dir <shared> --pool <name> --passphrase-file <f>',
        ),
      );
      return;
    }
    print(style.bold('Team pools:'));
    pools.forEach(function (p) {
      print(
        '  ' +
          style.bold(String(p.pool).padEnd(16)) +
          ' ' +
          style.dim(
            (p.role || '?') +
              ' · ' +
              (p.dir || '?') +
              ' · ' +
              String(p.at || '')
                .slice(0, 16)
                .replace('T', ' '),
          ),
      );
    });
    return;
  }
  const dir = flagVal(rest, '--dir');
  const pool = flagVal(rest, '--pool');
  const passphrase = readSecretArg(rest, '--passphrase-file');
  if (!dir) return fail('a shared pool directory is required: --dir <shared-folder>');
  if (!pool) return fail('a pool name is required: --pool <name>');
  if (!passphrase) return fail('a pool passphrase is required: --passphrase-file <file>');
  const base = { dir: dir, pool: pool, passphrase: passphrase };
  try {
    if (sub === 'publish') {
      const r = teampool.publish(
        ctx,
        Object.assign({}, base, { accounts: collectAccountFlags(rest), owner: flagVal(rest, '--owner') || undefined }),
      );
      if (JSON_MODE) {
        jsonOut({ teamPublish: r });
        return;
      }
      print(style.ok('🔒') + ' published pool ' + style.bold(r.pool) + ' → ' + style.bold(r.dir) + ' (encrypted).');
      r.accounts.forEach(function (a) {
        print('   ' + style.ok('•') + ' ' + a.name + ' ' + style.dim('(' + a.role + ')'));
      });
      return;
    }
    if (sub === 'pull') {
      const r = teampool.pull(
        ctx,
        Object.assign({}, base, {
          asRole: flagVal(rest, '--as') || flagVal(rest, '--role') || 'member',
          force: rest.indexOf('--force') !== -1,
        }),
      );
      if (JSON_MODE) {
        jsonOut({ teamPull: r });
        return;
      }
      print(
        style.ok('📥') +
          ' pulled ' +
          style.bold(r.pool) +
          ' as ' +
          style.bold(r.role) +
          ': imported ' +
          r.imported.length +
          ', skipped ' +
          r.skipped.length +
          ' (of ' +
          r.visible.length +
          ' visible).',
      );
      if (r.imported.length) print('   ' + style.dim('imported: ' + r.imported.join(', ')));
      return;
    }
    if (sub === 'members') {
      const ms = teampool.members(ctx, base);
      if (JSON_MODE) {
        jsonOut({ members: ms });
        return;
      }
      print(style.bold('Members of ' + pool + ':'));
      ms.forEach(function (m) {
        print('  ' + style.ok('●') + ' ' + m.id + ' ' + style.dim('(' + m.role + ')'));
      });
      return;
    }
    if (sub === 'add-member') {
      const id = positionals(rest.slice(1), TEAM_VALUE_FLAGS)[0];
      const role = flagVal(rest, '--role') || 'member';
      if (!id)
        return fail(
          'usage: keyflip team add-member <id> [--role owner|member] --dir <shared> --pool <name> --passphrase-file <f>',
        );
      teampool.addMember(ctx, Object.assign({}, base, { id: id, role: role }));
      if (JSON_MODE) {
        jsonOut({ members: teampool.members(ctx, base) });
        return;
      }
      print(style.ok('✅') + ' ' + style.bold(id) + ' is now a ' + role + ' of ' + style.bold(pool) + '.');
      return;
    }
    if (sub === 'remove-member') {
      const id = positionals(rest.slice(1), TEAM_VALUE_FLAGS)[0];
      if (!id) return fail('usage: keyflip team remove-member <id> --dir <shared> --pool <name> --passphrase-file <f>');
      teampool.removeMember(ctx, Object.assign({}, base, { id: id }));
      if (JSON_MODE) {
        jsonOut({ members: teampool.members(ctx, base) });
        return;
      }
      print(style.ok('✅') + ' removed ' + style.bold(id) + ' from ' + style.bold(pool) + '.');
      return;
    }
  } catch (e) {
    return fail(e.message);
  }
  return fail(
    'usage: keyflip team <list|publish|pull|members|add-member|remove-member> --dir <shared> --pool <name> --passphrase-file <f>',
  );
}

// POLICY engine: constrain which account a directory/repo may use.
function cmdPolicy(ctx, rest) {
  const policy = _policy;
  const sub = rest[0];
  const args = rest.slice(1);
  function multi(flag) {
    const out = [];
    for (let i = 0; i < args.length; i++) if (args[i] === flag && args[i + 1] != null) out.push(args[++i]);
    return out;
  }
  function one(flag) {
    const j = args.indexOf(flag);
    return j !== -1 ? args[j + 1] : undefined;
  }
  function label(b) {
    return []
      .concat(
        b.accounts || [],
        (b.groups || []).map(function (g) {
          return '@' + g;
        }),
      )
      .join(',');
  }
  switch (sub) {
    case undefined:
    case 'list': {
      const st = policy.get(ctx);
      if (JSON_MODE) {
        jsonOut(st);
        return;
      }
      print('default: ' + st.default);
      if (!st.rules.length) {
        print('no policy rules — add one:  keyflip policy allow --cwd <dir> --account <name>');
        return;
      }
      st.rules.forEach(function (r) {
        const scope =
          [r.match.cwdPrefix ? 'cwd:' + r.match.cwdPrefix : null, r.match.repo ? 'repo:' + r.match.repo : null]
            .filter(Boolean)
            .join(' ') || '(global)';
        const parts = [];
        if (r.allow) parts.push('allow ' + label(r.allow));
        if (r.deny) parts.push('deny ' + label(r.deny));
        print(style.bold(r.id) + '  ' + scope + '  ' + parts.join('  ') + (r.note ? '  # ' + r.note : ''));
      });
      return;
    }
    case 'allow':
    case 'deny': {
      const match = {};
      const cwd = one('--cwd');
      if (cwd) match.cwdPrefix = cwd;
      const repo = one('--repo');
      if (repo) match.repo = repo;
      const rule = { id: one('--id'), match: match, note: one('--note') };
      rule[sub] = { accounts: multi('--account'), groups: multi('--group') };
      let added;
      try {
        added = policy.addRule(ctx, rule);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ added: added });
        return;
      }
      print(style.ok('✅') + ' added ' + sub + ' rule ' + added.id);
      return;
    }
    case 'remove':
    case 'rm': {
      const id = args.filter(function (a) {
        return a.indexOf('-') !== 0;
      })[0];
      if (!id) return fail('usage: keyflip policy remove <id>');
      const ok = policy.removeRule(ctx, id);
      if (JSON_MODE) {
        jsonOut({ removed: ok ? id : null });
        return;
      }
      print(ok ? '🗑  removed rule ' + id : 'no rule with id: ' + id);
      return;
    }
    case 'default': {
      let set;
      try {
        set = policy.setDefault(ctx, args[0]);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ default: set });
        return;
      }
      print(style.ok('✅') + ' default policy = ' + set);
      return;
    }
    case 'check': {
      const acct =
        one('--account') ||
        args.filter(function (a) {
          return a.indexOf('-') !== 0;
        })[0];
      if (!acct) return fail('usage: keyflip policy check --account <name> [--cwd <dir>] [--repo <r>]');
      const name = core.resolveProfile(ctx, acct) || acct;
      const res = policy.evaluate(ctx, { account: name, cwd: one('--cwd') || process.cwd(), repo: one('--repo') });
      if (JSON_MODE) {
        jsonOut(res);
        return;
      }
      print((res.allowed ? style.ok('ALLOWED') : style.err('DENIED')) + '  ' + name + '  — ' + res.reason);
      return;
    }
    default:
      return fail(
        'unknown: keyflip policy ' + sub + ' (use: list | allow | deny | remove <id> | default <allow|deny> | check)',
      );
  }
}

// VAULT backend: store credentials in 1Password / Bitwarden / HashiCorp Vault.
function cmdVault(ctx, rest) {
  const vault = _vault;
  let out;
  try {
    out = vault.cli(ctx, rest);
  } catch (e) {
    return fail(e.message);
  }
  if (JSON_MODE) {
    jsonOut(out.data);
    return;
  }
  out.lines.forEach(function (l) {
    print(l);
  });
}

// Post status/events to a Slack/Discord/generic webhook.
async function cmdPost(ctx, rest) {
  const integrations = _integrations;
  const r = await integrations.cli(ctx, rest, {});
  if (r.error) return fail(r.error);
  if (JSON_MODE) {
    jsonOut(r);
    return;
  }
  if (r.ok) print(style.ok('✅') + ' ' + r.text);
  else fail(r.text);
}

// Model ROUTING / arbitrage + response CACHE.
function cmdRoute(ctx, rest) {
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case 'list':
    case undefined: {
      const g = router.get(ctx);
      if (JSON_MODE) {
        jsonOut(g);
        return;
      }
      print('Model routes (arbitrage: ' + (g.arbitrage ? 'on' : 'off') + '):');
      const models = Object.keys(g.routes);
      if (!models.length) print('  (no pins — routing picks the cheapest provider that serves each model)');
      models.forEach(function (m) {
        print('  ' + m + ' → ' + g.routes[m]);
      });
      return;
    }
    case 'set': {
      if (!args[0] || !args[1]) return fail('usage: keyflip route set <model> <provider>');
      let r;
      try {
        r = router.setRoute(ctx, args[0], args[1]);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut(r);
        return;
      }
      print('📌 pinned ' + r.model + ' → ' + r.provider);
      return;
    }
    case 'clear': {
      if (!args[0]) return fail('usage: keyflip route clear <model>');
      const ok = router.clearRoute(ctx, args[0]);
      if (JSON_MODE) {
        jsonOut({ cleared: ok });
        return;
      }
      print(ok ? '🗑  cleared route: ' + args[0] : 'no route for ' + args[0]);
      return;
    }
    case 'arbitrage': {
      const on = args[0] === 'on' || args[0] === 'true';
      const off = args[0] === 'off' || args[0] === 'false';
      if (!on && !off) return fail('usage: keyflip route arbitrage <on|off>');
      const v = router.setArbitrage(ctx, on);
      if (JSON_MODE) {
        jsonOut({ arbitrage: v });
        return;
      }
      print('arbitrage: ' + (v ? 'on' : 'off'));
      return;
    }
    case 'explain': {
      const i = args.indexOf('--strategy');
      const usageText = 'usage: keyflip route explain <model> [--strategy cost|latency|composite]';
      const model = args[0];
      if (!model || model.indexOf('--') === 0 || (i !== -1 && !args[i + 1])) return fail(usageText);
      let r;
      try {
        r = router.route(ctx, { model: model, strategy: i === -1 ? undefined : args[i + 1] });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut(r);
        return;
      }
      print(model + ' → ' + (r.provider || 'no provider') + '  (' + r.reason + ')');
      (r.ranked || []).forEach(function (row) {
        print('  ' + row.name + '  score ' + (row.score === null ? '?' : row.score));
      });
      return;
    }
    default:
      return fail(
        'unknown: keyflip route ' +
          sub +
          ' (use: list | explain <model> | set <model> <provider> | clear <model> | arbitrage <on|off>)',
      );
  }
}
function cmdCache(ctx, rest) {
  const sub = rest[0];
  const args = rest.slice(1);
  if (sub === 'status' || sub === undefined) {
    const s = router.cacheStatus(ctx);
    const saved = proxycache.savings(ctx);
    if (JSON_MODE) {
      jsonOut(Object.assign({}, s, { savings: saved }));
      return;
    }
    print('Response cache (' + s.dir + '):');
    print('  entries: ' + s.count + ' / ' + s.cap + '   ' + s.bytes + ' bytes');
    if (s.oldest) print('  oldest: ' + s.oldest + '   newest: ' + s.newest);
    if (saved.hits) {
      print(
        '  saved: ' +
          saved.hits +
          ' request(s), ' +
          (saved.inputTokens + saved.outputTokens) +
          ' tokens, ~' +
          cost.fmtUsd(saved.savedUsd) +
          (saved.savedTry !== null ? ' (' + saved.savedTry.toFixed(2) + ' TRY)' : '') +
          ' list price' +
          (saved.estimated ? ' (est)' : ''),
      );
      if (saved.savedTry !== null && saved.withoutRate)
        print('  (the TRY figure leaves out ' + saved.withoutRate + ' hit(s) made while no exchange rate was set)');
    }
    return;
  }
  if (sub === 'purge') {
    let olderThanMs;
    const i = args.indexOf('--older-than-ms');
    if (i !== -1 && args[i + 1]) olderThanMs = Number(args[i + 1]);
    const r = router.cachePurge(ctx, { olderThanMs: olderThanMs });
    if (JSON_MODE) {
      jsonOut(r);
      return;
    }
    print('🗑  purged ' + r.removed + ' cache entr' + (r.removed === 1 ? 'y' : 'ies'));
    return;
  }
  return fail('unknown: keyflip cache ' + sub + ' (use: status | purge [--older-than-ms N])');
}

// ===== Wave-3: swarm / license / config / ui / surfaces =====

// SWARM: run ONE command across YOUR OWN enrolled fleet machines + reachability checks. Exec is
// CONSENT-GATED (a target only runs a queued command when its operator drains with --allow-exec);
// commands travel as an ARGV ARRAY spawned with NO shell — nothing to inject. Origin-authenticated.
async function cmdSwarm(ctx, rest) {
  const swarm = _swarm;
  const fleet = _fleet;
  const sub = rest[0];
  if (sub === 'run') {
    const to = flagVal(rest, '--to');
    const pos = positionals(rest.slice(1), ['--passphrase-file', '--to']);
    const command = pos[0];
    const args = pos.slice(1);
    if (!command) return fail('usage: keyflip swarm run <program> [args...] [--to <machine>] --passphrase-file <f>');
    const b = fleetBus(ctx, rest);
    if (!b) return;
    fleet.publish(ctx, b, {});
    let q;
    try {
      q = swarm.queueExec(ctx, b, { command: command, args: args, to: to });
    } catch (e) {
      return fail(e.message);
    }
    if (JSON_MODE) {
      jsonOut({ swarm: { group: q.group, command: q.command, args: q.args, targets: q.commands } });
      return;
    }
    print(
      style.ok('📨') +
        ' queued ' +
        style.bold(command + (args.length ? ' ' + args.join(' ') : '')) +
        ' → ' +
        style.bold(q.commands.length + ' machine(s)') +
        ' ' +
        style.dim('(group ' + q.group + ')'),
    );
    print(
      '   ' +
        style.dim(
          'Each target runs it only on `keyflip swarm drain --allow-exec`. Collect with `keyflip swarm results`.',
        ),
    );
    return;
  }
  if (sub === 'ping') {
    const to = flagVal(rest, '--to');
    const ti = rest.indexOf('--timeout');
    const pos = positionals(rest.slice(1), ['--passphrase-file', '--to', '--timeout']);
    const url = pos[0];
    if (!url)
      return fail(
        'usage: keyflip swarm ping <http(s)-url-you-control> [--to <machine>] [--timeout <s>] --passphrase-file <f>',
      );
    const b = fleetBus(ctx, rest);
    if (!b) return;
    fleet.publish(ctx, b, {});
    let q;
    try {
      q = swarm.ping(ctx, b, url, { to: to, timeout: ti !== -1 ? rest[ti + 1] : undefined });
    } catch (e) {
      return fail(e.message);
    }
    if (JSON_MODE) {
      jsonOut({ swarm: { group: q.group, ping: url, targets: q.commands } });
      return;
    }
    print(
      style.ok('📡') +
        ' queued a reachability check of ' +
        style.bold(url) +
        ' → ' +
        style.bold(q.commands.length + ' machine(s)') +
        ' ' +
        style.dim('(group ' + q.group + ')'),
    );
    return;
  }
  if (sub === 'drain') {
    const allowExec = rest.indexOf('--allow-exec') !== -1;
    const b = fleetBus(ctx, rest);
    if (!b) return;
    fleet.publish(ctx, b, {});
    let d;
    try {
      d = swarm.drainExec(ctx, b, { allowExec: allowExec });
    } catch (e) {
      return fail(e.message);
    }
    if (JSON_MODE) {
      jsonOut({ swarm: { drained: d.results } });
      return;
    }
    if (!d.results.length) {
      print(style.dim("No exec commands in this machine's inbox."));
      return;
    }
    if (!allowExec)
      print(
        style.warn('⚠') +
          ' exec is OFF by default — pass ' +
          style.bold('--allow-exec') +
          ' to actually run queued commands (they stay in the inbox until you do).',
      );
    d.results.forEach(function (r) {
      print('   ' + (r.ok ? style.ok('✓') : style.dim('•')) + ' ' + r.detail);
    });
    return;
  }
  if (sub === 'results') {
    const group = flagVal(rest, '--group');
    const prune = rest.indexOf('--prune') !== -1;
    const b = fleetBus(ctx, rest);
    if (!b) return;
    const reconcile = fleet.reconcileKeys(ctx, fleet.readFleet(ctx, b));
    const st = swarm.readState(ctx);
    const g = group || st.lastGroup;
    const results = swarm.aggregate(ctx, b, { group: g, reconcile: reconcile, prune: prune });
    if (JSON_MODE) {
      jsonOut({ swarm: { group: g || null, results: results } });
      return;
    }
    if (!results.length) {
      print(
        style.dim(
          'No results yet' + (g ? ' for group ' + g : '') + ' — targets must run `keyflip swarm drain --allow-exec`.',
        ),
      );
      return;
    }
    print(style.bold('Swarm results') + ' ' + style.dim('(' + results.length + '):'));
    results.forEach(function (r) {
      const mark =
        r.verified === false ? style.bad('✗ unverified') : r.ok ? style.ok('✓') : style.bad('✗ exit ' + r.code);
      print('  ' + mark + ' ' + style.bold(String(r.machine || '?').padEnd(14)) + ' ' + style.dim(r.command));
      if (r.stdout) print('      ' + r.stdout.replace(/\n/g, '\n      '));
      if (r.stderr) print('      ' + style.dim(r.stderr.replace(/\n/g, '\n      ')));
    });
    return;
  }
  if (sub === 'trust' || sub === 'untrust') {
    // Exec-trust allowlist: a machine may run exec HERE only if you explicitly trust it (never by
    // silent TOFU auto-pinning). Verify the fingerprint out-of-band before trusting — this grants RCE.
    const machineArg = positionals(rest.slice(1), ['--passphrase-file'])[0];
    if (!machineArg) return fail('usage: keyflip swarm ' + sub + ' <machine> --passphrase-file <f>');
    const b = fleetBus(ctx, rest);
    if (!b) return;
    const m = resolveMachine(fleet.readFleet(ctx, b), machineArg);
    if (m === 'ambiguous') return fail("'" + machineArg + "' matches more than one machine");
    if (!m) return fail("no fleet machine named '" + machineArg + "' (run `keyflip fleet status`)");
    if (sub === 'untrust') {
      const had = swarm.untrustExec(ctx, m.machineId);
      print(had ? '🗑  ' + m.name + ' is no longer trusted for exec here' : m.name + ' was not exec-trusted');
      return;
    }
    if (m.pubKey)
      print(
        '   ' +
          style.dim('key fingerprint: ') +
          style.bold(fleet.fingerprint(m.pubKey)) +
          style.dim('  — verify this is really YOUR machine before trusting it to run commands here.'),
      );
    swarm.trustExec(ctx, m.machineId);
    print(
      style.ok('✅') +
        ' now trusting ' +
        style.bold(m.name) +
        ' ' +
        style.dim('(' + m.machineId + ')') +
        ' to run exec commands on this machine.',
    );
    return;
  }
  if (sub === 'trusted') {
    const list = swarm.execTrustList(ctx);
    if (JSON_MODE) {
      jsonOut({ execTrust: list });
      return;
    }
    if (!list.length) {
      print(
        style.dim(
          'No machines are trusted for exec yet. Trust one: keyflip swarm trust <machine> --passphrase-file <f>',
        ),
      );
      return;
    }
    print(style.bold('Machines trusted to run exec here:'));
    list.forEach(function (id) {
      print('  ' + style.ok('●') + ' ' + id);
    });
    return;
  }
  return fail(
    'usage: keyflip swarm <run|ping|drain --allow-exec|results|trust <machine>|untrust <machine>|trusted> …  (runs on YOUR OWN enrolled fleet machines; exec is CONSENT-GATED + requires the sender be EXEC-TRUSTED; commands are an argv array, never a shell string)',
  );
}

// LICENSE: offline plan management (Ed25519-signed license, verified locally — no phone-home).
function cmdLicense(ctx, rest) {
  const lic = _lic;
  const sub = rest[0] || 'status';
  switch (sub) {
    case 'status': {
      const s = lic.status(ctx);
      const feats = lic.unlockedFeatures(ctx);
      const enforced = lic.enforcementEnabled();
      if (JSON_MODE) {
        jsonOut({
          plan: lic.tier(ctx),
          tier: s.tier,
          email: s.email,
          expiry: s.expiry,
          valid: s.valid,
          reason: s.reason,
          seats: s.seats,
          daysLeft: s.daysLeft,
          graceEndsAt: s.graceEndsAt,
          trial: s.trial,
          features: feats,
          enforcement: enforced,
        });
        return;
      }
      print(style.bold('plan: ') + lic.tier(ctx) + (s.valid ? '' : '  (' + s.reason + ')'));
      if (s.email) print('email:  ' + s.email);
      if (s.seats) print('seats:  ' + s.seats);
      if (s.expiry)
        print(
          'expiry: ' +
            s.expiry +
            (s.valid && s.daysLeft !== null
              ? '  (' + s.daysLeft + ' day' + (s.daysLeft === 1 ? '' : 's') + ' left)'
              : ''),
        );
      if (s.trial) print('trial:  the pro plan, once per machine; it ends at the expiry above');
      if (s.graceEndsAt) print('grace:  paid features keep working until ' + s.graceEndsAt);
      print('features: ' + (feats.length ? feats.join(', ') : '(none — free)'));
      // Say whether the paywall is actually gating anything. A valid pro
      // license with enforcement off means "nothing is locked yet" — without
      // this line that reads like a broken license.
      print(
        enforced
          ? 'paywall: on (paid features are gated)'
          : 'paywall: off (KEYFLIP_LICENSING is not set — paid features are not gated yet)',
      );
      return;
    }
    case 'activate': {
      const file = rest.slice(1).filter(function (a) {
        return a.indexOf('-') !== 0;
      })[0];
      if (!file) return fail('usage: keyflip license activate <file>');
      let r;
      try {
        r = lic.activate(ctx, { file: file });
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut(r);
        return;
      }
      print(
        style.ok('✅') +
          ' activated ' +
          r.tier +
          ' plan' +
          (r.seats ? ' (' + r.seats + ' seat' + (r.seats === 1 ? '' : 's') + ')' : '') +
          (r.email ? ' for ' + r.email : '') +
          (r.expiry ? ' (expires ' + r.expiry + ')' : ''),
      );
      return;
    }
    case 'trial': {
      let r;
      try {
        r = lic.startTrial(ctx);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut(r);
        return;
      }
      print(style.ok('✅') + ' the ' + r.tier + ' plan is open for ' + lic.TRIAL_DAYS + ' days, until ' + r.expiry);
      return;
    }
    case 'usage': {
      const u = lic.valueSummary(ctx);
      if (JSON_MODE) {
        jsonOut(Object.assign({ enforcement: lic.enforcementEnabled() }, u));
        return;
      }
      const row = function (label, key) {
        print('  ' + label.padEnd(44) + String(u.thisMonth[key]).padStart(8) + String(u.total[key]).padStart(8));
      };
      print('What keyflip did here'.padEnd(46) + u.month.padStart(8) + 'all'.padStart(8));
      row('left an account at its limit', 'limitSwitches');
      row('used quota before it expired', 'earlySwitches');
      row('moved the desktop app', 'desktopSwitches');
      row('kept working through the API gateway', 'apiFailovers');
      if (!lic.enforcementEnabled())
        print(style.dim('  Nothing is counted while the paywall is off (KEYFLIP_LICENSING is not set).'));
      return;
    }
    case 'deactivate': {
      const had = lic.deactivate(ctx);
      if (JSON_MODE) {
        jsonOut({ deactivated: had });
        return;
      }
      print(had ? '🗑  license removed — back to free' : 'no license was active.');
      return;
    }
    default:
      return fail('usage: keyflip license <status|trial|usage|activate <file>|deactivate>');
  }
}

// CONFIG (E4): one validated home for scattered toggles (<configDir>/config.json).
function cmdConfig(ctx, rest) {
  const config = _cfg;
  const sub = rest[0] || 'list';
  const args = rest.slice(1);
  switch (sub) {
    case 'list': {
      const eff = config.getAll(ctx),
        schema = config.describe();
      if (JSON_MODE) {
        jsonOut({ config: Object.assign({}, eff), schema: Object.assign({}, schema) });
        return;
      }
      Object.keys(schema)
        .sort()
        .forEach(function (key) {
          const s = schema[key];
          const meta =
            s.type +
            ', default ' +
            JSON.stringify(s.default) +
            (s.values ? ', one of: ' + s.values.join('|') : '') +
            (typeof s.min === 'number' ? ', ' + (s.allowZero ? '0 or ' : '') + s.min + '..' + s.max : '');
          print(style.bold(key) + ' = ' + JSON.stringify(eff[key]) + '  ' + style.dim('(' + meta + ')'));
          print('    ' + style.dim(s.help));
        });
      return;
    }
    case 'get': {
      const key = args[0];
      if (!key) return fail('usage: keyflip config get <key>');
      let val;
      try {
        val = config.get(ctx, key);
      } catch (e) {
        return fail(e.message);
      }
      if (JSON_MODE) {
        jsonOut({ key: key, value: val });
        return;
      }
      print(JSON.stringify(val));
      return;
    }
    case 'set': {
      const key = args[0];
      if (!key || args.length < 2) return fail('usage: keyflip config set <key> <value>');
      let val;
      try {
        val = config.set(ctx, key, args[1]);
      } catch (e) {
        return fail(e.message);
      }
      // A key-file PATH: say whether the file passes the checks (opened and stat'ed, never read).
      const kf = key === 'llm.key_file' && val ? _keyfile.check(val) : null;
      const note = _resumetask.noteOnSet(ctx, key, val);
      if (JSON_MODE) {
        const out = { key: key, value: val };
        if (kf) Object.assign(out, { usable: kf.ok, reason: kf.ok ? null : kf.reason });
        if (note) out.note = note;
        jsonOut({ set: out });
        return;
      }
      print(style.ok('✅') + ' ' + key + ' = ' + JSON.stringify(val));
      if (note) print(style.warn('·') + ' ' + note);
      if (kf) print(kf.ok ? style.ok('✓') + ' usable' : style.warn('·') + ' not usable: ' + kf.message);
      return;
    }
    case 'unset': {
      const key = args[0];
      if (!key) return fail('usage: keyflip config unset <key>');
      let had;
      try {
        had = config.unset(ctx, key);
      } catch (e) {
        return fail(e.message);
      }
      const def = config.get(ctx, key);
      if (JSON_MODE) {
        jsonOut({ unset: key, wasSet: had, value: def });
        return;
      }
      print(
        had
          ? style.ok('✅') + ' ' + key + ' reset to default ' + JSON.stringify(def)
          : key + ' is already at its default (' + JSON.stringify(def) + ')',
      );
      return;
    }
    default:
      return fail('unknown: keyflip config ' + sub + ' (use: list | get <key> | set <key> <value> | unset <key>)');
  }
}

// UI (E5): a self-contained full-screen TUI dashboard.
async function cmdUi(ctx, rest) {
  const tui = _tui;

  const view = rest.indexOf('--fleet') !== -1 ? 'fleet' : undefined;
  const loadUsage = async function (c) {
    const profs = core.listProfiles(c);
    const names = profs.map(function (p) {
      return p.name;
    });
    const activeName = (
      profs.filter(function (p) {
        return p.active;
      })[0] || {}
    ).name;
    try {
      return await usagemod.usageForProfiles(c, names, { liveFor: activeName });
    } catch (e) {
      return {};
    }
  };
  // Multi-provider usage (other AI tools) for the 'usage' view — best-effort, never blocks the UI.
  const loadProvUsage = async function (c) {
    try {
      return await _provusage.readAll(c, { fetch: typeof fetch !== 'undefined' ? fetch : undefined });
    } catch (e) {
      return [];
    }
  };
  const r = await tui.run(ctx, {
    view: view,
    provUsage: await loadProvUsage(ctx),
    onSwitch: function (name) {
      return withLock(ctx, function () {
        return core.performSwitch(ctx, name);
      });
    },
    onRefresh: async function (c, s) {
      return tui.buildState(c, { usage: await loadUsage(c), provUsage: await loadProvUsage(c), view: s.view });
    },
  });
  // The palette let the user PICK a command. Run the safe (read-only / no-arg) ones directly;
  // print the rest ready to paste (they need args or a confirmation the palette can't gather).
  if (r && r.command) {
    const cmd = r.command;
    if (cmd.safe) {
      print(style.dim('› keyflip ' + cmd.name));
      return dispatch(ctx, cmd.name, []);
    }
    print('Run this command (it needs arguments or a confirmation):');
    print('  ' + style.bold('keyflip ' + (cmd.usage || cmd.name)));
  }
}

// The opt-in "brain": a natural-language intent -> a proposed plan of keyflip commands (via Gemini),
// which you approve STEP BY STEP. It NEVER runs anything on its own; approved steps go through the
// normal dispatch (so destructive ones still re-confirm). OFF unless KEYFLIP_BRAIN=1 + GEMINI_API_KEY.
async function cmdBrain(ctx, rest) {
  const brain = _brain;
  if (!brain.enabled(ctx, {})) {
    return fail(
      'the brain is OFF. Turn it on with ' +
        style.bold('KEYFLIP_BRAIN=1') +
        ' and ' +
        style.bold('GEMINI_API_KEY=<your free Gemini key>') +
        '.\n  It only PROPOSES keyflip actions from plain-language intent — you approve each step; nothing runs on its own.',
    );
  }
  const intent = positionals(rest, []).join(' ').trim();
  if (!intent) return fail('usage: keyflip brain "<what you want, in plain language>"');
  if (!JSON_MODE) print(style.dim('Thinking… (Gemini proposes; nothing runs without your OK)'));
  let r;
  try {
    r = await brain.propose(ctx, intent, { fetch: typeof fetch !== 'undefined' ? fetch : undefined });
  } catch (e) {
    return fail((e && e.message) || String(e));
  }
  if (!r.ok)
    return fail(
      'could not build a plan: ' + (r.reason || 'unknown') + ' (the model may be unavailable or the key invalid).',
    );
  if (!r.plan.length) {
    print(
      'No actionable keyflip steps proposed for that.' +
        (r.dropped && r.dropped.length ? ' (ignored: ' + r.dropped.join(', ') + ')' : ''),
    );
    return;
  }
  if (JSON_MODE) {
    jsonOut({ brain: { intent: intent, plan: r.plan, dropped: r.dropped || [] } });
    return;
  }
  print(
    style.bold('Proposed plan') +
      ' (' +
      r.plan.length +
      ' step' +
      (r.plan.length === 1 ? '' : 's') +
      ') — you approve each:',
  );
  print(brain.formatPlan(r.plan));
  if (r.dropped && r.dropped.length)
    print(style.dim('  (ignored non-keyflip suggestions: ' + r.dropped.join(', ') + ')'));
  if (!process.stdin.isTTY) {
    print(style.dim('Non-interactive shell — not running. Re-run in a terminal to approve steps.'));
    return;
  }
  print('');
  let ran = 0;
  for (let i = 0; i < r.plan.length; i++) {
    const step = r.plan[i];
    const cmdline = 'keyflip ' + step.command + (step.args ? ' ' + step.args : '');
    const ok = await confirm(
      '  ' +
        (step.mutating ? style.warn('[mutating] ') : style.ok('[safe] ')) +
        style.bold(cmdline) +
        '  — run it? [y/N] ',
    );
    if (!ok) {
      print(style.dim('   skipped.'));
      continue;
    }
    const args = step.args ? step.args.split(/\s+/).filter(Boolean) : [];
    logmod.log('brain run: ' + step.command + (step.args ? ' ' + step.args : ''));
    try {
      await dispatch(ctx, step.command, args);
      ran++;
    } catch (e) {
      print(style.warn('   step failed: ' + ((e && e.message) || e)));
    }
  }
  print(style.dim('Done — ' + ran + ' of ' + r.plan.length + ' step(s) run.'));
}

// Bridge to a locally-installed CodexBar (the menu-bar usage monitor): show whether it's present
// and how its tracked providers line up with what keyflip can read. Complementary, not a dependency.
function cmdCodexbar(ctx, rest) {
  const codexbar = _codexbar;
  const det = codexbar.detect(ctx);
  const align = codexbar.align(ctx);
  if (JSON_MODE) {
    jsonOut({ codexbar: { detected: det, align: align } });
    return;
  }
  print(
    style.bold('CodexBar bridge') +
      ' ' +
      style.dim('(monitors usage; keyflip manages accounts — they complement each other)'),
  );
  if (!det.present) {
    print('  ' + style.dim('○') + ' CodexBar not detected (no ' + det.configPath + ').');
    print('  ' + style.dim('It is an optional macOS menu-bar usage monitor: https://github.com/steipete/CodexBar'));
    return;
  }
  print(
    '  ' +
      style.ok('●') +
      ' CodexBar config found' +
      (det.hasApp ? ' + app installed' : '') +
      '  ' +
      style.dim(det.configPath),
  );
  print('  Providers CodexBar tracks: ' + (align.codexbar.length ? align.codexbar.join(', ') : '(none read)'));
  print('  keyflip can read usage for: ' + (align.keyflip.length ? align.keyflip.join(', ') : '(none)'));
  if (align.both.length) print('  ' + style.ok('↔ both: ') + align.both.join(', '));
  if (align.onlyCodexbar.length) print('  ' + style.dim('only CodexBar: ' + align.onlyCodexbar.join(', ')));
  if (align.onlyKeyflip.length) print('  ' + style.dim('only keyflip: ' + align.onlyKeyflip.join(', ')));
  print('  ' + style.dim("keyflip never reads CodexBar's stored secrets — only its non-secret provider list."));
}

// SURFACES (E1): detect which OTHER AI tools are on this machine (read-only — never reads/moves a secret).
function cmdSurfaces(ctx, rest) {
  const surface = _surface;
  const all = surface.detectAll(ctx);
  if (JSON_MODE) {
    jsonOut({ surfaces: all });
    return;
  }
  print(
    style.bold('Credential surfaces on this machine') +
      ' ' +
      style.dim('(detection only — secrets are never read or moved):'),
  );
  all.forEach(function (s) {
    const mark = s.present ? style.ok('●') : style.dim('○');
    const who = s.activeAccount
      ? style.bold(s.activeAccount)
      : style.dim(s.present ? 'account in opaque/secret store' : 'not detected');
    print('  ' + mark + ' ' + s.label.padEnd(16) + ' ' + who + '  ' + style.dim('[' + s.kind + ']'));
    // A row that CAN be switched must say how — the old footer claimed no tool was switchable,
    // which stopped being true the moment Command Code got its own group.
    if (s.present && s.switchable && s.switchHint) print('      ' + style.dim('↳ ' + s.switchHint));
  });
  const switchable = all.filter(function (s) {
    return s.present && s.switchable;
  });
  print('');
  print(
    style.dim(
      'Claude is managed by keyflip itself; ChatGPT/Codex and Kiro have their own groups. ' +
        (switchable.length
          ? 'Switchable from this list: ' +
            switchable
              .map(function (s) {
                return s.label;
              })
              .join(', ') +
            '.'
          : 'The tools above are detection-only.'),
    ),
  );
}

// Read one line from the terminal with NOTHING echoed (not even a mask: the length stays private too).
// -> the line, or null when the prompt is closed without one (Ctrl-D, Ctrl-C).
function askNoEcho(question) {
  return new Promise(function (resolve) {
    const rl = _readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    rl._writeToOutput = function () {};
    process.stderr.write(question);
    let answer = null;
    rl.on('close', function () {
      process.stderr.write('\n');
      resolve(answer);
    });
    rl.question('', function (a) {
      answer = a || '';
      rl.close();
    });
  });
}

// `keyflip mcp passwd`: the login password of the remote (HTTP) MCP server.
async function cmdMcpPasswd(ctx) {
  if (!process.stdin.isTTY) return fail('keyflip mcp passwd needs a terminal (the password is read without echo)');
  const a = await askNoEcho('New remote MCP password (min ' + _mcpauth.MIN_PASSWORD + ' chars): ');
  const b = a === null ? null : await askNoEcho('Repeat: ');
  if (a === null || b === null) return fail('cancelled; nothing was changed');
  if (a !== b) return fail('the two entries differ; nothing was changed');
  try {
    _mcpauth.setPassword(ctx, a);
  } catch (e) {
    return fail(e.message);
  }
  logmod.log('mcp-http password set');
  print(style.ok('✅') + ' remote MCP password set. Earlier OAuth logins are no longer valid.');
}

// `keyflip mcp token new|list|revoke`: static bearer tokens for CLI clients. `args` comes from mcpargs.parse.
function cmdMcpToken(ctx, args) {
  if (args.form === 'token new') {
    const r = _mcpauth.newStaticToken(ctx, args.name);
    logmod.log('mcp-http static token created id=' + r.id);
    if (JSON_MODE) return jsonOut({ id: r.id, token: r.token });
    print('Token ' + style.bold(r.id) + ' (shown once; only its hash is kept):');
    print(r.token);
    return;
  }
  if (args.form === 'token list') {
    const rows = _mcpauth.listStaticTokens(ctx);
    if (JSON_MODE) return jsonOut({ tokens: rows });
    if (!rows.length) return print('no static tokens');
    rows.forEach(function (t) {
      print('  ' + t.id + '  ' + (t.name || '-') + '  ' + style.dim(t.createdAt || ''));
    });
    return;
  }
  // Only a well-formed id is repeated: the word can be the token itself.
  if (!_mcpauth.revokeStaticToken(ctx, args.id))
    return fail('no static token with ' + (/^[0-9a-f]{8}$/.test(args.id) ? 'id ' + args.id : 'that id'));
  logmod.log('mcp-http static token revoked id=' + args.id);
  if (JSON_MODE) return jsonOut({ revoked: args.id });
  print(style.ok('✅') + ' revoked ' + args.id);
}

// `keyflip mcp --http`: the remote server (Streamable HTTP + OAuth). Runs until SIGINT/SIGTERM.
async function cmdMcpHttp(ctx, args) {
  let exposed;
  try {
    exposed = _mcpexpose.resolve(mcp.TOOLS, args.tools || 'readonly', { noToolContent: !args.toolContent });
  } catch (e) {
    return failUsage(e.message);
  }
  exposed.warnings.forEach(function (w) {
    process.stderr.write('warning: ' + w + '\n');
  });
  if (args.toolContent)
    process.stderr.write(
      'warning: --tool-content sends remote clients what tools were given and what they printed. Known key formats are masked, other secrets in it are not\n',
    );
  if (!_mcpauth.hasPassword(ctx))
    return fail('no login password is set for the remote MCP server. Run first: keyflip mcp passwd');
  let srv;
  try {
    srv = await _mcphttp.start(ctx, {
      port: args.port != null ? args.port : 8797,
      allowedTools: exposed.names,
      publicUrl: args.publicUrl,
      allowHosts: args.allowHosts,
      allowOrigins: args.allowOrigins,
      trustProxy: args.trustProxy,
      toolContent: args.toolContent,
    });
  } catch (e) {
    return fail(e.message);
  }
  process.stderr.write(
    'keyflip MCP (HTTP) on http://127.0.0.1:' +
      srv.port +
      '/mcp  resource ' +
      srv.resource +
      '  tools: ' +
      exposed.names.size +
      ' (' +
      exposed.spec +
      ')\n',
  );
  return new Promise(function (resolve) {
    const stop = function () {
      process.removeListener('SIGINT', stop);
      process.removeListener('SIGTERM', stop);
      srv.close().then(resolve, resolve);
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  });
}

// MCP server (stdio) so agents can inspect/switch accounts themselves; `--http` serves it remotely.
async function cmdMcp(ctx, rest) {
  const parsed = _mcpargs.parse(rest);
  if (!parsed.args) return failUsage(parsed.error);
  const args = parsed.args;
  if (args.form === 'call') return mcp.callFromStdin(ctx);
  if (args.form === 'passwd') return cmdMcpPasswd(ctx);
  if (args.form.startsWith('token ')) return cmdMcpToken(ctx, args);
  if (args.form === 'http') return cmdMcpHttp(ctx, args);
  if (args.form === 'register') {
    // Write keyflip's own server entry (absolute node + script paths) into the registry and enable
    // it on every Anthropic surface whose config exists. Idempotent; other servers are untouched.
    mcpreg.add(ctx, 'keyflip', mcpreg.selfEntry());
    const done = [];
    ['claude-code', 'claude-desktop'].forEach(function (s) {
      try {
        const r = mcpreg.setEnabled(ctx, 'keyflip', s, true);
        if (r === 'applied') done.push(s);
      } catch (e) {
        /* surface config unreadable — leave it alone */
      }
    });
    if (JSON_MODE) return jsonOut({ registered: done });
    print(style.ok('✅') + ' keyflip MCP server registered' + (done.length ? ' on: ' + done.join(', ') : ''));
    print(style.dim('  absolute paths — works from GUI launchers with a minimal $PATH. Reconnect it in the app.'));
    return 0;
  }
  if (args.form === 'setup') {
    const self = mcpreg.selfEntry();
    print('Add keyflip as an MCP server (or just run: ' + style.bold('keyflip mcp --register') + '):');
    print('');
    print('  Claude Code (CLI):');
    print('    claude mcp add keyflip -- ' + self.command + ' ' + self.args.join(' '));
    print('');
    print('  Or in .mcp.json / mcp.json:');
    print(JSON.stringify({ mcpServers: { keyflip: self } }, null, 2));
    print('');
    print(style.dim('  Absolute paths on purpose: a bare `keyflip` is invisible to GUI launchers (minimal $PATH).'));
    print(mcp.TOOLS.length + ' tools cover the full surface — accounts (status/list/switch/next/add/account_remove),');
    print('providers, sessions (sessions/resume/archive/distill), migrate + transfer, the FLEET control');
    print('plane (fleet_status/switch/send_account/collect/keys/trust), other-agent memory (agents),');
    print('diagnostics (doctor/usage_history), backup, skills, and the failover proxy.');
    print('Mutating tools require confirm=true — the agent is instructed to ask the user first.');
    print(
      'Stale-code guard: keyflip config set mcp.staleCode delegate|refuse|warn|off (default delegate; timeout mcp.staleDelegateTimeoutSec; delegates via `keyflip mcp call`).',
    );
    return;
  }
  // stdio exposes every tool unless --tools narrows it (same grammar as --http). The flag with an empty
  // value fails closed to `readonly`, exactly as --http does; it never means "everything".
  let allowedTools = null;
  if (args.tools !== null) {
    try {
      const exposed = _mcpexpose.resolve(mcp.TOOLS, args.tools);
      allowedTools = exposed.names;
      exposed.warnings.forEach(function (w) {
        process.stderr.write('warning: ' + w + '\n');
      });
    } catch (e) {
      return failUsage(e.message);
    }
  }
  logmod.log('mcp server started');
  return mcp.serve(ctx, allowedTools ? { allowedTools: allowedTools } : undefined);
}

// Install the bundled agent skill into every agent on this machine that reads one. Claude keeps
// skill.js's install (it backs up the previous copy and answers --check for drift); the same skill
// dir is fanned out to the other detected agents through skillsync.
function cmdInstallSkill(ctx, rest) {
  rest = rest || [];
  const agents = skillAgentIds(rest);
  if (rest.indexOf('--check') !== -1) {
    const st = skill.status(ctx);
    print(
      st === 'current'
        ? style.ok('✓ up to date')
        : st === 'stale'
          ? style.warn('⚠ installed skill is out of date — run: keyflip install-skill --update')
          : 'not installed — run: keyflip install-skill',
    );
    const rec = _skillsync.list(ctx).filter(function (s) {
      return s.name === 'keyflip';
    })[0];
    if (rec)
      rec.targets
        .filter(function (t) {
          return t.dir !== '.claude/skills'; // reported above, with its drift check
        })
        .forEach(function (t) {
          const mark =
            t.state === 'ok' ? style.ok('✓') : t.state === 'edited' ? style.warn('✎ edited') : style.warn('✗ missing');
          print('  ' + mark + '  ' + t.dir);
        });
    jsonOut({ skillStatus: st, targets: rec ? rec.targets : [] });
    return;
  }
  let r;
  try {
    r = skill.install(ctx);
  } catch (e) {
    return fail(e.message);
  }
  print(style.ok('✅') + ' installed the keyflip skill to ' + r.dest + '  (' + r.mode + ')');
  if (r.mode === 'symlink') print('Symlinked — future keyflip upgrades update it automatically.');
  // One manifest for every agent, so `skill list`/`sync`/`remove` see the Claude copy too.
  try {
    _skillsync.recordTarget(
      ctx,
      'keyflip',
      'claude',
      '.claude/skills',
      _skillsync.fingerprint(r.dest),
      r.mode,
      'dir:' + skill.sourceDir(),
    );
  } catch (e) {
    /* a manifest problem must not undo a good install */
  }
  let fan = { installed: [], skipped: [] };
  try {
    fan = _skillsync.installBundled(ctx, { agents: agents });
  } catch (e) {
    print(style.warn('·') + ' other agents: ' + e.message);
  }
  fan.installed.forEach(function (s) {
    s.targets.forEach(function (t) {
      print('  ' + style.ok('✓') + ' ' + t.dir + '  (' + t.mode + ')');
    });
  });
  print('Every agent reads it on its next session (account switching, provider routing,');
  print('usage-aware rotation, parallel sessions and the MCP tools).');
}

// ---- provider profiles (third-party endpoints via settings.json env) --------
function parseModels(rest) {
  const models = {};
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--model' && rest[i + 1] && rest[i + 1].indexOf('=') !== -1) {
      const kv = rest[i + 1].split('=');
      models[kv[0]] = kv.slice(1).join('=');
    }
  }
  return models;
}
function collectFlagValues(rest, flag) {
  const out = [];
  for (let i = 0; i < rest.length; i++)
    if (rest[i] === flag && rest[i + 1] && rest[i + 1].indexOf('--') !== 0) out.push(rest[i + 1]);
  return out;
}

async function cmdProviderAdd(ctx, rest) {
  const positional = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  });
  const fi = rest.indexOf('--from');
  const fromId = fi !== -1 ? rest[fi + 1] : null;
  let name = positional[0] || null;
  const bi = rest.indexOf('--base-url');
  let baseUrl = bi !== -1 ? rest[bi + 1] : null;

  // Catalog preset: `provider add zai` or `provider add my-glm --from zai`.
  let preset = null;
  if (fromId) {
    preset = _catalog.get(fromId);
    if (!preset) return fail("no catalog entry: '" + fromId + "' (see: keyflip provider catalog)");
    if (!name) name = fromId;
  } else if (name) {
    preset = _catalog.get(name);
  }
  // Bare `provider add`: numbered picker on a TTY, else tell the user the ids.
  if (!name && !baseUrl) {
    if (!process.stdin.isTTY || JSON_MODE) {
      return fail(
        'usage: keyflip provider add <id|name> [--base-url <url>] [--from <catalog-id>] …\n' +
          '       ids: keyflip provider catalog\n' +
          '       any endpoint: keyflip provider add <name> --base-url <url>',
      );
    }
    preset = await pickCatalogEntry();
    if (!preset) {
      print('Cancelled.');
      return;
    }
    name = preset.id;
  }
  if (!baseUrl && preset) baseUrl = preset.baseUrl;
  if (!name || !baseUrl)
    return fail(
      'usage: keyflip provider add <name> --base-url <url> [--auth-scheme bearer|api-key] [--compat anthropic|openai] [--model default=… --model haiku=…] [--endpoint <url>]… [--key-file <file|-> | --key-file-ref <path>]',
    );
  if (!/^https?:\/\//.test(baseUrl)) return fail('--base-url must be an http(s) URL');
  const asi = rest.indexOf('--auth-scheme');
  const authScheme = asi !== -1 ? rest[asi + 1] : preset ? preset.authScheme : 'bearer';
  const ci = rest.indexOf('--compat');
  const compat = ci !== -1 ? rest[ci + 1] : preset ? preset.compat : 'anthropic';
  if (compat !== 'openai' && compat !== 'anthropic') return fail('--compat must be anthropic or openai');
  // The API key is a secret: read it from a file/stdin (never argv, never `ps`). --key-file-ref
  // stores only the PATH of a 0600 key file, read at every call (FAB-5439) — never a copy.
  let key = null;
  const kfi = rest.indexOf('--key-file');
  const kri = rest.indexOf('--key-file-ref');
  const keyFileRef = kri !== -1 ? rest[kri + 1] || '' : null;
  if (keyFileRef !== null) {
    if (!keyFileRef || keyFileRef.indexOf('--') === 0) return fail('usage: --key-file-ref <path of a 0600 key file>');
    if (kfi !== -1)
      return fail('give either --key-file (store a key) or --key-file-ref (point at a key file), not both');
  } else if (kfi !== -1 && rest[kfi + 1]) {
    try {
      key = (rest[kfi + 1] === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(rest[kfi + 1], 'utf8')).trim();
    } catch (e) {
      return fail('could not read --key-file: ' + e.message);
    }
  } else if (process.stdin.isTTY) {
    key = (await promptHidden('API key for ' + name + ' (leave blank for none): ')).trim() || null;
  }
  const models = Object.assign({}, preset ? preset.models : {}, parseModels(rest));
  let meta;
  try {
    meta = provider.add(ctx, name, {
      baseUrl: baseUrl,
      authScheme: authScheme,
      compat: compat,
      key: key,
      keyFileRef: keyFileRef,
      models: models,
      endpointCandidates: collectFlagValues(rest, '--endpoint'),
    });
  } catch (e) {
    return fail(e.message);
  }
  logmod.log('provider add ' + name);
  print(
    style.ok('✅') +
      " saved provider '" +
      name +
      "' -> " +
      meta.baseUrl +
      (meta.keyFileRef ? '  (key read from ' + meta.keyFileRef + ' at every call)' : key ? '' : '  (no key stored)'),
  );
  if (meta.keyFileRef) {
    const kf = _keyfile.check(meta.keyFileRef);
    print(kf.ok ? style.ok('✓') + ' key file usable' : style.warn('·') + ' key file not usable: ' + kf.message);
  }
  if (meta.compat === 'openai')
    print(
      style.warn('⚠') +
        ' this endpoint speaks the OpenAI chat API — Claude Code cannot use it directly.' +
        ' Let the proxy translate: keyflip config set proxy.translate true, then keyflip proxy start.',
    );
  if (preset && preset.docs) print('Docs: ' + preset.docs);
  print('Activate it with:  keyflip use ' + name + '    (back to your subscription:  keyflip provider off)');
}

// Numbered, category-grouped picker for a bare `keyflip provider add`.
function pickCatalogEntry() {
  const rows = _catalog.list();
  print('Pick a provider:');
  let n = 0;
  _catalog.categories().forEach(function (cat) {
    print('  ' + style.bold(_catalog.categoryLabel(cat)));
    rows
      .filter(function (e) {
        return e.category === cat;
      })
      .forEach(function (e) {
        n++;
        e._n = n;
        print(
          '    ' +
            String(n).padStart(2) +
            ') ' +
            e.name +
            '  ' +
            style.dim(e.baseUrl + (e.compat === 'openai' ? '  (OpenAI-compatible)' : '')),
        );
      });
  });
  return new Promise(function (resolve) {
    const rl = _readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
    process.stderr.write('Number (blank to cancel): ');
    rl.question('', function (a) {
      rl.close();
      const pick = parseInt(String(a).trim(), 10);
      resolve(
        rows.filter(function (e) {
          return e._n === pick;
        })[0] || null,
      );
    });
  });
}

function cmdProviderCatalog(ctx) {
  const rows = _catalog.list();
  if (JSON_MODE) {
    jsonOut({
      catalog: rows.map(function (e) {
        return {
          id: e.id,
          name: e.name,
          category: e.category,
          baseUrl: e.baseUrl,
          compat: e.compat,
          authScheme: e.authScheme,
          models: e.models,
          docs: e.docs,
        };
      }),
    });
    return;
  }
  _catalog.categories().forEach(function (cat) {
    print(style.bold(_catalog.categoryLabel(cat)));
    rows
      .filter(function (e) {
        return e.category === cat;
      })
      .forEach(function (e) {
        const model = e.models.default ? '  · ' + e.models.default : '';
        print(
          '  ' +
            (e.id + '            ').slice(0, 12) +
            e.name +
            (e.compat === 'openai' ? style.dim('  (OpenAI API — needs a shim)') : '') +
            style.dim(model),
        );
      });
  });
  print('');
  print('Add one with only a key:  keyflip provider add <id> --key-file -');
}

async function cmdProviderModels(ctx, rest) {
  const name = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  })[0];
  if (!name) return fail('usage: keyflip provider models <id|saved-provider>   (queries GET /v1/models)');
  let meta = provider.read(ctx, name);
  if (!meta) {
    const preset = _catalog.get(name);
    if (!preset) return fail("no such provider or catalog entry: '" + name + "'");
    meta = { name: null, baseUrl: preset.baseUrl, authScheme: preset.authScheme, compat: preset.compat };
  }
  const r = await _catalog.fetchModels(ctx, meta);
  if (JSON_MODE) {
    jsonOut({ provider: name, url: _catalog.modelsUrl(meta.baseUrl), result: r });
    return;
  }
  if (!r.ok) {
    print(style.err('✗') + ' ' + name + ': ' + (r.error || 'failed') + (r.status ? ' (http ' + r.status + ')' : ''));
    return;
  }
  print(style.ok('✓') + ' ' + name + ' lists ' + r.models.length + ' model(s) (' + r.ms + 'ms):');
  r.models.slice(0, 40).forEach(function (m) {
    print('  ' + m);
  });
  if (r.models.length > 40) print('  … ' + (r.models.length - 40) + ' more');
  if (!meta.models || !meta.models.default)
    print(style.dim('Pin a default with:  keyflip config  (or provider add --model default=' + r.models[0] + ')'));
}

function cmdProviderList(ctx) {
  const names = provider.list(ctx);
  const active = provider.readActive(ctx);
  if (JSON_MODE) {
    jsonOut({
      providers: names.map(function (n) {
        const m = provider.read(ctx, n);
        const row = {
          name: n,
          baseUrl: m && m.baseUrl,
          compat: (m && m.compat) || 'anthropic',
          active: !!(active && active.name === n),
        };
        if (m && m.keyFileRef) {
          const kf = _keyfile.check(m.keyFileRef);
          row.keyFileRef = m.keyFileRef;
          row.keyFileUsable = kf.ok;
          if (!kf.ok) row.keyFileReason = kf.reason;
        }
        return row;
      }),
      active: active ? active.name : null,
    });
    return;
  }
  print('Providers (' + provider.providersDir(ctx) + '):');
  if (!names.length) {
    print('  (none — add one with: keyflip provider add <name> --base-url …)');
  }
  names.forEach(function (n) {
    const m = provider.read(ctx, n);
    print(
      ' ' +
        (active && active.name === n ? '→' : ' ') +
        ' ' +
        n +
        '   ' +
        (m ? m.baseUrl : '?') +
        (m && m.compat === 'openai' ? style.dim('  (OpenAI API — Claude Code needs a shim)') : '') +
        (m && m.keyFileRef ? style.dim('  key file ' + m.keyFileRef + keyFileState(m.keyFileRef)) : '') +
        (active && active.name === n ? '   ← active' : ''),
    );
  });
  print('');
  print('Active endpoint: ' + (active ? active.name : 'official (your Anthropic subscription / OAuth login)'));
}

// ' (usable)' or ' (not usable: <reason>)' for a key-file path; the file is never read here.
function keyFileState(p) {
  const kf = _keyfile.check(p);
  return kf.ok ? ' (usable)' : ' (not usable: ' + kf.reason + ')';
}

async function cmdProviderUse(ctx, name) {
  if (!name) return fail('usage: keyflip use <provider-name>   (or: keyflip provider off)');
  if (name === 'official' || name === 'off') {
    provider.useOfficial(ctx);
    logmod.log('provider -> official');
    print(style.ok('✅') + ' switched Claude Code back to your Anthropic subscription (OAuth). No restart needed.');
    jsonOut({ provider: 'official' });
    return;
  }
  if (!provider.exists(ctx, name)) return fail("no such provider: '" + name + "' (see: keyflip provider list)");
  const meta = provider.read(ctx, name);
  if (meta && meta.compat === 'openai')
    print(
      style.warn('⚠') +
        ' ' +
        name +
        ' speaks the OpenAI chat API — Claude Code expects the Anthropic Messages API.' +
        ' Use it through the proxy: keyflip config set proxy.translate true, then keyflip proxy start --wire.',
    );
  let r;
  try {
    r = provider.use(ctx, name);
  } catch (e) {
    return fail(e.message);
  }
  logmod.log('provider -> ' + name);
  print(style.ok('✅') + ' Claude Code now uses provider: ' + name + '  (' + r.baseUrl + '). No restart needed.');
  jsonOut({ provider: name, baseUrl: r.baseUrl });
}

function cmdProviderFork(ctx, rest) {
  const noKey = rest.indexOf('--no-key') !== -1;
  const unknownFlags = rest.filter(function (a) {
    return a.indexOf('-') === 0 && a !== '--no-key';
  });
  if (unknownFlags.length) {
    return fail('unknown flag: ' + unknownFlags[0] + ' (usage: keyflip provider fork <src> <new> [--no-key])');
  }
  const pos = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  });
  const src = pos[0];
  const dest = pos[1];
  if (!src || !dest || pos.length > 2) {
    return fail('usage: keyflip provider fork <src> <new> [--no-key]');
  }
  let r;
  try {
    r = provider.fork(ctx, src, dest, { noKey: noKey });
  } catch (e) {
    return fail(e && e.message ? e.message : String(e));
  }
  const keyNote = r.keyCopied ? 'key copied' : 'no key copied';
  logmod.log('provider fork ' + src + ' -> ' + dest + ' (' + keyNote + ')');
  print(style.ok('✅') + ' forked provider ' + src + ' -> ' + dest + ' (' + keyNote + ')');
  jsonOut({
    from: src,
    to: dest,
    baseUrl: r.meta.baseUrl,
    keyCopied: r.keyCopied,
  });
}

async function cmdProvider(ctx, rest) {
  const sub = rest[0];
  const args = rest.slice(1);
  switch (sub) {
    case 'add':
      return withLock(
        ctx,
        function () {
          return cmdProviderAdd(ctx, args);
        },
        'provider',
      );
    case 'fork':
      return withLock(
        ctx,
        function () {
          return cmdProviderFork(ctx, args);
        },
        'provider',
      );
    case 'list':
    case undefined:
      return cmdProviderList(ctx);
    case 'catalog':
    case 'presets':
      return cmdProviderCatalog(ctx);
    case 'models':
      return cmdProviderModels(ctx, args);
    case 'use':
      return withLock(
        ctx,
        function () {
          return cmdProviderUse(ctx, args[0]);
        },
        'provider',
      );
    case 'off':
    case 'official':
      return withLock(
        ctx,
        function () {
          return cmdProviderUse(ctx, 'official');
        },
        'provider',
      );
    case 'remove':
    case 'rm':
      return withLock(
        ctx,
        async function () {
          if (!provider.exists(ctx, args[0])) return fail("no such provider: '" + (args[0] || '') + "'");
          // Removing a provider drops its stored API key/bearer — confirm unless forced.
          const forced = args.indexOf('--force') !== -1 || args.indexOf('-y') !== -1 || args.indexOf('--yes') !== -1;
          if (!forced && !JSON_MODE) {
            if (!process.stdin.isTTY)
              return fail("refusing to delete provider '" + args[0] + "' non-interactively — pass --force to confirm.");
            if (
              !(await confirm(
                'Delete provider ' + style.bold(args[0]) + '? Its stored key is removed for good. [y/N] ',
              ))
            ) {
              print('Cancelled.');
              return;
            }
          }
          provider.remove(ctx, args[0]);
          print('🗑  removed provider: ' + args[0]);
        },
        'provider',
      );
    default:
      return fail('unknown: keyflip provider ' + sub + ' (use: add | list | use | off | remove | fork)');
  }
}

async function cmdSpeedtest(ctx, rest) {
  const name = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  })[0];
  const names = name ? [name] : provider.list(ctx);
  if (!names.length) return fail('no providers to test (add one: keyflip provider add …)');
  for (let i = 0; i < names.length; i++) {
    if (!provider.exists(ctx, names[i])) {
      fail("no such provider: '" + names[i] + "'");
      continue;
    }
    const r = await provider.speedtest(ctx, names[i]);
    print(names[i] + ':');
    r.results.forEach(function (x) {
      print('   ' + (x.ok ? String(x.ms) + 'ms ' + x.bucket : 'unreachable') + '   ' + x.url);
    });
    if (r.chosen) print('   → fastest: ' + r.chosen);
  }
}

// #12 usage trend + failover event history
async function cmdUsage(ctx, rest) {
  // --providers: usage/limits across the OTHER AI tools on this machine (Codex/Gemini/Cursor/…),
  // from provusage — the CodexBar-style multi-provider monitor (same data the TUI's `u` view shows).
  if (rest.indexOf('--providers') !== -1) {
    let list = [];
    try {
      list = await _provusage.readAll(ctx, { fetch: typeof fetch !== 'undefined' ? fetch : undefined });
    } catch (e) {
      list = [];
    }
    if (JSON_MODE) {
      jsonOut({ providerUsage: list });
      return;
    }
    if (!list.length) {
      print('No other AI providers detected on this machine.');
      return;
    }
    print(style.bold('Provider usage') + ' ' + style.dim('(other AI tools on this machine):'));
    list.forEach(function (p) {
      const w = (p.windows || [])[0];
      const pct = w && typeof w.usedPct === 'number' ? Math.round(w.usedPct) + '%' : p.status || '?';
      print(
        '  ' +
          (p.label || p.id).padEnd(14) +
          ' ' +
          pct +
          (w && w.name ? '  ' + w.name : '') +
          (w && w.human ? '  ' + w.human : '') +
          (p.status && p.status !== 'ok' ? '  ' + style.dim(p.status) : ''),
      );
    });
    return;
  }
  if (rest.indexOf('--history') === -1) {
    // no --history: behave like `list --usage`
    return cmdList(ctx, ['--usage'].concat(rest));
  }
  const li = rest.indexOf('--limit');
  const limit = li !== -1 ? parseInt(rest[li + 1], 10) || 50 : 50;
  const samples = history.readUsage(ctx, limit);
  const events = history.readEvents(ctx, limit);
  if (JSON_MODE) {
    jsonOut({ usage: samples, events: events });
    return;
  }
  print('Usage history (last ' + samples.length + ' samples):');
  samples.forEach(function (s) {
    print(
      '  ' +
        s.at +
        '  ' +
        s.account +
        '  ' +
        (s.status === 'ok' ? '5h ' + Math.round(s.fiveHour) + '% · 7d ' + Math.round(s.sevenDay) + '%' : s.status),
    );
  });
  if (events.length) {
    print('');
    print('Failover / autoswitch events:');
    events.forEach(function (e) {
      print(
        '  ' +
          e.at +
          '  ' +
          (e.kind || 'event') +
          ': ' +
          (e.from || '?') +
          ' → ' +
          (e.to || '?') +
          (e.reason ? '  (' + e.reason + ')' : ''),
      );
    });
  }
  if (!samples.length && !events.length) print('  (nothing recorded yet — run: keyflip list --usage)');
}

// # Claude Console API credits — the monthly credit a Max/Team plan grants its linked org.
// The org's Admin key reads the cost report; the credit balance itself has no API, so what
// status shows is grant − spent-this-cycle, said as an estimate wherever it is printed.
const API_USAGE = [
  'usage: keyflip api add <account> [--admin-key-file <path|->] [--org <uuid>] [--org-name <name>] [--email <email>]',
  '                                  [--plan max5x|max20x|team] [--grant <usd>] [--cycle-day <1-28>]',
  '                                  (individual orgs have no Admin API key — add without one and use `api set`)',
  '       keyflip api set <account> --balance <usd>   record the balance the Console Credits page shows',
  '       keyflip api orgs <account>             the organizations the saved admin key can see',
  '       keyflip api status [--json] [--offline] each linked org: grant, spent this cycle, what is left (estimate)',
  '       keyflip api remove <account>  |  keyflip api test <account>',
].join('\n');

async function cmdApi(ctx, rest) {
  const A = _apicredits;
  const sub = rest[0];
  const args = rest.slice(1);
  const deps = { fetch: typeof fetch !== 'undefined' ? fetch : undefined };
  const opt = function (flag) {
    const i = args.indexOf(flag);
    return i === -1 ? null : args[i + 1];
  };
  if (sub === 'add') {
    const id = positionals(args, [
      '--admin-key-file',
      '--org',
      '--org-name',
      '--email',
      '--plan',
      '--grant',
      '--cycle-day',
    ])[0];
    const key = readSecretArg(args, '--admin-key-file');
    if (!id) return fail(API_USAGE);
    let acct;
    try {
      acct = A.normalizeAccount({
        id: id,
        orgUuid: opt('--org') || null,
        orgName: opt('--org-name') || null,
        email: opt('--email') || null,
        plan: opt('--plan') || null,
        grant: opt('--grant') || null,
        cycleDay: opt('--cycle-day') || null,
      });
    } catch (e) {
      return fail(e.message);
    }
    const cfg = A.readConfig(ctx);
    const existing = A.accountById(cfg, id);
    if (key) {
      let store;
      try {
        store = A.defaultStore(ctx, id);
        store.setProfile(A.KEY_PROFILE, key);
      } catch (e) {
        return fail('the admin key could not be saved: ' + ((e && e.message) || e));
      }
    }
    // Re-adding (e.g. to attach a key later) must not drop the manual readings gathered so far.
    if (existing && Array.isArray(existing.entries)) acct.entries = existing.entries;
    if (existing) cfg.accounts.splice(cfg.accounts.indexOf(existing), 1, acct);
    else cfg.accounts.push(acct);
    A.writeConfig(ctx, cfg);
    if (key) {
      print(
        style.ok('✅') +
          " saved '" +
          acct.id +
          "' (" +
          (acct.plan || '$' + acct.grant) +
          ')' +
          (acct.orgName ? ' · org ' + acct.orgName : '') +
          ' — the admin key went to the credential store, never into ' +
          A.CONFIG_FILE,
      );
      print(style.dim('read the credit any time: keyflip api status'));
    } else {
      print(
        style.ok('✅') +
          " saved '" +
          acct.id +
          "' (" +
          (acct.plan || '$' + acct.grant) +
          ') in manual mode — individual orgs have no Admin API key to save',
      );
      print(style.dim('when the Console Credits page shows a new balance: keyflip api set ' + id + ' --balance <usd>'));
    }
    return;
  }
  if (sub === 'set') {
    const id = positionals(args, ['--balance'])[0];
    const bal = parseFloat(opt('--balance'));
    if (!id || !isFinite(bal) || bal < 0) return fail('usage: keyflip api set <account> --balance <usd>');
    let cfg;
    try {
      cfg = A.readConfig(ctx);
    } catch (e) {
      return fail(A.CONFIG_FILE + ' is corrupt: ' + ((e && e.message) || e));
    }
    const acct = A.accountById(cfg, id);
    if (!acct) return fail("no api account '" + id + "' saved — add it first: keyflip api add " + id);
    let r;
    try {
      r = A.appendEntry(ctx, cfg, acct, bal);
    } catch (e) {
      return fail((e && e.message) || e);
    }
    const grant = A.grantFor(acct);
    const resets = String(new Date(A.cycleBounds(acct, Date.now()).resetsISO).toUTCString()).slice(5, 11);
    let line =
      style.ok('✅') +
      ' recorded $' +
      bal.toFixed(2) +
      " for '" +
      id +
      "' — " +
      (grant !== null
        ? '$' +
          Math.max(0, grant - bal).toFixed(2) +
          ' left of $' +
          grant.toFixed(0) +
          ' (' +
          Math.round((Math.max(0, grant - bal) / grant) * 1000) / 10 +
          '% used)  · resets ' +
          resets
        : 'resets ' + resets);
    if (r.prev) {
      const trend = Math.round((bal - r.prev.usd) * 100) / 100;
      const d = new Date(r.prev.at);
      line += '  ·  ' + (trend >= 0 ? '+$' : '−$') + Math.abs(trend).toFixed(2) + ' since ' + String(d).slice(4, 10);
    }
    print(line);
    print(style.dim('manual mode: this is as exact as your last reading — re-run `api set` after heavy use'));
    return;
  }
  if (sub === 'orgs') {
    const id = positionals(args, [])[0];
    if (!id) return fail('usage: keyflip api orgs <account>');
    const r = await A.listOrgs(ctx, id, deps);
    if (r.status !== 'ok') return fail(r.error || 'the organizations could not be listed (' + r.status + ')');
    print('Organizations this admin key can see:');
    r.orgs.forEach(function (o) {
      print('  ' + String(o.id || '?') + '  ' + (o.name || '(unnamed)'));
    });
    print(
      style.dim(
        'link the org once in claude.ai → Settings → Billing → API credits, then: keyflip api add ' +
          id +
          ' --org <uuid>',
      ),
    );
    return;
  }
  if (sub === 'status' || sub === 'list' || sub === undefined) {
    let cfg;
    try {
      cfg = A.readConfig(ctx);
    } catch (e) {
      return fail(A.CONFIG_FILE + ' is corrupt: ' + ((e && e.message) || e));
    }
    if (!cfg.accounts.length) {
      print('No Claude Console API accounts saved.');
      print(
        style.dim(
          'Add one: keyflip api add <account> --plan max20x — with an Admin key: --admin-key-file <path|->, without (individual org): set balances with `api set`',
        ),
      );
      return;
    }
    const offline = args.indexOf('--offline') !== -1;
    const rows = [];
    for (const acct of cfg.accounts) {
      if (offline) {
        const row = {
          id: acct.id,
          plan: acct.plan,
          grant: A.grantFor(acct),
          status: 'offline',
          used: null,
          remaining: null,
          usedPct: null,
          resetsISO: A.cycleBounds(acct, Date.now()).resetsISO,
          error: null,
        };
        A.manualStatus(acct, row) || (row.status = 'offline'); // a manual reading needs no network
        rows.push(row);
      } else {
        rows.push(await A.readStatus(ctx, acct, deps));
      }
    }
    if (JSON_MODE) {
      jsonOut({ apiAccounts: rows });
      return;
    }
    print(
      style.bold('Claude API credits') +
        ' ' +
        style.dim(
          '(Max/Team monthly credit per linked Console org — remaining is an estimate: grant − spent this cycle)',
        ),
    );
    for (const r of rows) {
      let line = '  ' + String(r.id).padEnd(14) + ' ' + String(r.plan || '?').padEnd(7);
      if (r.status === 'ok') {
        const resets = String(new Date(r.resetsISO).toUTCString()).slice(5, 11);
        line +=
          '$' +
          Number(r.used).toFixed(2) +
          ' of $' +
          Number(r.grant).toFixed(0) +
          ' (' +
          r.usedPct +
          '%)  · $' +
          Number(r.remaining).toFixed(2) +
          ' left  · resets ' +
          resets;
      } else if (r.status === 'manual') {
        const resets = String(new Date(r.resetsISO).toUTCString()).slice(5, 11);
        line +=
          '$' +
          Number(r.remaining).toFixed(2) +
          ' left' +
          (r.grant !== null ? ' of $' + Number(r.grant).toFixed(0) + ' (' + r.usedPct + '% used)' : '') +
          '  · resets ' +
          resets;
      } else if (r.status === 'offline') {
        line += style.dim('not asked (--offline)');
      } else {
        line += style.warn(r.status);
      }
      print(line);
      if (r.error) print('     ' + style.dim(r.error));
    }
    print(
      style.dim(
        'The Console shows the true balance and no API reads it: keyed accounts subtract the Admin cost report from the grant; manual accounts are as exact as the last `api set`.',
      ),
    );
    return;
  }
  if (sub === 'remove') {
    const id = positionals(args, [])[0];
    if (!id) return fail('usage: keyflip api remove <account>');
    const cfg = A.readConfig(ctx);
    const acct = A.accountById(cfg, id);
    if (!acct) return fail("no api account '" + id + "' saved");
    try {
      A.defaultStore(ctx, id).delProfile(A.KEY_PROFILE);
    } catch (e) {
      /* the metadata goes anyway; a stale key alone harms nothing it can name */
    }
    cfg.accounts.splice(cfg.accounts.indexOf(acct), 1);
    A.writeConfig(ctx, cfg);
    print(style.ok('✅') + " removed '" + id + "' — key and metadata gone");
    return;
  }
  if (sub === 'test') {
    const id = positionals(args, [])[0];
    if (!id) return fail('usage: keyflip api test <account>');
    const r = await A.listOrgs(ctx, id, deps);
    if (r.status !== 'ok') return fail(r.error || 'the admin key did not answer (' + r.status + ')');
    print(style.ok('✅') + ' the admin key works — ' + r.orgs.length + ' organization(s) visible');
    return;
  }
  return fail(API_USAGE);
}

// #15 MCP registry
function readSecretArg(rest, flag) {
  const i = rest.indexOf(flag);
  if (i === -1 || !rest[i + 1]) return null;
  try {
    return (rest[i + 1] === '-' ? fs.readFileSync(0, 'utf8') : fs.readFileSync(rest[i + 1], 'utf8')).trim();
  } catch (e) {
    return null;
  }
}
// Positional (non-flag) args, skipping value-taking flags AND the values they consume,
// so e.g. `--passphrase-file f` is never mistaken for the positional file/host. The
// lone `-` (stdin/stdout sentinel) is a positional, not a flag.
function positionals(args, valueFlags) {
  valueFlags = valueFlags || [];
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.length > 1 && a[0] === '-') {
      // a flag (--x or -x), not the `-` sentinel
      if (valueFlags.indexOf(a) !== -1) i++; // consume its value too
      continue;
    }
    out.push(a);
  }
  return out;
}
// One line per MCP surface: what it is, where its config is, and which registered servers it
// carries. A surface keyflip cannot write is named WITH the reason — never dropped silently.
function shortHome(ctx, p) {
  if (!p) return '';
  const h = ctx.home || '';
  return h && p.indexOf(h + path.sep) === 0 ? '~' + p.slice(h.length) : p;
}
function skipReason(r) {
  const map = {
    'skipped-no-config': 'no config file yet',
    'skipped-not-installed': 'agent not installed',
    'skipped-restricted': 'restricted',
    'skipped-stdio-only': 'this agent takes no server by URL in its config',
    'skipped-no-sse': 'this agent has no SSE transport',
    'skipped-headers-helper': 'this agent has no headersHelper, so the server would get no login',
    'skipped-variable-in-headers': 'this agent does not expand ${NAME} in a URL or header',
    'skipped-server-name': 'this agent takes only letters, digits, - and _ in a server name',
  };
  return map[r] || String(r).replace(/^skipped-/, '');
}
function surfaceLine(ctx, r) {
  const name = String(r.id).padEnd(16);
  if (r.supported === false) return style.dim('○ ' + name + 'not projected — ' + r.reason);
  if (r.state === 'unreadable') return style.warn('! ') + name + shortHome(ctx, r.path) + '  ' + style.dim(r.error);
  if (r.state === 'ready') {
    const used = r.servers && r.servers.length ? '  ' + style.dim('[' + r.servers.join(', ') + ']') : '';
    return style.ok('●') + ' ' + name + shortHome(ctx, r.path) + used;
  }
  if (r.state === 'will-create') return style.dim('+ ' + name + 'will create ' + shortHome(ctx, r.path));
  return style.dim('○ ' + name + skipReason('skipped-' + r.state) + '  ' + shortHome(ctx, r.path));
}

function parseMcpregAddArgs(args) {
  const sep = args.indexOf('--');
  if (sep === -1) return { usageError: true };
  const head = args.slice(0, sep);
  const cmdArr = args.slice(sep + 1);
  if (!cmdArr.length || !cmdArr[0]) return { usageError: true };
  const pos = [];
  let hasSurfaces = false;
  const rawSurfaces = [];
  for (let i = 0; i < head.length; i++) {
    const a = head[i];
    if (a === '--surfaces') {
      const v = head[++i];
      if (!v || v.indexOf('-') === 0) return { usageError: true };
      hasSurfaces = true;
      rawSurfaces.push(v);
    } else if (a.indexOf('--surfaces=') === 0) {
      const v = a.slice('--surfaces='.length);
      if (!v) return { usageError: true };
      hasSurfaces = true;
      rawSurfaces.push(v);
    } else if (a.indexOf('-') === 0) {
      return { usageError: true };
    } else {
      pos.push(a);
    }
  }
  const name = pos[0];
  if (!name) return { usageError: true };
  let surfacesOpt;
  if (hasSurfaces) {
    const parts = rawSurfaces
      .join(',')
      .split(',')
      .map(function (s) {
        return s.trim();
      })
      .filter(Boolean);
    if (!parts.length) return { usageError: true };
    if (parts.length === 1 && parts[0] === 'all') {
      surfacesOpt = null;
    } else {
      for (let i = 0; i < parts.length; i++) {
        if (!mcpreg.targetById(parts[i])) {
          return {
            surfaceError:
              "unknown MCP surface: '" + parts[i] + "' (known: " + mcpreg.TARGET_IDS.join(', ') + ', or all)',
          };
        }
      }
      surfacesOpt = parts;
    }
  }
  return { name: name, command: cmdArr[0], args: cmdArr.slice(1), surfaces: surfacesOpt };
}

function cmdMcpreg(ctx, rest) {
  const sub = rest[0];
  const args = rest.slice(1);
  const io = { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail, style: style };
  if (_mcpregcli.handles(sub, args)) return _mcpregcli.run(ctx, sub, args, io);
  if (sub === 'add') {
    const addUsage = 'usage: keyflip mcpreg add <name> [--surfaces <id[,id...]|all>] -- <command> [args…]';
    const parsed = parseMcpregAddArgs(args);
    if (parsed.usageError) {
      fail(addUsage);
      process.exitCode = 2;
      return;
    }
    if (parsed.surfaceError) {
      fail(parsed.surfaceError);
      process.exitCode = 2;
      return;
    }
    const entry = mcpreg.add(ctx, parsed.name, {
      command: parsed.command,
      args: parsed.args,
      surfaces: parsed.surfaces,
    });
    const surfSuffix = entry.surfaces && entry.surfaces.length ? ' [surfaces: ' + entry.surfaces.join(', ') + ']' : '';
    print(
      style.ok('✅') +
        " registered MCP server '" +
        parsed.name +
        "'" +
        surfSuffix +
        '  (enable it: keyflip mcpreg enable ' +
        parsed.name +
        ' --all)',
    );
    return;
  }
  if (sub === 'list' || sub === undefined) {
    const items = mcpreg.list(ctx);
    const rows = mcpreg.surfaces(ctx);
    if (JSON_MODE) {
      jsonOut({ servers: mcpreg.listPublic(ctx, rows), surfaces: rows });
      return;
    }
    if (!items.length) {
      print('No MCP servers registered (add one: keyflip mcpreg add …).');
    } else {
      items.forEach(function (s) {
        const surfTag =
          Array.isArray(s.surfaces) && s.surfaces.length
            ? '  ' + style.dim('[surfaces: ' + s.surfaces.join(', ') + ']')
            : '';
        const how = mcpreg.isUrlDef(s)
          ? s.type + ' ' + mcpreg.publicUrl(s.url)
          : s.command + ' ' + (s.args || []).join(' ');
        print('  ' + s.name + '   ' + how + surfTag);
      });
    }
    print('');
    print('Surfaces:');
    rows.forEach(function (r) {
      print('  ' + surfaceLine(ctx, r));
    });
    return;
  }
  if (sub === 'surfaces') {
    const rows = mcpreg.surfaces(ctx);
    if (JSON_MODE) {
      jsonOut({ surfaces: rows });
      return;
    }
    rows.forEach(function (r) {
      print(surfaceLine(ctx, r));
    });
    return;
  }
  if (sub === 'enable' || sub === 'disable') {
    const toggleUsage = 'usage: keyflip mcpreg ' + sub + ' <name> [--surface <id>|--code|--desktop|--all]';
    const surfaces = [];
    const pos = [];
    let explicit = false;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--surface') {
        if (!args[i + 1] || args[i + 1].indexOf('-') === 0) {
          fail(toggleUsage);
          process.exitCode = 2;
          return;
        }
        explicit = true;
        surfaces.push(args[++i]);
      } else if (a.indexOf('--surface=') === 0) {
        const val = a.slice('--surface='.length).trim();
        if (!val) {
          fail(toggleUsage);
          process.exitCode = 2;
          return;
        }
        explicit = true;
        surfaces.push(val);
      } else if (a === '--code') {
        explicit = true;
        surfaces.push('claude-code');
      } else if (a === '--desktop') {
        explicit = true;
        surfaces.push('claude-desktop');
      } else if (a === '--all') {
        // keeps explicit false unless a specific surface was also named
      } else if (a.indexOf('-') === 0) {
        fail(toggleUsage);
        process.exitCode = 2;
        return;
      } else {
        pos.push(a);
      }
    }
    const name = pos[0];
    if (!name) {
      fail(toggleUsage);
      process.exitCode = 2;
      return;
    }
    // No surface named = every surface this machine has. Writing only Claude's two left the
    // same server unconfigured in the other agents on the same machine — the whole point of a
    // registry is that you say it once.
    const ids = explicit ? surfaces : mcpreg.TARGET_IDS;
    if (sub === 'enable' && explicit) {
      const def = mcpreg.readReg(ctx)[name];
      if (def && Array.isArray(def.surfaces) && def.surfaces.length > 0) {
        for (let i = 0; i < ids.length; i++) {
          if (mcpreg.targetById(ids[i]) && def.surfaces.indexOf(ids[i]) === -1) {
            fail(
              "MCP server '" +
                name +
                "' is restricted to surfaces [" +
                def.surfaces.join(', ') +
                "]; cannot enable on '" +
                ids[i] +
                "'",
            );
            process.exitCode = 3;
            return;
          }
        }
      }
    }
    for (let i = 0; i < ids.length; i++) {
      const s = ids[i];
      let r;
      try {
        r = mcpreg.setEnabled(ctx, name, s, sub === 'enable');
      } catch (e) {
        if (e && e.code === 'E_SURFACE_RESTRICTED') {
          if (!explicit) {
            r = 'skipped-restricted';
          } else {
            fail(e.message);
            process.exitCode = 3;
            return;
          }
        } else {
          throw e;
        }
      }
      print(
        '  ' +
          s +
          ': ' +
          (r === 'applied' ? (sub === 'enable' ? 'enabled' : 'disabled') : 'skipped (' + skipReason(r) + ')'),
      );
    }
    if (!explicit) {
      const gaps = mcpreg.surfaces(ctx).filter(function (r) {
        return r.supported === false;
      });
      if (gaps.length) {
        print(
          style.dim(
            '  not projected: ' +
              gaps
                .map(function (g) {
                  return g.app;
                })
                .join(', ') +
              ' — run `keyflip mcpreg surfaces` for why',
          ),
        );
      }
    }
    return;
  }
  if (sub === 'remove' || sub === 'rm') {
    mcpreg.remove(ctx, args[0]);
    print('🗑  removed MCP server: ' + args[0]);
    _mcpregcli.warnSetsWith(ctx, args[0], io);
    return;
  }
  if (sub === 'import') {
    const imp = mcpreg.importLive(ctx);
    print('imported ' + imp.length + ' server(s): ' + imp.join(', '));
    return;
  }
  return fail('usage: keyflip mcpreg [add|list|surfaces|enable|disable|remove|import|set]');
}

// #17 Claude Desktop third-party gateway (experimental-only manual path)
function cmdGateway(ctx, rest) {
  const sub = rest[0];
  if (sub === 'use') {
    if (rest.indexOf('--experimental') === -1) {
      return fail(
        'Desktop third-party gateway mode is disabled (experimental only: keyflip desktop gateway-experimental <provider>)',
      );
    }
    const target = rest.filter(function (x, idx) {
      return idx > 0 && x !== '--experimental';
    })[0];
    if (!provider.exists(ctx, target)) return fail("no such provider: '" + (target || '') + "'");
    const r = desktopgw.use(ctx, target, { experimental: true });
    print(
      style.ok('✅') +
        ' Claude desktop app -> gateway "' +
        target +
        '" (' +
        r.dirs +
        ' config dir(s), experimental). Restart the app to apply.',
    );
    return;
  }
  if (sub === 'off' || sub === 'restore') {
    desktopgw.restore(ctx);
    print(style.ok('✅') + ' Claude desktop app restored to first-party (Anthropic). Restart the app.');
    return;
  }
  if (sub === 'status' || sub === undefined) {
    const a = desktopgw.active(ctx);
    print(a ? 'Desktop gateway: ' + a.provider : 'Desktop app: first-party (Anthropic)');
    return;
  }
  return fail('usage: keyflip gateway [off|status] (or: keyflip desktop gateway-experimental <provider>)');
}

// #18 encrypted WebDAV sync
async function cmdSync(ctx, rest) {
  const sub = rest[0];
  const ui = rest.indexOf('--url');
  const url = ui !== -1 ? rest[ui + 1] : null;
  const useri = rest.indexOf('--user');
  const user = useri !== -1 ? rest[useri + 1] : null;
  const o = {
    url: url,
    user: user,
    pass: readSecretArg(rest, '--pass-file'),
    passphrase: readSecretArg(rest, '--passphrase-file'),
  };
  if (sub === 'test') {
    if (!url) return fail('usage: keyflip sync test --url <webdav-url> [--user U --pass-file f]');
    const r = await sync.test(o);
    print(
      r.ok
        ? style.ok('✓') + ' reachable (http ' + r.httpStatus + ')'
        : style.err('✗') + ' ' + (r.reason || 'unreachable'),
    );
    return;
  }
  if (sub === 'push') {
    if (!url || !o.passphrase) {
      return fail(
        'usage: keyflip sync push --url <u> --passphrase-file <f> [--user U --pass-file f] [--allow-partial]',
      );
    }
    o.allowPartial = rest.indexOf('--allow-partial') !== -1;
    const r = await sync.push(ctx, o);
    print(style.ok('✅') + ' pushed ' + r.pushed + ' account(s), encrypted.');
    if (r.skipped && r.skipped.length) {
      print(style.warn('⚠️ skipped (credentials unreadable): ' + r.skipped.join(', ')));
    }
    return;
  }
  if (sub === 'pull') {
    if (!url || !o.passphrase) return fail('usage: keyflip sync pull --url <u> --passphrase-file <f> [--force]');
    const p = await sync.pull(ctx, o);
    if (!p.found) return fail('no snapshot at that URL');
    print(
      'Remote snapshot: ' +
        p.meta.accounts +
        ' account(s), from "' +
        p.meta.device +
        '" at ' +
        p.meta.at +
        ' (schema v' +
        p.meta.schema +
        ')',
    );
    if (rest.indexOf('--force') === -1) {
      if (!process.stdin.isTTY) return fail('applying a pulled snapshot non-interactively requires --force');
      const ok = await confirm('Apply it? A safety backup will be taken first. [y/N] ');
      if (!ok) {
        print('Cancelled.');
        return;
      }
    }
    const res = sync.apply(ctx, p, { force: rest.indexOf('--force') !== -1 });
    print(
      style.ok('✅') +
        ' applied. imported: ' +
        (res.imported.join(', ') || '(none)') +
        (res.skipped.length ? '; skipped: ' + res.skipped.join(', ') : ''),
    );
    return;
  }
  return fail(
    'usage: keyflip sync [test|push|pull] --url <webdav-url> --passphrase-file <file> ' +
      '[--user U --pass-file f] [--allow-partial]',
  );
}

// E2: parse selective-bundle filters (which accounts/sessions/memory to include) shared by
// migrate export/push and transfer serve.
const BUNDLE_VALUE_FLAGS = [
  '--passphrase-file',
  '--url',
  '--user',
  '--pass-file',
  '--sessions',
  '--search',
  '--newer-than',
  '--older-than',
  '--limit',
  '--bundle-id',
  '--expect-bundle-id',
];
function bundleFilterOpts(rest) {
  const o = {
    noSessions: rest.indexOf('--no-sessions') !== -1,
    noProviders: rest.indexOf('--no-providers') !== -1,
    noMemory: rest.indexOf('--no-memory') !== -1,
    noAccounts: rest.indexOf('--no-accounts') !== -1,
    noConfig: rest.indexOf('--no-config') !== -1,
  };
  const si = rest.indexOf('--sessions');
  if (si !== -1 && rest[si + 1])
    o.sessions = rest[si + 1]
      .split(',')
      .map(function (s) {
        return s.trim();
      })
      .filter(Boolean);
  const se = flagVal(rest, '--search');
  if (se) o.search = se;
  const nt = rest.indexOf('--newer-than');
  if (nt !== -1) o.newerThanDays = parseDays(rest[nt + 1]);
  const ot = rest.indexOf('--older-than');
  if (ot !== -1) o.olderThanDays = parseDays(rest[ot + 1]);
  // J1: --agents (all present) or --agents=cursor,gemini opts IN other agents' home-level
  // memory (default OFF; secrets never carried). The `=` form avoids a stray positional
  // being mistaken for the output path.
  const av = rest.filter(function (a) {
    return a === '--agents' || a.indexOf('--agents=') === 0;
  })[0];
  if (av) {
    o.agents = true;
    if (av.indexOf('=') !== -1)
      o.agentIds = av
        .slice(av.indexOf('=') + 1)
        .split(',')
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean);
  }
  // J1 config-tier: --agent-config carries other agents' config files, redacted by default.
  const acv = rest.filter(function (a) {
    return a === '--agent-config' || a.indexOf('--agent-config=') === 0;
  })[0];
  if (acv) {
    o.agentConfig = true;
    if (acv.indexOf('=') !== -1)
      o.agentIds = acv
        .slice(acv.indexOf('=') + 1)
        .split(',')
        .map(function (s) {
          return s.trim();
        })
        .filter(Boolean);
  }
  // Opt IN to carrying the REAL keys (not redacted). `migrate export` warns loudly if the bundle
  // is unencrypted (MCP hard-refuses); encrypt with --passphrase-file.
  if (rest.indexOf('--agent-config-secrets') !== -1) {
    o.agentConfig = true;
    o.agentConfigSecrets = true;
  }
  if (rest.indexOf('--only-sessions') !== -1) {
    o.noAccounts = true;
    o.noProviders = true;
    o.noMemory = true;
    o.noConfig = true;
  }
  if (rest.indexOf('--only-memory') !== -1) {
    o.noAccounts = true;
    o.noProviders = true;
    o.noSessions = true;
    o.noConfig = true;
  }
  if (rest.indexOf('--only-config') !== -1) {
    o.noAccounts = true;
    o.noProviders = true;
    o.noSessions = true;
    o.noMemory = true;
  }
  if (rest.indexOf('--only-agents') !== -1) {
    o.agents = true;
    o.noAccounts = true;
    o.noProviders = true;
    o.noSessions = true;
    o.noMemory = true;
    o.noConfig = true;
  }
  if (rest.indexOf('--only-agent-config') !== -1) {
    o.agentConfig = true;
    o.agents = false;
    o.noAccounts = true;
    o.noProviders = true;
    o.noSessions = true;
    o.noMemory = true;
    o.noConfig = true;
  }
  return o;
}

// J1: show which OTHER agents' home-level memory keyflip can carry (existence-gated).
function cmdAgents(ctx, rest) {
  const agents = _agents;
  const present = agents.presentAgents(ctx);
  const cfgPresent = agents.presentAgentConfig(ctx);
  const installed = agents.installedAgents(ctx);
  const rows = agents.REGISTRY.map(function (a) {
    const files = present.indexOf(a.id) !== -1 ? agents.collectAgentMemory(ctx, { only: [a.id] }) : [];
    const cfg = cfgPresent.indexOf(a.id) !== -1 ? agents.collectAgentConfig(ctx, { only: [a.id] }) : [];
    const redactions = cfg.reduce(function (n, c) {
      return n + (c.redactions || 0);
    }, 0);
    return {
      id: a.id,
      label: a.label,
      roots: a.roots,
      present: present.indexOf(a.id) !== -1,
      installed: installed.indexOf(a.id) !== -1,
      files: files.length,
      config: cfg.length,
      redactions: redactions,
    };
  });
  if (JSON_MODE) {
    jsonOut({ agents: rows });
    return;
  }
  print(
    style.bold('Other agents keyflip can carry') +
      ' ' +
      style.dim('(memory = home-level markdown; config = MCP/settings, redacted):'),
  );
  rows.forEach(function (r) {
    const mark = r.installed ? style.ok('●') : style.dim('○');
    const parts = [];
    if (r.present) parts.push(r.files + ' memory file(s)');
    if (r.config)
      parts.push(
        r.config +
          ' config file(s)' +
          (r.redactions ? ' (' + r.redactions + ' secret' + (r.redactions === 1 ? '' : 's') + ' redacted)' : ''),
      );
    if (!parts.length) parts.push(r.installed ? 'installed — nothing to carry here' : 'not found');
    const detail = parts.join(', ');
    print('  ' + mark + ' ' + r.label.padEnd(12) + ' ' + style.dim(detail));
  });
  const anyMem = rows.some(function (r) {
    return r.present;
  });
  const anyCfg = rows.some(function (r) {
    return r.config;
  });
  print('');
  if (anyMem)
    print(
      style.dim('Carry memory:  ') +
        style.bold('keyflip migrate export bundle.json --agents') +
        style.dim('  (or --agents=cursor,gemini)'),
    );
  if (anyCfg)
    print(
      style.dim('Carry config:  ') +
        style.bold('keyflip migrate export bundle.json --agent-config') +
        style.dim('  (secrets are ALWAYS redacted — re-enter keys on the new machine)'),
    );
  if (!anyMem && !anyCfg)
    print(
      style.dim(
        installed.length
          ? 'Installed, but there is no home-level memory/config to carry (auth files are never carried).'
          : 'None detected on this machine. Auth/credential files are never carried.',
      ),
    );
}

// Move a whole machine's Claude world to another one: ALL accounts (secrets) +
// providers (keys) + every Claude Code session transcript in one bundle, and on
// the target MERGE (union) them with whatever is already there.
async function cmdMigrate(ctx, rest) {
  const migrate = _migrate;
  const sub = rest[0];
  const target = positionals(rest.slice(1), BUNDLE_VALUE_FLAGS)[0];
  // migrate exit codes: 0 ok, 2 usage, 3 bundle refused (wrong passphrase, tampered, truncated,
  // plain where encryption was asked, wrong bundle id), 4 conflicts found and nothing written,
  // 5 a precondition is missing. Anything else stays 1.
  const migrateFail = function (msg, code) {
    fail(msg);
    process.exitCode = code;
  };
  const migrateError = function (e) {
    const c = (e && e.code) || '';
    if (c === 'USAGE') return migrateFail(e.message, 2);
    if (c === 'NEED_PASSPHRASE' || c === 'NEED_STORE') return migrateFail(e.message, 5);
    if (/^(STREAM_|LEGACY_)/.test(c)) return migrateFail(e.message, 3);
    return fail(e.message);
  };
  const flagValue = function (flag) {
    const i = rest.indexOf(flag);
    return i !== -1 && rest[i + 1] && rest[i + 1][0] !== '-' ? rest[i + 1] : null;
  };
  const passphraseGiven = rest.indexOf('--passphrase-file') !== -1;
  const passphrase = readSecretArg(rest, '--passphrase-file'); // optional encryption
  // A passphrase-file that was asked for but is unreadable must NOT silently fall back
  // to writing/reading an UNENCRYPTED secrets bundle.
  if (passphraseGiven && !passphrase)
    return migrateFail('cannot read the --passphrase-file (refusing to proceed unencrypted).', 5);
  const force = rest.indexOf('--force') !== -1;
  const requireEncrypted = rest.indexOf('--require-encrypted') !== -1;
  const dryRun = rest.indexOf('--dry-run') !== -1;
  const bundleId = flagValue('--bundle-id');
  const expectBundleId = flagValue('--expect-bundle-id');
  if (rest.indexOf('--bundle-id') !== -1 && !bundleId) return migrateFail('--bundle-id needs a value', 2);
  if (rest.indexOf('--expect-bundle-id') !== -1 && !expectBundleId)
    return migrateFail('--expect-bundle-id needs a value', 2);

  if (sub === 'export') {
    const out = target || 'keyflip-migrate.json';
    const fopts = bundleFilterOpts(rest);
    // Streaming: the metadata tier stays small and each transcript is copied in
    // bounded chunks. The old path stringified the whole bundle (OOM at ~830 MB)
    // and then base64'd the ciphertext into a second giant string.
    const plan = migrate.planExport(ctx, fopts);
    const built = plan.meta;
    if (
      !built.counts.accounts &&
      !built.counts.transcripts &&
      !built.counts.providers &&
      !built.counts.memory &&
      !built.counts.config &&
      !built.counts.agents &&
      !built.counts.agentConfig
    ) {
      return fail('nothing to migrate (no accounts, providers, transcripts, or memory found).');
    }
    // When writing to stdout (`-`), the bundle IS the stdout payload — the human notes
    // must go to stderr so they don't corrupt a piped/redirected bundle.
    const note =
      out === '-' || JSON_MODE
        ? function (s) {
            process.stderr.write((s == null ? '' : s) + '\n');
          }
        : print;
    let written;
    try {
      written = await _migrateStream.writeBundle({
        out: out,
        meta: built,
        files: plan.files,
        passphrase: passphrase,
        bundleId: bundleId,
        toolVersion: VERSION,
        fromHome: ctx.home,
        fromUser: process.env.USER || process.env.USERNAME || null,
      });
    } catch (e) {
      return migrateError(e);
    }
    if (out !== '-') {
      note('📦 migrate bundle written to ' + style.bold("'" + out + "'") + ' (bundle id ' + written.bundleId + '):');
      note(
        '   ' +
          built.counts.accounts +
          ' account(s), ' +
          built.counts.providers +
          ' provider(s), ' +
          built.counts.transcripts +
          ' transcript(s), ' +
          built.counts.memory +
          ' memory file(s), ' +
          built.counts.config +
          ' config item(s)' +
          (built.counts.agents ? ', ' + built.counts.agents + ' agent-memory file(s)' : '') +
          (built.counts.agentConfig
            ? ', ' +
              built.counts.agentConfig +
              ' agent-config file(s) (' +
              (fopts.agentConfigSecrets ? 'WITH API keys' : 'redacted') +
              ')'
            : '') +
          '.',
      );
    }
    built.skippedAccounts.forEach(function (n) {
      note('  ⚠️ account skipped (credentials unreadable): ' + n);
    });
    // Only accounts (login secrets), providers (API keys), and an opt-in agent-config-with-keys
    // are sensitive; a redacted/memory/sessions-only bundle carries none, so don't cry wolf.
    // Warn whenever a raw (un-redacted) agent-config rides an unencrypted bundle — NOT gated on
    // the heuristic scanner's hit count, since it can miss a real key under a benign name.
    const agentSecretsCarried =
      fopts.agentConfigSecrets &&
      (built.bundle.agentConfig || []).some(function (c) {
        return c.redacted === false;
      });
    const hasSecrets = built.counts.accounts || built.counts.providers || agentSecretsCarried;
    if (passphrase) note(style.ok('🔒') + ' encrypted (AES-256-GCM); import with the same --passphrase-file.');
    else if (hasSecrets)
      note(
        style.warn(
          '⚠️  This bundle CONTAINS SECRETS' + (agentSecretsCarried ? ' (incl. agent API keys)' : ' (login tokens)'),
        ) + ' — encrypt it (--passphrase-file <f>) or pipe through gpg, and delete it after importing.',
      );
    else
      note(
        style.dim(
          '   No account/provider secrets in this bundle (memory/sessions only), but encrypt it anyway if it leaves your machine.',
        ),
      );
    note(
      '   Desktop-app login and browser sessions are machine-bound — re-capture them on the new machine (' +
        style.bold('keyflip onboard') +
        ').',
    );
    logmod.log('migrate export: ' + built.counts.accounts + ' acct, ' + built.counts.transcripts + ' tx');
    // When stdout IS the bundle, a JSON summary must not follow it — the importer
    // (correctly) rejects trailing data. The summary rides stderr in that case.
    const summary = {
      migrateExport: {
        path: out === '-' ? null : out,
        encrypted: !!passphrase,
        bundleId: written.bundleId,
        counts: built.counts,
      },
    };
    if (out === '-' && JSON_MODE) {
      note(JSON.stringify(Object.assign({ schemaVersion: JSON_SCHEMA_VERSION }, summary)));
    } else jsonOut(summary);
    return;
  }

  if (sub === 'import') {
    if (!target)
      return migrateFail(
        'usage: keyflip migrate import <file|-> [--force] [--dry-run] [--require-encrypted] [--expect-bundle-id <id>] [--passphrase-file <f>]',
        2,
      );
    // Reads the streaming container record-by-record; a legacy one-string bundle
    // still imports below the safe cap (or fails with an actionable message).
    // A real import copies every file it could touch to a private backup dir first.
    if (dryRun) onlyPlans();
    const backup = dryRun ? null : migrate.createImportBackup(ctx, { force: force });
    let res;
    try {
      res = await _migrateStream.importBundle({
        ctx: ctx,
        input: target,
        passphrase: passphrase,
        force: force,
        requireEncrypted: requireEncrypted,
        expectBundleId: expectBundleId,
        dryRun: dryRun,
        backup: backup,
      });
    } catch (e) {
      if (backup && backup.dir) process.stderr.write('   safety copy kept at ' + backup.dir + '\n');
      return migrateError(e);
    }
    if (res.dryRun) {
      const plan = res.plan;
      const names = function (list) {
        return list.length
          ? list
              .map(function (e) {
                return e.name + ' (' + e.status + ')';
              })
              .join(', ')
          : '(none)';
      };
      print('dry run — nothing was written:');
      print('  accounts:    ' + names(plan.accounts));
      print('  providers:   ' + names(plan.providers));
      print('  memory:      ' + names(plan.memory));
      print('  config:      ' + names(plan.config));
      if (plan.agents) print('  agents:      ' + plan.agents + ' file(s)');
      if (plan.agentConfig) print('  agent-config:' + plan.agentConfig + ' file(s)');
      const t = plan.transcripts;
      print(
        '  transcripts: ' +
          t.new +
          ' new, ' +
          t.existsKept +
          ' exists-kept, ' +
          t.conflict +
          ' conflict (' +
          t.total +
          ' in the bundle)',
      );
      jsonOut({ migrateDryRun: plan });
      if (plan.conflicts) {
        migrateFail(plan.conflicts + ' conflict(s): those entries already exist here with different content.', 4);
      }
      return;
    }
    if (backup && backup.dir) print(style.dim('  safety copy of the files this import could touch: ' + backup.dir));
    sayRefused(res.accounts);
    const tx = res.transcripts;
    print(style.ok('✅') + ' merged this machine with the bundle:');
    print(
      '  accounts:    imported ' +
        (res.accounts.imported.join(', ') || '(none)') +
        (res.accounts.skipped.length ? '; kept existing: ' + res.accounts.skipped.join(', ') : ''),
    );
    print(
      '  providers:   imported ' +
        (res.providers.imported.join(', ') || '(none)') +
        (res.providers.skipped.length ? '; kept existing: ' + res.providers.skipped.join(', ') : ''),
    );
    print(
      '  transcripts: ' +
        tx.added +
        ' added, ' +
        tx.kept +
        ' already here (kept)' +
        (tx.overwritten ? ', ' + tx.overwritten + ' overwritten' : '') +
        (tx.skipped ? ', ' + tx.skipped + ' skipped' : ''),
    );
    const mem = res.memory || { added: 0, kept: 0, overwritten: 0 };
    print(
      '  memory:      ' +
        mem.added +
        ' added, ' +
        mem.kept +
        ' already here (kept)' +
        (mem.overwritten ? ', ' + mem.overwritten + ' overwritten' : ''),
    );
    const cfg = res.config || { written: [], kept: [] };
    print(
      '  config:      ' +
        (cfg.written.length ? cfg.written.join(', ') : 'none new') +
        (cfg.kept.length ? '  (kept: ' + cfg.kept.join(', ') + ')' : ''),
    );
    const ag = res.agents || { added: 0, kept: 0, overwritten: 0 };
    if (ag.total)
      print(
        '  agents:      ' +
          ag.added +
          ' added, ' +
          ag.kept +
          ' already here (kept)' +
          (ag.overwritten ? ', ' + ag.overwritten + ' overwritten' : '') +
          (ag.skipped ? ', ' + ag.skipped + ' skipped' : ''),
      );
    const agc = res.agentConfig || { total: 0 };
    if (agc.total) {
      const withKeys = res.agentConfigWithKeys === true;
      print(
        '  agent-config:' +
          agc.added +
          ' added, ' +
          agc.kept +
          ' already here (kept)' +
          (agc.overwritten ? ', ' + agc.overwritten + ' overwritten' : '') +
          (agc.skipped ? ', ' + agc.skipped + ' skipped' : '') +
          '  ' +
          style.dim(withKeys ? '(WITH API keys — the sender opted in)' : '(secrets redacted)'),
      );
    }
    if ((res.accounts.skipped.length || res.providers.skipped.length || tx.kept) && !force) {
      print(style.dim('  (existing entries were kept — re-run with --force to overwrite them instead.)'));
    }
    // Best-effort: let the desktop app see the combined session set too.
    if (rest.indexOf('--no-consolidate') === -1) {
      const cons = consolidateAndReport(ctx);
      if (cons && cons.reason)
        print(
          '  ↳ ' +
            style.dim(
              'desktop chat sync deferred: ' + cons.reason + ' (run `keyflip consolidate` with the app closed).',
            ),
        );
    }
    jsonOut({ migrated: { accounts: res.accounts, providers: res.providers, transcripts: tx } });
    logmod.log('migrate import: +' + tx.added + ' tx, ' + res.accounts.imported.length + ' acct');
    return;
  }

  if (sub === 'manifest') {
    const m = migrate.manifest(ctx);
    if (JSON_MODE) {
      jsonOut({ migrateManifest: m });
      return;
    }
    const line = function (label, list) {
      print(label + ':');
      if (!list.length) print('  (none)');
      list.forEach(function (e) {
        print('  ' + e.name + ': ' + (e.present ? 'present (' + e.length + ' chars)' : 'missing'));
      });
    };
    line('accounts', m.accounts);
    line('providers', m.providers);
    line('memory', m.memory);
    line('config', m.config);
    print('transcripts: ' + m.transcripts);
    return;
  }

  if (sub === 'doctor') {
    const d = migrate.doctor(ctx);
    if (JSON_MODE) jsonOut({ migrateDoctor: d });
    else
      d.checks.forEach(function (c) {
        print((c.ok ? style.ok('ok     ') : style.warn('missing ') + ' ') + c.name + ': ' + c.detail);
      });
    if (!d.ok) process.exitCode = 5;
    return;
  }

  // Cloud relay (no-LAN path): move the bundle through a WebDAV server, reusing
  // sync's encrypted transport. Passphrase is REQUIRED (the payload has secrets).
  if (sub === 'push') {
    const ui = rest.indexOf('--url');
    const url = ui !== -1 ? rest[ui + 1] : null;
    const useri = rest.indexOf('--user');
    const user = useri !== -1 ? rest[useri + 1] : null;
    if (!url || !passphrase)
      return fail(
        'usage: keyflip migrate push --url <webdav-url> --passphrase-file <f> [--user U --pass-file f] [--no-sessions] [--no-providers]',
      );
    const o = Object.assign(bundleFilterOpts(rest), {
      url: url,
      user: user,
      pass: readSecretArg(rest, '--pass-file'),
      passphrase: passphrase,
    });
    let counts;
    try {
      counts = await migrate.pushBundle(ctx, o);
    } catch (e) {
      return fail(e.message);
    }
    print(
      style.ok('☁️') +
        ' pushed an encrypted bundle: ' +
        counts.accounts +
        ' account(s), ' +
        counts.providers +
        ' provider(s), ' +
        counts.transcripts +
        ' transcript(s), ' +
        counts.memory +
        ' memory file(s)' +
        (counts.agents ? ', ' + counts.agents + ' agent-memory file(s)' : '') +
        '.',
    );
    print(
      '   On the other machine: ' + style.bold('keyflip migrate pull --url <same-url> --passphrase-file <same-file>'),
    );
    jsonOut({ migratePush: { counts: counts } });
    logmod.log('migrate push: ' + counts.accounts + ' acct, ' + counts.transcripts + ' tx');
    return;
  }
  if (sub === 'pull') {
    const ui = rest.indexOf('--url');
    const url = ui !== -1 ? rest[ui + 1] : null;
    const useri = rest.indexOf('--user');
    const user = useri !== -1 ? rest[useri + 1] : null;
    if (!url || !passphrase)
      return fail(
        'usage: keyflip migrate pull --url <webdav-url> --passphrase-file <f> [--user U --pass-file f] [--force]',
      );
    const o = { url: url, user: user, pass: readSecretArg(rest, '--pass-file'), passphrase: passphrase };
    let pulled;
    try {
      pulled = await migrate.pullBundle(ctx, o);
    } catch (e) {
      return fail(e.message);
    }
    if (!pulled.found) return fail('no bundle at that URL');
    const b = pulled.bundle || {};
    const nAcc = (b.accounts || []).length,
      nProv = (b.providers || []).length,
      nTx = (b.transcripts || []).length,
      nMem = (b.memory || []).length;
    print(
      'Remote bundle: ' +
        nAcc +
        ' account(s), ' +
        nProv +
        ' provider(s), ' +
        nTx +
        ' transcript(s), ' +
        nMem +
        ' memory file(s)' +
        (b.exportedAt ? ' from ' + b.exportedAt : '') +
        '.',
    );
    if (!force) {
      if (!process.stdin.isTTY) return fail('merging a pulled bundle non-interactively requires --force');
      const ok = await confirm('Merge it into this machine? Existing entries are kept unless --force. [y/N] ');
      if (!ok) {
        print('Cancelled.');
        return;
      }
    }
    let res;
    // Take the mutation lock ONLY for the write — not across the network pull + prompt above.
    try {
      res = await withLock(ctx, function () {
        return migrate.applyBundle(ctx, b, { force: force });
      });
    } catch (e) {
      // Clean up temp file even on failure
      if (pulled._tmpPath) migrate.cleanupPullTemp(pulled._tmpPath);
      return fail(e.message);
    }
    // Clean up the downloaded temp file after successful apply
    if (pulled._tmpPath) migrate.cleanupPullTemp(pulled._tmpPath);
    sayRefused(res.accounts);
    const tx = res.transcripts;
    print(
      style.ok('✅') +
        ' merged: accounts +' +
        res.accounts.imported.length +
        ' (kept ' +
        res.accounts.skipped.length +
        '), providers +' +
        res.providers.imported.length +
        ', transcripts +' +
        tx.added +
        ' (kept ' +
        tx.kept +
        (tx.overwritten ? ', overwrote ' + tx.overwritten : '') +
        '), memory +' +
        (res.memory ? res.memory.added : 0) +
        ' (kept ' +
        (res.memory ? res.memory.kept : 0) +
        ')' +
        (res.agents && res.agents.total
          ? ', agent-memory +' + res.agents.added + ' (kept ' + res.agents.kept + ')'
          : '') +
        '.',
    );
    if (rest.indexOf('--no-consolidate') === -1) {
      const cons = consolidateAndReport(ctx);
      if (cons && cons.reason)
        print(
          '  ↳ ' +
            style.dim(
              'desktop chat sync deferred: ' + cons.reason + ' (run `keyflip consolidate` with the app closed).',
            ),
        );
    }
    jsonOut({ migratePull: { accounts: res.accounts, providers: res.providers, transcripts: tx } });
    logmod.log('migrate pull: +' + tx.added + ' tx, ' + res.accounts.imported.length + ' acct');
    return;
  }

  return migrateFail(
    'usage: keyflip migrate [export <file> | import <file> | manifest | doctor | push --url … | pull --url …] [--passphrase-file <f>] [--force] [--no-sessions] [--no-providers] [--bundle-id <id>] [--expect-bundle-id <id>] [--require-encrypted] [--dry-run]',
    2,
  );
}

// Roadmap #10(a): LIVE device-to-device transfer over the LAN. `serve` shows a
// one-time code and streams the encrypted bundle; `pull` (optionally discovering
// the peer via a UDP beacon) fetches + MERGES it. No file, no cloud.
// G6: render the pairing info as a scannable terminal QR (opt-in via --qr on `transfer serve`).
function printTransferQR(rest, host, port, code, fp) {
  if (rest.indexOf('--qr') === -1) return;
  if (!host || host.indexOf('<') === 0) {
    print('   ' + style.dim('(no LAN address detected — QR skipped)'));
    return;
  }
  try {
    const qr = _qr;
    const url = _lan.pairingUrl(host, port, code, fp);
    print('');
    print('   ' + style.dim('Scan on the other machine (' + url + '):'));
    print(qr.toText(qr.encode(url, { ecc: 'M' }), { quiet: 2 }));
  } catch (e) {
    print('   ' + style.dim('(QR unavailable: ' + (e && e.message) + ')'));
  }
}

async function cmdTransfer(ctx, rest) {
  const lan = _lan;
  const migrate = _migrate;
  const sub = rest[0];
  const pi = rest.indexOf('--port');
  const port = pi !== -1 ? parseInt(rest[pi + 1], 10) || lan.DEFAULT_PORT : lan.DEFAULT_PORT;

  if (sub === 'serve' && rest.indexOf('--receive') !== -1) {
    // E3: RECEIVE mode — wait for the OTHER machine to PUSH its bundle here, then MERGE it.
    const ti = rest.indexOf('--ttl');
    const ttlS = ti !== -1 ? Math.max(15, parseInt(rest[ti + 1], 10) || 120) : 300;
    const force = rest.indexOf('--force') !== -1;
    const handle = lan.serveReceive(ctx, {
      port: port,
      ttlMs: ttlS * 1000,
      discovery: rest.indexOf('--no-discovery') === -1,
      onBundle: function (bundle) {
        const res = migrate.applyBundle(ctx, bundle, { force: force });
        if (rest.indexOf('--no-consolidate') === -1 && !appctl.isDesktopAppUp(ctx.platform)) {
          try {
            appsessions.consolidate(ctx);
          } catch (e) {
            /* best-effort */
          }
        }
        const tx = res.transcripts,
          mem = res.memory || { added: 0 },
          ag = res.agents || { added: 0 };
        print(
          '\n' +
            style.ok('✅') +
            ' received + merged: accounts +' +
            res.accounts.imported.length +
            ', providers +' +
            res.providers.imported.length +
            ', transcripts +' +
            tx.added +
            ', memory +' +
            mem.added +
            (ag.added ? ', agent-memory +' + ag.added : '') +
            '.',
        );
        return {
          accounts: res.accounts.imported.length,
          providers: res.providers.imported.length,
          transcripts: tx.added,
          memory: mem.added,
          agents: ag.added,
        };
      },
    });
    const addrs = handle.addresses.length ? handle.addresses : ['<this-machine-ip>'];
    print(style.bold('📥 keyflip transfer — waiting to RECEIVE on this machine.'));
    print('   One-time code: ' + style.bold(handle.code) + '   (peer fingerprint ' + handle.fingerprint + ')');
    print('   On the machine that HAS the data, run:');
    addrs.forEach(function (ip) {
      print('     ' + style.bold('keyflip transfer push ' + ip + ':' + handle.port + ' --code ' + handle.code));
    });
    printTransferQR(rest, addrs[0], handle.port, handle.code, handle.fingerprint);
    print('   ' + style.dim('Auto-closes after one transfer or ' + ttlS + 's; Ctrl-C to stop.'));
    logmod.log('transfer serve --receive on ' + handle.port);
    const r = await handle.wait;
    if (r.reason === 'received') {
      keepHistory(ctx, 'transfer receive');
    }
    print(
      r.reason === 'received' ? style.ok('✅') + ' done — listener closed.' : 'Listener closed (' + r.reason + ').',
    );
    return;
  }

  if (sub === 'push') {
    const host = positionals(rest.slice(1), ['--code', '--port'].concat(BUNDLE_VALUE_FLAGS))[0] || null;
    const ci = rest.indexOf('--code');
    const code = ci !== -1 ? rest[ci + 1] : null;
    if (!code) return fail('pass --code XXXX (the one-time code shown on the RECEIVING machine).');
    if (!host)
      return fail(
        'usage: keyflip transfer push <host:port> --code XXXX   (start `keyflip transfer serve --receive` on the target first)',
      );
    const built = migrate.buildBundle(ctx, bundleFilterOpts(rest));
    if (
      !built.counts.accounts &&
      !built.counts.transcripts &&
      !built.counts.providers &&
      !built.counts.memory &&
      !built.counts.config &&
      !built.counts.agents &&
      !built.counts.agentConfig
    )
      return fail('nothing to send (no accounts, providers, transcripts, or memory match the filters).');
    print(
      'Pushing ' +
        built.counts.accounts +
        ' account(s), ' +
        built.counts.transcripts +
        ' transcript(s), ' +
        built.counts.memory +
        ' memory file(s)' +
        (built.counts.agents ? ', ' + built.counts.agents + ' agent-memory file(s)' : '') +
        (built.counts.agentConfig ? ', ' + built.counts.agentConfig + ' agent-config file(s)' : '') +
        ' to ' +
        style.bold(host) +
        '…',
    );
    let resp;
    try {
      resp = await lan.push({ host: host, code: code, bundle: built.bundle });
    } catch (e) {
      return fail(e.message);
    }
    const s = (resp && resp.summary) || {};
    print(
      style.ok('✅') +
        ' pushed + merged on the peer: accounts +' +
        (s.accounts || 0) +
        ', providers +' +
        (s.providers || 0) +
        ', transcripts +' +
        (s.transcripts || 0) +
        ', memory +' +
        (s.memory || 0) +
        (s.agents ? ', agent-memory +' + s.agents : '') +
        '.',
    );
    jsonOut({ pushed: s });
    return;
  }

  // Host your OWN relay: a minimal, zero-dep, self-contained blob store so two machines can
  // transfer over the INTERNET without a Nextcloud/WebDAV account (no Docker, no daemon — it
  // runs in this terminal). keyflip's WebDAV client (PUT/GET/DELETE) talks to it directly.
  if (sub === 'relay') {
    const relayserver = _relayserver;
    const dir = flagVal(rest, '--dir') || path.join(ctx.configDir, 'relay-store');
    const host = flagVal(rest, '--host') || '127.0.0.1';
    const port = flagVal(rest, '--port') ? parseInt(flagVal(rest, '--port'), 10) || 8788 : 8788;
    const authUser = flagVal(rest, '--auth-user');
    const auth = authUser ? { user: authUser, pass: readSecretArg(rest, '--auth-pass-file') || '' } : null;
    const allowOpen = rest.indexOf('--allow-open') !== -1;
    let h;
    try {
      h = await relayserver.start({ dir: dir, host: host, port: port, auth: auth, allowUnauthenticated: allowOpen });
    } catch (e) {
      return fail(e.message);
    }
    const shownHost = host === '0.0.0.0' || host === '::' ? lan.lanAddresses()[0] || '<this-machine-ip>' : host;
    print(style.bold('🛰  keyflip relay — hosting a blob rendezvous on this machine.'));
    print(
      '   URL for both machines: ' +
        style.bold('http://' + shownHost + ':' + h.port + '/kf') +
        (auth ? '  ' + style.dim('(Basic auth on)') : ''),
    );
    print('   Store: ' + style.dim(dir) + '   ·   blobs auto-expire; picked-up blobs are deleted.');
    if (!auth && host !== '127.0.0.1')
      print(
        '   ' +
          style.warn(
            '⚠ open (no --auth-user) and reachable off-host — anyone who can reach it can read/write ciphertext blobs.',
          ),
      );
    print(
      '   Then: ' +
        style.bold('keyflip transfer serve --relay http://' + shownHost + ':' + h.port + '/kf') +
        (auth ? ' --user <u> --pass-file <f>' : ''),
    );
    print('   ' + style.dim('Ctrl-C to stop.'));
    logmod.log('relay hosting on ' + host + ':' + h.port);
    await new Promise(function () {}); // keep the process alive until Ctrl-C
    return;
  }

  // Internet RELAY transfer: same one-time-code UX, but the encrypted bundle goes THROUGH a
  // user-controlled relay (a synced folder path OR a WebDAV/relay URL) instead of a LAN socket.
  const relayArg = flagVal(rest, '--relay');
  if (sub === 'serve' && relayArg) {
    const rt = _rt;
    const pair = rt.genPairing();
    const ropts = {
      relay: relayArg,
      code: pair.code,
      user: flagVal(rest, '--user') || undefined,
      pass: readSecretArg(rest, '--pass-file') || undefined,
      fetch: typeof fetch !== 'undefined' ? fetch : undefined,
    };
    const ti = rest.indexOf('--ttl');
    const ttlS = ti !== -1 ? Math.max(15, parseInt(rest[ti + 1], 10) || 300) : 300;
    let res;
    try {
      res = await rt.push(ctx, Object.assign(bundleFilterOpts(rest), ropts));
    } catch (e) {
      return fail(e.message);
    }
    print(style.bold('🔗 keyflip transfer — uploaded an encrypted bundle to the relay.'));
    print(
      '   Bundle: ' +
        res.counts.accounts +
        ' account(s), ' +
        res.counts.providers +
        ' provider(s), ' +
        res.counts.transcripts +
        ' transcript(s), ' +
        res.counts.memory +
        ' memory file(s)' +
        (res.counts.agents ? ', ' + res.counts.agents + ' agent-memory file(s)' : '') +
        '.',
    );
    print(
      '   One-time code: ' +
        style.bold(pair.code) +
        '   ' +
        style.dim('(<rendezvous>-<key>; the relay never sees the key)'),
    );
    print(
      '   On the OTHER machine: ' +
        style.bold('keyflip transfer pull --relay ' + relayArg + ' --code ' + pair.code) +
        (ropts.user ? ' --user ' + ropts.user + ' --pass-file <f>' : ''),
    );
    if (JSON_MODE) {
      jsonOut({ relayServe: { slot: res.slot, counts: res.counts } });
    }
    print(
      '   ' + style.dim('Waiting for pickup (up to ' + ttlS + 's); it is deleted on pickup. Ctrl-C to stop waiting.'),
    );
    let picked = { pickedUp: false };
    try {
      const be = rt.resolveBackend(relayArg, ropts);
      picked = await rt.awaitPickup(be, pair.code, { ttlMs: ttlS * 1000 });
    } catch (e) {
      /* best-effort live signal */
    }
    print(
      picked.pickedUp
        ? style.ok('✅') + ' picked up + deleted from the relay.'
        : style.warn('… not picked up yet') + ' — the blob remains on the relay until it is pulled or expires.',
    );
    logmod.log('transfer relay-serve (pickedUp=' + picked.pickedUp + ')');
    return;
  }

  if (sub === 'serve') {
    const ti = rest.indexOf('--ttl');
    const ttlS = ti !== -1 ? Math.max(15, parseInt(rest[ti + 1], 10) || 120) : 120;
    let handle;
    try {
      handle = lan.serve(
        ctx,
        Object.assign(bundleFilterOpts(rest), {
          port: port,
          ttlMs: ttlS * 1000,
          discovery: rest.indexOf('--no-discovery') === -1,
        }),
      );
    } catch (e) {
      return fail(e.message);
    }
    const addrs = handle.addresses.length ? handle.addresses : ['<this-machine-ip>'];
    print(style.bold('🔗 keyflip transfer — serving on this machine.'));
    print(
      '   Bundle: ' +
        handle.counts.accounts +
        ' account(s), ' +
        handle.counts.providers +
        ' provider(s), ' +
        handle.counts.transcripts +
        ' transcript(s), ' +
        handle.counts.memory +
        ' memory file(s)' +
        (handle.counts.agents ? ', ' + handle.counts.agents + ' agent-memory file(s)' : '') +
        '.',
    );
    print('   One-time code: ' + style.bold(handle.code) + '   (peer fingerprint ' + handle.fingerprint + ')');
    print('   On the OTHER machine, run one of:');
    addrs.forEach(function (ip) {
      print('     ' + style.bold('keyflip transfer pull ' + ip + ':' + handle.port + ' --code ' + handle.code));
    });
    if (rest.indexOf('--no-discovery') === -1)
      print(
        '   …or just ' +
          style.bold('keyflip transfer pull --code ' + handle.code) +
          ' (auto-discovers this machine on the LAN).',
      );
    printTransferQR(rest, addrs[0], handle.port, handle.code, handle.fingerprint);
    print('   ' + style.dim('Auto-closes after one transfer or ' + ttlS + 's; Ctrl-C to stop.'));
    logmod.log('transfer serve on ' + handle.port);
    const r = await handle.wait;
    print(
      r.reason === 'transferred'
        ? style.ok('✅') + ' bundle sent — listener closed.'
        : 'Listener closed (' + r.reason + ').',
    );
    return;
  }

  if (sub === 'pull' && relayArg) {
    const rt = _rt;
    const code = flagVal(rest, '--code');
    const force = rest.indexOf('--force') !== -1;
    if (!code) return fail('pass --code <rendezvous>-<key> (the one-time code shown on the sending machine).');
    let r;
    try {
      r = await rt.pull(ctx, {
        relay: relayArg,
        code: code,
        user: flagVal(rest, '--user') || undefined,
        pass: readSecretArg(rest, '--pass-file') || undefined,
        fetch: typeof fetch !== 'undefined' ? fetch : undefined,
      });
    } catch (e) {
      return fail(e.message);
    }
    if (!r.found) return fail('no transfer at that relay for this code (already picked up, expired, or wrong code).');
    const b = r.bundle || {};
    const nAcc = (b.accounts || []).length,
      nProv = (b.providers || []).length,
      nTx = (b.transcripts || []).length,
      nMem = (b.memory || []).length;
    print(
      'Received bundle: ' +
        nAcc +
        ' account(s), ' +
        nProv +
        ' provider(s), ' +
        nTx +
        ' transcript(s), ' +
        nMem +
        ' memory file(s).',
    );
    if (!force) {
      if (!process.stdin.isTTY) return fail('merging requires confirmation — re-run with --force');
      const ok = await confirm('Merge it into this machine? Existing entries are kept unless --force. [y/N] ');
      if (!ok) {
        print('Cancelled (the blob stays on the relay).');
        return;
      }
    }
    let res;
    try {
      res = await withLock(ctx, function () {
        return _migrate.applyBundle(ctx, b, { force: force });
      });
    } catch (e) {
      return fail(e.message);
    }
    try {
      await r.cleanup();
    } catch (e) {
      /* one-shot delete is best-effort; the relay TTL sweeps it otherwise */
    }
    sayRefused(res.accounts);
    const tx = res.transcripts;
    print(
      style.ok('✅') +
        ' merged: accounts +' +
        res.accounts.imported.length +
        ' (kept ' +
        res.accounts.skipped.length +
        '), providers +' +
        res.providers.imported.length +
        ', transcripts +' +
        tx.added +
        ' (kept ' +
        tx.kept +
        (tx.overwritten ? ', overwrote ' + tx.overwritten : '') +
        '), memory +' +
        (res.memory ? res.memory.added : 0) +
        ' (kept ' +
        (res.memory ? res.memory.kept : 0) +
        ')' +
        (res.agents && res.agents.total
          ? ', agent-memory +' + res.agents.added + ' (kept ' + res.agents.kept + ')'
          : '') +
        '. ' +
        style.dim('(deleted from the relay)'),
    );
    if (rest.indexOf('--no-consolidate') === -1) {
      const cons = consolidateAndReport(ctx);
      if (cons && cons.reason)
        print(
          '  ↳ ' +
            style.dim(
              'desktop chat sync deferred: ' + cons.reason + ' (run `keyflip consolidate` with the app closed).',
            ),
        );
    }
    jsonOut({ transferred: { accounts: res.accounts, providers: res.providers, transcripts: tx } });
    logmod.log('transfer relay-pull: +' + tx.added + ' tx');
    return;
  }

  if (sub === 'pull') {
    let host = positionals(rest.slice(1), ['--code', '--port', '--ttl'])[0] || null;
    const ci = rest.indexOf('--code');
    const code = ci !== -1 ? rest[ci + 1] : null;
    const force = rest.indexOf('--force') !== -1;
    if (!code) return fail('pass --code XXXX (the one-time code shown on the other machine).');
    if (!host) {
      print('Looking for a keyflip transfer on the LAN…');
      let peers = [];
      try {
        peers = await lan.discover(3000);
      } catch (e) {
        peers = [];
      }
      if (!peers.length)
        return fail('no peer found — run `keyflip transfer serve` on the other machine, or pass its <host:port>.');
      if (peers.length > 1) {
        print('  found ' + peers.length + ' peers:');
        peers.forEach(function (p, i) {
          print('   ' + (i + 1) + ') ' + (p.name || '') + ' ' + p.host + ':' + p.port + ' (fp ' + (p.fp || '?') + ')');
        });
        return fail('multiple peers — re-run: keyflip transfer pull <host:port> --code ' + code);
      }
      host = peers[0].host + ':' + peers[0].port;
      print('  found ' + (peers[0].name || host) + ' (' + host + ', fp ' + (peers[0].fp || '?') + ').');
    }
    let bundle;
    try {
      bundle = await lan.pull({ host: host, code: code });
    } catch (e) {
      return fail(e.message);
    }
    const nAcc = (bundle.accounts || []).length,
      nProv = (bundle.providers || []).length,
      nTx = (bundle.transcripts || []).length,
      nMem = (bundle.memory || []).length;
    print(
      'Received bundle: ' +
        nAcc +
        ' account(s), ' +
        nProv +
        ' provider(s), ' +
        nTx +
        ' transcript(s), ' +
        nMem +
        ' memory file(s).',
    );
    if (!force) {
      if (!process.stdin.isTTY) return fail('merging requires confirmation — re-run with --force');
      const ok = await confirm('Merge it into this machine? Existing entries are kept unless --force. [y/N] ');
      if (!ok) {
        print('Cancelled.');
        return;
      }
    }
    let res;
    // Lock ONLY the write — not the network fetch + confirm prompt above.
    try {
      res = await withLock(ctx, function () {
        return _migrate.applyBundle(ctx, bundle, { force: force });
      });
    } catch (e) {
      return fail(e.message);
    }
    sayRefused(res.accounts);
    const tx = res.transcripts;
    print(
      style.ok('✅') +
        ' merged: accounts +' +
        res.accounts.imported.length +
        ' (kept ' +
        res.accounts.skipped.length +
        '), providers +' +
        res.providers.imported.length +
        ', transcripts +' +
        tx.added +
        ' (kept ' +
        tx.kept +
        (tx.overwritten ? ', overwrote ' + tx.overwritten : '') +
        '), memory +' +
        (res.memory ? res.memory.added : 0) +
        ' (kept ' +
        (res.memory ? res.memory.kept : 0) +
        ')' +
        (res.agents && res.agents.total
          ? ', agent-memory +' + res.agents.added + ' (kept ' + res.agents.kept + ')'
          : '') +
        '.',
    );
    if (rest.indexOf('--no-consolidate') === -1) {
      const cons = consolidateAndReport(ctx);
      if (cons && cons.reason)
        print(
          '  ↳ ' +
            style.dim(
              'desktop chat sync deferred: ' + cons.reason + ' (run `keyflip consolidate` with the app closed).',
            ),
        );
    }
    jsonOut({ transferred: { accounts: res.accounts, providers: res.providers, transcripts: tx } });
    logmod.log('transfer pull: +' + tx.added + ' tx');
    return;
  }

  return fail(
    'usage: keyflip transfer <subcommand>\n' +
      '  LAN (direct):   serve [--port N] [--ttl S] [--no-discovery]   ·   pull [<host:port>] --code XXXX [--force]\n' +
      '  Internet relay: serve --relay <dir|url> [--user U --pass-file f]   ·   pull --relay <dir|url> --code <rendezvous>-<key> [--user U --pass-file f] [--force]\n' +
      '  Host a relay:   relay [--dir D] [--host H] [--port P] [--auth-user U --auth-pass-file f] [--allow-open]\n' +
      '  Filters: [--no-sessions] [--no-providers]',
  );
}

// Command-activated failover proxy (never a resident daemon).
// G1: `keyflip panel` — a command-activated local web dashboard (loopback, read-only).
async function cmdPanel(ctx, rest) {
  const panel = _panel;
  // G8: export a SHARE-SAFE static snapshot instead of serving (no session content, no secrets).
  const ei = rest.indexOf('--export');
  if (ei !== -1) {
    const out = rest[ei + 1] && rest[ei + 1].indexOf('-') !== 0 ? rest[ei + 1] : 'keyflip-snapshot.html';
    const snap = panel.buildSnapshot(ctx, { anon: rest.indexOf('--anon') !== -1 });
    const html = panel.renderSnapshot(snap);
    try {
      fs.writeFileSync(out, html);
    } catch (e) {
      return fail('could not write ' + out + ': ' + (e && e.message));
    }
    if (JSON_MODE) {
      jsonOut({ snapshot: { path: out, anon: snap.anon, accounts: snap.accounts.length } });
      return;
    }
    print(
      style.ok('📸') +
        ' shared snapshot written to ' +
        style.bold("'" + out + "'") +
        ' ' +
        style.dim(
          '(' +
            snap.accounts.length +
            ' account(s), ' +
            (snap.activity ? snap.activity.total : 0) +
            ' sessions/26wk' +
            (snap.anon ? ', anonymized' : '') +
            ')',
        ),
    );
    print(
      '   ' +
        style.dim('Static + self-contained: no session content, no secrets. Open it in any browser or share the file.'),
    );
    logmod.log('panel export -> ' + out);
    return;
  }
  const pi = rest.indexOf('--port');
  const port = pi !== -1 ? parseInt(rest[pi + 1], 10) || 8899 : 8899;
  let h;
  try {
    h = await panel.serve(ctx, { port: port });
  } catch (e) {
    return fail(
      'could not start the panel: ' +
        (e && e.code === 'EADDRINUSE' ? 'port ' + port + ' is in use (try --port N)' : e && e.message),
    );
  }
  print(
    style.ok('✅') +
      ' keyflip panel on ' +
      style.bold(h.url) +
      '  ' +
      style.dim('(read-only, loopback only; Ctrl-C to stop)'),
  );
  if (rest.indexOf('--open') !== -1) {
    const opener = ctx.platform === 'darwin' ? 'open' : ctx.platform === 'win32' ? 'cmd' : 'xdg-open';
    try {
      exec.run(opener, ctx.platform === 'win32' ? ['/c', 'start', h.url] : [h.url]);
    } catch (e) {
      /* ignore */
    }
  }
  logmod.log('panel on ' + h.port);
  await new Promise(function () {
    /* serve until the process is killed (Ctrl-C) */
  });
}

// G4: emit xbar/SwiftBar plugin output (or install a wrapper into a plugin folder). Plain
// stdout so the menu-bar host renders it verbatim.
function cmdMenubar(ctx, rest) {
  const menubar = _menubar;
  if (rest.indexOf('--install') !== -1) return menubarInstall(ctx, rest);
  process.stdout.write(menubar.render(ctx, {}) + '\n');
}
function menubarInstall(ctx, rest) {
  const menubar = _menubar;
  const iv = flagVal(rest, '--interval') || '30s';
  const di = rest.indexOf('--dir');
  let dir = di !== -1 ? rest[di + 1] : null;
  // The plugin format (a script whose stdout is the menu, filename `keyflip.<interval>.sh`) is shared
  // by macOS xbar/SwiftBar AND Linux GNOME Argos / KDE kargos — the same render + script installs on
  // both; only the host + folder differ (resolved by the pure menubar.pluginTarget).
  let host = 'xbar/SwiftBar';
  if (!dir) {
    const tgt = menubar.pluginTarget(ctx.platform, ctx.home, process.env.XDG_CONFIG_HOME);
    if (!tgt)
      return fail(
        'no built-in menu-bar host on ' +
          ctx.platform +
          ' — pass --dir <a folder your tray tool watches>. `keyflip menubar` emits the xbar/Argos plugin format any compatible host can render.',
      );
    host = tgt.host;
    if (tgt.mustExist && !fs.existsSync(tgt.dir))
      return fail(
        'no ' +
          host +
          ' plugin folder found — pass --dir <your SwiftBar/xbar plugins folder>. (Then it refreshes every ' +
          iv +
          '.)',
      );
    dir = tgt.dir;
  }
  const ex = menubar.resolveExec({});
  const cmd =
    [ex.exec]
      .concat(ex.pre)
      .map(function (p) {
        return /\s/.test(p) ? '"' + p + '"' : p;
      })
      .join(' ') + ' menubar';
  const script =
    '#!/bin/bash\n# keyflip menu-bar plugin (' + host + '). Refreshes every ' + iv + '.\nexec ' + cmd + '\n';
  const file = path.join(dir, 'keyflip.' + iv + '.sh');
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, script);
    fs.chmodSync(file, 0o755);
  } catch (e) {
    return fail('could not write the plugin: ' + (e && e.message));
  }
  if (JSON_MODE) {
    jsonOut({ menubarInstall: { path: file, interval: iv, host: host } });
    return;
  }
  print(style.ok('✅') + ' menu-bar plugin installed: ' + style.bold(file));
  print(
    '   ' + style.dim('Open ' + host + ' (or Refresh all) to see it. It re-runs `keyflip menubar` every ' + iv + '.'),
  );
}

// G7: launcher integration (Alfred Script Filter JSON + in-place switch/rotate).
async function cmdLauncher(ctx, rest) {
  const sub = rest[0];
  if (!sub) return fail('usage: keyflip launcher alfred [--query <text> | --run <name> | --next]');
  if (sub === 'raycast') {
    return fail("unsupported launcher 'raycast' — only 'alfred' is built in (see docs/LAUNCHER.md)");
  }
  if (sub !== 'alfred') {
    return fail(
      "unknown launcher '" + sub + "' — use: keyflip launcher alfred [--query <text> | --run <name> | --next]",
    );
  }
  const args = rest.slice(1);
  if (args.indexOf('--restart') !== -1) {
    return fail('launcher never closes apps (--restart is not allowed)');
  }
  if (
    args.indexOf('-y') !== -1 ||
    args.indexOf('--yes') !== -1 ||
    args.indexOf('--browser') !== -1 ||
    args.indexOf('--only') !== -1 ||
    args.some(function (a) {
      return String(a).indexOf('--only=') === 0;
    })
  ) {
    return fail('launcher only switches in-place (--only=cli) and never closes apps');
  }

  let query = '';
  let runTarget = '';
  let hasRun = false;
  let doNext = false;
  let force = false;
  let dryRun = false;
  let noVerify = false;
  let rollbackOnFail = false;
  let strategy = null;
  let group = null;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--query') {
      if (i + 1 >= args.length) return fail('--query requires a value');
      query = args[++i];
    } else if (String(a).indexOf('--query=') === 0) {
      query = String(a).slice(8);
    } else if (a === '--run') {
      hasRun = true;
      if (i + 1 >= args.length) return fail('usage: keyflip launcher alfred --run <account>');
      runTarget = args[++i];
    } else if (String(a).indexOf('--run=') === 0) {
      hasRun = true;
      runTarget = String(a).slice(6);
    } else if (a === '--next') {
      doNext = true;
    } else if (a === '--force') {
      force = true;
    } else if (a === '--dry-run' || a === '--plan') {
      dryRun = true;
    } else if (a === '--no-verify') {
      noVerify = true;
    } else if (a === '--rollback-on-fail') {
      rollbackOnFail = true;
    } else if (a === '--strategy') {
      if (i + 1 >= args.length) return fail('--strategy requires a value');
      strategy = args[++i];
    } else if (String(a).indexOf('--strategy=') === 0) {
      strategy = String(a).slice(11);
    } else if (a === '--group') {
      if (i + 1 >= args.length) return fail('--group requires a value');
      group = args[++i];
    } else if (String(a).indexOf('--group=') === 0) {
      group = String(a).slice(8);
    } else {
      return fail("unknown option '" + a + "' — use: keyflip launcher alfred [--query <text> | --run <name> | --next]");
    }
  }

  if (hasRun && doNext) {
    return fail('use either --run <name> or --next, not both');
  }

  if (hasRun) {
    if (!runTarget || !String(runTarget).trim()) {
      return fail('usage: keyflip launcher alfred --run <account>');
    }
    if (runTarget === _launcher.ROTATE_ARG) {
      doNext = true;
    } else {
      if (!profiles.isValidName(runTarget)) {
        return fail("invalid account name: '" + runTarget + "'");
      }
      const swArgs = [runTarget, '--only=cli'];
      if (force) swArgs.push('--force');
      if (dryRun) swArgs.push('--dry-run');
      if (noVerify) swArgs.push('--no-verify');
      if (rollbackOnFail) swArgs.push('--rollback-on-fail');
      return withLock(ctx, function () {
        return cmdSwitch(ctx, swArgs);
      });
    }
  }

  if (doNext) {
    const nextArgs = ['--only=cli'];
    if (strategy) nextArgs.push('--strategy', strategy);
    if (group) nextArgs.push('--group', group);
    if (force) nextArgs.push('--force');
    if (dryRun) nextArgs.push('--dry-run');
    if (noVerify) nextArgs.push('--no-verify');
    if (rollbackOnFail) nextArgs.push('--rollback-on-fail');
    return withLock(ctx, function () {
      return cmdNext(ctx, nextArgs);
    });
  }

  const payload = _launcher.render(ctx, { query: query });
  process.stdout.write(JSON.stringify(payload) + '\n');
}

async function cmdProxy(ctx, rest) {
  const sub = rest[0];
  const meta = proxy.readMeta(ctx);
  const running = proxy.isRunning(ctx);

  if (sub === 'start') {
    if (running) return fail('proxy already running on 127.0.0.1:' + meta.port + ' (pid ' + meta.pid + ')');
    const pi = rest.indexOf('--port');
    const port = pi !== -1 ? parseInt(rest[pi + 1], 10) : proxy.DEFAULT_PORT;
    const wire = rest.indexOf('--wire') !== -1;
    const r = proxy.start(ctx, { wire: wire, port: port });
    if (r.wireError) print(style.warn('⚠️ could not wire settings.json: ' + r.wireError));
    print(style.ok('✅') + ' proxy started on ' + r.url + ' (pid ' + r.pid + ')');
    print(
      wire && !r.wireError
        ? 'Wired: Claude Code now routes through it (ANTHROPIC_BASE_URL set). Stop with: keyflip proxy stop'
        : 'Point Claude Code at it:  export ANTHROPIC_BASE_URL=' + r.url + '   (or start with --wire)',
    );
    print('Requests failover across your accounts on 429/5xx; stop it with: keyflip proxy stop');
    return;
  }
  if (sub === 'stop') {
    const r = await proxy.stop(ctx);
    if (r.running === false) return print('proxy is not running.');
    print(style.ok('✅') + ' proxy stopped.' + (r.wired ? ' Unwired settings.json.' : ''));
    return;
  }
  if (sub === 'status' || sub === undefined) {
    const route = proxy.routeState(ctx);
    if (JSON_MODE) {
      jsonOut({ running: !!running, meta: meta, route: route });
      return;
    }
    if (!running) {
      print('proxy: not running (start it with: keyflip proxy start [--wire])');
    } else {
      print('proxy: running on ' + meta.url + ' (pid ' + meta.pid + ')' + (meta.wired ? ', wired' : ''));
      const st = proxy.stats(ctx);
      print(
        '  routed ' + st.total + ' request(s); accounts used: ' + (Object.keys(st.byAccount).join(', ') || 'none yet'),
      );
    }
    printRouteLines(route);
    return;
  }
  if (sub === 'stats') {
    const st = proxy.stats(ctx);
    if (JSON_MODE) {
      jsonOut(st);
      return;
    }
    print(
      'Proxy usage (' +
        st.total +
        ' requests' +
        (st.costUSD ? ', ~' + cost.fmtUsd(st.costUSD) + ' list price' : '') +
        '):',
    );
    Object.keys(st.byAccount).forEach(function (a) {
      const x = st.byAccount[a];
      const cache =
        x.cacheReadTokens || x.cacheCreationTokens
          ? ', ' + (x.cacheReadTokens || 0) + ' cache read / ' + (x.cacheCreationTokens || 0) + ' cache write'
          : '';
      print(
        '  ' +
          a +
          ': ' +
          x.requests +
          ' req, ' +
          x.inputTokens +
          ' in / ' +
          x.outputTokens +
          ' out tokens' +
          cache +
          (x.costUSD ? '  ~' + cost.fmtUsd(x.costUSD) + (x.estimated ? ' (est)' : '') : ''),
      );
    });
    if (!st.total) print('  (nothing yet)');
    return;
  }
  if (sub === 'routes') return cmdProxyRoutes(ctx, rest.slice(1));
  if (sub === 'explain') return cmdProxyExplain(ctx, rest.slice(1));
  return fail(
    'usage: keyflip proxy [start [--port N] [--wire] | stop | status | stats | routes [init] | explain [--model M]]',
  );
}

// `keyflip proxy routes [init] [--json]` — the declarative routing file
// (<configDir>/proxy-routes.json): what it says, what it got wrong, and a
// starter file to edit. `init` never overwrites an existing file.
function cmdProxyRoutes(ctx, rest) {
  const file = proxyroutes.routesPath(ctx);
  if (rest.indexOf('init') !== -1) {
    if (fs.existsSync(file) && rest.indexOf('--force') === -1)
      return fail('proxy-routes.json already exists: ' + file + ' (edit it, or add --force to replace)');
    const tpl = {
      version: 1,
      note: 'Rules are first-match. when: model/path/header/tokensGt/account/user (glob * ?). use: account and/or model. Fallback: off|retry|model-chain.',
      fallback: 'retry',
      sticky: { enabled: true, ttlSeconds: 1800 },
      modelChain: [],
      rules: [{ name: 'big-context', when: { tokensGt: 120000 }, use: { account: 'REPLACE_ME' } }],
      transforms: { setHeaders: {}, removeHeaders: [], bodyModel: null, maxTokens: null },
    };
    // A template must not be a broken config: it is written with no rules, and
    // the example lives in `note`.
    tpl.rules = [];
    try {
      fs.mkdirSync(ctx.configDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(tpl, null, 2) + '\n', { mode: 0o600 });
    } catch (e) {
      return fail('could not write ' + file + ': ' + (e && e.message));
    }
    proxyroutes.resetCache();
    if (JSON_MODE) {
      jsonOut({ created: file });
      return;
    }
    print(style.ok('✅') + ' wrote ' + style.bold(file));
    print('   Edit it — the running proxy picks changes up on the NEXT request (no restart).');
    print('   Check what it means with: keyflip proxy routes');
    return;
  }
  const d = proxyroutes.describe(ctx);
  if (JSON_MODE) {
    jsonOut(d);
    return;
  }
  printRoutes(d);
}

// `keyflip proxy explain [--model M] [--tokens N] [--path P] [--user U]
// [--header k:v …] [--run-hook] [--json]` — the decision for a hypothetical
// request, without sending it.
async function cmdProxyExplain(ctx, rest) {
  const headers = {};
  rest.forEach(function (x, i) {
    if (x !== '--header') return;
    const h = rest[i + 1] || '';
    const k = h.indexOf(':');
    if (k > 0) headers[h.slice(0, k).trim()] = h.slice(k + 1).trim();
  });
  const sel = {
    model: flagVal(rest, '--model'),
    tokens: parseInt(flagVal(rest, '--tokens'), 10),
    path: flagVal(rest, '--path'),
    user: flagVal(rest, '--user'),
    headers: headers,
  };
  const out = await proxy.explain(ctx, sel, { runHook: rest.indexOf('--run-hook') !== -1 });
  if (JSON_MODE) {
    jsonOut(out);
    return;
  }
  print(
    'Request: ' +
      (out.input.model || '(no model)') +
      ' · ' +
      out.input.path +
      (out.input.tokens ? ' · ~' + out.input.tokens + ' tokens' : '') +
      (out.input.user ? ' · user ' + out.input.user : ''),
  );
  const d = out.decision;
  print(
    '  decision: ' +
      d.reason +
      (d.account ? ' → ' + style.bold(d.account) : '') +
      (d.model ? ' · model ' + d.model : '') +
      (d.hookError ? '  ' + style.warn('(hook: ' + d.hookError + ')') : ''),
  );
  print('  order: ' + (out.order.length ? out.order.join(' → ') : '(no usable account)'));
  if (out.skipped && out.skipped.length)
    print(
      '  skipped by tier: ' +
        out.skipped
          .map(function (s) {
            return s.name + ' (' + s.label + ')';
          })
          .join(', '),
    );
  if (out.waitSeconds) print('  all parked — first frees in ' + fmtSeconds(out.waitSeconds));
  const r = out.routes;
  print(
    '  policy: fallback ' +
      r.fallback +
      '; sticky ' +
      (r.sticky.enabled ? 'on ' + fmtSeconds(r.sticky.ttlSeconds) : 'off') +
      '; model chain ' +
      (r.modelChain.length ? r.modelChain.join(' → ') : 'none'),
  );
}

// The `proxy routes` readout, shared with `proxy status` so the two agree.
function printRoutes(d) {
  print('Routing file: ' + d.path + (d.exists ? '  (' + fmtAge(Date.now() - Date.parse(d.mtime)) + ' old)' : ''));
  if (!d.exists) {
    print('  (not created — defaults: active first, then least-recently-used; fallback retry)');
    print('  Create a starter file with: keyflip proxy routes init');
  }
  d.errors.forEach(function (e) {
    print('  ' + style.warn('⚠️ ' + e));
  });
  if (d.errors.length) print('  (an invalid file is ignored — the defaults above apply)');
  print(
    '  fallback: ' +
      d.fallback +
      ' · sticky: ' +
      (d.sticky.enabled ? 'on, ' + fmtSeconds(d.sticky.ttlSeconds) : 'off') +
      ' · model chain: ' +
      (d.modelChain.length ? d.modelChain.join(' → ') : 'none'),
  );
  d.rules.forEach(function (r) {
    const bits = Object.keys(r.when).map(function (k) {
      return k + '=' + JSON.stringify(r.when[k]);
    });
    const use = [];
    if (r.use.account) use.push('account ' + r.use.account);
    if (r.use.model) use.push('model ' + r.use.model);
    print(
      '  rule #' + r.index + (r.name ? ' (' + r.name + ')' : '') + ': ' + bits.join(' & ') + ' → ' + use.join(', '),
    );
  });
  const t = d.transforms;
  const tb = [];
  if (Object.keys(t.setHeaders).length) tb.push('set ' + Object.keys(t.setHeaders).join(','));
  if (t.removeHeaders.length) tb.push('remove ' + t.removeHeaders.join(','));
  if (t.bodyModel) tb.push('model ' + t.bodyModel);
  if (t.maxTokens) tb.push('max_tokens ≤ ' + t.maxTokens);
  print('  transforms: ' + (tb.length ? tb.join(' · ') : 'none'));
  print('  custom router: ' + (d.customRouter ? d.customRouter.command + ' (' + d.customRouter.source + ')' : 'none'));
}

// The routing decision and every account's readiness, printed identically by
// `proxy status` and `cooldown` so the two never tell different stories.
function printRouteLines(route) {
  print(
    '  route order: ' +
      (route.order.length ? route.order.join(' → ') : '(no usable account)') +
      (route.waitSeconds ? '  (all parked — first frees in ' + fmtSeconds(route.waitSeconds) + ')' : ''),
  );
  route.accounts.forEach(function (a) {
    const bits = [];
    if (a.active) bits.push('active');
    if (a.tierLabel) bits.push(a.tierLabel.toLowerCase() + (a.tierSource === 'override' ? ' (override)' : ''));
    if (a.coolingSeconds) bits.push('cooling ' + fmtSeconds(a.coolingSeconds) + ' · ' + a.cooldownKind);
    if (a.breaker !== 'closed') bits.push('breaker ' + a.breaker);
    if (a.priority !== -1) bits.push('priority #' + (a.priority + 1));
    print('    ' + (a.name + '                ').slice(0, 16) + (bits.length ? bits.join(' · ') : 'ready'));
  });
  const c = route.policy.cooldownSeconds;
  print(
    '  policy: wait≤' +
      route.policy.maxWaitSeconds +
      's on Retry-After; cooldowns quota ' +
      c.quota +
      's / throttled ' +
      c.throttled +
      's / overloaded ' +
      c.overloaded +
      's / auth ' +
      c.auth +
      's / server ' +
      c.server +
      's',
  );
  if (route.policy.cache) print('  answer cache: on (keyflip cache status)');
  if (route.policy.translate) print('  translation: on (OpenAI chat/responses <-> Anthropic messages)');
  if (route.policy.requireVirtualKey) print('  virtual key: required (keyflip budget key list)');
  if (route.policy.guard !== 'off')
    print('  outbound guard: ' + route.policy.guard + ' (' + route.policy.guardCategories.join(', ') + ')');
  const rr = route.routes;
  if (rr) {
    const bits = ['fallback ' + rr.fallback];
    if (rr.sticky.enabled) bits.push('sticky ' + fmtSeconds(rr.sticky.ttlSeconds));
    if (rr.modelChain.length) bits.push('chain ' + rr.modelChain.join('→'));
    if (rr.rules.length) bits.push(rr.rules.length + ' rule(s)');
    print('  rules: ' + (rr.exists ? bits.join(' · ') : 'none (no proxy-routes.json)'));
    rr.errors.forEach(function (e) {
      print('  ' + style.warn('⚠️ ' + e));
    });
  }
}

// `keyflip cooldown [clear <account>|--all]` — the readout/reset for per-account
// cooldowns parked by the failover proxy (#11).
function cmdCooldown(ctx, rest) {
  const sub = rest[0];
  if (sub === 'clear' || sub === 'reset') {
    const all = rest.indexOf('--all') !== -1;
    const name = rest.slice(1).filter(function (a) {
      return a.indexOf('-') !== 0;
    })[0];
    if (!name && !all) return fail('usage: keyflip cooldown clear <account> | --all');
    const cleared = proxy.clearCooldowns(ctx, all ? null : name);
    if (JSON_MODE) {
      jsonOut({ cleared: cleared });
      return;
    }
    print(
      cleared.length
        ? style.ok('✅') + ' cleared cooldown: ' + cleared.join(', ')
        : 'no active cooldown' + (name ? ' for ' + name : ''),
    );
    return;
  }
  const route = proxy.routeState(ctx);
  if (JSON_MODE) {
    jsonOut(route);
    return;
  }
  print('Account rotation readiness:');
  if (!route.accounts.length) print('  (no accounts with CLI credentials yet)');
  printRouteLines(route);
}

// `keyflip tier` — what plan keyflip believes each account is on, and which model
// families that plan may use (#12). `keyflip tier <account> <tier|auto>` pins an
// override on the account's metadata when the vendor's own string is wrong.
function fmtTierFamilies(list) {
  return (
    (list || [])
      .map(function (f) {
        return f.charAt(0).toUpperCase() + f.slice(1);
      })
      .join(' · ') || '-'
  );
}
function cmdTier(ctx, rest) {
  const args = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  });
  if (args.length >= 2) {
    const name = core.resolveProfile(ctx, args[0]);
    if (!name) return fail("no such account: '" + args[0] + "'");
    const meta = profiles.read(ctx.configDir, name) || { name: name };
    let next;
    try {
      next = tiers.applyOverride(meta, args[1]);
    } catch (e) {
      return fail(e.message);
    }
    if (next.tier === meta.tier) {
      if (JSON_MODE) return jsonOut({ account: name, tier: next.tier || null, changed: false });
      return print('tier for ' + name + ' is already ' + (next.tier || 'auto'));
    }
    profiles.write(ctx.configDir, next);
    if (JSON_MODE) {
      jsonOut({ account: name, tier: next.tier || null, changed: true });
      return;
    }
    print(
      style.ok('✅') +
        ' tier for ' +
        name +
        ': ' +
        (next.tier ? tiers.labelOf(next.tier) : 'auto-detected') +
        (next.tier ? ' (override)' : ''),
    );
    return;
  }
  if (args.length === 1) return fail('usage: keyflip tier [<account> <tier|auto>]');
  const st = proxy.tierState(ctx);
  if (JSON_MODE) {
    jsonOut(st);
    return;
  }
  if (!st.accounts.length) return print('No saved accounts with CLI credentials yet.');
  print('Subscription tiers (filter ' + (st.filter ? 'on' : 'off') + '):');
  st.accounts.forEach(function (a) {
    const bits = [];
    if (a.active) bits.push('active');
    if (a.source === 'override') bits.push('override');
    if (!a.known) bits.push('unknown → never blocks');
    if (a.coolingSeconds) bits.push('cooling ' + fmtSeconds(a.coolingSeconds));
    print(
      '  ' +
        (a.name + '                ').slice(0, 16) +
        ' ' +
        tiers.labelOf(a.tier).padEnd(10) +
        ' ' +
        style.dim(fmtTierFamilies(a.families) + (bits.length ? ' · ' + bits.join(' · ') : '')),
    );
  });
  print(
    style.dim(
      '  Pin one: keyflip tier <account> <' +
        tiers.TIER_IDS.join('|') +
        '|auto>   Disable filtering: keyflip config set proxy.tierFilter false',
    ),
  );
}

// The detached background server. Runs until killed.
async function proxyServe(ctx, rest) {
  const pi = rest.indexOf('--port');
  const port = pi !== -1 ? parseInt(rest[pi + 1], 10) : proxy.DEFAULT_PORT;
  logmod.log('proxy serving on ' + port);
  await proxy.serve(ctx, { port: port });
  return new Promise(function () {
    /* run forever until the process is killed */
  });
}

// Cowork sessions (desktop app agent-mode), cross-account, local & read-only.
function cmdCowork(ctx, rest) {
  const cowork = _cowork;
  if (!ctx.appDataDir) return fail('the Claude desktop app (macOS) is required for Cowork sessions');
  const sub = rest[0];
  if (sub === 'resume') {
    let row;
    try {
      row = cowork.find(ctx, rest[1]);
    } catch (e) {
      return fail(e.message);
    }
    if (!row) return fail('no such cowork session: ' + (rest[1] || ''));
    const rc = cowork.resumeCommand(row);
    if (!rc) return fail('this Cowork session has no underlying Claude Code session to resume');
    print('Resume it with:  cd ' + (rc.cwd || '<dir>') + ' && ' + rc.command + ' ' + rc.args.join(' '));
    return;
  }
  const rows = cowork.list(ctx, {
    search: flagVal(rest, '--search'),
    limit: parseInt(flagVal(rest, '--limit'), 10) || 40,
    includeArchived: rest.indexOf('--all') !== -1,
  });
  if (JSON_MODE) {
    jsonOut({
      cowork: rows.map(function (r) {
        return {
          sessionId: r.sessionId,
          title: r.title,
          account: r.account,
          cwd: r.cwd,
          lastActivityAt: r.lastActivityAt,
          cliSessionId: r.cliSessionId,
        };
      }),
    });
    return;
  }
  if (!rows.length) {
    print('No Cowork sessions found.');
    return;
  }
  rows.forEach(function (r, i) {
    print(
      '  [' +
        (i + 1) +
        '] ' +
        (r.title || r.sessionId.slice(0, 8)) +
        '   ' +
        style.dim(r.account || '?') +
        '   ' +
        String(r.lastActivityAt || '')
          .slice(0, 16)
          .replace('T', ' '),
    );
    if (r.initialMessage) print('        ' + style.dim('“' + r.initialMessage + '”'));
  });
  print('');
  print('Resume:  keyflip cowork resume <number|id>');
}

// EXPERIMENTAL: read claude.ai cloud Chat conversations (per active account).
async function cmdChat(ctx, rest) {
  const chat = _chat;
  // Reading claude.ai chats decrypts a claude.ai session cookie via the macOS keychain — it is
  // macOS-only for now. Gate on the PLATFORM (not just appDataDir, which is also set on Windows) so
  // Windows/Linux get a clear message instead of a confusing failure deep in the cookie decrypt.
  if (ctx.platform !== 'darwin' && ctx.platform !== 'win32')
    return fail(
      'reading claude.ai Chat is supported on macOS and Windows only for now (Linux cookie decryption is not wired up yet — see docs/PORTING.md).',
    );
  const sub = rest[0];
  const flushFirst = rest.indexOf('--flush') !== -1 || rest.indexOf('--restart') !== -1;
  const asArg = flagVal(rest, '--as');
  let as = null;
  if (asArg) {
    as = core.resolveProfile(ctx, asArg);
    if (!as) return fail("no such saved account: '" + asArg + "' (see: keyflip list)");
  }
  const opts = { account: as, limit: parseInt(flagVal(rest, '--limit'), 10) || 0 };
  // Until a session is found we only know WHICH account was asked for; chatsession then
  // reports the surface it actually read it from (the app, Chrome, a saved snapshot).
  let src = as ? "saved login of '" + as + "'" : 'the live login';

  // A cookie can be in memory rather than on disk, and the right source depends on the
  // build, so resolve it per read — a --flush retry then re-looks it up afterwards.
  function resolved() {
    const o = _chatsession.withSession(ctx, opts);
    if (o.sessionSource) src = o.sessionSource;
    return o;
  }

  // A cookie the app never wrote out is fixed by one clean quit — so close the app,
  // read, and put it back the way it was. Never done for --as (a saved snapshot
  // belongs to another account; closing this app would not refresh it).
  async function withFlush(read) {
    try {
      return await read();
    } catch (e) {
      const flushable =
        (e && (e.code === 'cookies-not-flushed' || e.code === 'no-session')) || /403/.test(String(e && e.message));
      if (!flushable || as || !appctl.canManageApp(ctx.platform)) throw e;
      if (!appctl.isDesktopAppUp(ctx.platform)) throw e;
      const agreed = await turnsAgreed(ctx, flushFirst);
      if (!flushFirst) {
        if (!process.stdin.isTTY)
          throw new Error(e.message + ' (or re-run with --flush to let keyflip close and reopen the app for you)');
        const ok = await confirm(
          'The app has not flushed its session cookie yet. Briefly close & reopen Claude to read it? [y/N] ',
        );
        if (!ok) throw e;
      }
      // Quit, read and reopen are one piece of work: no other keyflip writes the login of the app in between.
      const l = await lock.acquire(ctx.configDir, { onWait: sayLockWait });
      try {
        const keep = await _desktoprestart.keptOpen(ctx, null);
        // Thrown, not fail(): the caller has no answer to show then, and it says the reason once.
        if (keep) throw new Error('Claude was not closed: ' + keep + '.');
        print('Quitting Claude (so it writes its cookies out)...');
        const quitRes = await quitClaudeApp(ctx, agreed);
        if (quitRes && quitRes.held) throw new Error(quitRes.message + '. Nothing was changed; run it again.');
        await waitForQuit(ctx);
        if (appctl.isDesktopAppRunning(ctx.platform))
          throw new Error('Claude did not close, so nothing was changed — quit it with Cmd+Q and retry.');
        let out = null,
          err = null;
        try {
          out = await read();
        } catch (e2) {
          err = e2;
        }
        print('Reopening Claude...');
        appctl.openClaude(ctx.platform);
        if (err) throw err;
        return out;
      } finally {
        l.release();
      }
    }
  }

  function showConversation(conv) {
    if (JSON_MODE) return jsonOut({ source: src, conversation: conv });
    print(conv.name || '(untitled)');
    print(style.dim('  ' + (conv.uuid || '') + '  ·  ' + src));
    (conv.chat_messages || []).forEach(function (m) {
      const text = (m.content || [])
        .filter(function (b) {
          return b.type === 'text';
        })
        .map(function (b) {
          return b.text;
        })
        .join('');
      print('  ' + (m.sender === 'human' ? '›' : '‹') + ' ' + text.replace(/\s+/g, ' ').slice(0, 200));
    });
  }

  function showConversations(r) {
    if (JSON_MODE) return jsonOut(Object.assign({ source: src }, r));
    print('claude.ai Chat conversations (' + src + '):');
    if (!r.conversations.length) {
      print('  (none — this account has no cloud Chat conversations)');
      return;
    }
    r.conversations.forEach(function (c) {
      print(
        '  ' +
          String(c.updatedAt || '')
            .slice(0, 16)
            .replace('T', ' ') +
          '  ' +
          c.name +
          '   ' +
          style.dim(c.uuid.slice(0, 8)),
      );
    });
    print('');
    print('Read one:  keyflip chat get <short-id-or-title>   Find:  keyflip chat search "<words>"');
  }

  try {
    // --local flag: show local Claude Code transcripts instead of web chats
    const localMode = rest.indexOf('--local') !== -1 || rest.indexOf('-l') !== -1;

    if (localMode) {
      if (sub === 'get') {
        if (!rest[1]) return fail('usage: keyflip chat get <uuid> --local');
        const transcript = await chat.getLocal(rest[1]);
        if (JSON_MODE) return jsonOut(transcript);
        print(style.bold('Local transcript: ') + transcript.cwd);
        print(
          style.dim(
            '  ' +
              transcript.counts.messages +
              ' messages (' +
              transcript.counts.user +
              ' user, ' +
              transcript.counts.assistant +
              ' assistant)',
          ),
        );
        print('');
        transcript.messages.forEach(function (m) {
          const prefix = m.role === 'user' ? '›' : '‹';
          const text = m.text.replace(/\s+/g, ' ').slice(0, 200);
          print('  ' + prefix + ' ' + text);
          if (m.tools && m.tools.length) {
            print('     ' + style.dim('[used: ' + m.tools.join(', ') + ']'));
          }
        });
        return;
      }

      if (sub === 'search') {
        const term = rest[1] && rest[1].indexOf('-') === 0 ? '' : rest[1] || '';
        const sessions = chat.listLocal();
        const low = String(term || '').toLowerCase();
        const matches = sessions.filter(function (s) {
          return s.title.toLowerCase().indexOf(low) !== -1 || s.cwd.toLowerCase().indexOf(low) !== -1;
        });

        if (JSON_MODE) return jsonOut({ sessions: matches, scanned: sessions.length });
        print('Local transcripts matching "' + term + '":');
        if (!matches.length) {
          print('  none of the ' + sessions.length + ' transcripts match');
          return;
        }
        matches.forEach(function (s) {
          print(
            '  ' +
              String(s.updatedAt || '')
                .slice(0, 16)
                .replace('T', ' ') +
              '  ' +
              s.title +
              '   ' +
              style.dim(s.cwd + ' · ' + s.messageCount + ' msgs'),
          );
        });
        print('');
        print('Read one:  keyflip chat get <uuid> --local');
        return;
      }

      // Default: list all local transcripts
      const sessions = chat.listLocal();
      if (JSON_MODE) return jsonOut({ sessions: sessions });
      print('Local Claude Code transcripts:');
      if (!sessions.length) {
        print('  (none found in ~/.claude/projects/)');
        return;
      }
      sessions.forEach(function (s) {
        print(
          '  ' +
            String(s.updatedAt || '')
              .slice(0, 16)
              .replace('T', ' ') +
            '  ' +
            s.title +
            '   ' +
            style.dim(s.cwd + ' · ' + s.messageCount + ' msgs'),
        );
      });
      print('');
      print('Read one:  keyflip chat get <uuid> --local   Search:  keyflip chat search "<words>" --local');
      return;
    }

    if (sub === 'get') {
      if (!rest[1]) return fail('usage: keyflip chat get <conversation-id|short-id|title> [--as <account>]');
      showConversation(
        await withFlush(function () {
          return chat.get(ctx, rest[1], resolved());
        }),
      );
      return;
    }
    if (sub === 'search') {
      const term = rest[1] && rest[1].indexOf('-') === 0 ? '' : rest[1] || '';
      const r = await withFlush(function () {
        return chat.search(ctx, term, resolved());
      });
      if (JSON_MODE) return jsonOut(Object.assign({ source: src }, r));
      print('claude.ai Chat titles matching "' + term + '" (' + src + '):');
      if (!r.matches.length) {
        print('  none of the ' + r.scanned + ' most recent chats match');
        print('  (only TITLES are searched; for message bodies use: keyflip recall "<query>")');
        return;
      }
      r.matches.forEach(function (c) {
        print('  ' + c.name + '   ' + style.dim(c.uuid.slice(0, 8)));
      });
      print('');
      print('Read one:  keyflip chat get <short-id>');
      return;
    }
    showConversations(
      await withFlush(function () {
        return chat.list(ctx, resolved());
      }),
    );
  } catch (e) {
    return fail(e.message);
  }
}

// Skills marketplace: install arbitrary skills from GitHub/dir/archive — into every agent on this
// machine that can read one (default), or into the agents you name. Cross-agent fan-out lives in
// skillsync.js; `keyflip skill agents` explains each target and whether this machine has it.
function skillAgentIds(rest) {
  const out = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--agents' && rest[i + 1] != null) {
      String(rest[i + 1])
        .split(',')
        .forEach(function (a) {
          a = a.trim().toLowerCase();
          if (a && out.indexOf(a) === -1) out.push(a);
        });
    }
  }
  return out;
}
function skillTargetsLine(t) {
  return t.dir + (t.ids.length > 1 ? '  (' + t.ids.slice(0, 4).join(', ') + (t.ids.length > 4 ? ', …' : '') + ')' : '');
}
// A skill is CODE the agent will run, and `keyflip skill` writes into the user's own agent
// config dirs. The MCP tools already demand confirm=true; the CLI asks the same question —
// on a terminal, or with --yes when there is no terminal to ask.
async function confirmSkillWrite(args, question) {
  if (args.indexOf('--yes') !== -1 || args.indexOf('-y') !== -1) return true;
  if (!process.stdin.isTTY) {
    fail('this writes into your agents’ skill directories — re-run with --yes to confirm.');
    return false;
  }
  const ok = await confirm(question);
  if (!ok) print('Cancelled.');
  return ok;
}

async function cmdSkill(ctx, rest) {
  const sub = rest[0];
  const args = rest.slice(1);
  const agents = skillAgentIds(args);
  const dryRun = args.indexOf('--dry-run') !== -1;
  const asJson = JSON_MODE;

  if (sub === 'agents' || sub === 'targets') {
    const detected = _skillsync.detectedTargets(ctx);
    const seen = detected.map(function (t) {
      return t.dir;
    });
    const rows = _skillsync.allTargets().map(function (t) {
      return Object.assign({ detected: seen.indexOf(t.dir) !== -1 }, t);
    });
    if (asJson) return jsonOut({ targets: rows });
    print('Skill targets (' + rows.length + ' dirs, ' + rows.filter((r) => r.detected).length + ' on this machine):');
    rows.forEach(function (t) {
      print(
        '  ' + (t.detected ? style.ok('●') : style.dim('○')) + ' ' + skillTargetsLine(t) + '   ' + style.dim(t.level),
      );
    });
    print(style.dim('  ● = the tool’s home exists, so `keyflip skill add` writes there by default.'));
    print(style.dim('  ○ = absent; name it with --agents only if you know the tool lives elsewhere.'));
    return;
  }

  if (sub === 'add') {
    const src = args.filter(function (a) {
      return a.indexOf('-') !== 0;
    })[0];
    if (!src)
      return fail(
        'usage: keyflip skill add <owner/repo[@ref][/subdir] | ./dir | file.tar.gz> [--agents a,b] [--link] [--force] [--dry-run] [--yes]',
      );
    let r;
    try {
      r = await _skillsync.add(ctx, src, {
        agents: agents,
        link: args.indexOf('--link') !== -1,
        force: args.indexOf('--force') !== -1,
        dryRun: dryRun,
        approve: async function (plan) {
          if (dryRun) return true;
          let dirs = 0;
          plan.forEach(function (p) {
            dirs += p.targets.length;
            print(
              '  ' +
                style.bold(p.name) +
                ' → ' +
                p.targets
                  .map(function (t) {
                    return t.dir;
                  })
                  .join(', '),
            );
          });
          if (!dirs) return false;
          return await confirmSkillWrite(args, 'Install into ' + dirs + ' agent directory(ies)? [y/N] ');
        },
      });
    } catch (e) {
      return fail(e.message);
    }
    if (asJson) return jsonOut(r);
    r.installed.forEach(function (s) {
      print(
        style.ok('✅') +
          ' ' +
          s.name +
          ' → ' +
          s.targets
            .map(function (t) {
              return t.dir + (dryRun ? ' (would write)' : ' (' + t.mode + ')');
            })
            .join(', '),
      );
    });
    if (r.skipped.length)
      print(style.warn('·') + ' skipped: ' + r.skipped.map((s) => s.name + ' — ' + s.reason).join(', '));
    if (!dryRun) print('Each agent reads them on its next session. `keyflip skill sync` re-applies a source change.');
    return;
  }

  if (sub === 'sync') {
    if (!dryRun) {
      const ok = await confirmSkillWrite(
        args,
        'Re-apply the installed skills into the agents’ skill directories? [y/N] ',
      );
      if (!ok) return;
    }
    let rows;
    try {
      rows = await _skillsync.sync(ctx, { agents: agents, dryRun: dryRun });
    } catch (e) {
      return fail(e.message);
    }
    if (asJson) return jsonOut({ synced: rows });
    if (!rows.length) return print('Nothing installed by keyflip — add one: keyflip skill add owner/repo.');
    rows.forEach(function (r) {
      const tail = (r.targets || [])
        .map(function (t) {
          return t.id + ':' + t.action;
        })
        .join(' ');
      const note = r.status === 'source-unavailable' || r.status === 'source-changed' ? ' — ' + (r.detail || '') : '';
      print('  ' + r.name.padEnd(24) + r.status + (tail ? '  ' + style.dim(tail) : '') + (note ? style.dim(note) : ''));
    });
    if (dryRun) print(style.dim('· dry run — nothing written.'));
    return;
  }

  if (sub === 'list' || sub === undefined) {
    const items = _skillsync.list(ctx);
    if (asJson) {
      jsonOut({ skills: items });
      return;
    }
    if (!items.length) {
      print('No keyflip-installed skills (add one: keyflip skill add owner/repo).');
      return;
    }
    items.forEach(function (s) {
      print('  ' + s.name + '   ' + style.dim(s.source || ''));
      s.targets.forEach(function (t) {
        const mark =
          t.state === 'ok' ? style.ok('✓') : t.state === 'edited' ? style.warn('✎ edited') : style.warn('✗ missing');
        print('      ' + mark + '  ' + t.dir + '  [' + t.mode + ']');
      });
    });
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    const ok = await confirmSkillWrite(args, 'Remove the skill from the agents’ skill directories? [y/N] ');
    if (!ok) return;
    let r;
    try {
      r = _skillsync.remove(ctx, args[0], { agents: agents });
    } catch (e) {
      return fail(e.message);
    }
    if (asJson) return jsonOut(r);
    print('🗑  removed ' + r.name + ' from ' + (r.removed.length ? r.removed.join(', ') : 'nowhere (no matching copy)'));
    if (r.skipped && r.skipped.length) print(style.warn('·') + ' skipped: ' + r.skipped.join(', '));
    return;
  }
  return fail('usage: keyflip skill [add <src>|sync|list|remove <name>|agents] [--agents a,b] [--dry-run] [--yes]');
}

// Session manager: browse/search/resume Claude Code conversations (all accounts).
function flagVal(rest, flag) {
  const i = rest.indexOf(flag);
  return i !== -1 ? rest[i + 1] : null;
}
function flagVals(rest, flag) {
  const out = [];
  const prefix = flag + '=';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === flag) {
      const v = rest[i + 1];
      if (v === undefined) throw new Error(flag + ' requires a value');
      out.push(v);
      i++;
    } else if (a.indexOf(prefix) === 0) {
      out.push(a.slice(prefix.length));
    }
  }
  return out;
}
// `keyflip sessions rebind <old-path> <new-path>` — re-link a project's chat history
// after its folder was renamed/moved (Claude keys transcripts by the encoded cwd and
// refuses a session whose cwd is gone, so a rename orphans the whole history).
function fmtBytes(n) {
  n = n || 0;
  if (n < 1024) return n + ' B';
  if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
  return (n / 1048576).toFixed(1) + ' MB';
}
// How long ago, in the one unit a person scans for: "9 h" rather than "32400000 ms".
function fmtAge(ms) {
  const m = Math.floor(Math.max(0, ms) / 60000);
  if (m < 60) return m + ' min';
  const h = Math.floor(m / 60);
  if (h < 48) return h + ' h';
  return Math.floor(h / 24) + ' d';
}
// Seconds with one unit of detail ("45s", "2m 10s", "1h 5m") — cooldowns are
// short enough that "0 min" (fmtAge) would hide them.
function fmtSeconds(s) {
  s = Math.max(0, Math.round(s || 0));
  if (s < 60) return s + 's';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm' + (s % 60 ? ' ' + (s % 60) + 's' : '');
  return Math.floor(m / 60) + 'h' + (m % 60 ? ' ' + (m % 60) + 'm' : '');
}
// One scheduled job's health, printed the same way by every status view. "scheduled" alone is not
// enough: the plist can sit on disk while launchd refuses it (a logout, a moved repo, an edited
// file), and a job that fires into a sleeping laptop says nothing at all. Both are visible in the
// two facts below — whether the system holds the job, and when it last produced any output.
function scheduleHealthLines(st) {
  if (!st || !st.installed) return [];
  const lines = [];
  if (st.kind === 'launchd')
    lines.push(
      st.loaded
        ? style.dim('launchd is holding it: it fires on its cadence without a terminal')
        : style.warn('⚠ the file is on disk but launchd is NOT holding it — re-install it'),
    );
  const then = st.lastRun ? Date.parse(st.lastRun) : NaN;
  if (Number.isFinite(then))
    lines.push(style.dim('last output ' + fmtAge(Date.now() - then) + ' ago' + (st.log ? ' → ' + st.log : '')));
  else
    lines.push(
      style.dim(
        'no output logged yet' +
          (st.log ? ' — a run would appear in ' + st.log : ' — this job type records no log, so silence is invisible'),
      ),
    );
  return lines;
}
// Parse "30d" / "4w" / "6m" / "90" (bare = days) -> number of days, or null.
function parseDays(s) {
  const m = /^(\d+)\s*(d|w|m|day|days|week|weeks|month|months)?$/i.exec(String(s || '').trim());
  if (!m) return null;
  const n = parseInt(m[1], 10),
    u = (m[2] || 'd').toLowerCase()[0];
  return u === 'w' ? n * 7 : u === 'm' ? n * 30 : n;
}

// `keyflip sessions archive <id> | --older-than <30d>` (B1/B2): gzip transcripts into
// keyflip's archive store and remove the live copies. Reversible via `unarchive`.
async function cmdSessionsArchive(ctx, rest) {
  const archive = _archive;
  const yes = rest.indexOf('-y') !== -1 || rest.indexOf('--force') !== -1;
  const oi = rest.indexOf('--older-than');
  let targets = [];
  if (oi !== -1) {
    const days = parseDays(rest[oi + 1]);
    if (!days) return fail('usage: keyflip sessions archive --older-than <30d|4w|90>');
    const cutoff = Date.now() - days * 86400000;
    targets = sessions
      .list(ctx, { limit: 100000 })
      .filter(function (r) {
        return r.mtimeMs < cutoff;
      })
      .map(function (r) {
        return { project: r.project, sessionId: r.sessionId };
      });
    if (!targets.length) return fail('no sessions older than ' + days + ' day(s).');
    print(
      'Archive ' +
        style.bold(String(targets.length)) +
        ' session(s) older than ' +
        days +
        ' day(s) — gzipped into keyflip (reversible: keyflip sessions unarchive).',
    );
  } else {
    const id = positionals(rest, [])[0];
    if (!id) return fail('usage: keyflip sessions archive <id> | --older-than <30d>');
    let row;
    try {
      row = sessions.find(ctx, id);
    } catch (e) {
      return fail(e.message);
    }
    if (!row) return fail("no live session matches '" + id + "'.");
    targets = [{ project: row.project, sessionId: row.sessionId }];
    print('Archive session ' + style.bold(row.sessionId.slice(0, 8)) + ' (' + (row.cwd || '?') + ').');
  }
  if (!yes) {
    if (!process.stdin.isTTY) return fail('re-run with -y to confirm.');
    if (!(await confirm('Proceed? [y/N] '))) {
      print('Cancelled.');
      return;
    }
  }
  let done = 0,
    savedIn = 0,
    savedGz = 0;
  const kept = [];
  // One read of the index for all targets (archiving does not change it).
  const verifyOpts = { index: _convverify.openIndex(ctx, {}) };
  await withLock(ctx, function () {
    targets.forEach(function (t) {
      // FAB-2914 D4: the live files go only when `conv verify` is green for the session and the gz reads back.
      const r = archive.archiveSession(ctx, t.project, t.sessionId, { verify: true, verifyOpts: verifyOpts });
      if (r.ok) {
        done++;
        savedIn += r.bytes;
        savedGz += r.gzBytes;
      } else kept.push({ sessionId: t.sessionId, reason: r.reason, why: archiveKeptWhy(r) });
    });
  });
  kept.forEach(function (k) {
    print(style.warn('⚠') + ' kept ' + k.sessionId.slice(0, 8) + ' in place, nothing removed: ' + k.why);
  });
  if (kept.length) {
    process.exitCode = 1;
    if (kept.some((k) => k.reason === 'verify-red'))
      print(style.dim('  Fill the index first: keyflip conv index   ·   check: keyflip conv verify'));
  }
  print(
    (done ? style.ok('✅') : style.warn('·')) +
      ' archived ' +
      done +
      ' session(s)' +
      (savedIn ? ' (' + fmtBytes(savedIn) + ' → ' + fmtBytes(savedGz) + ' gzipped)' : '') +
      '.',
  );
  jsonOut({
    archived: { count: done, bytes: savedIn, gzBytes: savedGz },
    kept: kept.map((k) => ({ sessionId: k.sessionId, reason: k.reason, why: k.why })),
  });
}

// Why archiving kept a session's live files: the verify gaps (ids and kinds), or the check that failed.
function archiveKeptWhy(r) {
  if (r.reason === 'verify-red' && r.verify) {
    const gaps = (r.verify.gaps || []).map(function (g) {
      const parts = [];
      if (g.messages) parts.push(g.messages.source + ' messages in the source, ' + g.messages.index + ' in the index');
      if (g.raw) parts.push(g.raw.missing + ' raw item(s) missing');
      if (g.imagesNotStored) parts.push(g.imagesNotStored + ' image(s) not stored');
      return g.id + ' ' + g.kinds.join(',') + (parts.length ? ' (' + parts.join('; ') + ')' : '');
    });
    return 'conv verify is red: ' + (gaps.join('; ') || 'gaps');
  }
  if (r.reason === 'hash-mismatch') return 'the archive did not read back identical (' + (r.file || '') + ')';
  if (r.reason === 'changed') return 'it was written to while being archived (' + (r.file || '') + ')';
  return r.reason + (r.detail ? ' (' + r.detail + ')' : '');
}

async function cmdSessionsUnarchive(ctx, rest) {
  const archive = _archive;
  const id = positionals(rest, [])[0];
  if (!id) return fail('usage: keyflip sessions unarchive <id>   (list with: keyflip sessions archived)');
  const row = archive.findArchived(ctx, id);
  if (!row) return fail("no archived session matches '" + id + "'.");
  let r;
  await withLock(ctx, function () {
    r = archive.unarchiveSession(ctx, row.project, row.sessionId);
  });
  if (r.reason === 'live-unreadable')
    return fail(
      'unarchive failed: the live file cannot be read, nothing was changed (' + r.file + ': ' + r.detail + ')',
    );
  if (!r.ok) return fail('unarchive failed: ' + (r.reason || 'unknown'));
  print(style.ok('✅') + ' restored ' + row.sessionId.slice(0, 8) + ' → ' + r.dest);
  jsonOut({ unarchived: row.sessionId });
}

function cmdSessionsArchived(ctx) {
  const rows = _archive.listArchived(ctx);
  if (JSON_MODE) {
    jsonOut({
      archived: rows.map(function (r) {
        return { sessionId: r.sessionId, project: r.project, gzBytes: r.gzBytes, mtime: r.mtime };
      }),
    });
    return;
  }
  if (!rows.length) {
    print('No archived sessions. Archive some with: keyflip sessions archive --older-than 30d');
    return;
  }
  let total = 0;
  rows.forEach(function (r, i) {
    total += r.gzBytes;
    print(
      '  [' +
        (i + 1) +
        '] ' +
        r.sessionId.slice(0, 8) +
        '  ' +
        r.mtime.slice(0, 16).replace('T', ' ') +
        '  ' +
        fmtBytes(r.gzBytes) +
        '  ' +
        sessions.decodeProjectDir(r.project),
    );
  });
  print('\n' + rows.length + ' archived (' + fmtBytes(total) + ' gzipped). Restore: keyflip sessions unarchive <id>');
}

// A2: assign a session to a specific account, so `keyflip resume <id> --run` continues it
// AS that account (isolated) without switching the machine's active profile.
function cmdSessionsAssign(ctx, rest) {
  const sessionmap = _sessionmap;
  const pos = positionals(rest, []);
  const id = pos[0],
    acct = pos[1];
  if (!id || !acct) return fail('usage: keyflip sessions assign <id> <account>');
  let row;
  try {
    row = sessions.find(ctx, id);
  } catch (e) {
    return fail(e.message);
  }
  if (!row) return fail("no session matches '" + id + "'.");
  const name = core.resolveProfile(ctx, acct);
  if (!name) return fail("no such account: '" + acct + "' (see: keyflip list)");
  sessionmap.set(ctx, row.sessionId, name);
  // Provenance: this is the user's word, so an earlier guess for the same session is replaced —
  // otherwise the threads screen would keep calling a confirmed account a guess (and vice versa:
  // `sessions attribute` never relabels a guess as stated).
  attrib.recordStated(ctx, row.sessionId, { account: name, at: ctx.now() });
  print(
    style.ok('✅') +
      ' assigned session ' +
      style.bold(row.sessionId.slice(0, 8)) +
      ' → ' +
      style.bold(profiles.email(ctx.configDir, name) || name) +
      '.  Resume it there: ' +
      style.bold('keyflip resume ' + row.sessionId.slice(0, 8) + ' --run') +
      ' (no profile switch).',
  );
  jsonOut({ assigned: { session: row.sessionId, account: name } });
}
function cmdSessionsUnassign(ctx, rest) {
  const sessionmap = _sessionmap;
  const id = positionals(rest, [])[0];
  if (!id) return fail('usage: keyflip sessions unassign <id>');
  let row;
  try {
    row = sessions.find(ctx, id);
  } catch (e) {
    row = null;
  }
  const key = row ? row.sessionId : id;
  const had = sessionmap.unset(ctx, key);
  attrib.removeSource(ctx, key); // an unassigned session has no provenance either
  print(
    had ? style.ok('✅') + ' unassigned ' + key.slice(0, 8) + '.' : 'session ' + key.slice(0, 8) + ' was not assigned.',
  );
  jsonOut({ unassigned: key });
}

// #50: infer WHICH ACCOUNT each session was worked on from keyflip's own switch timeline, so
// `threads suggest` stops returning empty for a history that IS split across accounts. Dry-run by
// default: proposals are printed and nothing is written; --apply fills only the gaps (a stated
// `sessions assign` is never proposed over, and a guess is never stored as if it were the word).
function cmdSessionsAttribute(ctx, rest) {
  const apply = rest.indexOf('--apply') !== -1;
  const limit = parseInt(flagVal(rest, '--limit'), 10) || 200;
  const minConf = flagVal(rest, '--min-confidence');
  const rank = { low: 0, medium: 1, high: 2 };
  const floor = minConf && rank[minConf] != null ? rank[minConf] : 0;
  let r;
  try {
    r = attrib.proposals(ctx, { limit: limit });
  } catch (e) {
    return fail(e.message);
  }
  const usable = r.proposals.filter(function (p) {
    return rank[p.confidence] >= floor;
  });
  if (JSON_MODE) {
    const written = apply ? attrib.apply(ctx, usable, { at: ctx.now() }) : [];
    jsonOut({
      attribute: {
        dryRun: !apply,
        coverage: r.coverage,
        counts: Object.assign({}, r.counts, { filtered: r.proposals.length - usable.length }),
        proposals: usable,
        applied: written,
      },
    });
    return;
  }
  if (!r.coverage.switches) {
    print(
      style.warn('⚠') +
        " the action log holds no switch yet, so there is nothing to infer from. Switch once ('" +
        style.bold('keyflip <account>') +
        "') and retry.",
    );
    return;
  }
  print(
    style.bold('Switch timeline') +
      ': ' +
      r.coverage.switches +
      ' account change(s), earliest ' +
      style.dim(String(r.coverage.from).slice(0, 16) + 'Z') +
      (r.coverage.partial ? style.dim('  (older history is beyond the log read — treated as no evidence)') : ''),
  );
  print(
    style.dim(
      '  scanned ' +
        r.counts.scanned +
        ' session(s): ' +
        r.counts.stated +
        ' stated by hand, ' +
        r.counts.inferred +
        ' already attributed' +
        (r.counts.noEvidence ? ', ' + r.counts.noEvidence + ' with no evidence' : '') +
        (r.counts.unknownAccount ? ', ' + r.counts.unknownAccount + ' pointing at a removed account' : ''),
    ),
  );
  if (!usable.length) {
    print('');
    print(
      r.counts.proposed
        ? style.warn('⚠') + ' ' + r.counts.proposed + ' proposal(s) sit below --min-confidence ' + minConf + '.'
        : style.ok('✅') + ' nothing to attribute — every session in view is already assigned or undatable.',
    );
    return;
  }
  print('');
  usable.forEach(function (p) {
    const tag =
      p.confidence === 'high'
        ? style.ok(p.confidence)
        : p.confidence === 'medium'
          ? style.bold(p.confidence)
          : style.warn(p.confidence);
    const proj = (p.project || '').replace(/^-/, '/').replace(/-/g, '/');
    print(
      '  ' +
        style.bold(p.session.slice(0, 8)) +
        '  ' +
        style.dim(proj.length > 40 ? '…' + proj.slice(-39) : proj.padEnd(40).slice(0, 40)) +
        ' → ' +
        style.bold(p.account) +
        '  ' +
        tag +
        (p.spanning ? style.warn(' ⚠ spans a switch') : ''),
    );
    print('           ' + style.dim(p.why + '  ·  last write ' + String(p.lastActivity).slice(0, 16) + 'Z'));
  });
  print('');
  if (apply) {
    const written = attrib.apply(ctx, usable, { at: ctx.now() });
    print(
      style.ok('✅') +
        ' attributed ' +
        written.length +
        ' session(s). ' +
        style.dim(
          'Recorded as a GUESS, not as your word: ' +
            String(
              usable.filter(function (p) {
                return p.confidence !== 'high';
              }).length,
            ) +
            ' of them are uncertain — correct any of them with keyflip sessions assign <id> <account>.',
        ),
    );
    print(style.dim('  Next: keyflip threads suggest   (fragments are now visible)'));
  } else {
    print(
      style.warn('⚠') +
        ' nothing written — ' +
        style.bold(usable.length) +
        ' proposal(s) await: re-run with ' +
        style.bold('--apply') +
        ' (' +
        r.counts.high +
        ' high-confidence, ' +
        (r.counts.proposed - r.counts.high) +
        ' uncertain).',
    );
  }
}

// B3: compact a transcript — elide bulky tool output, keep the conversation. Dry-run by
// default (shows the size reduction); --apply rewrites it in place (git is the undo net).
async function cmdSessionsCompact(ctx, rest) {
  const id = positionals(rest, [])[0];
  if (!id) return fail('usage: keyflip sessions compact <id> [--apply]');
  let row;
  try {
    row = sessions.find(ctx, id);
  } catch (e) {
    return fail(e.message);
  }
  if (!row) return fail("no session matches '" + id + "'.");
  let content;
  try {
    content = fs.readFileSync(row.file, 'utf8');
  } catch (e) {
    return fail('cannot read the transcript.');
  }
  const r = sessions.compactTranscript(content, {});
  if (r.elided === 0) {
    print('Nothing to compact in ' + row.sessionId.slice(0, 8) + ' (no bulky tool output).');
    return;
  }
  const saved = r.before - r.after;
  print(
    'Compact ' +
      style.bold(row.sessionId.slice(0, 8)) +
      ': ' +
      fmtBytes(r.before) +
      ' → ' +
      fmtBytes(r.after) +
      '  (' +
      fmtBytes(saved) +
      ' saved, ' +
      r.elided +
      ' tool-output block(s) elided)' +
      (rest.indexOf('--apply') === -1 ? '  ' + style.dim('[dry run — add --apply to rewrite]') : ''),
  );
  if (rest.indexOf('--apply') === -1) {
    jsonOut({ compact: { before: r.before, after: r.after, elided: r.elided, applied: false } });
    return;
  }
  // The transcript lives in ~/.claude/projects (outside keyflip's git), so back the
  // original up next to it before rewriting — reversible without git.
  let bak = null;
  try {
    bak = row.file + '.precompact';
    fs.writeFileSync(bak, content);
  } catch (e) {
    bak = null;
  }
  try {
    fs.writeFileSync(row.file, r.compacted);
  } catch (e) {
    return fail('could not rewrite the transcript.');
  }
  print(style.ok('✅') + ' rewrote the transcript' + (bak ? ' (original backed up to ' + bak + ')' : '') + '.');
  jsonOut({ compact: { before: r.before, after: r.after, elided: r.elided, applied: true, backup: bak } });
}

// C2: install/remove the nightly `keyflip dream --apply` schedule (launchd on macOS, cron
// on Linux). Command-activated — the user runs it; nothing daemonizes on its own.
async function cmdDreamSchedule(ctx, rest) {
  const schedule = _schedule;
  const prov = _llm.resolve(ctx);
  const sub = rest[0];
  if (sub === 'status') {
    const st = schedule.status(ctx);
    if (JSON_MODE) {
      jsonOut({ dreamSchedule: Object.assign({}, st, { willUse: prov }) });
      return;
    }
    print(
      'Nightly dream: ' +
        (st.installed
          ? style.ok('scheduled') + ' (' + st.kind + (st.path ? ', ' + st.path : '') + ')'
          : style.warn('not scheduled')),
    );
    if (st.installed) {
      // The job resolves its provider when it RUNS, so this is the live truth, not the install-time
      // receipt. Show both when they differ — that is how a silent cost change becomes visible.
      print('  ' + style.dim('tonight it distills via ') + style.bold(prov.display) + style.dim(' — ' + prov.cost));
      if (st.recorded && st.recorded.provider && st.recorded.provider !== prov.provider)
        print(
          '  ' +
            style.warn('·') +
            ' installed expecting ' +
            st.recorded.provider +
            '; it now resolves to ' +
            prov.provider +
            '.',
        );
      scheduleHealthLines(st).forEach(function (l) {
        print('  ' + l);
      });
    }
    return;
  }
  if (sub === 'unschedule') {
    const r = schedule.uninstall(ctx);
    if (!r.ok && r.kind === 'unsupported') return fail('scheduling is macOS/Linux-only for now.');
    print(style.ok('✅') + ' nightly dream ' + (r.existed === false ? 'was not scheduled.' : 'unscheduled.'));
    jsonOut({ dreamSchedule: { installed: false } });
    return;
  }
  // schedule
  const ai = rest.indexOf('--at');
  const at = ai !== -1 ? rest[ai + 1] : '03:00';
  const oi = rest.indexOf('--older-than');
  const days = oi !== -1 ? parseDays(rest[oi + 1]) || 30 : 30;
  const archiveToo = rest.indexOf('--archive') !== -1;
  print(
    'This installs a ' +
      (ctx.platform === 'darwin' ? 'launchd agent' : 'crontab entry') +
      ' that runs ' +
      style.bold('keyflip dream --apply --older-than ' + days + 'd' + (archiveToo ? ' --archive' : '')) +
      ' daily at ' +
      at +
      '.',
  );
  print(
    style.dim(
      '  It distills old chats into keepsakes unattended, via ' +
        prov.display +
        ' — ' +
        prov.cost +
        '.' +
        (prov.provider === 'claude' ? ' Set `keyflip llm set --provider ollama` first to keep it off your plan.' : ''),
    ),
  );
  print(style.dim('  Remove with: keyflip dream unschedule.'));
  if (rest.indexOf('-y') === -1 && rest.indexOf('--force') === -1) {
    if (!process.stdin.isTTY) return fail('re-run with -y to confirm.');
    if (!(await confirm('Install the nightly schedule? [y/N] '))) {
      print('Cancelled.');
      return;
    }
  }
  const r = schedule.install(ctx, {
    at: at,
    days: days,
    archive: archiveToo,
    provider: prov.provider,
    model: prov.model,
  });
  if (!r.ok) return fail('could not schedule: ' + (r.reason || r.detail || 'unknown'));
  print(
    style.ok('✅') +
      ' scheduled nightly dream at ' +
      at +
      ' (' +
      r.kind +
      '). ' +
      style.dim('Status: keyflip dream status'),
  );
  jsonOut({
    dreamSchedule: { installed: true, at: at, kind: r.kind, provider: prov.provider, model: prov.model || null },
  });
}

// ---- #40 WHERE THE CHORES RUN ----------------------------------------------------------------------------------
// `dream`, `sessions distill` and `recall --answer` summarize old transcripts. That is bookkeeping,
// and by default it was billed to the Max plan the user pays to WORK — a nightly job quietly
// spending subscription quota nobody opted into. `keyflip llm` picks the provider (and says, in
// plain words, whose quota each choice burns) BEFORE the first call.
//
// SECURITY: an endpoint key is never stored. `llm.key_env` holds the NAME of an env var, and the
// value is read from the process environment only when a request is made. The state directory is a
// git repo; a key written there is a key pushed.
// `llm.key_file` (FAB-5439) holds the PATH of a 0600 key file, read at every request, never the key.
const LLM_KEYS = ['llm.provider', 'llm.model', 'llm.base_url', 'llm.key_env', 'llm.key_file'];
function cmdLlm(ctx, rest) {
  const llm = _llm;
  const sub = rest[0] && rest[0].slice(0, 2) !== '--' ? rest[0] : 'status';
  const flag = function (name) {
    const i = rest.indexOf(name);
    return i !== -1 ? rest[i + 1] : undefined;
  };
  if (sub === 'set') {
    const want = [];
    const p = flag('--provider');
    if (p !== undefined) want.push(['llm.provider', p]);
    const m = flag('--model');
    if (m !== undefined) want.push(['llm.model', m]);
    const b = flag('--base-url');
    if (b !== undefined) want.push(['llm.base_url', b]);
    const k = flag('--key-env');
    if (k !== undefined) want.push(['llm.key_env', k]);
    const kf = flag('--key-file');
    if (kf !== undefined) want.push(['llm.key_file', kf]);
    if (!want.length)
      return fail(
        'usage: keyflip llm set [--provider claude|ollama|openai] [--model NAME] [--base-url URL] [--key-env VAR_NAME] [--key-file PATH]',
      );
    const envName = /^[A-Za-z_][A-Za-z0-9_]*$/;
    for (let i = 0; i < want.length; i++) {
      if (want[i][0] === 'llm.key_env' && want[i][1] && !envName.test(want[i][1]))
        return fail(
          "'" +
            want[i][1] +
            "' is not an env var NAME. Pass the NAME of the variable that holds the key (e.g. EVREN_KEY), never the key itself — keyflip stores the name and reads the value from your environment at call time.",
        );
      try {
        _cfg.set(ctx, want[i][0], want[i][1]);
      } catch (e) {
        return fail(want[i][0] + ': ' + e.message);
      }
    }
    const prov = llm.resolve(ctx);
    print(style.ok('✅') + ' chores now run via ' + style.bold(prov.display) + ' — ' + style.dim(prov.cost) + '.');
    const kfc = prov.keyFile ? _keyfile.check(prov.keyFile) : null;
    if (prov.needsKey && kfc) {
      print(
        (kfc.ok ? style.ok('✓') : style.warn('·')) +
          ' ' +
          (kfc.ok
            ? 'key file ' + prov.keyFile + ' is usable (read at every request, never stored)'
            : 'key file not usable: ' + kfc.message),
      );
    } else if (prov.needsKey) {
      const set = !!process.env[prov.keyEnv];
      print(
        (set ? style.ok('✓') : style.warn('·')) +
          ' ' +
          (set
            ? 'the environment variable ' + prov.keyEnv + ' is present (its value was not read or stored)'
            : prov.keyEnv +
              ' is not set in this shell — export it before running a chore, or `keyflip llm set --key-env` another name'),
      );
    }
    if (!prov.baseUrl && prov.provider !== 'claude')
      print(style.warn('·') + ' no base_url — set one: `keyflip llm set --base-url https://gateway/v1`');
    jsonOut({
      llm: {
        set: want,
        provider: prov.provider,
        model: prov.model || null,
        base_url: prov.baseUrl || null,
        key_env: prov.keyEnv || null,
        key_file: prov.keyFile || null,
        key_file_usable: kfc ? kfc.ok : null,
        cost: prov.cost,
      },
    });
    return;
  }
  if (sub === 'off' || sub === 'reset') {
    LLM_KEYS.forEach(function (k) {
      try {
        _cfg.unset(ctx, k);
      } catch (e) {
        /* unknown key — nothing to reset */
      }
    });
    print(style.ok('✅') + ' back to the default: chores distill via claude -p (they spend the active account).');
    jsonOut({ llm: { reset: true } });
    return;
  }
  if (sub === 'test') {
    const gate = llm.availability(ctx);
    const prov = gate.provider;
    if (!gate.ok) return fail('provider "' + prov.display + '" is not usable (' + gate.reason + ') — ' + gate.fix);
    if (prov.provider === 'claude' && !llm.available(ctx))
      return fail(
        'claude -p is not on PATH — install Claude Code, or point chores somewhere else: keyflip llm set --provider ollama',
      );
    print('Testing ' + style.bold(prov.display) + ' ' + style.dim('(' + prov.cost + ')') + '…');
    // A local model has to be loaded into RAM before it answers, which on a big one is minutes, not
    // seconds — so the self-test waits as long as a real chore call would, and says so.
    const ti = rest.indexOf('--timeout');
    const timeoutMs = ti !== -1 ? parseInt(rest[ti + 1], 10) || 180000 : 180000;
    return llm
      .complete(ctx, 'Reply with exactly: OK', 'keyflip llm self-test', {
        skipCheck: prov.provider === 'claude' ? true : false,
        timeoutMs: timeoutMs,
      })
      .then(function (r) {
        if (!r.ok)
          return fail(
            'the provider did not answer: ' +
              (r.reason || 'unknown') +
              (r.detail ? ' (' + r.detail + ')' : '') +
              (r.fix ? ' — ' + r.fix : '') +
              (/timed out/.test(r.detail || '')
                ? ' — a large local model spends minutes loading; retry with a bigger --timeout or a smaller --model'
                : ''),
          );
        print(
          style.ok('✅') +
            ' answered: ' +
            style.dim(
              String(r.text)
                .replace(/[\r\n]+/g, ' ')
                .slice(0, 120),
            ),
        );
        jsonOut({ llmTest: { ok: true, provider: r.provider, model: r.model || null, bytes: String(r.text).length } });
      });
  }
  // status (default)
  const prov = llm.resolve(ctx);
  const gate = llm.availability(ctx);
  const usable = gate.ok && (prov.provider !== 'claude' || llm.available(ctx));
  print(style.bold('keyflip llm') + ' — what runs the background chores (dream / sessions distill / recall --answer)');
  print(
    '  provider: ' +
      style.bold(prov.display) +
      (usable
        ? ' ' + style.ok('(usable)')
        : ' ' + style.warn('(not usable: ' + (gate.ok ? 'claude -p not on PATH' : gate.reason) + ')')),
  );
  print('  cost:     ' + style.dim(prov.cost));
  const kfs = prov.keyFile ? _keyfile.check(prov.keyFile) : null;
  if (prov.needsKey && kfs) {
    print(
      '  key:      file ' +
        prov.keyFile +
        (kfs.ok ? ' (usable)' : ' (NOT usable: ' + kfs.reason + ')') +
        ' ' +
        style.dim('— read at every request; keyflip stores the PATH only'),
    );
  } else if (prov.needsKey) {
    const present = prov.keyEnv && process.env[prov.keyEnv] ? ' (present)' : ' (NOT SET in this shell)';
    print(
      '  key:      ' +
        (prov.keyEnv ? 'env var ' + prov.keyEnv + present : 'none named') +
        ' ' +
        style.dim('— keyflip stores the NAME only; its value never touches disk'),
    );
  }
  if (prov.provider === 'ollama')
    print('  ' + style.dim('ollama pull <model> first; `keyflip llm test` proves it answers'));
  print(
    '  ' +
      style.dim(
        'change: keyflip llm set --provider ollama | --provider openai --base-url https://gateway/v1 --key-env MY_KEY --model NAME',
      ),
  );
  print('  ' + style.dim('verify: keyflip llm test'));
  jsonOut({
    llm: {
      provider: prov.provider,
      model: prov.model || null,
      base_url: prov.baseUrl || null,
      key_env: prov.keyEnv || null,
      key_file: prov.keyFile || null,
      key_present: prov.needsKey ? (kfs ? kfs.ok : !!process.env[prov.keyEnv]) : null,
      needs_key: !!prov.needsKey,
      usable: usable,
      reason: gate.ok ? null : gate.reason,
      cost: prov.cost,
      display: prov.display,
    },
  });
}

// C1: "dreaming" — a background pass that consolidates OLD chats: distill each into a
// keepsake (B4) and optionally archive the bulk (B1). DRY-RUN by default (H2); --apply
// executes. Skips sessions already distilled. Uses `claude -p` (spends the active account).
async function cmdDream(ctx, rest) {
  // C2: schedule/unschedule the nightly unattended pass.
  if (rest[0] === 'schedule' || rest[0] === 'unschedule' || rest[0] === 'status') return cmdDreamSchedule(ctx, rest);
  const memory = _memory,
    llm = _llm,
    archive = _archive;
  // Which model would do the work, and whose quota it burns — decided BEFORE anything runs, because
  // a nightly chore on the subscription is exactly the cost nobody chose on purpose.
  const prov = llm.resolve(ctx);
  const oi = rest.indexOf('--older-than');
  const days = oi !== -1 ? parseDays(rest[oi + 1]) || 30 : 30;
  const li = rest.indexOf('--limit');
  const cap = li !== -1 ? parseInt(rest[li + 1], 10) || 20 : 20;
  const apply = rest.indexOf('--apply') !== -1;
  const doDistill = rest.indexOf('--no-distill') === -1;
  const doArchive = rest.indexOf('--archive') !== -1;
  const cutoff = Date.now() - days * 86400000;
  let targets = sessions.list(ctx, { limit: 100000 }).filter(function (r) {
    return r.mtimeMs < cutoff && !memory.has(ctx, r.sessionId);
  });
  if (!targets.length) {
    print('💤 Nothing to dream about — no un-distilled sessions older than ' + days + ' day(s).');
    jsonOut({ dream: { candidates: 0 } });
    return;
  }
  const batch = targets.slice(0, cap);
  print(
    style.bold('💤 dream') +
      ' — ' +
      targets.length +
      ' session(s) older than ' +
      days +
      'd' +
      (targets.length > cap ? ' (processing first ' + cap + ')' : '') +
      (apply ? '' : '   ' + style.dim('[dry run — add --apply to execute]')),
  );
  if (doDistill)
    print(
      '  ' +
        style.dim('distills via ') +
        style.bold(prov.display) +
        style.dim(' — ' + prov.cost + '. Change it with `keyflip llm`.'),
    );
  if (apply && doDistill) {
    const gate = llm.availability(ctx);
    if (!gate.ok) return fail('dream: ' + gate.reason + ' — ' + gate.fix);
    if (gate.provider.provider === 'claude' && !llm.available(ctx))
      return fail(
        'dream needs Claude Code on PATH to distill (`claude -p`), or a provider: `keyflip llm set --provider ollama`.',
      );
  }
  if (!apply) {
    batch.forEach(function (r) {
      print(
        '  • ' +
          r.sessionId.slice(0, 8) +
          '  ' +
          (r.cwd || '?') +
          '   → ' +
          (doDistill ? 'distill' : '') +
          (doArchive ? (doDistill ? ' + archive' : 'archive') : ''),
      );
    });
    print(
      '\n' +
        style.dim(
          'Re-run with --apply to write keepsakes' +
            (doArchive ? ' and archive the transcripts' : '') +
            '. (--archive to also stow the bulk.)',
        ),
    );
    jsonOut({
      dream: {
        candidates: targets.length,
        wouldProcess: batch.length,
        apply: false,
        provider: prov.provider,
        model: prov.model || null,
      },
    });
    return;
  }
  const INSTR = llm.DISTILL_INSTRUCTION;
  let distilled = 0,
    archived = 0,
    failed = 0;
  for (let i = 0; i < batch.length; i++) {
    const r = batch[i];
    if (doDistill) {
      let transcript;
      try {
        transcript = fs.readFileSync(r.file, 'utf8');
      } catch (e) {
        failed++;
        continue;
      }
      const res = await llm.complete(ctx, INSTR, transcript, { skipCheck: true });
      if (!res.ok) {
        failed++;
        print('  ' + style.warn('·') + ' skipped ' + r.sessionId.slice(0, 8) + ' (' + res.reason + ')');
        continue;
      }
      await withLock(ctx, function () {
        memory.save(ctx, r.sessionId, res.text, {
          session: r.sessionId,
          cwd: r.cwd || '',
          distilledAt: ctx.now(),
          distillProvider: res.provider,
          distillModel: res.model || '',
        });
      });
      distilled++;
      print('  ' + style.ok('✓') + ' distilled ' + r.sessionId.slice(0, 8));
    }
    if (doArchive) {
      await withLock(ctx, function () {
        const a = archive.archiveSession(ctx, r.project, r.sessionId, { verify: true });
        if (a.ok) archived++;
        else print('  ' + style.warn('·') + ' kept ' + r.sessionId.slice(0, 8) + ' in place: ' + archiveKeptWhy(a));
      });
    }
  }
  print(
    style.ok('✅') +
      ' dreamed: ' +
      distilled +
      ' keepsake(s)' +
      (doArchive ? ', ' + archived + ' archived' : '') +
      (failed ? ', ' + failed + ' skipped' : '') +
      '.  Browse: ' +
      style.bold('keyflip memory'),
  );
  jsonOut({
    dream: {
      distilled: distilled,
      archived: archived,
      failed: failed,
      apply: true,
      provider: prov.provider,
      model: prov.model || null,
    },
  });
}

// B4: distill a session into a durable "keepsake" (via `claude -p`) in keyflip's OWN
// memory store. --to-claude also writes it into ~/.claude project memory (opt-in, H1).
async function cmdSessionsDistill(ctx, rest) {
  const memory = _memory,
    llm = _llm;
  const id = positionals(rest, [])[0];
  if (!id) return fail('usage: keyflip sessions distill <id> [--to-claude] [--model <m>]');
  let row;
  try {
    row = sessions.find(ctx, id);
  } catch (e) {
    return fail(e.message);
  }
  if (!row) return fail("no session matches '" + id + "'.");
  const gate = llm.availability(ctx);
  if (!gate.ok) return fail('distill: ' + gate.reason + ' — ' + gate.fix);
  if (gate.provider.provider === 'claude' && !llm.available(ctx))
    return fail(
      'distill needs Claude Code on PATH — it summarizes via `claude -p`. (Or route chores off the subscription: `keyflip llm set --provider ollama`.)',
    );
  let transcript;
  try {
    transcript = fs.readFileSync(row.file, 'utf8');
  } catch (e) {
    return fail('cannot read the transcript.');
  }
  print(
    'Distilling ' +
      style.bold(row.sessionId.slice(0, 8)) +
      ' via ' +
      style.bold(gate.provider.display) +
      ' ' +
      style.dim('(' + gate.provider.cost + ')') +
      '…',
  );
  const modelI = rest.indexOf('--model');
  const model = modelI !== -1 ? rest[modelI + 1] : null;
  const INSTR = llm.DISTILL_INSTRUCTION;
  const res = await llm.complete(ctx, INSTR, transcript, { model: model, skipCheck: true });
  if (!res.ok)
    return fail(
      'distill failed: ' +
        (res.reason || 'unknown') +
        (res.detail ? ' (' + String(res.detail).trim() + ')' : '') +
        (res.fix ? ' — ' + res.fix : ''),
    );
  let savedPath;
  await withLock(ctx, function () {
    savedPath = memory.save(ctx, row.sessionId, res.text, {
      session: row.sessionId,
      cwd: row.cwd || '',
      distilledAt: ctx.now(),
      // Provenance: which model wrote this keepsake, on whose bill. Auditable later, and the
      // reason `keyflip memory audit` can tell a local distill from a subscription one.
      distillProvider: res.provider,
      distillModel: res.model || '',
    });
  });
  print(style.ok('✅') + ' saved keepsake → ' + savedPath);
  if (rest.indexOf('--to-claude') !== -1) {
    try {
      const dest = path.join(sessions.projectsDir(ctx), row.project, 'memory');
      fs.mkdirSync(dest, { recursive: true });
      fs.writeFileSync(path.join(dest, 'keyflip-' + row.sessionId + '.md'), res.text + '\n');
      print('  ↳ also written into ~/.claude project memory (--to-claude).');
    } catch (e) {
      print('  ' + style.warn('·') + ' could not write to ~/.claude memory: ' + e.message);
    }
  }
  jsonOut({
    distilled: { session: row.sessionId, memory: savedPath, provider: res.provider, model: res.model || null },
  });
}

// G3: a status line for Claude Code — shows the active account (+ provider, + cached quota)
// right in the prompt. `keyflip statusline` (no args) EMITS the line (Claude calls it, so it
// must be fast + never throw + read no network). install/uninstall wire it into settings.json.
// Absolute, like every unattended command: Claude Desktop starts Claude Code without the login
// shell's PATH, and under fnm a bare `keyflip` is a per-shell shim that is gone tomorrow.
function statuslineCommand() {
  const c = _selfbin.argvFor(_selfbin.resolveSelf({}), ['statusline']);
  return [c.exec]
    .concat(c.args)
    .map(function (a) {
      return /^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : "'" + a.replace(/'/g, "'\\''") + "'";
    })
    .join(' ');
}
function statuslineInstall(ctx, on) {
  const settingsmod = _settingsmod;
  const { writeJsonStable } = _fsutil;
  const file = ctx.claudeSettingsPath;
  let cur;
  try {
    cur = settingsmod.read(file);
  } catch (e) {
    return fail('~/.claude/settings.json is corrupt — fix it first.');
  }
  if (on) {
    const cmd = statuslineCommand();
    cur.statusLine = { type: 'command', command: cmd, padding: 0 };
    try {
      writeJsonStable(file, cur, 0o600);
    } catch (e) {
      return fail('could not write settings.json: ' + e.message);
    }
    print(
      style.ok('✅') +
        ' installed the keyflip status line (' +
        style.dim(cmd) +
        '). It shows the active account + quota; restart Claude Code to see it.',
    );
    jsonOut({ statusline: 'installed' });
  } else {
    if (cur.statusLine && /statusline/.test(String((cur.statusLine && cur.statusLine.command) || ''))) {
      delete cur.statusLine;
      try {
        writeJsonStable(file, cur, 0o600);
      } catch (e) {
        /* ignore */
      }
      print(style.ok('✅') + ' removed the keyflip status line.');
    } else {
      print('The keyflip status line is not installed.');
    }
    jsonOut({ statusline: 'uninstalled' });
  }
}
function parseJsonStringAt(text, start) {
  if (text[start] !== '"') return null;
  for (let i = start + 1; i < text.length; i++) {
    if (text[i] === '\\') {
      i++;
      continue;
    }
    if (text[i] === '"') {
      try {
        return { value: JSON.parse(text.slice(start, i + 1)), end: i + 1 };
      } catch {
        return null;
      }
    }
  }
  return null;
}

function skipJsonValueAt(text, start) {
  const first = text[start];
  if (first === '"') {
    const parsed = parseJsonStringAt(text, start);
    return parsed ? parsed.end : -1;
  }
  if (first === '{' || first === '[') {
    let depth = 0;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (ch === '"') {
        const parsed = parseJsonStringAt(text, i);
        if (!parsed) return -1;
        i = parsed.end - 1;
        continue;
      }
      if (ch === '{' || ch === '[') depth++;
      else if (ch === '}' || ch === ']') {
        depth--;
        if (depth === 0) return i + 1;
      }
    }
    return -1;
  }
  let i = start;
  while (i < text.length && text[i] !== ',' && text[i] !== '}' && text[i] !== ']') i++;
  return i > start ? i : -1;
}

// A trimmed hook input is not valid JSON, so take the two fields the notice needs from its top level. The scan
// stops at the first `tool_input` or `tool_response` key: a session id inside tool data is never used.
function extractHookFieldsFromPrefix(text) {
  let i = 0;
  const n = text.length;
  while (i < n && /\s/.test(text[i])) i++;
  if (text[i] !== '{') return null;
  i++;
  const found = {};
  while (i < n) {
    while (i < n && /\s/.test(text[i])) i++;
    if (i >= n) break;
    if (text[i] === ',') {
      i++;
      continue;
    }
    if (text[i] === '}') break;
    if (text[i] !== '"') break;
    const key = parseJsonStringAt(text, i);
    if (!key) break;
    i = key.end;
    while (i < n && /\s/.test(text[i])) i++;
    if (text[i] !== ':') break;
    i++;
    while (i < n && /\s/.test(text[i])) i++;
    if (key.value === 'tool_input' || key.value === 'tool_response') break;
    if (text[i] === '"') {
      const val = parseJsonStringAt(text, i);
      if (!val) break;
      if (key.value === 'session_id' || key.value === 'hook_event_name') found[key.value] = val.value;
      i = val.end;
    } else {
      const end = skipJsonValueAt(text, i);
      if (end < 0) break;
      i = end;
    }
  }
  return found.session_id || found.hook_event_name ? found : null;
}

function readHookStdinPayload() {
  if (process.stdin.isTTY) return Promise.resolve(null);
  return new Promise(function (resolve) {
    const limit = 65536;
    let raw = '';
    let truncated = false;
    let done = false;
    function finish() {
      if (done) return;
      done = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', onEnd);
      process.stdin.removeListener('error', onEnd);
      try {
        process.stdin.pause();
      } catch {
        /* ignore */
      }
      if (!raw.trim()) return resolve(null);
      if (!truncated) {
        try {
          const parsed = JSON.parse(raw);
          resolve(parsed && typeof parsed === 'object' ? parsed : null);
        } catch {
          resolve(null);
        }
        return;
      }
      resolve(extractHookFieldsFromPrefix(raw));
    }
    function onData(chunk) {
      if (truncated) return;
      const text = String(chunk);
      if (raw.length + text.length > limit) {
        raw += text.slice(0, limit - raw.length);
        truncated = true;
      } else {
        raw += text;
      }
      // After the cap the rest of the input is still drained: cutting stdin early made a large tool output's
      // writer meet a broken pipe. Only the first 65,536 characters stay in memory.
    }
    function onEnd() {
      finish();
    }
    // Claude Code closes stdin right after writing, so waiting for `end` normally costs nothing. On a loaded
    // machine the session id can arrive well after 50 ms; a short cap used to store the notice under `default`,
    // warning one session twice and silencing the next. The 2 s cap only holds a switch that is already open.
    const timer = setTimeout(finish, 2000);
    if (timer && typeof timer.unref === 'function') timer.unref();
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', onData);
    process.stdin.on('end', onEnd);
    process.stdin.on('error', onEnd);
    process.stdin.resume();
  });
}

async function cmdHookDesktopNotice(ctx, args) {
  if (!_kfjournal.listOpen(ctx).length) return;
  let sessionId = null;
  let eventName = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--session-id' && args[i + 1]) sessionId = args[++i];
    else if (args[i] === '--event' && args[i + 1]) eventName = args[++i];
  }
  const stdinPayload = sessionId ? null : await readHookStdinPayload();
  const res = _desktopnotice.emitNotice(ctx, {
    sessionId: sessionId,
    eventName: eventName,
    stdinPayload: stdinPayload,
  });
  if (res.emitted && res.output) {
    process.stdout.write(JSON.stringify(res.output) + '\n');
  }
}

async function cmdHook(ctx, rest) {
  const sub = rest[0];
  if (sub === 'desktop-notice') {
    return cmdHookDesktopNotice(ctx, rest.slice(1));
  }
  if (sub === 'install') {
    if (rest.indexOf('--desktop-notice') === -1) {
      return fail('usage: keyflip hook install --desktop-notice');
    }
    try {
      const res = _desktopnotice.installHook(ctx);
      if (JSON_MODE) {
        jsonOut(res);
        return;
      }
      print(style.ok('✅') + ' installed keyflip desktop-notice hook in ~/.claude/settings.json.');
      if (res.backup) print('  backup: ' + res.backup);
      return;
    } catch (e) {
      return fail(e && e.message ? e.message : String(e));
    }
  }
  if (sub === 'uninstall' || sub === 'remove') {
    if (rest.indexOf('--desktop-notice') === -1) {
      return fail('usage: keyflip hook ' + sub + ' --desktop-notice');
    }
    try {
      const res = _desktopnotice.uninstallHook(ctx);
      if (JSON_MODE) {
        jsonOut(res);
        return;
      }
      if (res.removed > 0) {
        print(style.ok('✅') + ' removed keyflip desktop-notice hook from ~/.claude/settings.json.');
      } else {
        print('The keyflip desktop-notice hook is not installed.');
      }
      return;
    } catch (e) {
      return fail(e && e.message ? e.message : String(e));
    }
  }
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    print('Usage:');
    print('  keyflip hook desktop-notice              Emit once-per-session restart warning when a flow is open');
    print('  keyflip hook install --desktop-notice    Wire desktop-notice into ~/.claude/settings.json');
    print('  keyflip hook uninstall --desktop-notice  Remove only desktop-notice from ~/.claude/settings.json');
    return;
  }
  return fail('usage: keyflip hook <desktop-notice | install --desktop-notice | uninstall --desktop-notice>');
}

// `keyflip desktop resume-pending [--json] [--ack <id>...]` — the record a Desktop scheduled task
// reads after a restart for an exhausted account. It never sends a message itself and never wakes a
// session; it only reports the ids and marks the ones the task delivered as acked.
// Parse the only options resume-pending has. -> { acks } | { error }; no side effect, so the
// dispatcher can reject a usage error before it takes the lock (a failed command must not commit).
function parseDesktopResumeArgs(rest) {
  const acks = [];
  for (let i = 1; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--ack') {
      let got = 0;
      while (i + 1 < rest.length && rest[i + 1][0] !== '-') {
        acks.push(rest[++i]);
        got++;
      }
      if (!got) return { error: '--ack needs a session id' };
    } else if (a.indexOf('--ack=') === 0) {
      const id = a.slice('--ack='.length);
      if (!id) return { error: '--ack needs a session id' };
      acks.push(id);
    } else {
      return { error: 'unknown option or argument: ' + a };
    }
  }
  return { acks: acks };
}

function cmdDesktopResumePending(ctx, rest, parsed) {
  if (!parsed) parsed = parseDesktopResumeArgs(rest);
  if (parsed.error) return fail('usage: keyflip desktop resume-pending [--json] [--ack <id>...] — ' + parsed.error);
  const r = _desktoprestart.resumePending(ctx, { ack: parsed.acks });
  if (r && r.damaged) return fail('the desktop resume record is damaged; remove desktop-resume.json to start clean');
  if (r && r.error) return fail(r.error);
  if (JSON_MODE) {
    jsonOut(r);
    return;
  }
  if (r.switching) {
    print('A Desktop switch is still in progress; nothing to resume yet.');
    return;
  }
  if (!r.sessions || !r.sessions.length) {
    print('No Desktop sessions are waiting to be resumed.');
    return;
  }
  print(
    'Desktop sessions interrupted by the switch to ' +
      (r.to || 'another account') +
      ' (from ' +
      (r.from || 'unknown') +
      '):',
  );
  r.sessions.forEach(function (id) {
    print('  ' + id);
  });
  if (r.skipped) print('  (' + r.skipped + ' working session(s) had no host session id and could not be listed)');
}

async function cmdAgent(ctx, rest) {
  const sub = rest[0];
  // keyflip's own supervision loop (run, install, uninstall, supervisor); the rest is the desktop flow.
  if (_pacecli.isSupervisorCommand(sub))
    return _pacecli.agentCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
  if (sub === 'status') {
    const st = _kfrehearse.status(ctx);
    const pend = _desktoprestart.readPending(ctx);
    const pending = pend
      ? pend.actions.map(function (a) {
          return { kind: a.kind, target: a.target, source: a.source || null, reason: a.reason || null };
        })
      : [];
    if (JSON_MODE) {
      jsonOut(Object.assign({}, st, { pending: pending }));
      return;
    }
    if (!st.open) print('Desktop agent: idle (no open flow).');
    else
      print(
        'Desktop agent: open flow ' +
          st.id +
          ' · step ' +
          st.step +
          (st.stepStatus ? ' (' + st.stepStatus + ')' : '') +
          ' · target ' +
          (st.target || '?') +
          ' · age ' +
          st.ageSeconds +
          's',
      );
    if (st.waitReason) print('  waiting: ' + st.waitReason);
    (st.asides || []).forEach((dir) => printAside(dir));
    if (st.lastError)
      print(
        '  last error: ' +
          (st.lastError.step ? st.lastError.step + ' — ' : '') +
          (st.lastError.reason || st.lastError.result) +
          (st.lastError.target ? ' (target ' + st.lastError.target + ')' : ''),
      );
    pending.forEach(function (a) {
      print('  pending: ' + a.kind + ' ' + a.target + (a.source ? ' (' + a.source + ')' : ''));
    });
    return;
  }
  if (sub === 'rehearse') {
    const dryRun = rest.indexOf('--dry-run') !== -1;
    let target = null;
    for (let i = 1; i < rest.length; i++) {
      if (rest[i] === '--to' && rest[i + 1]) {
        target = rest[++i];
      } else if (rest[i].indexOf('--to=') === 0) {
        target = rest[i].slice('--to='.length);
      } else if (rest[i][0] !== '-' && !target) {
        target = rest[i];
      }
    }
    if (!dryRun && !target) {
      return fail('usage: keyflip agent rehearse --to <account> [--dry-run]');
    }
    const res = await _kfrehearse.rehearse(ctx, {
      target: target,
      dryRun: dryRun,
      onLockWait: sayLockWait,
      onAside: printAside,
      underLock: function (flow) {
        return withLock(ctx, flow, 'claude-desktop');
      },
    });
    if (JSON_MODE) {
      jsonOut(res);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    if (res.dryRun) {
      print(res.text);
      return;
    }
    if (!res.ok) {
      return fail(res.reason || 'rehearsal failed (' + (res.flowResult || 'unknown') + ')');
    }
    print(
      style.ok('✅') + ' rehearsal completed for ' + res.target + ' (' + Math.round(res.totalDurationMs / 1000) + 's)',
    );
    if (res.reportPath) print('  report: ' + res.reportPath);
    return;
  }
  if (sub === 'abort') {
    const cut = rest.indexOf('--yes') !== -1 || rest.indexOf('-y') !== -1;
    const res = await _kfrehearse.abort(ctx, { onLockWait: sayLockWait, onAside: printAside, cut: cut });
    if (JSON_MODE) {
      jsonOut(res);
      if (!res.ok) process.exitCode = 1;
      return;
    }
    (res.takenBack || []).forEach((target) =>
      print('Your no to cutting the working agents for the switch to ' + target + ' is taken back.'),
    );
    if (!res.open) {
      print('No open desktop agent flow.');
      return;
    }
    if (!res.ok) {
      return fail(
        (res.reason || 'could not abort open desktop agent flow') +
          (res.inTurn
            ? '; the switch was not aborted. Try again when it is done, or close Claude anyway: keyflip agent abort --yes'
            : ''),
      );
    }
    print(
      style.ok('✅') + ' aborted desktop agent flow' + (res.restored ? ' (restored ' + res.restored + ')' : '') + '.',
    );
    // Made by another keyflip that began the flow; this run's own was printed when it was made.
    res.asides.filter((dir) => !_desktoprestart.asidesOfRun.includes(dir)).forEach((dir) => printAside(dir));
    if (res.notPutBack) print('  ↳ nothing was put back: the account the app was on before is not known.');
    if (res.kept) print('  ↳ the desktop app stays on ' + res.kept + ': you chose it after that switch began.');
    if (res.stillPending) print('  ↳ the requested switch to ' + res.stillPending + ' stays pending.');
    return;
  }
  if (sub === 'wait') {
    const r = _forceafter.keepAgents(ctx);
    if (JSON_MODE) return jsonOut({ ok: r.kept.length > 0, target: r.kept[0] || null, kept: r.kept, late: r.late });
    r.kept.forEach((target) => print('The switch to ' + target + ' waits until the agents are done.'));
    r.late.forEach((target) => print('Too late: the switch to ' + target + ' has already begun to cut the agents.'));
    if (!r.kept.length && !r.late.length) print('No switch is asking about a working agent right now.');
    return;
  }
  if (sub === 'ab') {
    let logPath = null;
    let armsRaw = 'A,B,C,D';
    let endpoint = null;
    let apiKey = null;
    let mismatchesPath = null;
    let k4Path = null;
    let timeoutMs = _cfg.get(ctx, 'agent.decisionTimeoutMs') || 2000;
    let explicitJson = false;

    for (let i = 1; i < rest.length; i++) {
      const a = rest[i];
      if (a === '--json') {
        explicitJson = true;
      } else if (a === '--log' && rest[i + 1]) {
        logPath = rest[++i];
      } else if (a.indexOf('--log=') === 0) {
        logPath = a.slice('--log='.length);
      } else if (a === '--arms' && rest[i + 1]) {
        armsRaw = rest[++i];
      } else if (a.indexOf('--arms=') === 0) {
        armsRaw = a.slice('--arms='.length);
      } else if (a === '--endpoint' && rest[i + 1]) {
        endpoint = rest[++i];
      } else if (a.indexOf('--endpoint=') === 0) {
        endpoint = a.slice('--endpoint='.length);
      } else if (a === '--mismatches' && rest[i + 1]) {
        mismatchesPath = rest[++i];
      } else if (a.indexOf('--mismatches=') === 0) {
        mismatchesPath = a.slice('--mismatches='.length);
      } else if (a === '--k4' && rest[i + 1]) {
        k4Path = rest[++i];
      } else if (a.indexOf('--k4=') === 0) {
        k4Path = a.slice('--k4='.length);
      } else if (a === '--timeout' && rest[i + 1]) {
        const t = parseInt(rest[++i], 10);
        if (Number.isFinite(t) && t > 0) timeoutMs = t;
      } else if (a.indexOf('--timeout=') === 0) {
        const t = parseInt(a.slice('--timeout='.length), 10);
        if (Number.isFinite(t) && t > 0) timeoutMs = t;
      }
    }

    const arms = armsRaw
      .split(',')
      .map(function (s) {
        return s.trim().toUpperCase();
      })
      .filter(Boolean);
    if (!arms.length) {
      return fail(
        'usage: keyflip agent ab [--log <file>] --arms A,B,C,D [--endpoint <url>] [--mismatches <file>] [--json]',
      );
    }
    for (let i = 0; i < arms.length; i++) {
      if (!_kfreplay.ARMS[arms[i]]) {
        return fail('unknown arm: ' + arms[i] + ' (expected A, B, C, or D)');
      }
    }

    if (!logPath) {
      logPath = ctx.platform === 'darwin' ? _svc.logPath(ctx.home) : _svc.cronLogPath(ctx.home);
    }
    if (!fs.existsSync(logPath)) {
      return fail('autoswitch log not found: ' + logPath);
    }
    if (k4Path && !fs.existsSync(k4Path)) {
      return fail('K4 fixture file not found: ' + k4Path);
    }

    if (!endpoint) {
      // the address and key the agent's own decisions use; an --endpoint gets no key of ours
      const at = await (await import('./agentmodel.js')).decisionEndpoint(ctx);
      if (!at.ok) return fail('agent.decisionProvider: ' + at.reason);
      endpoint = at.endpoint;
      apiKey = at.key;
    }

    const report = await _kfreplay.runAb(ctx, {
      logPath: logPath,
      arms: arms,
      endpoint: endpoint,
      apiKey: apiKey || undefined,
      timeoutMs: timeoutMs,
      mismatchesPath: mismatchesPath,
      k4Path: k4Path,
      fetch: ctx.fetch,
    });

    if (JSON_MODE || explicitJson) {
      jsonOut(report);
      return;
    }
    print(_kfreplay.formatAbReport(report));
    return;
  }
  if (sub === 'help' || sub === '--help' || sub === '-h') {
    print('Usage:');
    print('  keyflip agent status [--json]                  Show open Desktop agent flow state');
    print('  keyflip agent rehearse --to <acct> [--dry-run] Run (or plan) end-to-end Desktop switch rehearsal');
    print('  keyflip agent abort [--yes]                    Roll back (if swapped) and close open Desktop agent flow');
    print('                                                 (--yes: also while a Claude session is in a turn)');
    print(
      '  keyflip agent wait                             Do not cut the working agents a switch asks about: wait for them',
    );
    print(
      '  keyflip agent run [--once]                     The supervision loop: health, renewals, quota, pace, desktop advice',
    );
    print('  keyflip agent install | uninstall              The launchd agent dev.keyflip.agent for that loop');
    print('  keyflip agent supervisor [--json]              Is the loop running, and its last tick');
    print(
      '  keyflip agent switch [<account>] [--surface cli|app|all]  Change the account (default: the one with room)',
    );
    print(
      '  keyflip agent ask "<request>"                  The same in your own words, through the model of the agent',
    );
    print(
      '  keyflip agent ab [--log <file>] [--arms A,B,C,D] [--endpoint <url>] [--mismatches <file>] [--k4 <file>] [--json]',
    );
    return;
  }
  return fail(
    'usage: keyflip agent <status [--json] | rehearse [--to <account>] [--dry-run] | abort | wait | ab | run [--once] | install | uninstall | supervisor | switch [<account>] | ask "<request>">',
  );
}

function cmdStatusline(ctx, rest) {
  if (rest[0] === 'install') return statuslineInstall(ctx, true);
  if (rest[0] === 'uninstall' || rest[0] === 'remove') return statuslineInstall(ctx, false);
  // EMIT the line (called by Claude Code). Fast, offline, never throws. The account is the one the
  // LIVE TOKEN belongs to (P2: the fingerprint cache, then an exact match in the store), like
  // `keyflip status` — the ~/.claude.json label is only the fallback, and it is marked as such. On
  // 12 Nov the label said yahoo while gmail's token was live, and the line showed yahoo and its quota.
  let line = '⚡ keyflip';
  try {
    let id = null;
    try {
      id = _identity.liveSync(ctx);
    } catch (e) {
      id = null;
    }
    const byToken = !!(id && id.source && id.source !== 'label');
    let name = byToken ? id.name || id.likely || null : null;
    let email = byToken ? id.email || (name ? profiles.email(ctx.configDir, name) : null) : null;
    if (!email) {
      email = (id && id.labelEmail) || core.currentEmail(ctx) || null;
      name = (id && (id.labelName || id.likely)) || null;
    }
    let prov = null;
    try {
      const a = provider.readActive(ctx);
      prov = a && a.name;
    } catch (e) {
      prov = null;
    }
    let quota = '';
    try {
      const cache = JSON.parse(fs.readFileSync(path.join(ctx.configDir, '.usage-cache.json'), 'utf8'));
      if (!name && email)
        profiles.list(ctx.configDir).forEach(function (n) {
          if (!name && profiles.email(ctx.configDir, n) === email) name = n;
        });
      const u = name && cache && cache[name] && cache[name].usage;
      if (u) {
        const hs = [];
        if (u.fiveHour && typeof u.fiveHour.pct === 'number') hs.push(100 - u.fiveHour.pct);
        if (u.sevenDay && typeof u.sevenDay.pct === 'number') hs.push(100 - u.sevenDay.pct);
        if (hs.length) quota = ' · ' + Math.max(0, Math.round(Math.min.apply(null, hs))) + '% left';
      }
    } catch (e) {
      /* no cache — omit quota */
    }
    // Unresolved (no live token match): the label's account, marked. Resolved but the label names
    // another account: flagged, the fix is `keyflip status --fix`.
    const mark = !email ? '' : !byToken && id && id.hasLive ? ' (label?)' : id && id.mismatch ? ' ⚠ label≠token' : '';
    line = '⚡ ' + (email || 'not logged in') + mark + (prov ? ' → ' + prov : '') + quota;
  } catch (e) {
    /* keep the fallback */
  }
  process.stdout.write(line);
}

// J3: `keyflip settings [show | get <key> | set <key> <value> | unset <key>]` — view/edit
// ~/.claude/settings.json (the file Claude Code hot-reloads). Dot-paths for nested keys.
function cmdSettings(ctx, rest) {
  const settings = _settingsmod;
  const { writeJsonStable } = _fsutil;
  const file = ctx.claudeSettingsPath;
  let cur;
  try {
    cur = settings.read(file);
  } catch (e) {
    return fail('~/.claude/settings.json is corrupt — fix it first (' + e.message + ').');
  }
  const sub = rest[0];
  if (sub === 'get') {
    if (!rest[1]) return fail('usage: keyflip settings get <key>');
    const v = settings.getPath(cur, rest[1]);
    if (JSON_MODE) {
      jsonOut({ key: rest[1], value: v === undefined ? null : v });
      return;
    }
    print(v === undefined ? '(not set)' : typeof v === 'object' ? JSON.stringify(v, null, 2) : String(v));
    return;
  }
  if (sub === 'set' || sub === 'unset') {
    if (!rest[1]) return fail('usage: keyflip settings ' + sub + ' <key>' + (sub === 'set' ? ' <value>' : ''));
    if (sub === 'set') {
      const raw = rest.slice(2).join(' ');
      if (raw === '') return fail('usage: keyflip settings set <key> <value>');
      let val;
      try {
        val = JSON.parse(raw);
      } catch (e) {
        val = raw;
      } // JSON literal if valid, else a string
      settings.setPath(cur, rest[1], val);
    } else {
      settings.setPath(cur, rest[1], undefined);
    }
    try {
      writeJsonStable(file, cur, 0o600);
    } catch (e) {
      return fail('could not write settings.json: ' + e.message);
    }
    print(
      style.ok('✅') +
        ' ' +
        (sub === 'set' ? 'set' : 'unset') +
        ' ' +
        style.bold(rest[1]) +
        ' in ~/.claude/settings.json (Claude hot-reloads it; no restart).',
    );
    jsonOut({ settings: sub, key: rest[1] });
    return;
  }
  if (JSON_MODE) {
    jsonOut({ settings: cur });
    return;
  }
  print('~/.claude/settings.json:');
  print(JSON.stringify(cur, null, 2));
  print(
    '\nChange one: ' +
      style.bold('keyflip settings set <key> <value>') +
      '   (e.g. ' +
      style.bold('keyflip settings set model opus') +
      ', dot-paths for nesting). Carried across machines by `keyflip migrate`.',
  );
}

// I1: `keyflip recall "<query>"` — local BM25 semantic-ish recall over the distilled
// keepsakes (zero-dep, offline, private). Answers "where did I discuss X" across all chats.
async function cmdRecall(ctx, rest) {
  const recall = _recall;
  const li = rest.indexOf('--limit');
  const limit = li !== -1 ? parseInt(rest[li + 1], 10) || 10 : 10;
  const query = positionals(rest, []).join(' ');
  if (!query)
    return fail(
      'usage: keyflip recall "<query>" [--semantic] [--answer]   (searches your distilled keepsakes; make some with: keyflip dream --apply)',
    );

  // I2: --semantic uses an embedding endpoint (Ollama/hosted) for true vector search; falls
  // back to lexical (BM25) if no endpoint is reachable.
  if (rest.indexOf('--semantic') !== -1) {
    const sem = await recall.semanticSearch(ctx, query, { limit: limit });
    if (sem.ok) {
      if (!sem.hits.length) return print('No keepsakes matched "' + query + '" semantically.');
      print('Semantic recall for "' + style.bold(query) + '" — ' + sem.hits.length + ' keepsake(s):');
      sem.hits.forEach(function (h, i) {
        print(
          '  [' +
            (i + 1) +
            '] ' +
            h.session.slice(0, 8) +
            (h.cwd ? '  ' + style.dim(h.cwd) : '') +
            '   ' +
            style.dim('(' + Math.round(h.score * 100) / 100 + ')'),
        );
        print('      ' + style.dim('↳ ' + h.snippet));
      });
      if (JSON_MODE)
        jsonOut({
          recall: sem.hits.map(function (h) {
            return {
              key: h.key,
              session: h.session,
              cwd: h.cwd,
              score: Math.round(h.score * 1000) / 1000,
              snippet: h.snippet,
            };
          }),
        });
      return;
    }
    if (sem.reason === 'no-keepsakes')
      return print('No keepsakes yet — distill some chats first: keyflip dream --apply.');
    print(
      style.warn('·') + ' semantic search unavailable (' + sem.reason + ') — falling back to local lexical search.',
    );
  }

  // I3: --answer synthesizes a cited answer over the retrieved keepsakes, through the configured
  // provider (`keyflip llm`) — `claude -p` by default, which spends the subscription.
  if (rest.indexOf('--answer') !== -1) {
    const llm = _llm;
    const gate = llm.availability(ctx);
    const usable = gate.ok && (gate.provider.provider !== 'claude' || llm.available(ctx));
    if (!usable) {
      print(
        style.warn('·') +
          (gate.ok
            ? ' --answer needs Claude Code on PATH (`claude -p`) or a provider you set with `keyflip llm`; showing the ranked keepsakes instead.'
            : ' --answer provider is not usable (' +
              gate.reason +
              '): ' +
              gate.fix +
              ' — showing the ranked keepsakes instead.'),
      );
    } else {
      print(
        'Researching "' +
          style.bold(query) +
          '" across your keepsakes via ' +
          style.bold(gate.provider.display) +
          ' ' +
          style.dim('(' + gate.provider.cost + ')') +
          '…',
      );
      const a = await recall.answer(ctx, query, { limit: limit, skipCheck: true });
      if (!a.ok)
        return fail(
          a.reason === 'no-matches'
            ? 'no keepsakes matched "' + query + '".'
            : 'recall --answer failed: ' + (a.reason || 'unknown') + (a.fix ? ' — ' + a.fix : ''),
        );
      print('\n' + a.text + '\n');
      print(
        style.dim(
          'Sources: ' +
            a.hits
              .map(function (h) {
                return h.session.slice(0, 8);
              })
              .join(', '),
        ),
      );
      jsonOut({
        answer: a.text,
        provider: a.provider,
        model: a.model || null,
        sources: a.hits.map(function (h) {
          return h.session;
        }),
      });
      return;
    }
  }

  const hits = recall.search(ctx, query, { limit: limit });
  if (JSON_MODE) {
    jsonOut({
      recall: hits.map(function (h) {
        return {
          key: h.key,
          session: h.session,
          cwd: h.cwd,
          score: Math.round(h.score * 1000) / 1000,
          snippet: h.snippet,
        };
      }),
    });
    return;
  }
  if (!hits.length) {
    const n = recall.corpus(ctx).length;
    return print(
      n
        ? 'No keepsakes matched "' + query + '".'
        : 'No keepsakes yet to recall from — distill some chats first: keyflip dream --apply (or keyflip sessions distill <id>).',
    );
  }
  print('Recall for "' + style.bold(query) + '" — ' + hits.length + ' keepsake(s):');
  hits.forEach(function (h, i) {
    print(
      '  [' +
        (i + 1) +
        '] ' +
        h.session.slice(0, 8) +
        (h.cwd ? '  ' + style.dim(h.cwd) : '') +
        '   ' +
        style.dim('(' + Math.round(h.score * 100) / 100 + ')'),
    );
    print('      ' + style.dim('↳ ' + h.snippet));
  });
  print(
    '\nRead a keepsake: ' +
      style.bold('keyflip memory show <key>') +
      '   ·   resume its chat: ' +
      style.bold('keyflip resume <session> --run'),
  );
}

// ---- cross-app conversations: browse, search, RAG context, export, handoff --------------------
// One canonical layer (src/conversations.js), one local index (src/convindex.js), one exporter
// (src/convexport.js). Every subcommand is tool-agnostic: it reads Claude Code, Codex/ChatGPT,
// Kiro, Gemini, Command Code and the foreign adapters through the same shape, and no live store is modified.
const CONV_USAGE = [
  'usage: keyflip conv [list] [--app claude,codex,kiro,…] [--since 7d] [--cwd <dir>] [--search T] [--account <name>] [--no-subagents] [--limit N] [--json]',
  '       keyflip conv search "<query>" [--hybrid|--semantic|--lexical] [--exact] [--rerank] [--per-conv N] [--limit N] [--since 7d] [--account <name>] [--no-subagents] [--has-image] [--mine] [--raw] [--images]',
  '                                     a query that starts with a dash, or holds the name of an option, goes after a bare --: conv search -- --raw layer',
  '                                     --mine keeps only what you typed: no answers, tool output, reminders or agent messages',
  '                                     --images finds pictures by a phrase via their Qwen3-VL vectors (needs `conv index --embed-images`)',
  '       keyflip conv context "<query>" [--hybrid] [--budget 12000] [--expand 1] [--no-subagents] [--raw]   RAG block for an LLM prompt',
  '       keyflip conv show <id|prefix|title> [--format md|html|json] [--out <file|dir>] [--no-redact]',
  '       keyflip conv index [--embed|--no-embed|--embed-only] [--embed-url URL] [--embed-url-fallback] [--shard k/n] [--wait-lock MIN] [--hold-file PATH] [--embed-pause-ms N] [--embed-batch N] [--max-embed N] [--max-rss-mb N] [--max-run-min N] [--background] [--force] [--force-images] [--rebuild-profanity] [--writes] [--no-raw] [--watch] [--interval N]  build/refresh the local retrieval index',
  '                                     --watch re-indexes every N minutes (default 30) so search stays current',
  '       keyflip conv index --spaces [--json]   list vector spaces on disk (main and raw layers) with size and coverage',
  '       keyflip conv index --schedule [--interval N]   keep it current unattended (launchd/cron); --unschedule removes it',
  '       keyflip conv index --embed-images [--only-hashes FILE] [--duty PCT] [--hold-file PATH] [--max-images N] [--max-run-min N] [--retry-refused]   one Qwen3-VL vector per stored image (or listed hashes only; loopback endpoint only; default duty 25%)',
  '       keyflip conv index --embed-raw [--alongside-main] [--embed-url URL] [--embed-url-fallback] [--shard k/n] [--hold-file PATH] [--duty PCT] [--embed-batch N] [--embed-pause-ms N] [--max-chunks N] [--max-run-min N]  float16 vectors for the raw layer at low priority (default duty 25%; waits for the main layer first)',
  '       keyflip conv index --export-embed-input --layer raw --out DIR [--shard k/n] [--limit N] [--no-gitleaks]  write the masked, clean, not yet embedded raw chunks as files for an external embedding run (nothing is uploaded)',
  '       keyflip conv index --import-vectors DIR --layer raw [--parity-sample N] [--min-cos X] [--dry-run]  check external vectors (same model, float16/32) against a local re-embed sample, then write them to the raw space',
  '       keyflip conv index --rescrub [--dry-run] [--max-run-min N]   re-mask secrets in existing main and raw chunks and drop changed vectors',
  '       keyflip conv index --audit-embed-input [--layer main|raw] [--remote] [--sample N] [--gitleaks-findings] [--json]   count secrets/PII masked and residual/gitleaks hits in embedding input (never prints text)',
  '                                     limits: person/company names are only masked when listed in conv.piiCustom; free-text secrets with no recognisable shape can still pass',
  '       keyflip conv index --pause | --resume   pause all GPU embedding (main and raw layers; lexical indexing still runs) / lift the pause',
  '       keyflip conv export (--all | <id>) [--obsidian] --out <dir> [--format md|html|json] [--no-redact]',
  '       keyflip conv export --all --scrub --out <dir> [--format json] [--include-cwd <glob>] [--exclude-cwd <glob>] [--cwd-list <file>] [--require-cwd] [--dedupe-chunks N]',
  '       keyflip conv transfer <id> --to <claude|codex|cursor|kiro|opencode|windsurf|gemini|copilot|aider>',
  '       keyflip conv feed [--since 21d] [--app X] [--cwd <dir>] [--min-turns N] [--limit 500] [--subagents] [--scripted]   recent conversations as JSON lines for another program: what you typed and the last answer, masked; counts of what was left out go to stderr',
  "       keyflip conv pull [--app warp|droid] [--since 21d] [--limit 500] [--warp-key-file <path>] [--droid-key-file <path>] [--warp-team <uid>]   copy chats that ran in Warp's or Factory's cloud to this machine, so the other conv commands read them; needs your API key (WARP_API_KEY, FACTORY_API_KEY or a 0600 key file)",
  "                                     on a Mac, --app warp also copies the chats in Warp's own local file and nothing else of it (no key needed; macOS may ask, click Allow): the other conv commands read only that copy, and `conv status` says when it is behind",
  '       keyflip conv forget <id> [--confirm] [--undo]   remove one conversation from the main and raw index layers, from `conv writes` and from the copies `conv pull` made; no pull copies it again, and --undo puts the copies back (without --confirm it only shows what it would remove; --undo stops skipping it)',
  '       keyflip conv image <hash> [--open] [--out <file>] [--json]   one stored image by its full sha256 or the 16-character #… of its label',
  "       keyflip conv images [<id|prefix|title>] [--limit N] [--json]   the image store, or one conversation's images with their stored files",
  '       keyflip conv profanity-model status | list | install <id> [--yes] | remove [<id>]   manage optional local stage-2 profanity model',
  '       keyflip conv capabilities | status',
  '       keyflip conv verify [--app X] [--no-subagents] [--deep] [--json]   is every source fully in the index (messages, images, raw layer)? exit 1 and the gaps, or the store that could not be read, when not; a session being written now is only listed',
  '       keyflip conv backup [--to <dir>] [--no-vectors] [--fresh] [--accept-loss] | --list | --check [<name>] [--quick]   copy the index, pictures and files, pulled chats and archived sessions to a folder (conv.backupDir; best on another disk); unchanged files are shared between backups, --fresh copies all of them again. What an older backup holds and this one does not is said, and that one stays until --accept-loss. --check tries one out: every file by its sha256, every conversation opened from it',
  '       keyflip conv restore [<name>] [--from <dir>] [--confirm]   put a backup back (the newest one without a name); the index it replaces stays beside it. Without --confirm it only shows what it would do',
  CONV_WRITES_USAGE,
  CONV_WHY_USAGE,
].join('\n');
const CONV_SUBS = [
  'list',
  'search',
  'show',
  'get',
  'index',
  'context',
  'export',
  'transfer',
  'forget',
  'image',
  'images',
  'profanity-model',
  'capabilities',
  'status',
  'verify',
  'feed',
  'pull',
  'backup',
  'restore',
];
const CONV_VALUE_FLAGS = [
  '--min-turns',
  '--app',
  '--since',
  '--cwd',
  '--limit',
  '--per-conv',
  '--mode',
  '--format',
  '--out',
  '--to',
  '--budget',
  '--expand',
  '--limit-sources',
  '--embed-pause-ms',
  '--embed-batch',
  '--max-embed',
  '--max-rss-mb',
  '--max-run-min',
  '--search',
  '--interval',
  '--account',
  '--include-cwd',
  '--exclude-cwd',
  '--cwd-list',
  '--dedupe-chunks',
  '--duty',
  '--max-chunks',
  '--import-vectors',
  '--parity-sample',
  '--min-cos',
  '--layer',
  '--sample',
  '--embed-url',
  '--shard',
  '--wait-lock',
  '--hold-file',
  '--from',
];

function convClip(s, n) {
  const t = String(s == null ? '' : s)
    .replace(/\s+/g, ' ')
    .trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}

// The account cell of a conversation row. A STATED account (the user said so) is printed as
// it is; an INFERRED one (read off the switch timeline) carries a `*`, because a guess that
// looks like a fact is exactly the thing this layer must not do.
function convAccountCell(row) {
  const account = String((row && row.account) || '').trim();
  if (!account) return '';
  const inferred = String((row && row.accountSource) || '') === 'inferred';
  return '[' + account + (inferred ? '*' : '') + '] ';
}
function convWhen(ts) {
  const t = Date.parse(ts || '');
  if (Number.isNaN(t)) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 90) return s + 's';
  if (s < 5400) return Math.round(s / 60) + 'm';
  if (s < 129600) return Math.round(s / 3600) + 'h';
  if (s < 31536000) return Math.round(s / 86400) + 'd';
  return String(ts).slice(0, 10);
}
function convInt(rest, flag, dflt, min, max) {
  const raw = flagVal(rest, flag);
  if (raw == null) return { ok: true, value: dflt };
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < min) return { ok: false, error: flag + ' needs a number >= ' + min };
  return { ok: true, value: Math.min(n, max) };
}
// --app may be repeated and comma-separated; --since accepts 7d/12h/ISO.
function convFilter(rest) {
  const apps = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] !== '--app' || rest[i + 1] == null) continue;
    String(rest[i + 1])
      .split(',')
      .forEach(function (a) {
        a = a.trim().toLowerCase();
        if (a && apps.indexOf(a) === -1) apps.push(a);
      });
  }
  const sinceRaw = flagVal(rest, '--since');
  let sinceMs = null;
  if (sinceRaw) {
    sinceMs = _convindex.parseSince(sinceRaw);
    if (sinceMs == null) return { error: "unknown --since '" + sinceRaw + "' (use 7d, 12h or an ISO date)" };
  }
  return {
    apps: apps,
    sinceMs: sinceMs,
    cwd: flagVal(rest, '--cwd') || null,
    q: flagVal(rest, '--search') || null,
    account: flagVal(rest, '--account') || null,
    excludeSubagents: rest.indexOf('--no-subagents') !== -1,
  };
}
function convMode(rest) {
  if (rest.indexOf('--hybrid') !== -1) return 'hybrid';
  if (rest.indexOf('--semantic') !== -1) return 'semantic';
  if (rest.indexOf('--lexical') !== -1) return 'lexical';
  const m = flagVal(rest, '--mode');
  return m === 'hybrid' || m === 'semantic' || m === 'lexical' ? m : null;
}
function convRedact(rest) {
  return rest.indexOf('--no-redact') === -1;
}
// Resolve an id/prefix/title to a loaded conversation. The catalog is a manifest read when the
// index exists, so the common path parses exactly one transcript.
function convLoad(ctx, ref, stats) {
  const cat = _convindex.catalog(ctx, {});
  const m = _conversations.matchRef(cat.conversations, ref);
  if (!m.match) {
    const e = new Error(
      m.reason === 'ambiguous'
        ? "'" + ref + "' matches several conversations — use more of the id"
        : "no conversation matching '" + ref + "'",
    );
    e.code = m.reason === 'ambiguous' ? 'CONV_AMBIGUOUS' : 'CONV_NOT_FOUND';
    e.candidates = m.candidates || [];
    throw e;
  }
  try {
    if (m.match.path) return _conversations.loadPath(ctx, m.match.path, { subId: m.match.subId });
    return _conversations.get(ctx, ref);
  } catch (e) {
    // The source file was deleted: the index still holds the text.
    if (e && e.code === 'CONV_SOURCE_GONE' && m.match.id) {
      return _convindex.loadFromIndex(ctx, m.match.id, stats ? { stats: stats } : undefined);
    }
    throw e;
  }
}
function convFailLoad(e) {
  if (e && e.candidates && e.candidates.length) {
    return fail(
      e.message +
        '\n  candidates: ' +
        e.candidates
          .map(function (c) {
            return c.id + '  (' + convClip(c.title, 60) + ')';
          })
          .join('\n              '),
    );
  }
  return fail((e && e.message) || String(e));
}
// What happened to a conversation's images in an export or handoff: carried, and anything not.
function convImageLines(images) {
  if (!images) return;
  if (images.carried)
    print(style.dim('  · ' + images.carried + ' image(s) carried' + (images.dir ? ' → ' + images.dir : '')));
  if (images.note) print(style.warn('  · ' + images.note));
}

function convPrintHits(query, r, limit) {
  const label = r.mode || (r.semanticCoverage ? 'hybrid' : 'lexical');
  print(
    'Conversations matching "' +
      style.bold(query) +
      '" — ' +
      r.hits.length +
      ' result(s) ' +
      style.dim('[' + label + ']'),
  );
  if (r.fuzzy) {
    const pairs = Object.keys(r.fuzzy).map((q) => q + ' -> ' + r.fuzzy[q].join(', '));
    print(style.dim('fuzzy: ' + pairs.join('; ')));
  }
  const orderLine = _convrerank.line(r.rerank);
  if (orderLine) print(style.dim(orderLine));
  r.hits.forEach(function (h, i) {
    const appLabel = (h.app || '?') + (h.surface === 'subagent' ? ' (subagent)' : '');
    print(
      '  [' +
        (i + 1) +
        '] ' +
        style.bold(appLabel) +
        '  ' +
        convClip(h.title, 70) +
        '   ' +
        style.dim(convWhen(h.updatedAt) + '  #' + (h.chunk + 1) + (h.account ? '  ' + h.account : '')) +
        (h.layer
          ? '  ' +
            style.dim(
              '[' +
                h.layer +
                ']' +
                (h.layer === 'raw' ? ' ' + (h.role || 'item') + (h.tool ? ' · ' + h.tool : '') : ''),
            )
          : ''),
    );
    if (h.snippet) print('      ' + style.dim('↳ ' + convClip(h.snippet, 220)));
    if (h.images && h.images.length) print('      ' + style.dim('↳ ' + h.images.slice(0, 3).join(' ')));
    (h.imageFiles || []).slice(0, 3).forEach(function (im) {
      if (im.path) print('      ' + style.dim('↳ image file: ' + im.path));
    });
    if (h.alsoIn && h.alsoIn.length) {
      const more = h.alsoIn.slice(0, 2).join(', ') + (h.alsoIn.length > 2 ? ' +' + (h.alsoIn.length - 2) : '');
      print('      ' + style.dim('↳ same text also in ' + more));
    }
  });
  if (r.collapsed)
    print(style.dim('· ' + r.collapsed + ' duplicate chunk(s) folded into the hits above (forked/resumed sessions).'));
  // `no-vectors` was already announced, or means that the filters keep no embedded conversation; don't repeat it.
  if (r.semanticError && r.semanticError !== 'no-vectors')
    print(style.warn('·') + ' vectors unavailable (' + r.semanticError + ') — lexical ranking only.');
  const fb = r.semanticFallback;
  if (fb)
    print(
      style.warn('·') + ' vectors of ' + fb.from + ' unavailable (' + fb.reason + ') — searched with ' + fb.to + '.',
    );
  if (limit && r.hits.length >= limit)
    print(style.dim('· more may match: raise --limit, or narrow with --app/--since/--cwd.'));
  print(
    '\nRead one: ' +
      style.bold('keyflip conv show <id>') +
      '   ·   prompt context: ' +
      style.bold('keyflip conv context "<query>"'),
  );
}
async function convBuild(ctx, rest, embedDefault) {
  const f = convFilter(rest);
  if (f.error) throw new Error(f.error);
  const ls = convInt(rest, '--limit-sources', null, 1, 100000);
  if (!ls.ok) throw new Error(ls.error);
  const pauseMs = convInt(rest, '--embed-pause-ms', null, 0, 60000);
  if (!pauseMs.ok) throw new Error(pauseMs.error);
  const batch = convInt(rest, '--embed-batch', null, 1, 512);
  if (!batch.ok) throw new Error(batch.error);
  const maxEmbed = convInt(rest, '--max-embed', null, 1, 100000);
  if (!maxEmbed.ok) throw new Error(maxEmbed.error);
  const maxRss = convInt(rest, '--max-rss-mb', null, 0, 262144);
  if (!maxRss.ok) throw new Error(maxRss.error);
  const maxRun = convInt(rest, '--max-run-min', null, 0, 10080);
  if (!maxRun.ok) throw new Error(maxRun.error);
  const embedOnly = rest.indexOf('--embed-only') !== -1;
  const noEmbed = rest.indexOf('--no-embed') !== -1;
  if (embedOnly && noEmbed) throw new Error('--embed-only cannot be combined with --no-embed');
  validateConvWaitLock(rest);
  const embed = embedOnly
    ? true
    : embedDefault != null
      ? embedDefault
      : noEmbed
        ? false
        : rest.indexOf('--embed') !== -1;
  const embedUrls = flagVals(rest, '--embed-url');
  const embedUrl = embedUrls.length ? embedUrls[embedUrls.length - 1] : null;
  if (embedUrl === '') throw new Error('--embed-url requires a value');
  const embedUrlFallback = rest.indexOf('--embed-url-fallback') !== -1;
  const shards = flagVals(rest, '--shard');
  const shard = shards.length ? shards[shards.length - 1] : null;
  if (shard === '') throw new Error('--shard requires a value');
  const holdFiles = flagVals(rest, '--hold-file');
  if ((embedUrl || shard) && !embedOnly) throw new Error('--embed-url and --shard require --embed-only');
  if (embedUrlFallback && !embedUrl) throw new Error('--embed-url-fallback requires --embed-url');
  if (holdFiles.length && !embed) throw new Error('--hold-file requires embedding (--embed or --embed-only)');
  const background = rest.indexOf('--background') !== -1 && rest.indexOf('--foreground') === -1;
  const t0 = Date.now();
  let lastPct = -1;
  const report = await _convindex.build(ctx, {
    apps: f.apps,
    limitSources: ls.value,
    embed: embed,
    embedOnly: embedOnly,
    embedUrl: embedUrl,
    embedUrlFallback: embedUrlFallback,
    shard: shard,
    holdFiles: holdFiles,
    embedPauseMs: pauseMs.value != null ? pauseMs.value : _cfg.get(ctx, 'conv.embedPauseMs'),
    embedBatch: batch.value != null ? batch.value : _cfg.get(ctx, 'conv.embedBatch'),
    maxEmbedSources: maxEmbed.value,
    maxRssMb: maxRss.value != null ? maxRss.value : _cfg.get(ctx, 'conv.maxRssMb'),
    maxRunMinutes: maxRun.value != null ? maxRun.value : _cfg.get(ctx, 'conv.maxRunMinutes'),
    // Timestamped progress lines (every 5 min at least) so an unattended run that stalls shows in
    // its log. With --json `print` writes to stderr, so stdout stays one JSON document.
    log: function (line) {
      const text = new Date().toISOString() + ' conv index: ' + line;
      print(style.dim(text));
    },
    background: background,
    // SIGTERM (the daemon's timeout) or Ctrl-C saves what was scanned; the next run resumes.
    stopOnSignal: true,
    force: rest.indexOf('--force') !== -1,
    forceImages: rest.indexOf('--force-images') !== -1,
    // FAB-2914 D2: `--no-raw` leaves the raw layer as it is for this run (conv.raw off does it for every run).
    raw: rest.indexOf('--no-raw') !== -1 ? false : undefined,
    rebuildProfanity: rest.indexOf('--rebuild-profanity') !== -1,
    writes: rest.indexOf('--writes') !== -1 ? true : undefined,
    onProgress: function (p) {
      if (JSON_MODE) return;
      const pct = Math.floor((p.done / Math.max(1, p.total)) * 100);
      if (pct === lastPct || pct % 5 !== 0) return;
      lastPct = pct;
      print(style.dim('  ' + p.phase + ' ' + pct + '% (' + p.done + '/' + p.total + ')'));
    },
  });
  report.ms = Date.now() - t0;
  if (report.ok && !report.busy && !shard && !background) {
    const saved = _convbackup.afterIndex(ctx);
    if (saved) report.backup = saved;
  }
  return report;
}
// FAB-4805: the text of `conv index --export-embed-input` and `--import-vectors`.
function convExternalText(r) {
  if (r.out) {
    const lines = [
      style.ok('Exported ') + r.count + ' masked raw chunk(s) in ' + r.files.length + ' file(s) to ' + r.out,
      style.dim('  model ' + r.model + ' · gitleaks ' + (r.gitleaks ? 'on' : 'off')),
    ];
    const refused = Object.keys(r.refused || {});
    if (refused.length) lines.push(style.dim('  refused: ' + refused.map((k) => k + ' ' + r.refused[k]).join(', ')));
    const dropped = Object.keys(r.gitleaksDropped || {});
    if (dropped.length)
      lines.push(style.dim('  gitleaks dropped: ' + dropped.map((k) => k + ' ' + r.gitleaksDropped[k]).join(', ')));
    return lines.join('\n');
  }
  const p = r.parity;
  const stats = p
    ? ' (parity: ' +
      p.n +
      ' sampled, median ' +
      p.median.toFixed(5) +
      ', min ' +
      p.min.toFixed(5) +
      (p.worstFile ? ', lowest in ' + p.worstFile.file : '') +
      ')'
    : '';
  const changed =
    r.changed && r.changed.sources
      ? '\n' +
        style.dim(
          '  ' +
            r.changed.sources +
            ' conversation(s) (' +
            r.changed.chunks +
            ' chunks) changed since the export and were left out; `--embed-raw` embeds them here',
        )
      : '';
  const forgotten =
    r.forgotten && r.forgotten.sources
      ? '\n' +
        style.dim(
          '  ' +
            r.forgotten.sources +
            ' conversation(s) (' +
            r.forgotten.chunks +
            ' chunks) forgotten since the export were left out',
        )
      : '';
  const left = changed + forgotten;
  if (!r.ok) return style.warn('Import refused: ') + r.error + (p && r.error.indexOf('parity') === -1 ? stats : '');
  if (r.message) return style.ok(r.dryRun ? 'Dry run ok: ' : 'Import: ') + r.message + stats + left;
  return style.ok('Imported ') + r.chunks + ' vector(s) into ' + r.sources + ' raw conversation(s)' + stats + left;
}

function convWatchLockWaitMinutes(value) {
  if (value == null || value === '') return 10;
  const minutes = Number(value);
  return Number.isInteger(minutes) && minutes >= 0 ? minutes : 10;
}

// One watch tick is kept separate from the infinite loop so its lock wait can be tested without
// touching the user's index, wall clock, or timers. A failed build is reported without becoming a no-change tick.
async function convWatchTick(opts) {
  const waitMinutes = Number.isInteger(opts.waitMinutes) && opts.waitMinutes >= 0 ? opts.waitMinutes : 10;
  let report;
  try {
    report = await opts.build();
    let waitedMs = 0;
    const maxWaitMs = waitMinutes * 60 * 1000;

    while (report && report.busy && waitedMs < maxWaitMs) {
      await opts.sleep(60000);
      waitedMs += 60000;
      report = await opts.build();
    }
  } catch (error) {
    const at = opts.clock();
    const payload = { watched: true, at: at, report: null, failed: true };
    opts.write(opts.json ? payload : '  ↳ failed: build failed (' + at + ')');
    if (opts.onFailure) opts.onFailure(error);
    return payload;
  }

  const at = opts.clock();
  const payload = { watched: true, at: at, report: report };
  let line;
  if (report && report.busy) {
    const skipped = { pid: report.busyPid || null, startedAt: report.busyStartedAt || null };
    payload.skipped = skipped;
    line =
      '  ↳ skipped: build lock held by pid ' +
      (skipped.pid == null ? '?' : skipped.pid) +
      ' since ' +
      (skipped.startedAt == null ? '?' : skipped.startedAt) +
      ' (' +
      at +
      ')';
  } else if (report && (report.changed || report.removed)) {
    line = '  ↳ ' + report.changed + ' changed · ' + report.removed + ' removed (' + at + ')';
  } else {
    payload.changed = 0;
    line = '  ↳ no change (' + at + ')';
  }

  opts.write(opts.json ? payload : line);
  return payload;
}

function parseConvWaitLockValue(raw) {
  if (typeof raw !== 'string' || !/^[1-9][0-9]{0,3}$/.test(raw)) {
    throw new Error('--wait-lock needs a number >= 1');
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1 || n > 1440) {
    throw new Error('--wait-lock needs a number >= 1 (max 1440)');
  }
  return n;
}

function parseConvWaitLock(rest) {
  const arr = Array.isArray(rest) ? rest : [];
  let present = false;
  let value = null;
  for (let i = 0; i < arr.length; i++) {
    const tok = arr[i];
    if (tok === '--wait-lock') {
      present = true;
      const next = arr[i + 1];
      const hasVal = next !== undefined && !String(next).startsWith('-');
      const raw = hasVal ? String(next) : '';
      if (hasVal) i++;
      value = parseConvWaitLockValue(raw);
    } else if (typeof tok === 'string' && tok.indexOf('--wait-lock=') === 0) {
      present = true;
      value = parseConvWaitLockValue(tok.slice('--wait-lock='.length));
    }
  }
  return { present: present, value: value };
}

function validateConvWaitLock(rest) {
  const wl = parseConvWaitLock(rest);
  if (!wl.present) return null;
  const arr = Array.isArray(rest) ? rest : [];
  const embedOnly = arr.indexOf('--embed-only') !== -1;
  const shards = flagVals(arr, '--shard');
  const shard = shards.length ? shards[shards.length - 1] : null;
  if (shard === '') throw new Error('--shard requires a value');
  if (!embedOnly || !shard) throw new Error('--wait-lock requires --embed-only --shard k/n');
  const parsedShard = _convindex.parseShard(shard);
  return { waitMinutes: wl.value, shard: parsedShard.label };
}

function convBuildExitCode(r) {
  if (r && r.lockWait) {
    if (r.lockWait.signal === 'SIGINT') return 130;
    if (r.lockWait.signal) return 143;
    if (r.lockWait.gaveUp) return 75;
  }
  if (r && r.embedOnly && !r.ok) return 1;
  return 0;
}

function isBuildLockWait(report) {
  if (!report || typeof report !== 'object') return false;
  if (report.stopped && report.stopped.reason === 'build-lock') return true;
  if (report.busy === true && (!report.busyReason || report.busyReason === 'build-lock')) return true;
  return false;
}

function buildLockPidFromReport(report) {
  if (!report || typeof report !== 'object') return null;
  if (Number.isInteger(report.busyPid) && report.busyPid > 0) return report.busyPid;
  if (Number.isInteger(report.pid) && report.pid > 0) return report.pid;
  if (report.stopped && Number.isInteger(report.stopped.pid) && report.stopped.pid > 0) return report.stopped.pid;
  const msgs = [report.stopped && report.stopped.message, report.message];
  for (let i = 0; i < msgs.length; i++) {
    if (typeof msgs[i] !== 'string') continue;
    const m = /\(pid\s+(\d+)\)/.exec(msgs[i]);
    if (m) {
      const n = Number(m[1]);
      if (Number.isInteger(n) && n > 0) return n;
    }
  }
  return null;
}

function mergeShardWaitCounts(base, prevTotals) {
  const out = Object.assign({}, base);
  if (prevTotals.embedded > 0 || typeof base.embedded === 'number') {
    out.embedded = prevTotals.embedded + (typeof base.embedded === 'number' ? base.embedded : 0);
  }
  if (base.embedding && typeof base.embedding === 'object') {
    const emb = Object.assign({}, base.embedding);
    emb.sources = prevTotals.sources + (typeof emb.sources === 'number' ? emb.sources : 0);
    emb.chunks = prevTotals.chunks + (typeof emb.chunks === 'number' ? emb.chunks : 0);
    emb.reembeddedChunks =
      prevTotals.reembeddedChunks + (typeof emb.reembeddedChunks === 'number' ? emb.reembeddedChunks : 0);
    out.embedding = emb;
  }
  return out;
}

// Waits for a conflicting `build.lock` between sharded `--embed-only --shard k/n` attempts up to
// `waitMinutes` of cumulative wait-only time (build runtime excluded). Signals end the wait cleanly.
async function convShardWaitLoop(opts) {
  if (!opts || !Number.isInteger(opts.waitMinutes) || opts.waitMinutes < 1 || opts.waitMinutes > 1440) {
    throw new Error('--wait-lock needs a number >= 1');
  }
  const pollMs = Number.isInteger(opts.pollMs) && opts.pollMs > 0 ? opts.pollMs : 15000;
  const maxWaitMs = opts.waitMinutes * 60 * 1000;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const write = typeof opts.write === 'function' ? opts.write : function () {};
  const shardLabel = opts.shard || '?';
  const installSignalHandlers =
    opts.listenSignals === true || (opts.listenSignals !== false && typeof opts.signalled !== 'function');

  let rounds = 0;
  let waitedMs = 0;
  let lastPid = null;
  const totals = { embedded: 0, sources: 0, chunks: 0, reembeddedChunks: 0 };

  function recordRound(r) {
    if (!r || typeof r !== 'object') return;
    if (typeof r.embedded === 'number' && Number.isFinite(r.embedded)) totals.embedded += r.embedded;
    if (r.embedding && typeof r.embedding === 'object') {
      if (typeof r.embedding.sources === 'number' && Number.isFinite(r.embedding.sources)) {
        totals.sources += r.embedding.sources;
      }
      if (typeof r.embedding.chunks === 'number' && Number.isFinite(r.embedding.chunks)) {
        totals.chunks += r.embedding.chunks;
      }
      if (typeof r.embedding.reembeddedChunks === 'number' && Number.isFinite(r.embedding.reembeddedChunks)) {
        totals.reembeddedChunks += r.embedding.reembeddedChunks;
      }
    }
  }

  let report = await opts.build();
  if (!report || typeof report !== 'object') {
    throw new Error('conv index build returned no report');
  }
  rounds++;

  while (isBuildLockWait(report) && waitedMs < maxWaitMs) {
    const repPid = buildLockPidFromReport(report);
    if (repPid != null) lastPid = repPid;

    let caughtSignal = null;
    let wakeSleep = null;
    const onSignal = function (sig) {
      caughtSignal = sig;
      if (wakeSleep) wakeSleep();
    };
    if (installSignalHandlers) {
      process.on('SIGINT', onSignal);
      process.on('SIGTERM', onSignal);
    }

    const checkSignal = function () {
      return caughtSignal || (typeof opts.signalled === 'function' ? opts.signalled() : null);
    };
    const waitOnce =
      typeof opts.sleep === 'function'
        ? function () {
            return opts.sleep(pollMs);
          }
        : function () {
            return new Promise(function (resolve) {
              if (checkSignal()) return resolve();
              const t = setTimeout(function () {
                wakeSleep = null;
                resolve();
              }, pollMs);
              wakeSleep = function () {
                clearTimeout(t);
                wakeSleep = null;
                resolve();
              };
            });
          };

    let lockCleared = false;
    try {
      write(
        'waiting for the build lock (pid ' +
          (lastPid != null ? lastPid : 'unknown') +
          ') before shard ' +
          shardLabel +
          ' goes on',
      );
      while (waitedMs < maxWaitMs) {
        let sig = checkSignal();
        if (sig) {
          write('wait for the build lock ended by signal; nothing more was started');
          return Object.assign({}, mergeShardWaitCounts(report, totals), {
            lockWait: { signal: sig, waitedMs: waitedMs },
          });
        }
        const t0 = now();
        await waitOnce();
        const t1 = now();
        const delta = t1 - t0;
        sig = checkSignal();
        if (sig) {
          if (Number.isFinite(delta) && delta > 0) waitedMs += delta;
          write('wait for the build lock ended by signal; nothing more was started');
          return Object.assign({}, mergeShardWaitCounts(report, totals), {
            lockWait: { signal: sig, waitedMs: waitedMs },
          });
        }
        waitedMs += Number.isFinite(delta) && delta > 0 ? delta : pollMs;
        const holder = await opts.peekBuildLock();
        if (!holder) {
          lockCleared = true;
          break;
        }
        if (Number.isInteger(holder.pid) && holder.pid > 0) lastPid = holder.pid;
      }
    } finally {
      if (installSignalHandlers) {
        process.removeListener('SIGINT', onSignal);
        process.removeListener('SIGTERM', onSignal);
      }
    }

    if (!lockCleared) break;

    recordRound(report);
    report = await opts.build();
    if (!report || typeof report !== 'object') {
      throw new Error('conv index build returned no report');
    }
    rounds++;
  }

  const merged = mergeShardWaitCounts(report, totals);
  if (isBuildLockWait(report)) {
    const repPid = buildLockPidFromReport(report);
    if (repPid != null) lastPid = repPid;
    write(
      'gave up after ' +
        opts.waitMinutes +
        ' min waiting for the build lock (pid ' +
        (lastPid != null ? lastPid : 'unknown') +
        '); nothing more was embedded',
    );
    return Object.assign({}, merged, { lockWait: { gaveUp: true, waitedMs: waitedMs, pid: lastPid } });
  }
  return Object.assign({}, merged, { lockWait: { rounds: rounds, waitedMs: waitedMs } });
}

// FAB-2914 D3: `conv index --embed-raw` gives the raw layer its float16 vectors at low priority.
async function convEmbedRaw(ctx, rest) {
  const duty = convInt(rest, '--duty', _convindex.RAW_EMBED_DUTY, 1, 100);
  if (!duty.ok) throw new Error(duty.error);
  const pauseMs = convInt(rest, '--embed-pause-ms', null, 0, 60000);
  if (!pauseMs.ok) throw new Error(pauseMs.error);
  const batch = convInt(rest, '--embed-batch', null, 1, 512);
  if (!batch.ok) throw new Error(batch.error);
  const maxChunks = convInt(rest, '--max-chunks', null, 1, 100000000);
  if (!maxChunks.ok) throw new Error(maxChunks.error);
  const maxRss = convInt(rest, '--max-rss-mb', null, 0, 262144);
  if (!maxRss.ok) throw new Error(maxRss.error);
  const maxRun = convInt(rest, '--max-run-min', null, 0, 10080);
  if (!maxRun.ok) throw new Error(maxRun.error);
  const embedUrls = flagVals(rest, '--embed-url');
  const embedUrl = embedUrls.length ? embedUrls[embedUrls.length - 1] : null;
  if (embedUrl === '') throw new Error('--embed-url requires a value');
  const embedUrlFallback = rest.indexOf('--embed-url-fallback') !== -1;
  if (embedUrlFallback && !embedUrl) throw new Error('--embed-url-fallback requires --embed-url');
  const shards = flagVals(rest, '--shard');
  const shard = shards.length ? shards[shards.length - 1] : null;
  if (shard === '') throw new Error('--shard requires a value');
  const holdFiles = flagVals(rest, '--hold-file');
  let lastPct = -1;
  return _convindex.embedRaw(ctx, {
    duty: duty.value,
    alongsideMain: rest.indexOf('--alongside-main') !== -1 ? true : undefined,
    embedUrl: embedUrl,
    embedUrlFallback: embedUrlFallback,
    shard: shard,
    holdFiles: holdFiles,
    embedPauseMs: pauseMs.value != null ? pauseMs.value : _cfg.get(ctx, 'conv.embedPauseMs'),
    embedBatch: batch.value != null ? batch.value : _cfg.get(ctx, 'conv.embedBatch'),
    maxChunks: maxChunks.value,
    maxRssMb: maxRss.value != null ? maxRss.value : _cfg.get(ctx, 'conv.maxRssMb'),
    maxRunMinutes: maxRun.value != null ? maxRun.value : _cfg.get(ctx, 'conv.maxRunMinutes'),
    log: function (line) {
      print(style.dim(new Date().toISOString() + ' conv index --embed-raw: ' + line));
    },
    stopOnSignal: true,
    onProgress: function (p) {
      if (JSON_MODE) return;
      const pct = Math.floor((p.done / Math.max(1, p.total)) * 1000) / 10;
      if (Math.floor(pct) === lastPct) return;
      lastPct = Math.floor(pct);
      print(style.dim('  raw vectors ' + pct + '% (' + p.done + '/' + p.total + ')'));
    },
  });
}
// FAB-3638: `conv index --embed-images` gives every stored conversation image one Qwen3-VL vector.
function convOnlyImageHashes(rest) {
  const files = [];
  const prefix = '--only-hashes=';
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--only-hashes') {
      const v = rest[i + 1];
      if (v === undefined || !String(v).trim() || /^--/.test(String(v))) throw new Error('--only-hashes needs a FILE');
      files.push(String(v));
      i++;
    } else if (a.indexOf(prefix) === 0) {
      const v = a.slice(prefix.length);
      if (!v.trim()) throw new Error('--only-hashes needs a FILE');
      files.push(v);
    }
  }
  if (!files.length) return null;
  if (files.length !== 1) throw new Error('--only-hashes accepts exactly one file');
  let text;
  try {
    text = fs.readFileSync(files[0], 'utf8');
  } catch (e) {
    throw new Error('cannot read --only-hashes ' + files[0] + ': ' + ((e && e.message) || String(e)), { cause: e });
  }
  const hashes = new Set();
  for (const [i, raw] of text.split(/\r?\n/).entries()) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (!/^[0-9a-fA-F]{64}$/.test(line))
      throw new Error('--only-hashes ' + files[0] + ' line ' + (i + 1) + ' must be one full SHA-256 hash');
    hashes.add(line.toLowerCase());
  }
  return hashes;
}
async function convEmbedImages(ctx, rest) {
  const duty = convInt(rest, '--duty', 25, 1, 100);
  if (!duty.ok) throw new Error(duty.error);
  const maxImages = convInt(rest, '--max-images', null, 1, 100000000);
  if (!maxImages.ok) throw new Error(maxImages.error);
  const maxRun = convInt(rest, '--max-run-min', null, 0, 10080);
  if (!maxRun.ok) throw new Error(maxRun.error);
  const holdFiles = flagVals(rest, '--hold-file');
  const onlyHashes = convOnlyImageHashes(rest);
  return _convindex.imageRun(ctx, {
    duty: duty.value,
    holdFiles: holdFiles,
    onlyHashes: onlyHashes,
    maxImages: maxImages.value,
    maxRunMinutes: maxRun.value != null ? maxRun.value : _cfg.get(ctx, 'conv.maxRunMinutes'),
    retryRefused: rest.indexOf('--retry-refused') !== -1,
    stopOnSignal: true,
    pauseCheck: function () {
      return _convindex.embedPaused(ctx, holdFiles);
    },
  });
}
function convEmbedImagesText(r) {
  const lines = [];
  if (r.busy)
    return (
      style.warn('Image embedding is already running') +
      (r.busyPid ? ' (pid ' + r.busyPid + ')' : '') +
      ': this run does nothing; wait for it or stop it.'
    );
  if (r.error)
    lines.push((r.reason === 'server' ? style.warn('Image embedding stopped: ') : 'Image embedding: ') + r.error);
  else
    lines.push(
      'Image vectors: ' +
        r.embedded +
        ' image(s) embedded in ' +
        r.requests +
        ' request(s) · ' +
        (r.refused ? r.refused + ' refused · ' : '') +
        (r.quarantined ? r.quarantined + ' quarantined · ' : '') +
        r.waiting +
        ' waiting',
    );
  if (r.stopped && !r.error) lines.push(style.dim('  stopped: ' + r.stopped));
  if (r.skipped) lines.push(style.dim('  ' + r.skipped + ' image file(s) skipped (read error); they stay pending'));
  if (r.notStored)
    lines.push(style.dim('  ' + r.notStored + ' listed hash' + (r.notStored === 1 ? '' : 'es') + ' not stored'));
  if (r.secondsPerImage != null)
    lines.push(
      style.dim('  ' + r.embedded + ' image(s) this run · ' + r.secondsPerImage + 's per image on the endpoint'),
    );
  if (r.message) lines.push(style.dim('  ' + r.message));
  return lines.join('\n');
}
function convImageHitsText(r) {
  if (!r.ok) {
    if (r.reason === 'no-image-vectors')
      return (
        style.dim('· no image vectors yet') +
        ' — run `keyflip conv index --embed-images` (stored images: ' +
        (r.stored || 0) +
        ').'
      );
    return style.warn('Image search failed: ') + (r.reason || 'unknown');
  }
  if (!r.hits.length)
    return (
      style.dim('No indexed conversation names a matching image') +
      ' (' +
      r.scored +
      ' image(s) scored' +
      (r.unmatched ? ', ' + r.unmatched + ' named by no conversation' : '') +
      ').'
    );
  const lines = [r.hits.length + ' image(s) of ' + r.scored + ' scored · ' + r.model + ' · ' + r.dims + 'd'];
  r.hits.forEach(function (h, i) {
    const px = h.pixels ? h.pixels.w + 'x' + h.pixels.h : 'size unknown';
    lines.push(i + 1 + '. ' + h.short + '  ' + px + '  score ' + h.score.toFixed(3) + '  ' + h.path);
    h.conversations.forEach(function (c) {
      lines.push(
        style.dim(
          '   ' +
            c.id +
            '  ' +
            (c.app || '?') +
            '  ' +
            convWhen(c.updatedAt) +
            '  chunk ' +
            c.chunk +
            (c.title ? '  ' + convClip(c.title, 60) : ''),
        ),
      );
    });
    if (h.more) lines.push(style.dim('   +' + h.more + ' more conversation(s)'));
  });
  if (r.unmatched)
    lines.push(style.dim('  ' + r.unmatched + ' image(s) named by no indexed conversation were counted, not shown'));
  return lines.join('\n');
}

function convEmbedRawText(r) {
  const lines = [];
  if (r.waiting || r.paused || r.busy || r.reason === 'no-raw-layer') {
    lines.push((r.paused ? style.warn('Raw embedding paused: ') : 'Raw embedding: ') + (r.message || ''));
  } else {
    lines.push(
      'Raw vectors: ' +
        r.embeddedChunks +
        ' chunk(s) embedded in ' +
        r.requests +
        ' request(s) · duty ' +
        r.duty +
        '% · ' +
        r.model +
        ' @ ' +
        r.host +
        ' · float16',
    );
    if (r.chunks != null)
      lines.push(
        style.dim(
          '  ' +
            r.vectorChunks +
            '/' +
            r.chunks +
            ' raw chunks have vectors · ' +
            r.remainingChunks +
            ' left · ' +
            (r.workMs / 1000).toFixed(1) +
            's on the endpoint of ' +
            (r.wallMs / 1000).toFixed(1) +
            's' +
            (r.rate ? ' · ~' + r.rate.tokensPerSecWork + ' tok/s while working' : ''),
        ),
      );
    if (r.message) lines.push((r.ok ? style.dim('  ') : style.warn('  ')) + r.message);
  }
  const refLine = convEmbedRefusedLine(r.embedRefused);
  if (refLine) lines.push(refLine);
  for (const w of r.warnings || []) if (w.app === 'rescrub') lines.push(style.warn('  ' + w.error));
  return lines.join('\n');
}
function convEmbedRefusedLine(embedRefused) {
  const keys = Object.keys(embedRefused || {}).filter((k) => (embedRefused[k] || 0) > 0);
  if (!keys.length) return null;
  return style.warn(
    '  Embed refused (dirty input): ' +
      keys
        .sort()
        .map((k) => k + '=' + embedRefused[k])
        .join(', '),
  );
}
// FAB-2914 D3: the raw-vector line of `conv status`.
function convRawVectorsText(e) {
  let line =
    'raw vectors: ' +
    e.vectorChunks +
    '/' +
    e.chunks +
    ' chunks (' +
    e.coverage +
    '%) · float16' +
    (e.model ? ' · ' + e.model : '') +
    (e.pendingChunks ? ' · ~' + e.pendingTokensEstimate + ' tokens pending' : '');
  if (e.paused) line += ' · paused (`keyflip conv index --resume`)';
  else if (e.running)
    line +=
      ' · running (pid ' +
      e.running.pid +
      (e.running.duty ? ', duty ' + e.running.duty + '%' : '') +
      (e.running.total ? ', ' + (e.running.done || 0) + '/' + e.running.total : '') +
      ')';
  if (e.shards && e.shards.length) {
    line +=
      ' · ' +
      e.shards
        .map(function (sh) {
          return 'shard ' + sh.shard + ' (pid ' + sh.pid + ' · ' + (sh.done || 0) + '/' + (sh.total || 0) + ')';
        })
        .join(', ');
  }
  if (e.last && e.last.at) {
    const why = e.last.complete ? 'complete' : e.last.waiting || e.last.stopped || (e.last.error ? 'error' : null);
    line += ' · last run ' + convWhen(e.last.at) + ' ago' + (why ? ' (' + why + ')' : '');
  }
  return line;
}
// FAB-2914 D2: one line on what the raw layer did in this run.
function convRawText(raw) {
  if (raw.busy) return 'another run is writing it — left for the next run';
  const parts = [
    (raw.rows || 0) + ' conversations · ' + (raw.chunks || 0) + ' chunks · ' + fmtBytes(raw.bytes || 0),
    (raw.parsed || 0) +
      ' read' +
      (raw.shared ? ' (' + raw.shared + ' in the main pass)' : '') +
      ' · ' +
      (raw.newItems || 0) +
      ' new items',
  ];
  if (raw.deferred) parts.push(raw.deferred + ' put off with the main layer');
  if (raw.errors) parts.push(raw.errors + ' could not be read');
  let text = parts.join(' · ');
  if (raw.stopped) text += ' · stopped: ' + raw.stopped.message;
  if (raw.error) text += ' · ' + raw.error;
  return text;
}
const CONV_DEFER_WHY = {
  live: 'still being written (older run)',
  slow: 'over the per-conversation time budget, continues next run',
  killed: 'a run died while reading it',
  'too-large': 'over the size limit',
};
function convIndexedToText(iso) {
  return iso
    ? 'indexed up to ' + String(iso).slice(0, 16).replace('T', ' ') + ' UTC, nothing later'
    : 'nothing of it is indexed';
}
function convTooLargeLine(g) {
  return (
    'too large to read: ' +
    (g.id || path.basename(g.path || '')) +
    ' · ' +
    convIndexedToText(g.indexedTo) +
    ' (' +
    fmtBytes(g.bytes) +
    (g.detail ? ', ' + g.detail : '') +
    ')'
  );
}
function convGapText(c) {
  const parts = [];
  if (c.missingDeferred) parts.push(c.missingDeferred + ' deferred');
  if (c.unreadable) parts.push(c.unreadable + ' unreadable');
  if (c.empty) parts.push(c.empty + ' empty');
  if (c.notReached) parts.push(c.notReached + ' not reached yet');
  return (
    c.missing +
    ' of ' +
    (c.scanned || c.discovered || 0) +
    ' discovered' +
    (parts.length ? ' (' + parts.join(', ') + ')' : '')
  );
}
function convVectorsLine(r, alwaysShowRemaining) {
  if (r.backgroundEmbed && (r.backgroundEmbed.started || r.backgroundEmbed.alreadyRunning)) {
    return style.dim(
      'Vectors: regenerating incrementally in the background (pid ' +
        r.backgroundEmbed.pid +
        ' · ' +
        (r.backgroundEmbed.model || 'bge-m3') +
        ') — check progress with `keyflip conv status`.',
    );
  }
  if (!r.embedding) return null;
  if (r.embedding.busy) {
    const why =
      r.embedding.busyReason === 'shard-n-mismatch'
        ? ' (different shard count running)'
        : r.embedding.busyReason === 'shard-running'
          ? ' (shard run active)'
          : r.embedding.busyReason === 'unsharded-running'
            ? ' (unsharded run active)'
            : '';
    return style.dim(
      'Vectors: another embedding pass is already running' +
        (r.embedding.busyPid ? ' (pid ' + r.embedding.busyPid + ')' : '') +
        why +
        ' — skipped duplicate embed work.',
    );
  }
  if (r.embedding.paused) {
    return style.warn(
      'Vectors: ' +
        (r.embedded ? r.embedded + ' conversation(s) embedded · ' : '') +
        (r.embedding.holdFile
          ? 'embedding paused (hold file present)'
          : 'embedding paused (keyflip conv index --resume)') +
        (alwaysShowRemaining || r.embedding.remainingSources
          ? ' · ' + (r.embedding.remainingSources || 0) + ' remaining'
          : ''),
    );
  }
  const skippedSources = (r.embedding.skipped || []).length;
  if (r.embedding.error && r.embedded && skippedSources) {
    return style.warn(
      'Vectors: ' +
        r.embedded +
        ' conversation(s) embedded · ' +
        skippedSources +
        ' skipped · ' +
        (r.embedding.stoppedOnErrors ? 'stopped: ' : 'last error: ') +
        r.embedding.error +
        (alwaysShowRemaining || r.embedding.remainingSources
          ? ' · ' + (r.embedding.remainingSources || 0) + ' remaining'
          : ''),
    );
  }
  if (r.embedding.error) {
    return style.warn('Vectors failed: ' + r.embedding.error);
  }
  return (
    'Vectors: ' +
    r.embedded +
    ' conversation(s) embedded · ' +
    r.embedding.model +
    ' @ ' +
    r.embedding.host +
    (alwaysShowRemaining || r.embedding.remainingSources
      ? ' · ' + (r.embedding.remainingSources || 0) + ' remaining'
      : '')
  );
}
function convReportText(ctx, r) {
  if (r.busy) {
    return r.message || 'another conv index run is in progress (pid ' + (r.busyPid || '?') + '); this one did nothing';
  }
  if (r.embedOnly) {
    const lines = [];
    if (r.stopped) lines.push(style.warn('Stopped early: ' + r.stopped.message));
    const vecLine = convVectorsLine(r, true);
    if (vecLine) lines.push(vecLine);
    const refLine = convEmbedRefusedLine(r.embedRefused);
    if (refLine) lines.push(refLine);
    return lines.join('\n');
  }
  const s = r.stats || {};
  const parts = [
    r.indexed + ' parsed',
    r.reused + ' reused',
    r.changed + ' changed',
    r.removed + ' removed',
    r.empty + ' empty',
    r.skipped + ' skipped',
  ];
  if (r.unreadable) parts.push(r.unreadable + ' unreadable');
  if (r.live) parts.push(r.live + ' live (indexed up to prefix)');
  if (r.deferred) parts.push(r.deferred + ' deferred');
  if (r.rechunk) parts.push(r.rechunk + ' re-chunked (disk disagreed with the index)');
  if (r.errorsDropped || r.warningsDropped) {
    parts.push((r.errorsDropped || 0) + ' error(s) and ' + (r.warningsDropped || 0) + ' warning(s) not listed');
  }
  if (r.profanityMasked) {
    parts.push(
      r.profanityMasked +
        ' chunk(s) profanity-masked' +
        (r.profanityModelMasked ? ' (' + r.profanityModelMasked + ' by model)' : ''),
    );
  }
  if (r.secretsMasked) {
    parts.push(r.secretsMasked + ' secret(s) masked');
  }
  if (r.duplicates) parts.push(r.duplicates + ' id collision(s) kept apart');
  if (r.truncated) parts.push(r.truncated + ' truncated');
  let line =
    'Indexed ' +
    (s.sources || 0) +
    ' conversations · ' +
    (s.messages || 0) +
    ' messages · ' +
    (s.chunks || 0) +
    ' chunks';
  line += '\n' + style.dim(parts.join(' · ') + ' · ' + fmtBytes(s.bytes || 0) + ' · ' + (r.ms / 1000).toFixed(1) + 's');
  if (r.embedSkipped) {
    const shards = Array.isArray(r.embedSkipped.shards) ? r.embedSkipped.shards.join(', ') : '';
    line +=
      '\n' +
      (r.embedSkipped.message
        ? style.warn('Embedding skipped: ' + r.embedSkipped.message + '.')
        : style.dim('Embedding skipped: sharded embedding is running (' + shards + '); this run only indexed.'));
  }
  if (r.stopped) {
    line += '\n' + style.warn('Stopped early: ' + r.stopped.message);
  }
  if (r.images && r.images.seen) {
    line +=
      '\n' +
      style.dim(
        'Images: ' +
          r.images.stored +
          ' new in the image store (' +
          fmtBytes(r.images.bytes || 0) +
          ') · ' +
          r.images.existed +
          ' already there' +
          (r.images.failed ? ' · ' + r.images.failed + ' could not be written' : ''),
      );
  }
  if (r.raw && !r.raw.skipped) line += '\n' + style.dim('Raw layer: ' + convRawText(r.raw));
  if (r.backup) line += '\n' + convBackupText(r.backup);
  if (r.deferred) {
    const why = Object.keys(r.deferredReasons || {})
      .map((k) => r.deferredReasons[k] + ' ' + (CONV_DEFER_WHY[k] || k))
      .join(', ');
    line += '\n' + style.dim('Deferred to a later run: ' + r.deferred + ' (' + why + ')');
    r.deferredSources
      .filter((g) => g.reason === 'too-large')
      .forEach((g) => (line += '\n' + style.warn('· ' + convTooLargeLine(g))));
  }
  if (r.coverage && r.coverage.missing) {
    line += '\n' + style.dim('Not in the index yet: ' + convGapText(r.coverage));
  }
  const vecLine = convVectorsLine(r, false);
  if (vecLine) {
    line += '\n' + vecLine;
    const refLine = convEmbedRefusedLine(r.embedRefused);
    if (refLine) line += '\n' + refLine;
  } else {
    // Embed-less passes must not claim there are no vectors at all: the previous embedding
    // survives, only chunks born in THIS pass are missing theirs.
    const st = _convindex.status(ctx);
    line +=
      '\n' +
      style.dim(
        st.vectorChunks
          ? 'Vectors kept from the last --embed pass: ' +
              st.vectorChunks +
              '/' +
              (s.chunks || 0) +
              ' chunks (' +
              st.coverage +
              '%) — rerun with --embed to cover new chunks.'
          : 'No vectors yet — `keyflip conv index --embed` enables semantic + hybrid search.',
      );
  }
  if (r.writes) {
    line +=
      '\n' +
      style.dim(
        'Writes: ' +
          r.writes.totalEvents +
          ' event(s) · ' +
          r.writes.totalBlobs +
          ' blob(s) (' +
          r.writes.indexed +
          ' scanned, ' +
          r.writes.reused +
          ' reused)',
      );
  }
  if (r.truncated) {
    line +=
      '\n' +
      style.warn('· ' + r.truncated + ' source(s) truncated by the source budget (' + r.candidateSources + ' kept)');
  }
  if (r.errors && r.errors.length) {
    line +=
      '\n' +
      style.warn('· ' + r.errors.length + ' source(s) skipped') +
      '\n' +
      r.errors
        .slice(0, 5)
        .map(function (e) {
          return '    ' + e.path + ': ' + e.error;
        })
        .join('\n');
  }
  // Degraded reads: the chats were indexed, but part of the store could not be trusted. Distinct
  // from the skips above, which cost conversations.
  if (r.warnings && r.warnings.length) {
    line +=
      '\n' +
      style.warn('· ' + r.warnings.length + ' store(s) read with a warning') +
      '\n' +
      r.warnings
        .slice(0, 5)
        .map(function (w) {
          return '    ' + (w.path ? w.path + ': ' : '') + w.error;
        })
        .join('\n');
  }
  return line;
}
const cmdRetention = makeCmdRetention({
  fail,
  getJsonMode: () => JSON_MODE,
  getStyle: () => style,
  jsonOut,
  print,
  withLock,
});
const cmdConvWrites = makeCmdConvWrites({
  fail,
  flagVal,
  getJsonMode: () => JSON_MODE,
  getStyle: () => style,
  jsonOut,
  positionals,
  print,
});
const cmdConvWhy = makeCmdConvWhy({
  fail,
  flagVal,
  getJsonMode: () => JSON_MODE,
  getStyle: () => style,
  jsonOut,
  positionals,
  print,
});
// `keyflip conv verify [--app X] [--no-subagents] [--deep] [--json]` (FAB-2914 D4): per app, what was discovered and how much of it
// the index (and its raw layer) holds; per conversation, the gaps. Ids and counts only, never text. Exit 1 on a gap, or on
// a store that could not be read (named by its path);
// a session being written right now, and one too large to read but unchanged since it was indexed, are listed with the
// reason and are no gap.
const VERIFY_GAP_LIST = 40;
function convBackupText(r) {
  if (!r.ok) return style.warn('⚠ No backup of the conversations: ' + r.reason);
  const lines = [
    style.ok('✅') +
      ' Backup ' +
      r.name +
      ': ' +
      r.conversations +
      ' conversations, ' +
      fmtBytes(r.bytes) +
      ' in ' +
      r.files +
      ' files (' +
      fmtBytes(r.copiedBytes) +
      ' new)',
  ];
  if (!r.links) lines.push(style.dim('   this disk has no hard links: every backup is a full copy, and two are kept'));
  if (r.sameDisk)
    lines.push(style.warn('   it is on the same disk as the index: it helps with a damaged index, not a broken disk'));
  if (r.pruned.length) lines.push(style.dim('   older ones removed: ' + r.pruned.join(', ')));
  if (r.repaired.length)
    lines.push(style.dim('   ' + r.repaired.length + ' file(s) had gone bad on the backup disk and were copied again'));
  if (r.damagedHere.length) {
    lines.push(
      style.warn('   ' + r.damagedHere.length + ' file(s) are damaged here; the backup keeps the good copies:'),
    );
    r.damagedHere.slice(0, 5).forEach((f) => lines.push('     ' + f));
    lines.push('   `keyflip conv restore` puts them back');
  }
  if (r.lost) lines.push(...convLossLines(r.lost));
  return lines.join('\n');
}

// What an older backup holds and the newest one does not (src/convloss.js).
function convLossText(lost) {
  const what = [lost.chats && lost.chats + ' conversation(s)', lost.files && lost.files + ' file(s)'].filter(Boolean);
  return what.join(' and ') + ' of ' + lost.from.join(', ') + ' are not in it, or not whole';
}
function convLossLines(lost) {
  return [
    style.warn('⚠ ' + convLossText(lost) + '. That backup stays:'),
    ...lost.some.map((s) => '     ' + s),
    '   `keyflip conv restore` takes it back; `keyflip conv backup --accept-loss` lets it go',
  ];
}

// `keyflip conv backup` and `keyflip conv restore` (src/convbackup.js).
function cmdConvBackup(ctx, sub, args) {
  const has = (flag) => args.indexOf(flag) !== -1;
  const to = flagVal(args, sub === 'restore' ? '--from' : '--to') || undefined;
  const name = positionals(args, CONV_VALUE_FLAGS)[0];
  try {
    if (sub === 'restore') {
      const r = _convbackup.restore(ctx, { to: to, name: name, confirm: has('--confirm') });
      if (!r.ok) process.exitCode = 1;
      if (JSON_MODE) return jsonOut({ restore: r });
      if (!r.ok) return fail(r.reason);
      const what =
        r.name + ' (' + r.conversations + ' conversations, ' + r.files + ' files, ' + fmtBytes(r.bytes) + ')';
      const newer = r.newer.length
        ? 'It is not the newest: ' + r.newer.join(', ') + ' lost something. What they have beyond it comes along.'
        : '';
      if (!r.confirmed) {
        print('Would put back the backup ' + what + '.');
        if (newer) print(newer);
        if (r.lost) print(convLossText(r.lost) + '.');
        if (r.damaged) print(r.damaged + ' file(s) here are damaged; they would come from the backup.');
        return print('Nothing was changed. Run again with --confirm; the index that is here now stays beside it.');
      }
      print(style.ok('✅') + ' The backup ' + what + ' is back.');
      if (newer) print('   ' + newer);
      if (r.damaged) print('   ' + r.damaged + ' damaged file(s) here were replaced; they are kept beside the index');
      if (r.aside) print('   the index it replaced: ' + r.aside);
      if (r.brought) print('   ' + r.brought + ' conversation(s) that were newer here were taken over from it');
      if (r.unreadable.length)
        print(
          style.warn('   ' + r.unreadable.length + ' file(s) are damaged in every backup: ') +
            r.unreadable.slice(0, 5).join(', '),
        );
      if (r.onlyHere) print('   ' + r.onlyHere + ' conversation(s) of that one are damaged and in no backup');
      return print(style.dim('   the next `keyflip conv index --embed` makes the missing vectors'));
    }
    if (has('--list')) {
      const all = _convbackup.list(ctx, { to: to });
      if (JSON_MODE) return jsonOut({ backups: all });
      if (!all.length) return print('No backup yet.');
      return all.forEach((b) =>
        print('  ' + b.name + '  ' + b.conversations + ' conversations · ' + fmtBytes(b.bytes) + ' · ' + b.path),
      );
    }
    if (has('--check')) {
      const r = _convbackup.check(ctx, { to: to, name: name, quick: has('--quick') });
      if (!r.ok) process.exitCode = 1;
      if (JSON_MODE) return jsonOut({ check: r });
      const said = r.files + ' files, ' + r.conversations + ' conversations, ' + r.messages + ' messages read from it';
      if (r.ok) {
        print(style.ok('✅') + ' Backup ' + r.name + ' is whole: ' + said);
        return r.lost ? convLossLines(r.lost).forEach((l) => print(l)) : undefined;
      }
      print(style.err('❌') + ' Backup ' + r.name + ' is not whole: ' + said);
      const wrong = r.bad.concat(r.unreadable);
      wrong.slice(0, VERIFY_GAP_LIST).forEach((l) => print('   ' + l));
      if (wrong.length > VERIFY_GAP_LIST) print(style.dim('   … ' + (wrong.length - VERIFY_GAP_LIST) + ' more'));
      return print(
        style.dim('   the next backups find and replace these copies; `keyflip conv backup --fresh` does it now'),
      );
    }
    const r = _convbackup.create(ctx, {
      to: to,
      vectors: !has('--no-vectors'),
      fresh: has('--fresh'),
      acceptLoss: has('--accept-loss'),
    });
    if (!to) _convbackup.note(ctx, r);
    if (!r.ok) process.exitCode = 1;
    if (JSON_MODE) return jsonOut({ backup: r });
    return print(convBackupText(r));
  } catch (e) {
    if (e instanceof _convbackup.BackupError) return fail(e.message);
    throw e;
  }
}

function cmdConvVerify(ctx, args, f) {
  const deep = args.indexOf('--deep') !== -1;
  const r = _convverify.verify(ctx, { apps: f.apps, excludeSubagents: f.excludeSubagents, deep: deep });
  if (!r.ok) process.exitCode = 1;
  if (JSON_MODE) return jsonOut({ verify: r });
  const cols = ['discovered', 'inIndex', 'inRaw', 'deferred', 'unreadable', 'empty', 'gaps'];
  const head = ['app'.padEnd(20)].concat([
    'discovered',
    'in index',
    'in raw',
    'deferred',
    'unreadable',
    'empty',
    'gaps',
  ]);
  print(
    'Conversation index completeness' +
      (f.apps && f.apps.length ? ' (' + f.apps.join(', ') + ')' : '') +
      (deep ? ' · every source read again' : '') +
      (r.raw === 'off' ? ' · raw layer off' : ''),
  );
  print('  ' + head.map((h, i) => (i ? h.padStart(11) : h)).join(''));
  const line = (name, c) =>
    print('  ' + String(name).padEnd(20) + cols.map((k) => String(c[k] || 0).padStart(11)).join(''));
  Object.keys(r.apps)
    .sort()
    .forEach((app) => line(app, r.apps[app]));
  line('total', r.totals);
  if (r.totals.live) {
    print(style.dim('  ' + r.totals.live + ' live transcript(s) verified up to their indexed prefix.'));
  }
  if (r.indexOnly)
    print(
      style.dim(
        '  ' +
          r.indexOnly +
          ' more conversation(s) only the index holds (their source is gone' +
          (r.stores.length ? ' or was not read).' : ').'),
      ),
    );
  if (r.leftOut.length) {
    const LEFT_OUT = {
      writing: 'written in the last minutes, the next `keyflip conv index` picks it up',
      'too-large': 'too large to read again, unchanged since it was indexed',
    };
    print('  ' + r.totals.leftOut + ' conversation(s) left out of this check:');
    r.leftOut.slice(0, VERIFY_GAP_LIST).forEach((g) => {
      print('  ' + g.id + '  ' + LEFT_OUT[g.reason] + (g.error ? style.dim('  (' + g.error + ')') : ''));
    });
    const rest = r.totals.leftOut - Math.min(r.leftOut.length, VERIFY_GAP_LIST);
    if (rest > 0) print(style.dim('  … and ' + rest + ' more.'));
  }
  if (r.stores.length) {
    print(
      style.warn('⚠') + ' ' + r.stores.length + ' store(s) not read, or not all of it; what is missing is not known:',
    );
    r.stores.slice(0, VERIFY_GAP_LIST).forEach((s) => {
      print('  ' + s.app + '  ' + s.path + style.dim('  (' + (s.part ? 'in part: ' : '') + s.error + ')'));
    });
    const rest = r.stores.length - VERIFY_GAP_LIST;
    if (rest > 0) print(style.dim('  … and ' + rest + ' more (--json lists them).'));
    if (!r.totals.gaps && !r.gaps.length) return;
  }
  if (r.damagedMeta) {
    r.damagedMeta.forEach((file) => print(style.warn('⚠') + ' this list of conversations is gone or damaged: ' + file));
    print(
      style.dim(
        '  `keyflip conv index` writes it again from what is left; `keyflip conv restore` brings back a backup',
      ),
    );
    if (!r.gaps.length) return;
  }
  if (r.ok) {
    print(
      style.ok('✅') +
        (r.totals.leftOut
          ? ' every other discovered source is in the index.'
          : ' every discovered source is in the index.'),
    );
    return;
  }
  print(
    style.warn('⚠') +
      ' ' +
      (r.gaps.length + r.gapsDropped) +
      ' conversation(s) with a gap: ' +
      Object.keys(r.gapKinds)
        .map((k) => k + ' ' + r.gapKinds[k])
        .join(', '),
  );
  r.gaps.slice(0, VERIFY_GAP_LIST).forEach((g) => {
    const nums = [];
    if (g.messages)
      nums.push('messages ' + g.messages.source + ' in the source, ' + g.messages.index + ' in the index');
    if (g.images) nums.push('images ' + g.images.source + '/' + g.images.index);
    if (g.imagesNotStored) nums.push(g.imagesNotStored + ' image(s) not in the store');
    if (g.raw) nums.push('raw items missing ' + g.raw.missing + ' of ' + g.raw.items);
    if (g.deferred) nums.push('deferred: ' + g.deferred);
    if (g.error) nums.push(g.error);
    if (g.tooLarge) nums.push(convIndexedToText(g.indexedTo));
    if (g.damaged) nums.push('damaged: `keyflip conv restore` brings back what a backup has');
    if (g.gone) nums.push('its source is gone');
    print('  ' + g.id + '  ' + g.kinds.join(',') + (nums.length ? style.dim('  (' + nums.join('; ') + ')') : ''));
  });
  const more = r.gaps.length - Math.min(r.gaps.length, VERIFY_GAP_LIST) + r.gapsDropped;
  if (more > 0) print(style.dim('  … and ' + more + ' more (--json lists up to ' + _convverify.MAX_GAPS + ').'));
  if (r.gaps.some((g) => g.gone))
    print(
      style.dim('  What an index lost of a conversation whose source is gone comes back only from a backup of it.'),
    );
  if (r.gaps.some((g) => !g.gone))
    print(style.dim('  Fill the index: keyflip conv index   ·   then check again: keyflip conv verify'));
}

// The line of `conv status` for a Warp file on this Mac whose copy is missing or behind.
function convLocalCopyText(c) {
  const name = c.store === 'stable' ? 'Warp' : 'Warp ' + c.store[0].toUpperCase() + c.store.slice(1);
  return (
    (c.state === 'missing'
      ? name + ': the chats on this Mac are not copied yet, so no scan has them: run `'
      : name + "'s file is newer than keyflip's copy (Warp up to " + convWhen(c.upTo) + ' ago): run `') +
    c.run +
    '`'
  );
}

// The copies that `conv pull` found and could not read.
function convDamagedText(files) {
  if (!files || !files.length) return '';
  return (
    files.map((file) => '\n  ' + style.warn('left as it is, this copy cannot be read: ' + file)).join('') +
    '\n  move such a file away and run it again to copy the chat anew'
  );
}

// The copies of forgotten chats that `conv pull` left in their place.
function convNotMovedText(left) {
  return (left || [])
    .map((l) => '\n  ' + style.warn('a copy of a forgotten chat is still there: ' + l.file + ' (' + l.reason + ')'))
    .join('');
}

function convLocalPullText(r) {
  const name = 'warp on this Mac' + (r.store === 'stable' ? '' : ' (' + r.store + ')') + ': ';
  if (r.error) return name + style.warn(r.error) + '\n  the chats copied before stay readable';
  return (
    name +
    r.chats +
    (r.unchanged ? ' chats, unchanged since the last copy' : ' chats copied') +
    (r.partial ? ', ' + r.partial + ' of them in part only' : '') +
    (r.older ? ', ' + r.older + ' more stay readable from earlier copies' : '') +
    (r.leftOut ? '\n  ' + style.warn('left out because they could not be read: ' + r.leftOut) : '') +
    (r.warning ? '\n  ' + style.warn(r.warning) : '') +
    convDamagedText(r.damaged) +
    convNotMovedText(r.notMoved)
  );
}

// Copy the chats in Warp's file on this Mac (only when `--app warp` asks by name, because macOS may open a window), and
// those of Warp's and Factory's cloud. An app without a key is skipped, and it is an error only when it was asked for
// by name and gave nothing else, or when no app has one.
async function cmdConvPull(ctx, args, f) {
  const max = convInt(args, '--limit', 500, 1, 100000);
  if (!max.ok) return fail(max.error);
  const other = f.apps.find((a) => _cloudchats.APPS.indexOf(a) === -1);
  if (other) return fail("conv pull: no cloud chats for '" + other + "' (use --app warp or --app droid)");
  const report = {};
  let bad = 0;
  let keys = 0;
  const forgotten = _convindex.forgottenChats(ctx);
  const local =
    f.apps.indexOf('warp') === -1
      ? []
      : await _warpcopy.pull(ctx, {
          forgotten: forgotten,
          onOpen: () =>
            process.stderr.write("Reading Warp's file; if macOS asks about data from other apps, click Allow.\n"),
        });
  bad += local.filter((r) => r.error || r.damaged || r.notMoved).length;
  for (const app of _cloudchats.APPS) {
    if (f.apps.length && f.apps.indexOf(app) === -1) continue;
    const env = _cloudchats.KEY_ENV[app];
    const file = flagVal(args, '--' + app + '-key-file');
    let key;
    try {
      key = file ? _keyfile.read(file) : registerSecret(String(process.env[env] || '').trim());
    } catch (e) {
      report[app] = { error: e.message };
      bad++;
      continue;
    }
    if (!key) {
      report[app] = { skipped: 'no key: set ' + env + ' or pass --' + app + '-key-file <path>' };
      if (f.apps.length && !(app === 'warp' && local.length)) bad++;
      continue;
    }
    keys++;
    const net = { key: key, fetch: globalThis.fetch, team: flagVal(args, '--warp-team') || null };
    let told = Date.now();
    const onProgress = function (done, total) {
      if (JSON_MODE || Date.now() - told < 5000) return;
      told = Date.now();
      process.stderr.write(app + ': ' + done + ' of ' + total + '\n');
    };
    try {
      const r = (report[app] = await _cloudchats.pull(ctx, app, net, {
        sinceMs: f.sinceMs || _convindex.parseSince('21d'),
        limit: max.value,
        forgotten: forgotten,
        onProgress: onProgress,
      }));
      // The copies are not up to date, and a caller should know.
      if (r.stopped || r.kept || r.failed || r.unread || r.notMoved.length) bad++;
    } catch (e) {
      if (lock.isBusy(e)) {
        bad++;
        report[app] = { error: e.message };
        continue;
      }
      if (!(e instanceof _cloudchats.CloudError)) throw e;
      bad++;
      report[app] = { error: 'the list of chats could not be read: ' + e.message };
      if (e.status === 401) report[app].hint = 'the key was refused; make a new one in the settings of ' + app;
      if (e.status === 403 && app === 'droid')
        report[app].hint = 'Factory opens its Sessions API for selected organizations only; ask Factory to enable it';
    }
  }
  if (bad || !(keys || local.length)) process.exitCode = 1;
  if (JSON_MODE) return jsonOut({ pull: report, local: local });
  local.forEach((r) => print(convLocalPullText(r)));
  Object.keys(report).forEach(function (app) {
    const r = report[app];
    if (r.skipped) return print(app + (local.length ? "'s cloud" : '') + ': skipped, ' + r.skipped);
    if (r.error) return print(app + ': ' + style.warn(r.error) + (r.hint ? '\n  ' + r.hint : ''));
    print(
      app +
        ': ' +
        r.saved +
        ' copied, ' +
        r.unchanged +
        ' unchanged' +
        (r.forgotten ? ', ' + r.forgotten + ' forgotten' : '') +
        (r.partial
          ? ', ' + r.partial + ' with the prompt only' + (r.unread ? ' (' + r.unread + ' could not be read)' : '')
          : '') +
        (r.kept ? ', ' + r.kept + ' changed but could not be read whole (the older copy stays)' : '') +
        (r.empty ? ', ' + r.empty + ' without messages' : '') +
        (r.failed ? ', ' + r.failed + ' could not be read' : '') +
        (r.invalid ? ', ' + r.invalid + ' item(s) of the list name no chat' : '') +
        (r.more ? ' · more are waiting: run it again' : '') +
        (r.stopped
          ? '\n  ' + style.warn('stopped: ' + r.stopped) + ', ' + r.left + ' not asked for; run it again'
          : '') +
        convDamagedText(r.damaged) +
        convNotMovedText(r.notMoved),
    );
  });
}

async function cmdConv(ctx, rest) {
  const own = ownArgs(rest); // after a bare `--` comes the text of a search
  if (own.indexOf('--help') !== -1 || own.indexOf('-h') !== -1 || rest[0] === 'help') {
    return print(CONV_USAGE);
  }
  const put = _convbackup.recover(ctx);
  if (put) process.stderr.write('A restore of the conversations that was cut off is finished now.\n');
  if (rest[0] === 'writes' || rest[0] === 'file') return cmdConvWrites(ctx, rest);
  if (rest[0] === 'why' || rest[0] === 'score') return cmdConvWhy(ctx, rest);
  const first = rest[0];
  const sub = CONV_SUBS.indexOf(first) !== -1 ? first : 'list';
  let args = CONV_SUBS.indexOf(first) !== -1 ? rest.slice(1) : rest;
  let query = '';
  if (sub === 'search' || sub === 'context') {
    const asked = _convquery.splitQuery(args, CONV_VALUE_FLAGS);
    args = asked.options;
    query = asked.query;
  }
  const f = convFilter(args);
  if (f.error) return fail(f.error);
  const limit = convInt(
    args,
    '--limit',
    sub === 'search' ? 10 : 20,
    1,
    sub === 'feed' || sub === 'pull' ? 100000 : 500,
  );
  if (!limit.ok) return fail(limit.error);
  const perConv = convInt(args, '--per-conv', 1, 1, 20);
  if (!perConv.ok) return fail(perConv.error);

  if (sub === 'list') {
    const cat = _convindex.catalog(ctx, f);
    if (!cat.indexed)
      print(style.dim('· no index yet — this pass parsed every transcript; `keyflip conv index` makes it fast.'));
    const rows = cat.conversations.slice(0, limit.value);
    if (JSON_MODE)
      return jsonOut({
        indexed: cat.indexed,
        builtAt: cat.builtAt,
        conversations: rows,
        total: cat.conversations.length,
        errors: cat.errors,
      });
    if (!rows.length) {
      return print(
        cat.conversations.length === 0
          ? 'No conversations found in any tool on this machine yet.'
          : 'No conversation matches those filters.',
      );
    }
    print('Conversations (' + cat.conversations.length + (cat.indexed ? ', from the index' : '') + '):');
    let anyInferred = false;
    rows.forEach(function (r) {
      const id = String(r.id || '')
        .split(':')
        .pop()
        .slice(0, 8);
      const msgs = (r.counts && r.counts.messages) || 0;
      const acct = convAccountCell(r);
      if (acct.indexOf('*') !== -1) anyInferred = true;
      const appLabel = String(r.app || '?') + (r.surface === 'subagent' ? ' (subagent)' : '');
      print(
        '  ' +
          id.padEnd(9) +
          ' ' +
          appLabel.padEnd(8) +
          ' ' +
          convWhen(r.updatedAt).padStart(4) +
          '  ' +
          String(msgs).padStart(6) +
          ' msg  ' +
          acct +
          convClip(r.title, 78),
      );
    });
    if (anyInferred) print(style.dim('  * inferred from the switch timeline — `keyflip conv show <id>` says why.'));
    print('\n' + style.dim('Read one: keyflip conv show <id>   ·   search: keyflip conv search "<query>"'));
    return;
  }

  if (sub === 'verify') return cmdConvVerify(ctx, args, f);

  if (sub === 'backup' || sub === 'restore') return cmdConvBackup(ctx, sub, args);

  if (sub === 'pull') return cmdConvPull(ctx, args, f);

  if (sub === 'feed') {
    const minTurns = convInt(args, '--min-turns', 1, 1, 1000);
    if (!minTurns.ok) return fail(minTurns.error);
    const max = convInt(args, '--limit', 500, 1, 100000);
    if (!max.ok) return fail(max.error);
    const r = _convfeed.feed(
      ctx,
      {
        apps: f.apps,
        sinceMs: f.sinceMs || _convindex.parseSince('21d'),
        cwd: f.cwd,
        minTurns: minTurns.value,
        limit: max.value,
        subagents: args.indexOf('--subagents') !== -1,
        scripted: args.indexOf('--scripted') !== -1,
      },
      (row) => process.stdout.write(JSON.stringify(row) + '\n'),
    );
    process.stderr.write(JSON.stringify({ feed: r }) + '\n');
    return;
  }

  if (sub === 'status') {
    const st = _convindex.status(ctx);
    const orphanRawRows = _convforget.countOrphanRawRows(ctx);
    st.backup = _convbackup.status(ctx);
    st.orphanRawRows = orphanRawRows;
    if (st.raw) st.raw.orphanRows = orphanRawRows;
    if (JSON_MODE) return jsonOut(st);
    const copyLines = st.localCopies
      .filter((c) => c.state !== 'current')
      .map((c) => '  ' + style.warn(convLocalCopyText(c)));
    if (!st.exists) {
      print('No conversation index yet.');
      copyLines.forEach((l) => print(l));
      if (st.embedPaused) print('  ' + style.warn('embedding: paused') + ' (`keyflip conv index --resume` lifts it)');
      print('  profanity filter: ' + st.profanityFilter);
      print('  profanity model:  ' + (st.profanityModel || 'off'));
      print('  build it: ' + style.bold('keyflip conv index') + '   (add --embed for semantic search)');
      return;
    }
    const s = st.stats || {};
    print('Conversation index · ' + st.dir);
    print(
      '  built ' +
        convWhen(st.builtAt) +
        ' ago · ' +
        (s.sources || 0) +
        ' conversations · ' +
        (s.messages || 0) +
        ' messages',
    );
    print('  ' + (s.chunks || 0) + ' chunks · ' + fmtBytes(s.bytes || 0));
    if (st.backup) {
      const when = st.backup.lastOk ? convWhen(st.backup.lastOk) + ' ago' : 'none yet';
      const bad = st.backup.late || st.backup.error || st.backup.lost || st.backup.damagedHere;
      print('  backup: ' + (bad ? style.warn(when) : when) + (st.backup.error ? ' · ' + st.backup.error : ''));
      if (st.backup.lost) convLossLines(st.backup.lost).forEach((l) => print('  ' + l));
    }
    if (st.scan) {
      const sc = st.scan;
      print(
        '  sources (last scan ' +
          (sc.at ? convWhen(sc.at) + ' ago' : 'unknown') +
          (sc.filter ? ', --app ' + sc.filter.join(',') : '') +
          (sc.stopped ? ', stopped: ' + sc.stopped : '') +
          '): ' +
          sc.discovered +
          ' discovered · ' +
          sc.inIndex +
          ' in the index · ' +
          sc.missing +
          ' not' +
          (sc.live ? ' · ' + sc.live + ' live' : '') +
          (sc.truncated ? ' · ' + sc.truncated + ' over the discovery budget' : ''),
      );
      if (sc.missing) print('    ' + style.warn('not in the index: ' + convGapText(sc)));
      sc.tooLarge.forEach((g) => print('    ' + style.warn(convTooLargeLine(g))));
      if (sc.pending.total) {
        print(
          '    ' +
            style.dim(
              'deferred: ' +
                sc.pending.total +
                ' (' +
                Object.keys(sc.pending)
                  .filter((k) => k !== 'total')
                  .map((k) => sc.pending[k] + ' ' + (CONV_DEFER_WHY[k] || k))
                  .join(', ') +
                ')',
            ),
        );
      }
    }
    copyLines.forEach((l) => print(l));
    if (st.raw) {
      // FAB-2914 D2: the raw layer (searched with --raw).
      print(
        '  raw layer: ' +
          st.raw.sources +
          ' conversations · ' +
          st.raw.chunks +
          ' chunks · ' +
          fmtBytes(st.raw.bytes || 0) +
          ' · ' +
          st.raw.items +
          ' items (' +
          st.raw.owned +
          ' stored here, the rest shared) · ' +
          (st.raw.redacted || 0) +
          ' value(s) scrubbed',
      );
      if (st.raw.embedding) print('    ' + convRawVectorsText(st.raw.embedding));
      if (st.raw.orphanRows > 0) {
        print(
          '    ' +
            style.warn(st.raw.orphanRows + ' raw row(s) have neither a main row nor a source file (not removed)'),
        );
      }
      if (st.raw.spaces && st.raw.spaces.length) {
        st.raw.spaces.forEach(function (sp) {
          const tags = [];
          if (sp.searchActive) tags.push('search');
          if (sp.isBuild) tags.push('build');
          if (sp.isLegacy) tags.push('legacy');
          print(
            '    raw space ' +
              (sp.model || '?') +
              ' @ ' +
              (sp.host || '?') +
              (sp.dims ? ' (dim ' + sp.dims + ')' : '') +
              ' · ' +
              sp.embeddedChunks +
              '/' +
              sp.totalChunks +
              ' chunks (' +
              sp.coverage +
              '%) · float16 · ' +
              fmtBytes(sp.bytes || 0) +
              (tags.length ? ' [' + tags.join(', ') + ']' : ''),
          );
        });
      }
    }
    print('  profanity filter: ' + st.profanityFilter + ' · ' + (st.profanityMasked || 0) + ' chunk(s) masked');
    print(
      '  profanity model:  ' +
        (st.profanityModel || 'off') +
        (st.profanityModel && st.profanityModel !== 'off'
          ? ' · ' + (st.profanityModelMasked || 0) + ' extra chunk(s) masked'
          : ''),
    );
    if (st.embedPaused) print('  ' + style.warn('embedding: paused') + ' (`keyflip conv index --resume` lifts it)');
    if (st.rescrub && st.rescrub.status === 'partial') {
      print(
        '  ' +
          style.warn('rescrub: partial') +
          ' (' +
          (st.rescrub.filesScanned || 0) +
          ' files scanned) — rerun `keyflip conv index --rescrub` to finish',
      );
    }
    if (st.embedding) {
      print(
        '  embeddings: ' +
          st.vectorChunks +
          '/' +
          (s.chunks || 0) +
          ' chunks (' +
          st.coverage +
          '%) · ' +
          st.embedding.model +
          ' @ ' +
          st.embedding.host,
      );
      if (st.staleVectorChunks) {
        print(
          '    ' +
            style.dim(
              st.staleVectorChunks +
                ' chunk(s) on disk from previous model (' +
                (st.staleModel || 'older space') +
                ') awaiting incremental replacement',
            ),
        );
      }
      if (st.backgroundEmbed && st.backgroundEmbed.running) {
        print(
          '    ' +
            style.dim(
              'background re-embedding running (pid ' +
                st.backgroundEmbed.pid +
                (st.backgroundEmbed.total
                  ? ' · ' + st.backgroundEmbed.done + '/' + st.backgroundEmbed.total + ' sources'
                  : '') +
                ')',
            ),
        );
      }
    } else print('  embeddings: none — `keyflip conv index --embed` turns on semantic/hybrid search');
    if (st.imageVectors && (st.imageVectors.stored || st.imageVectors.embedded)) {
      const iv = st.imageVectors;
      print(
        '  images: ' +
          iv.stored +
          ' stored · ' +
          iv.embedded +
          ' embedded · ' +
          iv.refused +
          ' refused · ' +
          (iv.quarantined || 0) +
          ' quarantined · ' +
          iv.waiting +
          ' waiting · ' +
          fmtBytes(iv.bytes || 0) +
          (iv.dims ? ' · ' + iv.model + ' (' + iv.dims + 'd)' : ''),
      );
      if (iv.lastRun)
        print(
          style.dim(
            '    last image run ' +
              convWhen(iv.lastRun.at) +
              ' ago' +
              (iv.lastRun.secondsPerImage != null ? ' · ' + iv.lastRun.secondsPerImage + 's/image' : '') +
              (iv.lastRun.stopped ? ' · stopped: ' + iv.lastRun.stopped : '') +
              (iv.lastRun.ok === false ? ' · failed' : ''),
          ),
        );
    }
    if (st.embedShards && st.embedShards.length) {
      st.embedShards.forEach(function (sh) {
        print(
          '    ' +
            style.dim(
              'shard ' +
                sh.shard +
                ' running (pid ' +
                sh.pid +
                ' · ' +
                (sh.done || 0) +
                '/' +
                (sh.total || 0) +
                ' sources)',
            ),
        );
      });
    }
    if (st.embedUrlStats) {
      const eu = st.embedUrlStats;
      print(
        '  ' +
          style.dim(
            'embed-url checks: ' +
              eu.checks +
              ' (' +
              eu.passed +
              ' passed, ' +
              eu.refused +
              ' refused, ' +
              eu.fallbacks +
              ' fallback)' +
              (eu.lastResult ? ' · last ' + eu.lastResult : ''),
          ),
      );
      if (eu.failures) print('    ' + style.dim(embedUrlFailureText(eu)));
    }
    if (st.pendingChunks > 0) {
      print(
        '  pending: ' +
          st.pendingChunks +
          ' chunk(s) across ' +
          st.pendingSources +
          ' conversation(s) (~' +
          st.pendingTokensEstimate +
          ' tokens)' +
          (st.embedRate > 0
            ? ' · rate ' + st.embedRate + ' chunks/h' + (st.embedEta ? ' · ETA ' + st.embedEta : '')
            : ' · rate 0 chunks/h'),
      );
    } else if (st.embedRate > 0) {
      print('  embed rate: ' + st.embedRate + ' chunks/h (last 60 min)');
    }
    if (st.spaces && st.spaces.length) {
      print(
        '  spaces (search policy: ' +
          ((st.searchSpace && st.searchSpace.policy) || 'auto') +
          (st.searchSpace && st.searchSpace.model ? ', active: ' + st.searchSpace.model : '') +
          (st.searchSpace && st.searchSpace.fallback ? ', falls back to ' + st.searchSpace.fallback : '') +
          '):',
      );
      st.spaces.forEach(function (sp) {
        const tags = [];
        if (sp.searchActive) tags.push('search');
        if (sp.isBuild) tags.push('build');
        if (sp.isLegacy) tags.push('legacy');
        let line =
          '    ' +
          (sp.model || '?') +
          ' @ ' +
          (sp.host || '?') +
          (sp.dims ? ' (dim ' + sp.dims + ')' : '') +
          ' · ' +
          sp.embeddedChunks +
          '/' +
          sp.totalChunks +
          ' chunks (' +
          sp.coverage +
          '%) · ' +
          fmtBytes(sp.bytes || 0) +
          (tags.length ? ' [' + tags.join(', ') + ']' : '');
        if (sp.isBuild) {
          line += ' · rate ' + (sp.embedRate || 0) + ' chunks/h';
          if (sp.embedEta) line += ' · ETA ' + sp.embedEta;
        }
        print(line);
      });
    }
    if (s.byApp) {
      print('  by app:');
      const appKeys = Object.keys(s.byApp).sort();
      const colWidth = appKeys.reduce(function (m, k) {
        return Math.max(m, k.length + 2);
      }, 10);
      appKeys.forEach(function (app) {
        const a = s.byApp[app];
        print(
          '    ' +
            app.padEnd(colWidth) +
            String(a.sources).padStart(5) +
            ' conv · ' +
            String(a.messages).padStart(7) +
            ' msg · ' +
            fmtBytes(a.bytes),
        );
      });
    }
    return;
  }

  if (sub === 'index') {
    if (
      args.indexOf('--embed-images') === -1 &&
      args.some((a) => a === '--only-hashes' || a.startsWith('--only-hashes='))
    ) {
      return fail('--only-hashes requires --embed-images');
    }
    if (args.indexOf('--spaces') !== -1) {
      const res = _convindex.listSpaces(ctx);
      if (JSON_MODE) return jsonOut(res);
      if (!res.exists) {
        print('No conversation index yet.');
        return;
      }
      const printLayer = function (label, rows) {
        print(label + ':');
        if (!rows || !rows.length) {
          print('  (none)');
          return;
        }
        rows.forEach(function (sp) {
          const tags = [];
          if (sp.searchActive) tags.push('search');
          if (sp.isBuild) tags.push('build');
          if (sp.isLegacy) tags.push('legacy');
          print(
            '  ' +
              (sp.store || sp.space) +
              ' · ' +
              (sp.model || '?') +
              ' @ ' +
              (sp.host || '?') +
              (sp.dims ? ' (dim ' + sp.dims + ')' : '') +
              ' · ' +
              sp.embeddedChunks +
              '/' +
              sp.totalChunks +
              ' chunks (' +
              sp.coverage +
              '%) · ' +
              fmtBytes(sp.bytes || 0) +
              (tags.length ? ' [' + tags.join(', ') + ']' : ''),
          );
        });
      };
      printLayer('Main vector spaces', res.main);
      printLayer('Raw vector spaces', res.raw);
      print('Total vector disk usage: ' + fmtBytes(res.totalBytes || 0));
      return;
    }
    // FAB-2914 D3 + FAB-3428: pause/resume all GPU embedding (main and raw layers).
    if (args.indexOf('--pause') !== -1) {
      const r = _convindex.embedPause(ctx, true);
      if (JSON_MODE)
        return jsonOut({
          embed: { paused: true, changed: r.changed },
          rawEmbed: { paused: true, changed: r.changed },
        });
      print(
        style.warn('Embedding paused (main and raw layers)') +
          ': no request goes to the embedding server; `conv index` keeps the lexical index current. `keyflip conv index --resume` lifts it.',
      );
      return;
    }
    if (args.indexOf('--resume') !== -1) {
      const r = _convindex.embedPause(ctx, false);
      if (args.indexOf('--embed-raw') === -1 && args.indexOf('--embed') === -1 && args.indexOf('--embed-only') === -1) {
        const raw = _convindex.rawStatus(ctx, _convindex.spaceOf({}, ctx));
        const e = raw && raw.embedding;
        if (JSON_MODE)
          return jsonOut({
            embed: { paused: false, changed: r.changed },
            rawEmbed: { paused: false, changed: r.changed, progress: e || null },
          });
        print(
          style.ok('Embedding resumed') +
            (r.changed ? '' : ' (it was not paused)') +
            ': the next ' +
            style.bold('keyflip conv index --embed') +
            ' or ' +
            style.bold('keyflip conv index --embed-raw') +
            ' continues' +
            (e ? ' at ' + e.vectorChunks + '/' + e.chunks + ' raw chunks.' : '.'),
        );
        return;
      }
    }
    if (args.indexOf('--export-embed-input') !== -1 || args.indexOf('--import-vectors') !== -1) {
      const layers = flagVals(args, '--layer');
      const layer = layers.length ? layers[layers.length - 1] : null;
      let r;
      try {
        if (args.indexOf('--export-embed-input') !== -1) {
          const outs = flagVals(args, '--out');
          const shards = flagVals(args, '--shard');
          const limit = convInt(args, '--limit', null, 1, 1000000000);
          if (!limit.ok) throw new Error(limit.error);
          r = _convindex.exportEmbedInput(ctx, {
            layer: layer,
            out: outs.length ? outs[outs.length - 1] : null,
            shard: shards.length ? shards[shards.length - 1] : null,
            limit: limit.value,
            gitleaks: args.indexOf('--no-gitleaks') === -1,
            // progress goes to stderr so --json on stdout stays one document
            onProgress: (p) =>
              process.stderr.write(
                style.dim(
                  new Date().toISOString() +
                    ' conv index --export-embed-input: ' +
                    p.produced +
                    ' chunk(s) masked, ' +
                    p.count +
                    ' written in ' +
                    p.files +
                    ' file(s)',
                ) + '\n',
              ),
          });
        } else {
          const dirs = flagVals(args, '--import-vectors');
          const sample = convInt(args, '--parity-sample', null, 1, 100000);
          if (!sample.ok) throw new Error(sample.error);
          const mins = flagVals(args, '--min-cos');
          const minCos = mins.length ? Number(mins[mins.length - 1]) : null;
          if (minCos !== null && !(minCos > 0 && minCos <= 1)) throw new Error('--min-cos must be a number in (0, 1]');
          r = await _convindex.importVectors(ctx, {
            layer: layer,
            dir: dirs[dirs.length - 1],
            paritySample: sample.value,
            minCos: minCos,
            dryRun: args.indexOf('--dry-run') !== -1,
          });
        }
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) jsonOut(r);
      else print(convExternalText(r));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (args.indexOf('--embed-images') !== -1) {
      let r;
      try {
        r = await convEmbedImages(ctx, args);
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) jsonOut(r);
      else print(convEmbedImagesText(r));
      if (!r.ok || r.error) process.exitCode = 1;
      return;
    }
    if (args.indexOf('--embed-raw') !== -1) {
      let r;
      try {
        r = await convEmbedRaw(ctx, args);
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) {
        jsonOut(r);
      } else {
        print(convEmbedRawText(r));
      }
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (args.indexOf('--rescrub') !== -1) {
      const maxRun = convInt(args, '--max-run-min', null, 0, 10080);
      if (!maxRun.ok) return fail(maxRun.error);
      const maxRss = convInt(args, '--max-rss-mb', null, 0, 262144);
      if (!maxRss.ok) return fail(maxRss.error);
      let r;
      try {
        r = await _convindex.rescrub(ctx, {
          dryRun: args.indexOf('--dry-run') !== -1,
          maxRunMinutes: maxRun.value != null ? maxRun.value : _cfg.get(ctx, 'conv.maxRunMinutes'),
          maxRssMb: maxRss.value != null ? maxRss.value : _cfg.get(ctx, 'conv.maxRssMb'),
          stopOnSignal: true,
          log: function (line) {
            print(style.dim(new Date().toISOString() + ' conv index --rescrub: ' + line));
          },
        });
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) {
        jsonOut(r);
      } else if (r.busy) {
        print(
          r.message || 'another conv index run is in progress (pid ' + (r.busyPid || '?') + '); this one did nothing',
        );
      } else {
        const lines = [
          (r.dryRun ? 'Rescrub dry-run: ' : 'Rescrub: ') +
            r.filesScanned +
            ' file(s) scanned · ' +
            r.filesChanged +
            ' file(s) ' +
            (r.dryRun ? 'would change' : 'changed') +
            ' · ' +
            r.valuesMasked +
            ' secret(s) ' +
            (r.dryRun ? 'found' : 'masked') +
            ' · ' +
            r.vectorsDropped +
            ' vector(s) ' +
            (r.dryRun ? 'would drop' : 'dropped'),
        ];
        const labelKeys = Object.keys(r.byLabel || {});
        if (labelKeys.length) {
          lines.push(style.dim('  labels: ' + labelKeys.map((k) => k + '=' + r.byLabel[k]).join(', ')));
        }
        if (r.stopped) {
          lines.push(style.warn('Stopped early: ' + r.stopped.message));
        }
        if (!r.dryRun && r.vectorsDropped > 0) {
          lines.push(style.dim('  re-embed updated sources: keyflip conv index --embed-only'));
        }
        if (r.errors && r.errors.length) {
          lines.push(style.warn('  ' + r.errors.length + ' error(s): ' + r.errors.map((e) => e.error).join('; ')));
        }
        print(lines.join('\n'));
      }
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (args.indexOf('--audit-embed-input') !== -1) {
      const rawLayer = flagVal(args, '--layer');
      const layer = rawLayer ? String(rawLayer).trim().toLowerCase() : 'main';
      if (layer !== 'main' && layer !== 'raw') return fail("unknown --layer '" + rawLayer + "' (expected main or raw)");
      const sample = convInt(args, '--sample', null, 1, 10000000);
      if (!sample.ok) return fail(sample.error);
      const remote = args.indexOf('--remote') !== -1 ? true : undefined;
      let r;
      try {
        r = await _convindex.auditEmbedInput(ctx, {
          layer: layer,
          remote: remote,
          sample: sample.value,
          gitleaksFindings: args.indexOf('--gitleaks-findings') !== -1,
          onProgress: (p) =>
            process.stderr.write(
              'audit progress: ' +
                p.chunksChecked +
                ' chunks, ' +
                p.dirty +
                ' not clean, ' +
                p.gitleaks +
                ' gitleaks\n',
            ),
        });
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) {
        jsonOut(r);
      } else {
        const lines = [
          'Embed input audit (' +
            r.layer +
            ', ' +
            (r.remote ? 'remote' : 'loopback') +
            ', PII ' +
            (r.maskPiiActive ? 'on' : 'off') +
            '): ' +
            r.chunksChecked +
            ' chunk(s) checked · ' +
            r.dirty +
            ' not clean',
        ];
        const maskedKeys = Object.keys(r.masked || {});
        lines.push(
          style.dim(
            '  masked: ' + (maskedKeys.length ? maskedKeys.map((k) => k + '=' + r.masked[k]).join(', ') : 'none'),
          ),
        );
        const dirtyKeys = Object.keys(r.dirtyByCategory || {});
        if (dirtyKeys.length) {
          lines.push(
            style.warn('  dirty categories: ' + dirtyKeys.map((k) => k + '=' + r.dirtyByCategory[k]).join(', ')),
          );
        }
        if (r.gitleaks === null) {
          lines.push(style.dim('  gitleaks: not on PATH'));
        } else if (r.gitleaks.error) {
          lines.push(style.warn('  gitleaks: ' + r.gitleaks.error));
        } else {
          const ruleKeys = Object.keys(r.gitleaks.byRule || {});
          lines.push(
            (r.gitleaks.total > 0 ? style.warn : style.dim)(
              '  gitleaks: ' +
                r.gitleaks.total +
                ' finding(s)' +
                (ruleKeys.length ? ' (' + ruleKeys.map((k) => k + '=' + r.gitleaks.byRule[k]).join(', ') + ')' : ''),
            ),
          );
          if (r.gitleaks.findingsDropped) {
            lines.push(style.dim('    (' + r.gitleaks.findingsDropped + ' more finding(s) counted but not listed)'));
          }
          (r.gitleaks.findings || []).forEach((f) => {
            lines.push(
              style.dim(
                '    ' +
                  f.ruleId +
                  ' chunk=' +
                  f.chunkId +
                  ' key=' +
                  (f.keyName || '-') +
                  ' shape=' +
                  f.shape +
                  ' marker=' +
                  (f.nearMarker ? 'yes' : 'no') +
                  ' x' +
                  f.count,
              ),
            );
          });
        }
        lines.push(
          style.dim(
            '  limits: person/company names are only masked when listed in conv.piiCustom; free-text secrets with no recognisable shape can still pass',
          ),
        );
        print(lines.join('\n'));
      }
      if (!r.ok) process.exitCode = 1;
      return;
    }
    // `--schedule` / `--unschedule` / `--schedule-status` put the index on a timer, so it stays
    // current without a `--watch` loop the user has to remember to keep alive. Same shape as
    // `keyflip refresh --schedule`: a flag, not a subcommand.
    if (args.indexOf('--schedule-status') !== -1) {
      const st = _schedule.status(ctx, { job: 'conv' });
      if (JSON_MODE) {
        jsonOut({ convIndexSchedule: st });
        return;
      }
      print(
        'Conversation index: ' +
          (st.installed
            ? style.ok('scheduled') + ' (' + st.kind + (st.path ? ', ' + st.path : '') + ')'
            : style.warn('not scheduled')),
      );
      if (st.installed) {
        const iv = st.recorded && st.recorded.interval;
        print(
          '  ' +
            style.dim(
              'runs `keyflip conv index --embed` every ' +
                (iv ? iv + ' min' : '30 min') +
                ' — search sees new chats without a rebuild.',
            ),
        );
        scheduleHealthLines(st).forEach(function (l) {
          print('  ' + l);
        });
      } else {
        print('  ' + style.dim('install it with: keyflip conv index --schedule [--interval N]'));
      }
      return;
    }
    if (args.indexOf('--unschedule') !== -1) {
      const r = _schedule.uninstall(ctx, { job: 'conv' });
      if (!r.ok && r.kind === 'unsupported') return fail('scheduling is macOS/Linux-only for now.');
      print(style.ok('✅') + ' conversation index ' + (r.existed === false ? 'was not scheduled.' : 'unscheduled.'));
      jsonOut({ convIndexSchedule: { installed: false } });
      return;
    }
    if (args.indexOf('--schedule') !== -1) {
      const ii = args.indexOf('--interval');
      const wanted = ii !== -1 ? parseInt(args[ii + 1], 10) : 30;
      const minutes = _schedule.intervalOf({ job: 'conv', interval: wanted });
      print(
        'This installs a ' +
          (ctx.platform === 'darwin' ? 'launchd agent' : 'crontab entry') +
          ' that runs ' +
          style.bold('keyflip conv index --embed') +
          ' every ' +
          minutes +
          ' min.',
      );
      print(
        style.dim(
          '  The pass is incremental: an unchanged conversation costs one stat(), and only new or changed chunks are embedded.',
        ),
      );
      print(style.dim('  It runs the local embedding model; it calls no cloud model and spends no quota.'));
      print(style.dim('  Remove with: keyflip conv index --unschedule.'));
      if (args.indexOf('-y') === -1 && args.indexOf('--force') === -1) {
        if (!process.stdin.isTTY) return fail('re-run with -y to confirm.');
        if (!(await confirm('Install the conversation-index schedule? [y/N] '))) {
          print('Cancelled.');
          return;
        }
      }
      const r = _schedule.install(ctx, {
        job: 'conv',
        interval: minutes,
        embed: args.indexOf('--no-embed') === -1,
      });
      if (!r.ok) return fail('could not schedule: ' + (r.reason || r.detail || 'unknown'));
      print(
        style.ok('✅') +
          ' scheduled the conversation index every ' +
          minutes +
          ' min (' +
          r.kind +
          '). ' +
          style.dim('Status: keyflip conv index --schedule-status'),
      );
      if (r.log)
        print(
          style.dim('  It logs to ' + r.log + ' — an unattended job you cannot read after it ran cannot be debugged.'),
        );
      return;
    }
    if (args.indexOf('--watch') !== -1) {
      // Continuous freshness: an incremental pass every N minutes. Embed-less watches keep the
      // lexical index current; --embed also covers new chunks (only when something changed, so an
      // idle night costs one manifest read, not an embedding pass).
      const ii = args.indexOf('--interval');
      const minutes = ii !== -1 ? Math.max(1, parseInt(args[ii + 1], 10) || 30) : 30;
      const embed = args.indexOf('--embed') !== -1;
      print(
        'Watching — re-indexing conversations every ' +
          minutes +
          ' min' +
          (embed ? ' (new chunks embedded via local Ollama)' : '') +
          '. Ctrl-C to stop.',
      );
      logmod.log('conv index --watch started (' + minutes + 'min, embed=' + embed + ')');
      const lockWaitMinutes = convWatchLockWaitMinutes(process.env.KEYFLIP_WATCH_LOCK_WAIT_MIN);
      for (;;) {
        try {
          await convWatchTick({
            build: function () {
              return convBuild(ctx, args, embed);
            },
            clock: function () {
              return new Date().toISOString();
            },
            sleep: sleep,
            waitMinutes: lockWaitMinutes,
            json: JSON_MODE,
            write: function (value) {
              if (JSON_MODE) jsonOut(value);
              else print(value);
            },
            onFailure: function (error) {
              logmod.log('conv watch tick failed: ' + ((error && error.message) || String(error)));
            },
          });
        } catch (e) {
          logmod.log('conv watch tick failed: ' + ((e && e.message) || String(e)));
        }
        await sleep(minutes * 60 * 1000);
      }
    }
    let r;
    try {
      const waitLock = validateConvWaitLock(args);
      if (waitLock) {
        r = await convShardWaitLoop({
          shard: waitLock.shard,
          waitMinutes: waitLock.waitMinutes,
          build: function () {
            return convBuild(ctx, args);
          },
          peekBuildLock: function () {
            return _convindex.peekLiveBuildLock(ctx);
          },
          write: function (line) {
            print(style.dim(new Date().toISOString() + ' conv index: ' + line));
          },
        });
      } else {
        r = await convBuild(ctx, args);
      }
    } catch (e) {
      return fail((e && e.message) || String(e));
    }
    if (JSON_MODE) jsonOut(r);
    else print(convReportText(ctx, r));
    const exitCode = convBuildExitCode(r);
    if (exitCode) process.exitCode = exitCode;
    return;
  }

  if (sub === 'profanity-model') {
    const pmSub = args[0] || 'status';
    const pmRest = args.slice(1);
    const configured = _profanity.normalizeModelId(_cfg.get(ctx, 'conv.profanityModel'));
    const threshold = _cfg.get(ctx, 'conv.profanityThreshold');
    const installed = _profanityModel.listInstalledModels(ctx);

    if (pmSub === 'status' || pmSub === 'list') {
      if (JSON_MODE) {
        return jsonOut({
          configured: configured,
          threshold: threshold,
          runtimeInstalled: _profanityModel.isRuntimeInstalled(ctx),
          installed: installed,
          catalog: _profanityModel.MODEL_CATALOG,
        });
      }
      print('Profanity classifier (stage 2):');
      print('  configured: ' + configured + '  (threshold ' + threshold + ')');
      print('  runtime:    ' + (_profanityModel.isRuntimeInstalled(ctx) ? 'installed' : 'not installed'));
      print('  installed:  ' + (installed.length ? installed.map((m) => m.id).join(', ') : 'none'));
      print('\nAvailable local models (permissive licences, inference stays offline):');
      _profanityModel.MODEL_CATALOG.forEach(function (m) {
        print('  ' + style.bold(m.alias) + '  (' + m.id + ')');
        print('    ' + style.dim(m.license + ' · ~' + m.approxSizeMB + ' MB · ' + m.languages));
      });
      print('\nInstall: ' + style.bold('keyflip conv profanity-model install <id>'));
      return;
    }

    if (pmSub === 'install') {
      const target = positionals(pmRest, CONV_VALUE_FLAGS)[0] || _profanityModel.DEFAULT_MODEL_ID;
      let plan;
      try {
        plan = _profanityModelInstall.installPlan(ctx, target);
      } catch (e) {
        const ids = _profanityModel.MODEL_CATALOG.map((m) => m.alias + ' (' + m.id + ')').join(', ');
        return fail(((e && e.message) || String(e)) + '\nSupported models: ' + ids);
      }
      const entry = plan.entry;
      const autoYes = pmRest.indexOf('--yes') !== -1 || pmRest.indexOf('-y') !== -1;
      if (!JSON_MODE) {
        print('Local profanity model download:');
        print('  model:   ' + entry.id + ' (' + entry.alias + ')');
        print('  licence: ' + entry.license);
        print(
          '  size:    ~' +
            plan.downloadSizeMB +
            ' MB' +
            (plan.runtimeInstalled ? ' (weights only; runtime already installed)' : ' (weights + local ONNX runtime)'),
        );
        print('  folder:  ' + plan.dir);
        print('  note:    weights stay outside git; inference runs offline with zero network calls.');
      }
      if (!autoYes) {
        if (!process.stdin.isTTY) {
          return fail(
            'profanity model download (~' +
              plan.downloadSizeMB +
              ' MB, licence ' +
              entry.license +
              ') requires confirmation — re-run with --yes.',
          );
        }
        const ok = await confirm('Download and enable ' + entry.id + ' (~' + plan.downloadSizeMB + ' MB)? [y/N] ');
        if (!ok) {
          print('Cancelled.');
          return;
        }
      }
      let res;
      try {
        res = await _profanityModelInstall.installModel(ctx, entry.id);
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      _cfg.set(ctx, 'conv.profanityModel', res.id);
      if (JSON_MODE) return jsonOut({ ok: true, installed: res, configured: res.id });
      print(style.ok('✅') + ' installed ' + res.id + ' and set conv.profanityModel=' + res.id);
      print(style.dim('  Re-mask existing chunks: keyflip conv index --rebuild-profanity'));
      return;
    }

    if (pmSub === 'remove') {
      const target = positionals(pmRest, CONV_VALUE_FLAGS)[0] || configured;
      if (!target || target === 'off') return fail('specify a model id to remove, or install one first.');
      const res = _profanityModelInstall.removeModel(ctx, target);
      if (configured === res.id) _cfg.set(ctx, 'conv.profanityModel', 'off');
      if (JSON_MODE) return jsonOut(res);
      print(
        res.removed
          ? style.ok('✅') + ' removed local weights for ' + res.id
          : 'No local weights found for ' + res.id + '.',
      );
      return;
    }

    return fail('usage: keyflip conv profanity-model [status|list|install <id> [--yes]|remove [<id>]]');
  }

  if (sub === 'capabilities') {
    const caps = _convexport.capabilities();
    if (JSON_MODE) return jsonOut({ targets: caps });
    print('Conversation handoff targets (all read-only: no target store is modified):');
    caps.forEach(function (c) {
      print('  ' + c.id.padEnd(10) + c.label + (c.nativeImport ? '  (native import)' : '  (file context only)'));
      print('    ' + style.dim(c.note));
    });
    return;
  }

  if (sub === 'search' || sub === 'context') {
    if (!query) return fail(CONV_USAGE);
    const mode = convMode(args) || 'hybrid';
    if (args.indexOf('--mine') !== -1) {
      if (sub === 'context') return fail('--mine belongs to `conv search`: a context block needs the answers too.');
      const other = args.indexOf('--raw') !== -1 ? '--raw' : args.indexOf('--images') !== -1 ? '--images' : null;
      if (other) return fail('--mine keeps only what you typed, and ' + other + ' searches something else: drop one.');
    }
    if (sub === 'search' && args.indexOf('--images') !== -1) {
      const badMode = ['--raw', '--lexical', '--semantic', '--hybrid', '--exact', '--rerank'].filter(function (flag) {
        return args.indexOf(flag) !== -1;
      });
      if (badMode.length)
        return fail(
          '--images takes no text-search mode: drop ' +
            badMode.join(', ') +
            '. It ranks stored images by a phrase through their image vectors.',
        );
      let r;
      try {
        r = await _convindex.imageSearch(ctx, query, {
          limit: limit.value,
          sinceMs: f.sinceMs,
          account: f.account,
          apps: f.apps,
          cwd: f.cwd,
          excludeSubagents: f.excludeSubagents,
        });
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) return jsonOut(r);
      print(convImageHitsText(r));
      if (!r.ok) process.exitCode = 1;
      return;
    }
    if (!_convindex.hasIndex(ctx)) {
      print(style.dim('· no index yet — building it once before searching.'));
      try {
        await convBuild(ctx, args, false);
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
    }
    const noVectors = function (st) {
      if (st.staleVectorChunks) {
        const targetModel = (st.embedding && st.embedding.model) || 'bge-m3';
        const bgRunning = st.backgroundEmbed && st.backgroundEmbed.running;
        const actionHint = bgRunning
          ? ' — background migration is running (pid ' + st.backgroundEmbed.pid + ')'
          : ' — run `ollama pull ' + targetModel + ' && keyflip conv index --embed --background` to migrate vectors';
        const msg =
          'embedding model changed (' +
          (st.staleModel || 'old') +
          ' -> ' +
          targetModel +
          ')' +
          actionHint +
          '; use --hybrid or --lexical while migration runs.';
        return {
          fail: msg,
          warn: msg.replace(
            '; use --hybrid or --lexical while migration runs.',
            '; hybrid ranks lexically until vectors are migrated.',
          ),
        };
      }
      return {
        fail: 'no embeddings yet — run `keyflip conv index --embed` (local Ollama by default), or use --lexical.',
        warn: 'no embeddings yet — hybrid falls back to lexical (`keyflip conv index --embed` fixes it).',
      };
    };
    const qopts = {
      mode: mode,
      apps: f.apps,
      sinceMs: f.sinceMs,
      cwd: f.cwd,
      limit: sub === 'context' ? Math.max(limit.value, 8) : limit.value,
      perConv: perConv.value,
      account: f.account,
      excludeSubagents: f.excludeSubagents,
      hasImage: args.indexOf('--has-image') !== -1,
      // FAB-2914 D2: also search the raw layer (tool inputs/outputs, thinking, cut text); hits name their layer.
      raw: args.indexOf('--raw') !== -1,
      // FAB-5087: only the owner's own words.
      mine: args.indexOf('--mine') !== -1,
      // FAB-4937: skip the sign-bit prefilter and score every vector (the old, slower exact path).
      exact: args.indexOf('--exact') !== -1,
    };
    let r;
    try {
      r =
        sub === 'context' || args.indexOf('--rerank') !== -1
          ? await _convrerank.search(ctx, query, qopts, sub === 'search')
          : await _convindex.search(ctx, query, qopts);
    } catch (e) {
      return fail('search failed: ' + ((e && e.message) || String(e)));
    }
    if ((!r.ok && r.reason === 'no-vectors') || r.semanticError === 'no-vectors') {
      // The same answer comes back when there are embeddings, only none for a conversation these filters keep.
      const st = _convindex.status(ctx);
      const activeSp = (st.spaces || []).find((sp) => sp.searchActive);
      if (activeSp ? activeSp.embeddedChunks : st.vectorChunks) {
        if (!r.ok)
          return fail('no conversation with embeddings matches these filters; drop a filter or use --lexical.');
      } else {
        const note = noVectors(st);
        if (!r.ok) return fail(note.fail);
        print(style.warn('·') + ' ' + note.warn);
      }
    }
    if (!r.ok) {
      if (r.reason === 'no-index') return fail('no index yet — run `keyflip conv index` first.');
      if (r.reason === 'embed-failed')
        return fail(
          'embedding endpoint failed: ' +
            (r.detail || 'unknown') +
            ' — use --lexical, or start Ollama (`ollama serve`) / set KEYFLIP_EMBED_URL.',
        );
      return fail('search failed: ' + (r.reason || 'unknown'));
    }
    if (sub === 'context') {
      const budget = convInt(args, '--budget', 12000, 500, 200000);
      if (!budget.ok) return fail(budget.error);
      const expand = convInt(args, '--expand', 1, 0, 5);
      if (!expand.ok) return fail(expand.error);
      const packStats = { masked: 0 };
      const pack = _convindex.contextPack(ctx, query, r.hits || [], {
        budget: budget.value,
        expand: expand.value,
        stats: packStats,
        orderLine: _convrerank.line(r.rerank),
      });
      if (JSON_MODE) {
        return jsonOut({
          query: query,
          mode: r.mode || mode,
          space: r.space || null,
          ...(r.semanticFallback ? { semanticFallback: r.semanticFallback } : {}),
          hits: r.hits || [],
          context: pack,
          masked: packStats.masked,
          scan: r.scan || null,
          vectors: r.vectors || 0,
          ms: r.ms || null,
          ...(r.partial ? { partial: true } : {}),
          ...(r.rerank ? { rerank: r.rerank } : {}),
        });
      }
      if (r.partial)
        process.stderr.write(
          'not every match was read, so more can be there: narrow with --app/--since/--cwd/--account.\n',
        );
      process.stdout.write(pack.slice(-1) === '\n' ? pack : pack + '\n');
      return;
    }
    if (JSON_MODE)
      return jsonOut({
        query: query,
        mode: r.mode || mode,
        space: r.space || null,
        hits: r.hits,
        collapsed: r.collapsed || 0,
        masked: r.masked || 0,
        coverage: r.semanticCoverage || r.coverage || null,
        ...(r.weights ? { weights: r.weights } : {}),
        semanticError: r.semanticError || null,
        ...(r.semanticFallback ? { semanticFallback: r.semanticFallback } : {}),
        scan: r.scan || null,
        vectors: r.vectors || 0,
        ms: r.ms || null,
        ...(r.partial ? { partial: true } : {}),
        ...(r.fuzzy ? { fuzzy: r.fuzzy } : {}),
        ...(r.rerank ? { rerank: r.rerank } : {}),
        ...(qopts.mine ? { mine: true, mineUnread: r.mineUnread || 0 } : {}),
      });
    if (r.partial)
      print(
        style.warn('·') + ' not every match was read, so more can be there: narrow with --app/--since/--cwd/--account.',
      );
    if (r.mineUnread)
      print(
        style.warn('·') +
          ' ' +
          r.mineUnread +
          ' weaker matching conversation(s) were not read for --mine: narrow with --app/--since/--cwd or a rarer word.',
      );
    if (!r.hits.length)
      return print((qopts.mine ? 'Nothing you typed matched "' : 'No conversation matched "') + query + '".');
    return convPrintHits(query, r, limit.value);
  }

  if (sub === 'show' || sub === 'get') {
    const ref = positionals(args, CONV_VALUE_FLAGS).join(' ').trim();
    if (!ref) return fail(CONV_USAGE);
    const loadStats = { masked: 0 };
    let conv;
    try {
      conv = convLoad(ctx, ref, loadStats);
    } catch (e) {
      return convFailLoad(e);
    }
    const maskedConv = _convmask.maskConversation(conv);
    conv = maskedConv.conv;
    const maskedCount = loadStats.masked + maskedConv.count;
    const format = flagVal(args, '--format');
    const out = flagVal(args, '--out');
    if (format || out) {
      const chosen = format || 'md';
      if (['md', 'html', 'json'].indexOf(chosen) === -1)
        return fail("unknown --format '" + chosen + "' (md|html|json)");
      if (out) {
        let res;
        try {
          res = _convexport.exportOne(conv, {
            out: out,
            format: chosen,
            force: args.indexOf('--force') !== -1,
            redact: convRedact(args),
            imageMaxBytes: _cfg.get(ctx, 'conv.imageMaxBytes'),
            imageStore: _images.storeDir(ctx.configDir),
          });
        } catch (e) {
          return fail((e && e.message) || String(e));
        }
        if (maskedCount > 0) {
          res.redacted = (res.redacted || 0) + maskedCount;
          res.masked = maskedCount;
        }
        if (JSON_MODE) return jsonOut(res);
        print(
          style.ok('✅') +
            ' wrote ' +
            res.file +
            '  ' +
            style.dim(fmtBytes(res.bytes) + (res.redacted ? ' · redacted ' + res.redacted : '')),
        );
        convImageLines(res.images);
        return;
      }
      let rendered;
      try {
        rendered = _convexport.render(conv, {
          format: chosen,
          redact: convRedact(args),
          imageMaxBytes: _cfg.get(ctx, 'conv.imageMaxBytes'),
          imageStore: _images.storeDir(ctx.configDir),
        });
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      process.stdout.write(rendered.content.slice(-1) === '\n' ? rendered.content : rendered.content + '\n');
      return;
    }
    if (JSON_MODE) return jsonOut({ conversation: conv, masked: maskedCount });
    const head = [
      conv.app,
      conv.surface,
      conv.id,
      conv.parentId ? 'parent ' + conv.parentId : null,
      conv.counts.messages + ' messages',
      conv.updatedAt,
      conv.cwd,
    ]
      .filter(Boolean)
      .join(' · ');
    print(style.bold(conv.title));
    print(style.dim(head));
    if (conv.fromIndex)
      print(
        style.dim(
          'shown from the index: the chat’s own file is gone. Tool calls are not part of this text (`keyflip conv search --raw` finds them).',
        ),
      );
    // Which account worked on it, and how that is known: the user's word, or the switch
    // timeline. A guess is printed as a guess.
    const acct = _convaccounts.explain(ctx, conv);
    if (acct.account) {
      const how =
        acct.source === 'stated'
          ? 'stated by you'
          : 'inferred from the switch timeline (' + acct.confidence + ' confidence)';
      print(style.dim('account: ' + acct.account + ' · ' + how + ' · ' + acct.why));
    } else {
      print(style.dim('account: unknown · ' + acct.why));
    }
    conv.messages.forEach(function (m) {
      print('');
      print(
        style.bold(m.role === 'assistant' ? conv.app || 'assistant' : 'You') +
          (m.ts ? style.dim('  ' + String(m.ts).slice(0, 16).replace('T', ' ')) : ''),
      );
      if (m.text) print(m.text);
      if (m.tools && m.tools.length) print(style.dim('→ used ' + m.tools.join(', ')));
    });
    return;
  }

  // FAB-2914 D1: the image store `<configDir>/images/<sha256>.<ext>`, filled while the index reads
  // a source. `conv image <hash>` finds one image by its full hash or the 16-character `#…` of its
  // label; `conv images` lists the store, or one conversation's images with their stored files.
  if (sub === 'image') {
    const ref = positionals(args, CONV_VALUE_FLAGS).join('').trim().toLowerCase().replace(/^#/, '');
    if (!/^[0-9a-f]{16,64}$/.test(ref))
      return fail('usage: keyflip conv image <sha256 | 16-character label hash> [--open] [--out <file>] [--json]');
    const dir = _images.storeDir(ctx.configDir);
    const file = _images.storeFind(dir, ref);
    if (!file)
      return fail(
        'no stored image for ' +
          ref +
          ' — the store is filled while `keyflip conv index` reads a source; `keyflip conv index --force-images` re-reads indexed ones once',
      );
    const ext = path.extname(file).slice(1);
    const info = {
      hash: path.basename(file, '.' + ext),
      mediaType: _images.typeOfExt(ext),
      bytes: fs.statSync(file).size,
      path: file,
    };
    const dims = _images.dimensions(fs.readFileSync(file).subarray(0, 65536));
    if (dims && dims.w > 0 && dims.h > 0) {
      info.width = dims.w;
      info.height = dims.h;
    }
    const outFile = flagVal(args, '--out');
    if (outFile) {
      const dest = path.resolve(outFile);
      if (fs.existsSync(dest) && args.indexOf('--force') === -1)
        return fail('refusing to overwrite ' + dest + ' (use --force)');
      fs.copyFileSync(file, dest);
      fs.chmodSync(dest, 0o600);
      info.copiedTo = dest;
    }
    if (args.indexOf('--open') !== -1) {
      loginmod.openUrl(ctx, file);
      info.opened = true;
    }
    if (JSON_MODE) return jsonOut(info);
    print(file);
    print(
      style.dim(
        info.mediaType +
          (info.width ? ' · ' + info.width + 'x' + info.height : '') +
          ' · ' +
          fmtBytes(info.bytes) +
          (info.copiedTo ? ' · copied to ' + info.copiedTo : ''),
      ),
    );
    return;
  }

  if (sub === 'images') {
    const ref = positionals(args, CONV_VALUE_FLAGS).join(' ').trim();
    const limitRaw = flagVal(args, '--limit');
    const limit = limitRaw ? Math.max(1, parseInt(limitRaw, 10) || 20) : 20;
    const dir = _images.storeDir(ctx.configDir);
    if (!ref) {
      const all = _images.storeList(dir).sort((a, b) => b.mtimeMs - a.mtimeMs);
      const bytes = all.reduce((n, im) => n + im.bytes, 0);
      const latest = all.slice(0, limit).map((im) => ({
        hash: im.hash,
        mediaType: _images.typeOfExt(im.ext),
        bytes: im.bytes,
        path: im.file,
      }));
      if (JSON_MODE) return jsonOut({ dir: dir, count: all.length, bytes: bytes, latest: latest });
      print('Image store ' + dir + ': ' + all.length + ' image(s) · ' + fmtBytes(bytes));
      latest.forEach((im) =>
        print('  ' + im.hash.slice(0, 16) + '  ' + style.dim(fmtBytes(im.bytes)) + '  ' + im.path),
      );
      return;
    }
    let conv;
    try {
      conv = convLoad(ctx, ref);
    } catch (e) {
      return convFailLoad(e);
    }
    const list = _images.wanted(conv.messages).map((im) => {
      const o = { hash: im.hash, mediaType: im.mediaType, bytes: im.bytes != null ? im.bytes : null };
      if (im.width) o.width = im.width;
      if (im.height) o.height = im.height;
      o.path = _images.storeFind(dir, im.hash, im.mediaType);
      return o;
    });
    const stored = list.filter((im) => im.path).length;
    if (JSON_MODE) return jsonOut({ id: conv.id, count: list.length, stored: stored, images: list });
    print(conv.id + ': ' + list.length + ' image(s), ' + stored + ' in the image store');
    list
      .slice(0, limit)
      .forEach((im) =>
        print(
          '  ' +
            im.hash.slice(0, 16) +
            '  ' +
            style.dim(im.mediaType + (im.width ? ' ' + im.width + 'x' + im.height : '')) +
            '  ' +
            (im.path || style.warn('not in the store yet')),
        ),
      );
    if (list.length > limit) print(style.dim('  … ' + (list.length - limit) + ' more (--limit N)'));
    return;
  }

  if (sub === 'forget') {
    const ref = positionals(args, CONV_VALUE_FLAGS).join(' ').trim();
    if (!ref) return fail(CONV_USAGE);
    const confirm = args.indexOf('--confirm') !== -1;
    const undo = args.indexOf('--undo') !== -1;
    let res;
    try {
      res = _convindex.forget(ctx, ref, { confirm: confirm, undo: undo });
    } catch (e) {
      return convFailLoad(e);
    }
    if (undo) {
      if (JSON_MODE) return jsonOut(res);
      print(
        res.undone
          ? style.ok('✅') +
              ' no longer forgotten: ' +
              res.id +
              ' — `keyflip conv index` reads it again from its file, if that is still there (files in the Trash are not put back)'
          : 'Still forgotten: ' + res.id + ' (run again with --confirm)',
      );
      if (res.copies.length) print('   its copy is back: ' + res.copies.join(', '));
      for (const l of res.leftOnDisk || []) {
        print(style.warn('   a copy stays aside: ' + l.file + ' (' + l.reason + ')'));
        process.exitCode = 1;
      }
      return;
    }
    // The conversation is out of the index, but something of it is still on disk: say which file, exit 1.
    const left = res.leftOnDisk || [];
    const sayLeft = function () {
      for (const l of left) print(style.err('❌ ') + _convindex.leftOnDiskText(l, 'the forgotten conversation'));
      if (left.length) process.exitCode = 1;
    };
    if (JSON_MODE) {
      sayLeft();
      return jsonOut(res);
    }
    const what = res.id + ' · ' + (res.title || '') + ' (' + res.files.join(', ') + ')';
    if (!confirm) {
      print('Would remove from the index: ' + what);
      if (typeof res.imageCount === 'number') {
        print('Would move ' + res.imageCount + ' image(s) to the Trash.');
      }
      print(
        'Would move ' +
          res.recordedWrites +
          ' recorded file write(s) (`conv writes`), to ' +
          res.recordedWritePaths +
          ' file(s), to the Trash.',
      );
      if (Array.isArray(res.unreadableChunkFiles) && res.unreadableChunkFiles.length) {
        print(
          style.warn('Keeping images because unreadable chunk file(s) exist: ' + res.unreadableChunkFiles.join(', ')),
        );
      }
      if (res.orphanRawRows > 0) {
        print(res.orphanRawRows + ' raw row(s) have neither a main row nor a source file (not removed).');
      }
      if (res.copies.length) print("Would put keyflip's own copy aside: " + res.copies.join(', '));
      if (res.onlyCopy)
        print(
          style.warn('⚠') +
            ' Its own file is gone, so this is the only copy: --undo cannot bring it back, only the Trash holds it then.',
        );
      print(
        'Nothing was removed.' +
          (res.onlyCopy ? '' : ' The source file is never touched.') +
          ' Run again with --confirm to remove it.',
      );
      return;
    }
    print(style.ok('✅') + ' removed from the index: ' + what);
    if (_convbackup.status(ctx))
      print(style.dim('   backups made before still hold it, until newer ones have taken their place'));
    if (res.copies.length) print('   its copy is put aside, --undo brings it back: ' + res.copies.join(', '));
    if (res.onlyCopy) print('   its own file was gone already: only the Trash holds it now');
    else print(style.dim('   to take it back: keyflip conv forget ' + res.id + ' --undo, then keyflip conv index'));
    sayLeft();
    return;
  }

  if (sub === 'transfer') {
    const ref = positionals(args, CONV_VALUE_FLAGS).join(' ').trim();
    if (!ref) return fail(CONV_USAGE);
    const to = flagVal(args, '--to') || 'generic';
    let conv;
    try {
      conv = convLoad(ctx, ref);
    } catch (e) {
      return convFailLoad(e);
    }
    let res;
    try {
      res = _convexport.writeBundle(conv, to, {
        out: flagVal(args, '--out') || undefined,
        force: args.indexOf('--force') !== -1,
        redact: convRedact(args),
        now: ctx.now ? ctx.now() : undefined,
        imageMaxBytes: _cfg.get(ctx, 'conv.imageMaxBytes'),
        imageStore: _images.storeDir(ctx.configDir),
      });
    } catch (e) {
      return fail((e && e.message) || String(e));
    }
    if (JSON_MODE) return jsonOut(res);
    print(style.ok('✅') + ' handoff for ' + style.bold(res.label) + ' → ' + res.dir);
    res.files.forEach(function (file) {
      print('  ' + file);
    });
    convImageLines(res.images);
    if (!res.nativeImport)
      print(style.dim('  · no native import exists for this target — paste or attach CONTINUE.md.'));
    if (res.redacted)
      print(style.dim('  · redacted ' + res.redacted + ' known secret shape(s); --no-redact keeps fidelity.'));
    print(style.dim('  · 0600 files; no tool store was modified. Delete the folder when the handoff is done.'));
    return;
  }

  if (sub === 'export') {
    const ref = positionals(args, CONV_VALUE_FLAGS).join(' ').trim();
    const all = args.indexOf('--all') !== -1;
    const obsidian = args.indexOf('--obsidian') !== -1;
    const out = flagVal(args, '--out');
    const formatRaw = flagVal(args, '--format');
    const scrubOpts = _convscrub.parseScrubArgs(args);
    const scrubFail = (msg, code) => {
      fail(msg);
      process.exitCode = code;
    };
    if (!scrubOpts.scrub) {
      if (scrubOpts.hasScrubFlags || scrubOpts.error) {
        return scrubFail(
          scrubOpts.error ||
            '--include-cwd, --exclude-cwd, --cwd-list, --require-cwd and --dedupe-chunks require --scrub',
          2,
        );
      }
    } else {
      if (scrubOpts.error) return scrubFail(scrubOpts.error, 2);
      if (args.indexOf('--no-redact') !== -1) return scrubFail('--scrub cannot be combined with --no-redact', 2);
      if (obsidian) return scrubFail('--scrub cannot be combined with --obsidian', 2);
      if (!all || ref) return scrubFail('--scrub requires --all', 2);
      if (formatRaw != null && String(formatRaw).toLowerCase() !== 'json') {
        return scrubFail('--scrub only supports --format json', 2);
      }
      let includeCwd = scrubOpts.includeCwd.slice();
      let excludeCwd = scrubOpts.excludeCwd.slice();
      if (scrubOpts.cwdList) {
        try {
          const list = _convscrub.loadCwdList(scrubOpts.cwdList);
          includeCwd = includeCwd.concat(list.include);
          excludeCwd = excludeCwd.concat(list.exclude);
        } catch (e) {
          return scrubFail('cannot read --cwd-list: ' + ((e && e.message) || String(e)), 2);
        }
      }
      const cat = _convindex.catalog(ctx, f);
      if (scrubOpts.dedupeChunks != null && !cat.indexed) {
        return scrubFail('--dedupe-chunks requires a conversation index (run: keyflip conv index --no-embed)', 2);
      }
      const srcs = _conversations.discover(ctx, {});
      const byKey = Object.create(null);
      srcs.forEach(function (s) {
        byKey[_conversations.sourceKey(s)] = s;
        const rp = path.resolve(s.path);
        if (!byKey[rp]) byKey[rp] = s;
      });
      const loadConv = function (row) {
        const src = row.path ? byKey[_conversations.sourceKey(row)] || byKey[path.resolve(row.path)] : null;
        return src ? _conversations.load(ctx, src, {}) : _convindex.loadFromIndex(ctx, row.id);
      };
      let res;
      try {
        res = _convscrub.scrubExport(ctx, cat.conversations, loadConv, {
          out: out || path.join(process.cwd(), 'keyflip-conversations'),
          includeCwd: includeCwd,
          excludeCwd: excludeCwd,
          requireCwd: scrubOpts.requireCwd,
          dedupeChunks: scrubOpts.dedupeChunks,
          toolVersion: VERSION,
          now: ctx.now ? ctx.now() : undefined,
        });
      } catch (e) {
        return scrubFail((e && e.message) || String(e), 2);
      }
      if (JSON_MODE) {
        jsonOut({
          dir: res.dir,
          jsonl: res.jsonl,
          manifestPath: res.manifestPath,
          manifest: res.manifest,
        });
      } else {
        print(
          style.ok('✅') +
            ' scrubbed export: ' +
            res.manifest.exported +
            ' conversation(s) -> ' +
            res.jsonl +
            ' (manifest: ' +
            res.manifestPath +
            ')',
        );
        if (res.manifest.skipped.residual > 0) {
          process.stderr.write(
            style.warn('·') +
              ' skipped ' +
              res.manifest.skipped.residual +
              ' conversation(s) due to residual secret/PII findings\n',
          );
        }
      }
      if (res.exitCode) process.exitCode = res.exitCode;
      return;
    }
    const format = formatRaw || 'md';
    if (['md', 'html', 'json'].indexOf(format) === -1) return fail("unknown --format '" + format + "' (md|html|json)");
    if (obsidian) {
      if (!out)
        return fail('Obsidian export needs a vault: keyflip conv export --all --obsidian --out ~/Documents/Vault');
      const rows = _convindex.catalog(ctx, f).conversations;
      if (!rows.length) return fail('no conversations match those filters.');
      let n = 0;
      function* loadRows() {
        const srcs = _conversations.discover(ctx, {});
        const byKey = Object.create(null);
        srcs.forEach(function (s) {
          byKey[_conversations.sourceKey(s)] = s;
          const rp = path.resolve(s.path);
          if (!byKey[rp]) byKey[rp] = s;
        });
        for (const row of rows) {
          const src = row.path ? byKey[_conversations.sourceKey(row)] || byKey[path.resolve(row.path)] : null;
          try {
            n++;
            if (!JSON_MODE && n % 100 === 0) print(style.dim('  reading ' + n + '/' + rows.length));
            yield src ? _conversations.load(ctx, src, {}) : _convindex.loadFromIndex(ctx, row.id);
          } catch {
            /* a single unreadable source must not abort the vault export */
          }
        }
      }
      let report;
      try {
        report = _convexport.obsidianExport(ctx, loadRows(), {
          out: out,
          force: args.indexOf('--force') !== -1,
          redact: convRedact(args),
          now: ctx.now ? ctx.now() : undefined,
        });
      } catch (e) {
        return fail((e && e.message) || String(e));
      }
      if (JSON_MODE) return jsonOut(report);
      print(style.ok('✅') + ' Obsidian vault updated at ' + report.root);
      print(
        '  ' +
          report.written +
          ' written · ' +
          report.updated +
          ' updated · ' +
          report.skipped +
          ' unchanged · ' +
          report.conflicts +
          ' conflict copy(ies)' +
          (report.renamed ? ' · ' + report.renamed + ' old note(s) renamed' : ''),
      );
      if (report.redacted) print(style.dim('  · redacted ' + report.redacted + ' known secret shape(s)'));
      report.stale.forEach(function (s) {
        print(style.warn('· kept ' + s.file + ' — ' + s.reason));
      });
      print('  index note: ' + report.index);
      return;
    }
    if (all) {
      const dest = out || path.join(process.cwd(), 'keyflip-conversations');
      const rows = _convindex.catalog(ctx, f).conversations;
      if (!rows.length) return fail('no conversations match those filters.');
      const srcs = _conversations.discover(ctx, {});
      const byKey = Object.create(null);
      srcs.forEach(function (s) {
        byKey[_conversations.sourceKey(s)] = s;
        const rp = path.resolve(s.path);
        if (!byKey[rp]) byKey[rp] = s;
      });
      const results = [];
      const errors = [];
      let done = 0;
      for (const row of rows) {
        const src = row.path ? byKey[_conversations.sourceKey(row)] || byKey[path.resolve(row.path)] : null;
        try {
          const conv = src ? _conversations.load(ctx, src, {}) : _convindex.loadFromIndex(ctx, row.id);
          const res = _convexport.exportOne(conv, {
            out: dest + path.sep,
            format: format,
            force: args.indexOf('--force') !== -1,
            redact: convRedact(args),
            imageMaxBytes: _cfg.get(ctx, 'conv.imageMaxBytes'),
            imageStore: _images.storeDir(ctx.configDir),
          });
          results.push(res);
        } catch (e) {
          errors.push({ id: row.id, error: (e && e.message) || String(e) });
        }
        done++;
        if (!JSON_MODE && done % 100 === 0) print(style.dim('  exported ' + done + '/' + rows.length));
      }
      if (JSON_MODE) return jsonOut({ dir: dest, files: results, errors: errors });
      print(style.ok('✅') + ' exported ' + results.length + ' conversation(s) to ' + dest);
      if (errors.length) print(style.warn('· ' + errors.length + ' failed (first: ' + (errors[0].error || '') + ')'));
      return;
    }
    if (!ref) return fail(CONV_USAGE);
    let conv;
    try {
      conv = convLoad(ctx, ref);
    } catch (e) {
      return convFailLoad(e);
    }
    let res;
    try {
      res = _convexport.exportOne(conv, {
        out: out || undefined,
        format: format,
        force: args.indexOf('--force') !== -1,
        redact: convRedact(args),
        imageMaxBytes: _cfg.get(ctx, 'conv.imageMaxBytes'),
        imageStore: _images.storeDir(ctx.configDir),
      });
    } catch (e) {
      return fail((e && e.message) || String(e));
    }
    if (JSON_MODE) return jsonOut(res);
    print(
      style.ok('✅') +
        ' wrote ' +
        res.file +
        '  ' +
        style.dim(fmtBytes(res.bytes) + (res.redacted ? ' · redacted ' + res.redacted : '')),
    );
    convImageLines(res.images);
    return;
  }

  return fail(CONV_USAGE);
}

// `keyflip memory [list | show <key> | remove <key>]` — browse keyflip's distilled keepsakes.
function cmdMemory(ctx, rest) {
  const memory = _memory;
  const sub = rest[0];
  if (sub === 'check-dir') {
    const args = rest.slice(1);
    let dirArg = null;
    let near;
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--near') {
        const raw = args[++i];
        if (raw === undefined || !String(raw).trim()) {
          return failUsage('--near requires a number between 0 and 1');
        }
        near = Number(raw);
        if (!Number.isFinite(near) || near < 0 || near > 1) {
          return failUsage('--near must be a number between 0 and 1');
        }
      } else if (a.startsWith('--near=')) {
        const raw = a.slice('--near='.length);
        if (!raw.trim()) {
          return failUsage('--near must be a number between 0 and 1');
        }
        near = Number(raw);
        if (!Number.isFinite(near) || near < 0 || near > 1) {
          return failUsage('--near must be a number between 0 and 1');
        }
      } else if (a.startsWith('-')) {
        return failUsage('unknown flag: ' + a);
      } else if (dirArg === null) {
        dirArg = a;
      } else {
        return failUsage('usage: keyflip memory check-dir <dir> [--near 0.5] [--json]');
      }
    }
    if (!dirArg) return failUsage('usage: keyflip memory check-dir <dir> [--near 0.5] [--json]');
    let report;
    try {
      report = _memdir.checkDir(dirArg, { near: near, home: ctx && ctx.home });
    } catch (e) {
      if (e && e.code === 'USAGE') return failUsage(e.message);
      throw e;
    }
    if (_memdir.hasFindings(report)) process.exitCode = 3;
    if (JSON_MODE) {
      jsonOut(report);
      return;
    }
    for (const line of _memdir.formatReport(report, style, fmtBytes)) {
      print(line);
    }
    return;
  }
  if (sub === 'show' || sub === 'get' || sub === 'cat') {
    const txt = memory.read(ctx, rest[1] || '');
    if (txt == null) return fail("no keepsake '" + (rest[1] || '') + "' (see: keyflip memory).");
    process.stdout.write(txt.slice(-1) === '\n' ? txt : txt + '\n');
    return;
  }
  if (sub === 'remove' || sub === 'rm') {
    if (!rest[1]) return fail('usage: keyflip memory remove <key>');
    memory.remove(ctx, rest[1]);
    print(style.ok('✅') + ' removed keepsake ' + rest[1] + '.');
    return;
  }
  // #41: keepsakes are distilled PROSE, and prose is where a pasted key survives ("Gotchas: my key is
  // sk-ant-…"). Audit them the way every outbound surface is scanned — report KIND, never content.
  if (sub === 'audit') {
    const leakscan = _leakscan;
    const apply = rest.indexOf('--apply') !== -1;
    // The .pre-scrub originals are the last copy of the UNREDACTED text — dropping one is only safe
    // once its keepsake is provably clean, which is what dropKeepsakeCopies checks per key.
    if (rest.indexOf('--drop-copies') !== -1) {
      const d = leakscan.dropKeepsakeCopies(ctx, memory);
      print(
        d.dropped.length
          ? style.ok('✅') +
              ' removed ' +
              d.dropped.length +
              ' un-redacted original(s) (' +
              d.bytes +
              ' bytes): ' +
              d.dropped.join(', ')
          : style.dim('nothing dropped — no .pre-scrub original whose keepsake is already clean.'),
      );
      d.kept.forEach(function (k) {
        print('  ' + style.warn('⚠') + ' kept ' + k.key + ' — ' + k.reason);
      });
      jsonOut({ memoryAudit: { dropped: d.dropped, kept: d.kept, bytes: d.bytes } });
      return;
    }
    const copies = leakscan.keepsakeCopies(ctx, memory);
    const audit = leakscan.keepsakeAudit(ctx, memory);
    if (!audit.leaks.length) {
      print(style.ok('✅') + ' ' + audit.audited + ' keepsake(s) audited — no secret shapes found.');
      if (copies.files.length)
        print(
          '  ' +
            style.warn('⚠') +
            ' but ' +
            copies.files.length +
            ' un-redacted original(s) are still on disk as .pre-scrub (0600) — confirm the redaction, then: keyflip memory audit --drop-copies',
        );
      jsonOut({
        memoryAudit: {
          audited: audit.audited,
          leaks: [],
          redacted: 0,
          pending_originals: copies.files.map((f) => f.key),
        },
      });
      return;
    }
    print(
      style.warn('⚠') +
        ' ' +
        audit.leaks.length +
        ' of ' +
        audit.audited +
        ' keepsake(s) hold secret-shaped text (' +
        audit.leaks.reduce(function (n, l) {
          return n + l.hits;
        }, 0) +
        ' match(es)):',
    );
    audit.leaks.forEach(function (l) {
      print('  • ' + l.key.slice(0, 12) + '  ' + style.dim(l.kinds.join(', ') + '  ·  ' + l.bytes + ' bytes'));
    });
    if (!apply) {
      print(
        '\n' +
          style.dim('Dry run. --apply redacts the matches in place and keeps each original as <key>.md.pre-scrub.'),
      );
      jsonOut({ memoryAudit: { audited: audit.audited, leaks: audit.leaks, apply: false } });
      return;
    }
    const r = leakscan.keepsakeScrub(ctx, memory);
    print(
      style.ok('✅') +
        ' redacted ' +
        r.total +
        ' match(es) across ' +
        r.redacted +
        ' keepsake(s); originals kept as .pre-scrub.',
    );
    print(
      style.dim(
        '  The originals still HOLD the secret (0600, never versioned): read them, then `keyflip memory audit --drop-copies`.',
      ),
    );
    print(
      style.dim(
        '  Note: a redacted keepsake is still in git history until you scrub it — keyflip doctor --history, then keyflip scrub-history.',
      ),
    );
    jsonOut({
      memoryAudit: { audited: audit.audited, leaks: audit.leaks, apply: true, redacted: r.redacted, matches: r.total },
    });
    return;
  }
  const rows = memory.list(ctx);
  if (JSON_MODE) {
    jsonOut({
      memory: rows.map(function (r) {
        return { key: r.key, bytes: r.bytes, mtime: r.mtime };
      }),
    });
    return;
  }
  if (!rows.length) {
    print('No keepsakes yet. Distill a session into one: keyflip sessions distill <id>');
    return;
  }
  rows.forEach(function (r, i) {
    print(
      '  [' +
        (i + 1) +
        '] ' +
        r.key.slice(0, 8) +
        '  ' +
        String(r.mtime || '')
          .slice(0, 16)
          .replace('T', ' ') +
        '  ' +
        fmtBytes(r.bytes),
    );
  });
  print('\nRead one: keyflip memory show <key>');
}

async function cmdSessionsRebind(ctx, rest) {
  const pos = positionals(rest, []);
  const oldCwd = pos[0],
    newCwd = pos[1];
  if (!oldCwd || !newCwd)
    return fail(
      "usage: keyflip sessions rebind <old-path> <new-path> [--purge-old] [--force]\n  (re-links a project's chat history after you renamed/moved its folder)",
    );
  const oldAbs = path.resolve(oldCwd),
    newAbs = path.resolve(newCwd);
  const force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1;
  const purgeOld = rest.indexOf('--purge-old') !== -1;

  const oldDir = path.join(sessions.projectsDir(ctx), sessions.encodeCwd(oldAbs));
  if (!fs.existsSync(oldDir)) return fail("no chat history found for '" + oldAbs + "' (looked in " + oldDir + ').');
  const count = (function () {
    try {
      return fs.readdirSync(oldDir).filter(function (f) {
        return f.slice(-6) === '.jsonl';
      }).length;
    } catch (e) {
      return 0;
    }
  })();
  print(
    'Re-link ' + style.bold(String(count)) + ' session(s): ' + style.bold(oldAbs) + ' → ' + style.bold(newAbs) + '.',
  );
  print(
    style.dim(
      '  Copies transcripts to the new folder key and rewrites the old path inside them (old copies backed up).',
    ),
  );
  if (appctl.isClaudeRunning(ctx.platform))
    print(
      '  ' +
        style.warn('⚠') +
        " Claude is running — quit it first so it can't overwrite the fix (a restart is needed to see the change anyway).",
    );
  if (!force) {
    if (!process.stdin.isTTY) return fail('re-run with --force to confirm.');
    const ok = await confirm('Proceed? [y/N] ');
    if (!ok) {
      print('Cancelled.');
      return;
    }
  }
  const r = sessions.rebind(ctx, oldAbs, newAbs, { purgeOld: purgeOld, force: force });
  if (!r.ok) return fail('rebind did not run: ' + (r.reason || 'unknown'));
  print(
    style.ok('✅') +
      ' moved ' +
      r.moved +
      ' transcript(s)' +
      (r.skipped ? ', skipped ' + r.skipped + ' (already there — use --force)' : '') +
      ' → ' +
      r.newDir,
  );
  if (r.backup) print('  ↳ backup: ' + r.backup);
  if (r.sidecars) print('  ↳ carried ' + r.sidecars + ' per-session sidecar dir(s) (sub-agent runs).');
  if (r.memory && (r.memory.copied || r.memory.conflicts)) {
    print(
      '  ↳ memory notes: ' +
        r.memory.copied +
        ' carried over' +
        (r.memory.identical ? ', ' + r.memory.identical + ' already matched' : '') +
        (r.memory.conflicts
          ? style.warn(', ' + r.memory.conflicts + ' name clash(es) kept BOTH (see *.keyflip-conflict)')
          : ''),
    );
  }
  if (ctx.appDataDir && !appctl.isDesktopAppUp(ctx.platform)) {
    const reg = sessions.rebindAppRegistry(ctx, oldAbs, newAbs);
    if (reg.patched) print('  ↳ patched ' + reg.patched + ' desktop-app session record(s).');
  }
  let configs = { patched: 0, files: [] };
  if (rest.indexOf('--skip-configs') === -1) {
    const extraFiles = [];
    for (let i = 0; i < rest.length - 1; i++) {
      if (rest[i] === '--extra-file') extraFiles.push(path.resolve(rest[i + 1]));
    }
    configs = sessions.rebindConfigPaths(ctx, oldAbs, newAbs, { extraFiles: extraFiles });
    if (configs.patched) {
      print('  ↳ rewrote the old path in ' + style.bold(String(configs.patched)) + ' config file(s):');
      configs.files.forEach(function (x) {
        print('      ' + style.dim(x.path + ' (' + x.hits + ')'));
      });
    }
  }
  print(
    '  ' +
      style.dim(
        'Restart Claude to see the history under the new folder' +
          (purgeOld ? ' (old copies disabled).' : '; old copies remain at the old key).'),
      ),
  );
  jsonOut({
    rebind: {
      moved: r.moved,
      skipped: r.skipped,
      sidecars: r.sidecars,
      memory: r.memory,
      oldDir: r.oldDir,
      newDir: r.newDir,
      configFilesPatched: configs.patched,
      configFiles: configs.files.map(function (x) {
        return x.path;
      }),
    },
  });
}

// FLEET: manage every associated keyflip from one screen — see them all, switch a remote
// machine's account, and collect/distribute accounts across the fleet, all through an
// encrypted shared rendezvous folder.
function fleetBus(ctx, rest) {
  const passphrase = readSecretArg(rest, '--passphrase-file');
  if (!passphrase) {
    fail('a fleet passphrase is required: --passphrase-file <file>');
    return null;
  }
  try {
    return _fleet.bus(ctx, { passphrase: passphrase });
  } catch (e) {
    fail(e.message);
    return null;
  }
}
function resolveMachine(statuses, arg) {
  const n = statuses.filter(function (s) {
    return s.name === arg;
  });
  if (n.length === 1) return n[0];
  const id = statuses.filter(function (s) {
    return s.machineId === arg || s.machineId.indexOf(arg) === 0;
  });
  return id.length === 1 ? id[0] : n.length > 1 ? 'ambiguous' : null;
}
const cmdFleet = makeCmdFleet({
  confirm,
  detectTransport,
  fail,
  flagVal,
  fleetBus,
  getJsonMode: () => JSON_MODE,
  getStyle: () => style,
  jsonOut,
  positionals,
  print,
  readSecretArg,
  resolveMachine,
  // For a command that asks another question after it changed something: the person may leave there, and then lockedOnce
  // never gets to write the history.
  // Always an entry: a note that was shown changes no file here, and undo must not take back what came before it.
  saveHistory: (ctx) => keepHistory(ctx, ctx._vcsLabel || 'update', { always: true }),
  unlocked,
  withLock,
});

// Epic F: normalize ANOTHER agent's session file (JSONL, or an Aider .md) into keyflip's
// unified shape and render it with the same exporter. Point it at a file the user provides.
function cmdForeign(ctx, rest) {
  const foreign = _foreign;
  const transcript = _transcript;
  if (rest.indexOf('--list') !== -1) {
    const found = foreign.discover(ctx);
    if (JSON_MODE) {
      jsonOut({ foreign: found });
      return;
    }
    if (!found.length) {
      print(
        style.dim(
          "No other agents' sessions found in the known locations (Cursor / opencode / Gemini / Qoder / Command Code). These paths are best-effort — point at a file directly: ",
        ) + style.bold('keyflip foreign <file>'),
      );
      return;
    }
    print(style.bold("Other agents' sessions on this machine") + ' ' + style.dim('(best-effort locations):'));
    found.slice(0, 60).forEach(function (f) {
      print(
        '  ' +
          style.ok('●') +
          ' ' +
          f.tool.padEnd(12) +
          ' ' +
          style.dim(f.mtime.slice(0, 16).replace('T', ' ')) +
          '  ' +
          f.path,
      );
    });
    print('');
    print(style.dim('View one:  ') + style.bold('keyflip foreign <path> [--format md|html|json]'));
    return;
  }
  const file = positionals(rest, ['--format', '--out'])[0];
  if (!file)
    return fail(
      "usage: keyflip foreign <session-file> [--format md|html|json] [--out <file|->]\n  reads another agent's session log (message-event JSONL, Command Code JSONL, generic JSON, Cursor SQLite, or an Aider .md).",
    );
  let raw;
  try {
    raw = fs.readFileSync(file);
  } catch (e) {
    return fail('cannot read ' + file + ': ' + (e && e.message));
  } // Buffer (Cursor is binary)
  let norm;
  try {
    norm = foreign.normalize(file, raw);
  } catch (e) {
    return fail(e.message);
  }
  if (norm.warning && !JSON_MODE) print(style.warn('⚠ ') + norm.warning);
  const fmt = (flagVal(rest, '--format') || 'md').toLowerCase();
  let out, ext;
  if (fmt === 'html') {
    out = transcript.toHtml(norm, { id: norm.tool });
    ext = 'html';
  } else if (fmt === 'json') {
    out = JSON.stringify(norm, null, 2);
    ext = 'json';
  } else {
    out = transcript.toMarkdown(norm, { id: norm.tool });
    ext = 'md';
  }
  const outArg = flagVal(rest, '--out');
  if (outArg === '-') {
    process.stdout.write(out + (out.slice(-1) === '\n' ? '' : '\n'));
    return;
  }
  const dest = outArg || 'keyflip-foreign-' + norm.tool + '.' + ext;
  try {
    fs.writeFileSync(dest, out);
  } catch (e) {
    return fail('could not write ' + dest + ': ' + (e && e.message));
  }
  if (JSON_MODE) {
    jsonOut({ foreign: { tool: norm.tool, path: dest, format: fmt, messages: norm.counts.messages } });
    return;
  }
  print(
    style.ok('📄') +
      ' normalized a ' +
      style.bold(norm.tool) +
      ' session (' +
      norm.counts.messages +
      ' messages) → ' +
      style.bold("'" + dest + "'") +
      ' ' +
      style.dim('(' + fmt + ')'),
  );
}

// ===================== Wave 4: Context Layer (.keyflip/ portable project memory) =====================

// keyflip context <init | status | show | decision add | task add | task set <id> <status>>
//   plus  keyflip context sync <status|mode <m>|export|check>   (privacy-gated cross-machine sync)
// `.keyflip/` lives in the CURRENT project dir (not configDir) so it travels with the repo.
function cmdContext(ctx, rest) {
  const sub = rest[0];

  // ---- context sync … → ctxsync privacy layer ----
  if (sub === 'sync') {
    const ctxsync = _ctxsync;
    const args = rest.slice(1);
    const opts = {
      projectPath: process.cwd(),
      now: ctx.now,
      run: exec.run,
      passphrase: readSecretArg(args, '--passphrase-file'), // export in encrypted mode
      against: readSecretArg(args, '--against'), // check: a remote payload file to compare
    };
    const r = ctxsync.cli(args, opts);
    if (r.stdout != null) process.stdout.write(r.stdout + '\n'); // the export payload → real stdout
    (r.lines || []).forEach(print);
    if (r.code) process.exitCode = 1;
    return;
  }

  // ---- everything else → projctx store ----
  const projctx = _projctx;
  const pp = process.cwd();
  const opts = { now: ctx.now };
  const fv = function (n) {
    const i = rest.indexOf(n);
    return i !== -1 ? rest[i + 1] : undefined;
  };
  const arg = rest.slice(1);

  if (sub === undefined || sub === 'status' || sub === 'show') {
    if (!projctx.exists(pp)) return fail('no project context here — run: keyflip context init');
    if (JSON_MODE) {
      jsonOut(sub === 'show' ? projctx.pack(pp, opts) : projctx.read(pp, opts));
      return;
    }
    print(projctx.summary(pp, opts));
    if (sub === 'show') {
      print('');
      print(projctx.read(pp, opts).context || '(no context.md)');
    }
    return;
  }
  if (sub === 'init') {
    const c = projctx.init(pp, opts);
    if (JSON_MODE) {
      jsonOut(c);
      return;
    }
    print(style.ok('✅') + ' initialized .keyflip/ for ' + c.project.name);
    return;
  }
  if (sub === 'decision') {
    if (arg[0] !== 'add')
      return fail(
        'usage: keyflip context decision add "<title>" [--rationale <r>] [--alt <a>] [--do-not <d>] [--status decided|rejected|superseded]',
      );
    // Skip value-taking flags AND the values they consume, so e.g. `--status rejected "My decision"`
    // takes "My decision" as the title (not "rejected", the flag's value).
    const title = positionals(arg.slice(1), ['--rationale', '--alt', '--do-not', '--status'])[0];
    if (!title) return fail('usage: keyflip context decision add "<title>" [...]');
    if (!projctx.exists(pp)) projctx.init(pp, opts);
    let d;
    try {
      d = projctx.addDecision(
        pp,
        {
          title: title,
          rationale: fv('--rationale'),
          alternatives: fv('--alt') ? [fv('--alt')] : [],
          doNot: fv('--do-not') ? [fv('--do-not')] : [],
          status: fv('--status'),
        },
        opts,
      );
    } catch (e) {
      return fail(e.message);
    }
    if (JSON_MODE) {
      jsonOut(d);
      return;
    }
    print(style.ok('✅') + ' decision ' + d.id + ': ' + d.title);
    return;
  }
  if (sub === 'task') {
    if (arg[0] === 'add') {
      const title = positionals(arg.slice(1), [])[0];
      if (!title) return fail('usage: keyflip context task add "<title>"');
      if (!projctx.exists(pp)) projctx.init(pp, opts);
      const t = projctx.addTask(pp, { title: title }, opts);
      if (JSON_MODE) {
        jsonOut(t);
        return;
      }
      print(style.ok('✅') + ' task ' + t.id + ': ' + t.title + ' [' + t.status + ']');
      return;
    }
    if (arg[0] === 'set') {
      const id = arg[1],
        status = arg[2];
      if (!id || !status) return fail('usage: keyflip context task set <id> <todo|in_progress|blocked|done>');
      let t;
      try {
        t = projctx.updateTask(pp, id, { status: status }, opts);
      } catch (e) {
        return fail(e.message);
      }
      if (!t) return fail("no such task: '" + id + "'");
      if (JSON_MODE) {
        jsonOut(t);
        return;
      }
      print(style.ok('✅') + ' ' + t.id + ' → ' + t.status);
      return;
    }
    return fail('usage: keyflip context task <add "<title>" | set <id> <status>>');
  }
  return fail(
    'unknown: keyflip context ' +
      sub +
      ' (use: init | status | show | decision add | task add | task set <id> <status> | sync)',
  );
}

// keyflip rules <show | import | emit --to claude|cursor|agents|gemini|generic [--write]>
// Normalize this project's AI rule files into one model and re-emit per tool.
function cmdRules(ctx, rest) {
  const rules = _rules;
  const sub = rest[0];
  const projectPath = flagVal(rest, '--project') || process.cwd();
  const nowOpt = { now: ctx.now };
  if (!sub || sub === 'show') {
    const detected = rules.detectRuleFiles(projectPath);
    const model = rules.importRules(projectPath, nowOpt);
    if (JSON_MODE) {
      jsonOut({ rules: { detected: detected, model: model } });
      return;
    }
    if (!detected.length) {
      print(
        style.dim(
          'No AI rule files in ' +
            projectPath +
            ' (CLAUDE.md, .cursorrules, .cursor/rules/*, AGENTS.md, GEMINI.md, copilot-instructions.md).',
        ),
      );
      return;
    }
    print(style.bold('AI rule files in this project:'));
    detected.forEach(function (d) {
      print('  ' + style.ok('●') + ' ' + d.label.padEnd(16) + ' ' + style.dim(d.files.join(', ')));
    });
    const byKind = {};
    model.sections.forEach(function (s) {
      byKind[s.kind] = (byKind[s.kind] || 0) + 1;
    });
    print('');
    print(
      style.bold('Normalized model: ') +
        model.sections.length +
        ' section(s)  ' +
        style.dim(
          Object.keys(byKind)
            .map(function (k) {
              return k + ':' + byKind[k];
            })
            .join('  '),
        ),
    );
    const red = model.sources.reduce(function (n, s) {
      return n + s.redactions;
    }, 0);
    if (red) print(style.warn('⚠ ') + red + ' secret(s) redacted.');
    print(
      style.dim('Emit for one tool:  ') + style.bold('keyflip rules emit --to claude|cursor|agents|gemini [--write]'),
    );
    return;
  }
  if (sub === 'import') {
    const model = rules.importRules(projectPath, nowOpt);
    const dest = rules.saveModel(projectPath, model);
    if (JSON_MODE) {
      jsonOut({ rules: { saved: dest, sections: model.sections.length, sources: model.sources } });
      return;
    }
    print(
      style.ok('✓') +
        ' normalized ' +
        style.bold(String(model.sources.length)) +
        ' rule file(s) into ' +
        style.bold(model.sections.length + ' section(s)') +
        ' → ' +
        style.bold(dest),
    );
    return;
  }
  if (sub === 'emit') {
    const to = flagVal(rest, '--to');
    if (!to || !rules.EMIT_TARGETS[to])
      return fail('usage: keyflip rules emit --to claude|cursor|agents|gemini|generic [--write] [--out <file|->]');
    const model = rules.loadModel(projectPath) || rules.importRules(projectPath, nowOpt);
    const content = rules.emit(model, to);
    if (rest.indexOf('--write') !== -1) {
      const res = rules.writeTarget(projectPath, to, content);
      if (JSON_MODE) {
        jsonOut({ rules: { emitted: to, path: res.path, bytes: res.bytes } });
        return;
      }
      print(style.ok('📄') + ' wrote the ' + style.bold(to) + ' rule file → ' + style.bold(res.path));
      return;
    }
    const outArg = flagVal(rest, '--out');
    if (outArg && outArg !== '-') {
      fs.writeFileSync(outArg, content);
      print(style.ok('📄') + ' wrote ' + style.bold(outArg));
      return;
    }
    process.stdout.write(content.slice(-1) === '\n' ? content : content + '\n');
    return;
  }
  return fail('usage: keyflip rules <show | import | emit --to claude|cursor|agents|gemini [--write]>');
}

// keyflip checkpoint <list | create --summary "…" | latest | show <id>>
// Git-bound session-boundary snapshots stored in .keyflip/checkpoints/.
async function cmdCheckpoint(ctx, rest) {
  const checkpoint = _checkpoint;
  const projectPath = process.cwd();
  const sub = rest[0];

  function fmt(c) {
    const g = c.git || {};
    const lines = [
      style.bold(c.id) +
        '   ' +
        String(c.at || '')
          .replace('T', ' ')
          .replace(/\.\d+Z$/, 'Z'),
      '  git:      ' +
        (g.branch || '-') +
        (g.commit ? ' @ ' + g.commit : '') +
        (g.dirty && g.dirty.length ? '  (' + g.dirty.length + ' dirty)' : ''),
      '  provider: ' + (c.provider || '-'),
      '  parent:   ' + (c.parent || '(root)'),
      '  summary:  ' + (c.summary || ''),
    ];
    if (g.dirty && g.dirty.length)
      lines.push('  changed:  ' + g.dirty.slice(0, 20).join(', ') + (g.dirty.length > 20 ? ' …' : ''));
    return lines.join('\n');
  }

  if (sub === 'create' || sub === 'save') {
    const si = rest.indexOf('--summary');
    // Exclude --tasks-file (and its value) from the positional summary fallback, else
    // `checkpoint create --tasks-file foo.json` would record "foo.json" as the summary.
    const summary = si !== -1 ? rest[si + 1] || '' : positionals(rest.slice(1), ['--tasks-file']).join(' ');
    let tasksSnapshot;
    const tf = rest.indexOf('--tasks-file');
    if (tf !== -1 && rest[tf + 1]) {
      try {
        tasksSnapshot = JSON.parse(fs.readFileSync(rest[tf + 1], 'utf8'));
      } catch (e) {
        return fail('cannot read --tasks-file: ' + (e && e.message));
      }
    }
    let provider = null;
    try {
      const a = provider.readActive(ctx);
      provider = a ? a.name : 'official';
    } catch (e) {
      /* best-effort */
    }
    const cp = checkpoint.create(
      projectPath,
      { summary: summary, tasksSnapshot: tasksSnapshot, provider: provider },
      { now: ctx.now },
    );
    if (JSON_MODE) return jsonOut({ checkpoint: cp });
    print(
      style.ok('✅') +
        ' checkpoint ' +
        style.bold(cp.id) +
        ' saved' +
        (cp.git.branch ? ' @ ' + cp.git.branch + (cp.git.commit ? ' (' + cp.git.commit + ')' : '') : '') +
        '.',
    );
    if (cp.git.dirty.length) print(style.dim('  ' + cp.git.dirty.length + ' uncommitted file(s)'));
    if (cp.parent) print(style.dim('  parent: ' + cp.parent));
    return;
  }
  if (sub === 'latest') {
    const cp = checkpoint.latest(projectPath);
    if (JSON_MODE) return jsonOut({ checkpoint: cp });
    if (!cp) return print('No checkpoints yet — create one: keyflip checkpoint create --summary "…"');
    return print(fmt(cp));
  }
  if (sub === 'show' || sub === 'get') {
    const cp = checkpoint.get(projectPath, rest[1] || '');
    if (JSON_MODE) return jsonOut({ checkpoint: cp });
    if (!cp) return fail("no checkpoint '" + (rest[1] || '') + "' (see: keyflip checkpoint list).");
    return print(fmt(cp));
  }
  // default: list
  const rows = checkpoint.list(projectPath);
  if (JSON_MODE) return jsonOut({ checkpoints: rows });
  if (!rows.length) return print('No checkpoints yet. Create one: keyflip checkpoint create --summary "…"');
  rows.forEach(function (c, i) {
    const g = c.git || {};
    print(
      '  [' +
        (i + 1) +
        '] ' +
        style.bold(c.id) +
        '  ' +
        String(c.at || '')
          .slice(0, 16)
          .replace('T', ' ') +
        '  ' +
        (g.branch || '-') +
        (g.commit ? '@' + g.commit : '') +
        (c.summary ? '  ' + style.dim(c.summary.slice(0, 60)) : ''),
    );
  });
  print('\nShow one: keyflip checkpoint show <id>   ·   latest: keyflip checkpoint latest');
}

// keyflip handoff [--to <tool>] [--path <dir>] [--out <file|->]
// Print a target-aware CONTINUE-PROMPT so a NEW AI tool can resume this project from .keyflip/.
function cmdHandoff(ctx, rest) {
  const handoffmod = _handoffmod;
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1) {
    return print(
      'usage: keyflip handoff [--to <claude|cursor|kiro|opencode|windsurf|generic>] [--path <dir>] [--out <file|->]\n' +
        '  Prints a CONTINUE-PROMPT (markdown) so a NEW AI tool can resume THIS project from .keyflip/\n' +
        '  (context.md, tasks.json, decisions.json, rules/, checkpoints/latest.json) without re-reading everything.',
    );
  }
  const to = flagVal(rest, '--to') || flagVal(rest, '--target');
  const projectPath = flagVal(rest, '--path') || '.';
  let r;
  try {
    r = handoffmod.handoff(projectPath, { target: to, now: ctx.now });
  } catch (e) {
    return fail(e.message);
  }
  if (JSON_MODE) {
    jsonOut({
      handoff: { target: r.target, providers: r.providers, files: r.files, project: r.project, prompt: r.text },
    });
    return;
  }
  const outArg = flagVal(rest, '--out');
  if (outArg && outArg !== '-') {
    try {
      fs.writeFileSync(outArg, r.text);
    } catch (e) {
      return fail('could not write ' + outArg + ': ' + (e && e.message));
    }
    print(style.ok('📄') + ' wrote a ' + style.bold(r.target) + ' continue-prompt → ' + style.bold("'" + outArg + "'"));
    return;
  }
  process.stdout.write(r.text); // to stdout so it can be piped straight into the next tool
}

// Export a session transcript as a clean, shareable markdown / HTML / json document.
function cmdSessionsExport(ctx, rest) {
  const transcript = _transcript;
  const id = positionals(rest, ['--format', '--out'])[0];
  if (!id) return fail('usage: keyflip sessions export <id> [--format md|html|json|jsonl] [--out <file|->]');
  let row;
  try {
    row = sessions.find(ctx, id);
  } catch (e) {
    return fail(e.message);
  }
  if (!row) return fail("no session matches '" + id + "'.");
  let raw;
  try {
    raw = fs.readFileSync(row.file, 'utf8');
  } catch (e) {
    return fail('cannot read the transcript: ' + (e && e.message));
  }
  const parsed = transcript.parse(raw);
  let fmt = (flagVal(rest, '--format') || 'md').toLowerCase();
  if (['html', 'json', 'jsonl'].indexOf(fmt) === -1) fmt = 'md'; // as before: anything else is markdown
  const outArg = flagVal(rest, '--out');
  const ext = fmt;
  const file = outArg && outArg !== '-' ? outArg : 'keyflip-session-' + row.sessionId.slice(0, 8) + '.' + ext;
  // Images (FAB-665): jsonl is the transcript itself (images stay in place); json and html embed
  // the bytes; markdown cannot, so they go to `<name>.images/` beside it, linked. Over the cap or
  // missing is reported, never dropped silently.
  const want = _images.wanted(parsed.messages);
  let imgs = null;
  let imagesDir = null;
  if (want.length && fmt !== 'jsonl') {
    imgs = _images.collect(row.file, want, {
      maxBytes: _cfg.get(ctx, 'conv.imageMaxBytes'),
      storeDir: _images.storeDir(ctx.configDir),
    });
  }
  let out;
  if (fmt === 'jsonl') {
    out = raw;
  } else if (fmt === 'html') {
    const srcs = new Map();
    if (imgs)
      for (const [h, im] of imgs.images) srcs.set(h, 'data:' + im.mediaType + ';base64,' + im.data.toString('base64'));
    out = transcript.toHtml(parsed, { id: row.sessionId, imageSrc: srcs });
  } else if (fmt === 'json') {
    let doc = parsed;
    if (imgs && imgs.images.size) {
      doc = Object.assign({}, parsed, {
        messages: parsed.messages.map(function (m) {
          if (!m.images) return m;
          return Object.assign({}, m, {
            images: m.images.map(function (im) {
              const got = im.hash && imgs.images.get(im.hash);
              return got ? Object.assign({}, im, { data: got.data.toString('base64') }) : im;
            }),
          });
        }),
      });
    }
    out = JSON.stringify(doc, null, 2);
  } else {
    let links = null;
    if (imgs && outArg !== '-') {
      const stem = path.basename(file).replace(/\.md$/i, '');
      imagesDir = path.join(path.dirname(path.resolve(file)), stem + '.images');
      const names = _images.writeSidecar(imagesDir, imgs.images);
      links = new Map();
      names.forEach(function (n, h) {
        links.set(h, stem + '.images/' + n);
      });
      if (!names.size) imagesDir = null;
    }
    out = transcript.toMarkdown(parsed, { id: row.sessionId, imageLinks: links });
  }
  const imageNote = imgs ? _images.notCarriedLine(imgs) : null;
  if (outArg === '-') {
    process.stdout.write(out + (out.slice(-1) === '\n' ? '' : '\n'));
    if (imageNote) process.stderr.write(imageNote + '\n');
    return;
  }
  try {
    fs.writeFileSync(file, out, fmt === 'jsonl' ? { mode: 0o600 } : undefined);
  } catch (e) {
    return fail('could not write ' + file + ': ' + (e && e.message));
  }
  const carried = imgs ? imgs.images.size : fmt === 'jsonl' ? want.length : 0;
  if (JSON_MODE) {
    const se = { path: file, format: fmt, messages: parsed.counts.messages };
    if (want.length) se.images = { carried: carried, notCarried: imgs ? imgs.notCarried : 0, note: imageNote };
    if (imagesDir) se.images.dir = imagesDir;
    jsonOut({ sessionExport: se });
    return;
  }
  print(
    style.ok('📄') +
      ' exported ' +
      parsed.counts.messages +
      ' message(s) to ' +
      style.bold("'" + file + "'") +
      ' ' +
      style.dim('(' + fmt + ', ' + parsed.counts.user + ' you / ' + parsed.counts.assistant + ' Claude)'),
  );
  if (carried) print(style.dim('  · ' + carried + ' image(s) carried' + (imagesDir ? ' → ' + imagesDir : '')));
  if (imageNote) print(style.warn('  · ' + imageNote));
}

// Resolve a session arg (a 1-based list index or a sessionId / prefix) to its row {sessionId, project}.
function resolveSessionArg(ctx, arg) {
  if (!arg) return null;
  const rows = sessions.list(ctx, { limit: 100000 });
  if (/^[0-9]{1,4}$/.test(arg)) return rows[parseInt(arg, 10) - 1] || null;
  return (
    rows.filter(function (r) {
      return r.sessionId === arg;
    })[0] ||
    rows.filter(function (r) {
      return r.sessionId.indexOf(arg) === 0;
    })[0] ||
    null
  );
}

// keyflip sessions delete <id|#> [--hard]   — archive-then-remove (recoverable) by default.
async function cmdSessionsDelete(ctx, rest) {
  const row = resolveSessionArg(ctx, rest[0]);
  if (!row) return fail('no such session (pass a list number or a session id — see `keyflip sessions`).');
  const hard = rest.indexOf('--hard') !== -1;
  // `let`, not `const`: a session written minutes ago has its --force/-y downgrade below, because
  // "skip the confirmation" is not the same claim as "this conversation is finished".
  let force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1;
  // A session a live `claude --resume` process is writing is not "old history" — deleting it
  // yanks the file out from under a running conversation (and --force must not be able to do
  // that silently, because --force here only means "skip the prompt").
  if (row.liveReason === 'running' && rest.indexOf('--allow-running') === -1)
    return fail(
      'session ' +
        row.sessionId.slice(0, 8) +
        ' is in use by a running `claude --resume` process — end that session first, or pass --allow-running if you mean it.',
    );
  // Written minutes ago: --force/-y must not skip the prompt either, because "skip the
  // confirmation" is not the same as "I know this conversation is still being appended to".
  if (row.recentlyWritten && rest.indexOf('--allow-running') === -1) force = false;
  if (!force) {
    if (!process.stdin.isTTY && row.recentlyWritten)
      return fail(
        'session ' +
          row.sessionId.slice(0, 8) +
          ' was written minutes ago — needs a TTY to confirm, or --allow-running if you are sure.',
      );
    if (!process.stdin.isTTY) return fail('deleting a session needs confirmation — re-run with --force (or -y)');
    const q = hard
      ? 'PERMANENTLY delete session ' + row.sessionId.slice(0, 8) + ' (NOT recoverable)? [y/N] '
      : 'Delete session ' +
        row.sessionId.slice(0, 8) +
        '? It is archived first (recover with `keyflip sessions unarchive`). [y/N] ';
    if (!(await confirm(q))) {
      print('Cancelled.');
      return;
    }
  }
  const r = _sessionedit.deleteSession(ctx, { project: row.project, sessionId: row.sessionId, hard: hard });
  if (!r.ok) return fail('could not delete: ' + (r.reason || 'unknown'));
  if (JSON_MODE) {
    jsonOut({ deleted: r });
    return;
  }
  print(
    style.ok('✅') +
      (r.mode === 'archived'
        ? ' archived + removed session ' +
          style.bold(row.sessionId.slice(0, 8)) +
          ' ' +
          style.dim('(recover: keyflip sessions unarchive ' + row.sessionId + ')')
        : ' permanently deleted session ' + style.bold(row.sessionId.slice(0, 8)) + '.'),
  );
  logmod.log('sessions delete ' + row.sessionId + ' (' + r.mode + ')');
}

// keyflip sessions scrub <id|#> [--apply] [--categories a,b,c] [--llm-url URL] — redact PII from a transcript.
async function cmdSessionsScrub(ctx, rest) {
  const row = resolveSessionArg(ctx, rest[0]);
  if (!row) return fail('no such session (pass a list number or a session id).');
  const apply = rest.indexOf('--apply') !== -1;
  const catArg = flagVal(rest, '--categories');
  const pii = _pii;
  const opts = {
    project: row.project,
    sessionId: row.sessionId,
    apply: apply,
    categories: catArg
      ? catArg
          .split(',')
          .map(function (s) {
            return s.trim();
          })
          .filter(Boolean)
      : undefined,
    custom: pii.loadCustom(ctx),
  };
  const url = flagVal(rest, '--llm-url');
  if (url) opts.llm = { url: url, model: flagVal(rest, '--llm-model') || undefined };
  const r = _sessionedit.scrubSession(ctx, opts);
  if (!r.ok) return fail('could not scrub: ' + (r.reason || 'unknown'));
  if (JSON_MODE) {
    jsonOut({ scrub: r });
    return;
  }
  const total = Object.keys(r.redactions || {}).reduce(function (n, k) {
    return n + r.redactions[k];
  }, 0);
  const bykind =
    Object.keys(r.redactions || {})
      .map(function (k) {
        return k + ':' + r.redactions[k];
      })
      .join('  ') || '(none)';
  if (!apply) {
    print(
      style.bold('Dry run') +
        ' — ' +
        total +
        ' PII match(es) in ' +
        r.messagesScanned +
        ' message(s): ' +
        style.dim(bykind),
    );
    print('Apply the redaction (backs up first): ' + style.bold('keyflip sessions scrub ' + rest[0] + ' --apply'));
    return;
  }
  print(
    style.ok('🧹') +
      ' redacted ' +
      total +
      ' PII match(es) ' +
      style.dim(bykind) +
      ' — backup: ' +
      style.bold(r.backup || '(none)'),
  );
  logmod.log('sessions scrub ' + row.sessionId + ' applied (' + total + ')');
}

// keyflip sessions edit <id|#> <delete-message|redact-message|truncate-after> <index> [--apply]
async function cmdSessionsEdit(ctx, rest) {
  const row = resolveSessionArg(ctx, rest[0]);
  if (!row) return fail('no such session (pass a list number or a session id).');
  const type = rest[1];
  const index = parseInt(rest[2], 10);
  if (['delete-message', 'redact-message', 'truncate-after'].indexOf(type) === -1 || isNaN(index)) {
    return fail(
      'usage: keyflip sessions edit <id|#> <delete-message|redact-message|truncate-after> <index> [--apply] [--replacement <text>]',
    );
  }
  const apply = rest.indexOf('--apply') !== -1;
  const op = { type: type, index: index, apply: apply };
  const rep = flagVal(rest, '--replacement');
  if (rep) op.replacement = rep;
  const r = _sessionedit.editSession(ctx, { project: row.project, sessionId: row.sessionId, op: op });
  if (!r.ok) return fail('could not edit: ' + (r.reason || 'unknown'));
  if (JSON_MODE) {
    jsonOut({ edit: r });
    return;
  }
  if (!apply) {
    print(
      style.bold('Dry run') +
        ' — ' +
        type +
        ' @ ' +
        index +
        ': ' +
        r.before +
        ' → ' +
        r.after +
        ' event line(s). Add --apply (backs up first).',
    );
    return;
  }
  print(
    style.ok('✅') +
      ' ' +
      type +
      ' @ ' +
      index +
      ' applied' +
      (r.backup ? ' — backup: ' + style.bold(r.backup) : '') +
      '.',
  );
  logmod.log('sessions edit ' + row.sessionId + ' ' + type + '@' + index);
}

// keyflip sessions backups [--apply] — reclaim rebind's duplicate snapshots.
// Nothing else in keyflip ever shows `<key>.keyflip-bak` (list() filters it out on purpose),
// so without this command those copies are invisible AND permanent.
function cmdSessionsBackups(ctx, rest) {
  const apply = rest.indexOf('--apply') !== -1;
  const r = sessions.pruneBackups(ctx, { apply: apply });
  if (JSON_MODE) {
    jsonOut({ rebindBackups: r });
    return;
  }
  if (!r.keys.length) {
    print(style.ok('✅') + ' no rebind backups (' + style.bold('.keyflip-bak') + ') in the projects folder.');
    return;
  }
  r.keys.forEach(function (k) {
    const tag =
      k.status === 'redundant'
        ? style.ok('redundant')
        : k.status === 'empty'
          ? style.dim('empty folder')
          : style.warn('kept — ' + k.blockers.join(', '));
    print(
      '  ' +
        k.key +
        '  ' +
        style.dim(k.files + ' file(s), ' + fmtBytes(k.bytes)) +
        '  ' +
        tag +
        (k.status === 'redundant' && apply ? '  ' + style.dim('(removed)') : ''),
    );
  });
  print('');
  if (apply)
    print(
      style.ok('✅') +
        ' removed ' +
        r.removed +
        ' redundant backup(s) — ' +
        fmtBytes(r.removableBytes) +
        ' ' +
        style.dim('(undo with: keyflip undo)') +
        (r.kept ? ', ' + r.kept + ' kept (unproven)' : ''),
    );
  else
    print(
      r.removable
        ? style.warn('⚠') +
            ' ' +
            r.removable +
            ' backup(s) are provably redundant (' +
            fmtBytes(r.removableBytes) +
            '): ' +
            style.bold('keyflip sessions backups --apply') +
            '. ' +
            style.dim(
              'A backup is redundant only when the live key holds a byte-identical copy of every ' +
                'file AND that session id now exists in another project key.',
            )
        : style.ok('✅') + ' nothing removable — every backup still holds something unique.',
    );
}

// keyflip sessions empty [--apply] — prune project keys that contain no files at all.
function cmdSessionsEmpty(ctx, rest) {
  const apply = rest.indexOf('--apply') !== -1;
  const r = sessions.emptyProjects(ctx, { apply: apply });
  if (JSON_MODE) {
    jsonOut({ emptyProjects: r });
    return;
  }
  if (!r.empty && !r.notesOnly.length && !r.sidecarsOnly.length) {
    print(style.ok('✅') + ' no empty project folders.');
    return;
  }
  if (r.empty)
    print(
      (apply ? style.ok('✅') + ' removed ' + r.removed : style.warn('⚠') + ' ' + r.empty) +
        ' folder(s) with ZERO files inside' +
        (apply ? '' : ' — ' + style.bold('keyflip sessions empty --apply') + ' removes them'),
    );
  // Reported, never removed: these still hold content (notes / sub-agent runs).
  r.notesOnly.forEach(function (k) {
    print(
      '  ' +
        style.dim('memory-only key (kept): ') +
        k.key +
        ' ' +
        style.dim(k.files + ' file(s), ' + fmtBytes(k.bytes)),
    );
  });
  r.sidecarsOnly.forEach(function (k) {
    print(
      '  ' +
        style.dim('transcript-less sidecar (kept): ') +
        k.key +
        ' ' +
        style.dim(k.files + ' file(s), ' + fmtBytes(k.bytes)),
    );
  });
}

async function cmdSessions(ctx, rest) {
  // `sessions share [--dry-run]`: the desktop session sharing a switch runs (= `keyflip consolidate`).
  if (rest[0] === 'share') return cmdConsolidate(ctx, rest.slice(1));
  if (rest[0] === 'rebind') return cmdSessionsRebind(ctx, rest.slice(1));
  if (rest[0] === 'backups') return cmdSessionsBackups(ctx, rest.slice(1));
  if (rest[0] === 'empty') return cmdSessionsEmpty(ctx, rest.slice(1));
  if (rest[0] === 'archive') return cmdSessionsArchive(ctx, rest.slice(1));
  if (rest[0] === 'unarchive') return cmdSessionsUnarchive(ctx, rest.slice(1));
  if (rest[0] === 'archived') return cmdSessionsArchived(ctx, rest.slice(1));
  if (rest[0] === 'distill') return cmdSessionsDistill(ctx, rest.slice(1));
  if (rest[0] === 'compact') return cmdSessionsCompact(ctx, rest.slice(1));
  if (rest[0] === 'assign')
    return withLock(ctx, function () {
      return cmdSessionsAssign(ctx, rest.slice(1));
    });
  if (rest[0] === 'unassign')
    return withLock(ctx, function () {
      return cmdSessionsUnassign(ctx, rest.slice(1));
    });
  if (rest[0] === 'attribute')
    return withLock(ctx, function () {
      return cmdSessionsAttribute(ctx, rest.slice(1));
    });
  if (rest[0] === 'export') return cmdSessionsExport(ctx, rest.slice(1));
  if (rest[0] === 'delete' || rest[0] === 'rm')
    return withLock(ctx, function () {
      return cmdSessionsDelete(ctx, rest.slice(1));
    });
  if (rest[0] === 'scrub')
    return withLock(ctx, function () {
      return cmdSessionsScrub(ctx, rest.slice(1));
    });
  if (rest[0] === 'edit')
    return withLock(ctx, function () {
      return cmdSessionsEdit(ctx, rest.slice(1));
    });
  const opts = {
    search: flagVal(rest, '--search'),
    cwd: rest.indexOf('--cwd') !== -1 ? (flagVal(rest, '--cwd') === undefined ? '.' : flagVal(rest, '--cwd')) : null,
    limit: parseInt(flagVal(rest, '--limit'), 10) || 40,
  };
  if (rest.indexOf('--here') !== -1) opts.cwd = '.';
  const rows = sessions.list(ctx, opts);
  if (JSON_MODE) {
    jsonOut({
      sessions: rows.map(function (r) {
        return {
          sessionId: r.sessionId,
          cwd: r.cwd,
          mtime: r.mtime,
          sizeBytes: r.sizeBytes,
          preview: r.preview,
          match: r.match || null,
          orphan: !!r.orphan,
          live: !!r.live,
          liveReason: r.liveReason || null,
          staleCwd: !!r.staleCwd,
          recentlyWritten: !!r.recentlyWritten,
        };
      }),
    });
    return;
  }
  if (!rows.length) {
    print('No sessions found' + (opts.search ? ' matching "' + opts.search + '"' : '') + '.');
    return;
  }
  let orphans = 0;
  let stale = 0;
  rows.forEach(function (r, i) {
    if (r.orphan) orphans++;
    if (r.staleCwd) stale++;
    print(
      '  [' +
        (i + 1) +
        '] ' +
        r.sessionId.slice(0, 8) +
        '  ' +
        r.mtime.slice(0, 16).replace('T', ' ') +
        '  ' +
        (r.cwd || '?') +
        (r.orphan ? '  ' + style.warn('⚠ folder missing') : '') +
        (r.orphan && r.recentlyWritten ? '  ' + style.warn('(written minutes ago — check nothing uses it)') : '') +
        // A gone cwd on a session that is RUNNING / in the desktop app's Recents / being written
        // is a stale path record, not an orphan. Say so — otherwise this list reads as
        // "safe to delete" for exactly the sessions someone is using right now.
        (r.staleCwd
          ? '  ' +
            style.dim(
              '(cwd gone, but ' +
                (r.liveReason === 'running'
                  ? 'a claude --resume process is using it'
                  : 'the Claude desktop app lists it') +
                ' — do not delete)',
            )
          : ''),
    );
    // On a search, show WHERE it matched (a content snippet); otherwise the first message.
    if (opts.search && r.match && r.match !== r.preview) print('        ' + style.dim('↳ ' + r.match));
    else if (r.preview) print('        ' + style.dim('“' + r.preview + '”'));
  });
  print('');
  if (orphans)
    print(
      style.warn('⚠') +
        ' ' +
        orphans +
        ' session(s) point at a folder that no longer exists — re-link with: ' +
        style.bold('keyflip sessions rebind <old-path> <new-path>'),
    );
  if (stale)
    print(
      style.dim(
        'ℹ ' +
          stale +
          ' session(s) record a folder that is gone while the session itself is live (pruned worktree or a rename the app still resolves). ' +
          'Not orphans — leave them alone, or rebind if you want the path tidied.',
      ),
    );
  print('Resume one with:  keyflip resume <number|id>   (add --run to launch it)');
}

// ---- #35 threads -------------------------------------------------------------
//
// A THREAD is keyflip's own store (`<configDir>/threads/<slug>.json`): one name for the sessions that
// are the SAME task, worked on across accounts. It holds POINTERS — a local session id, a claude.ai
// chat uuid — so the transcripts stay exactly where Claude Code wrote them and a thread is non-secret
// metadata: git-versioned with the rest of keyflip's state, and it rides `migrate`/`history`/`restore`.
// Only `threads mirror`, behind the `threads.mirror` config flag, puts conversation TEXT on disk, and
// that directory is a registered secret dir (0600, never versioned, never backed up).
const THREADS_VALUE_FLAGS = [
  '--title',
  '--notes',
  '--account',
  '--label',
  '--limit',
  '--max-mib',
  '--session',
  '--chat-id',
];
const THREADS_USAGE =
  'usage: keyflip threads [list] | create <slug> [--title "…"] | add <slug> <id> [--chat] | show <slug> | open <slug> | where <id> | suggest | mirror <slug> | drop <slug>';

// Resolve a thread or stop the command. Ambiguous prefixes and corrupt files THROW (the module
// refuses to write over damage); `fail` turns that into the usual exit 1 + machine-readable error.
function threadAt(ctx, selection) {
  if (!selection) {
    fail('which thread? ' + THREADS_USAGE);
    return null;
  }
  try {
    return _threads.read(ctx, selection);
  } catch (e) {
    fail(e.message);
    return null;
  }
}

function threadStamp(iso) {
  return String(iso || '?')
    .slice(0, 16)
    .replace('T', ' ');
}

// `--json` is the thread surface an agent pastes into a transcript, so it follows the rule keyflip
// learned with `keyflip_chains` and over MCP: a state-repo path comes back RELATIVE to the state dir and
// a transcript RELATIVE to ~/.claude/projects, never as `/Users/<name>/…`. The human-facing lines keep
// the absolute path, because there it is a file the user may want to open. Anything outside those two
// roots stays exactly as written — a resume command needs its cwd, and a working directory is not a
// secret.
function threadJsonForAgent(ctx, value) {
  if (typeof value === 'string') {
    // A Windows absolute path starts with a drive letter, not '/', so test with path.isAbsolute and
    // hand back POSIX separators — the contract is a repo-relative path, not `threads\design.json`.
    if (!path.isAbsolute(value)) return value;
    const posix = function (r) {
      return r.split(path.sep).join('/');
    };
    const inState = path.relative(ctx.configDir, value);
    if (inState && inState.indexOf('..') !== 0) return posix(inState);
    const inTranscripts = path.relative(sessions.projectsDir(ctx), value);
    if (inTranscripts && inTranscripts.indexOf('..') !== 0) return posix(inTranscripts);
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(function (v) {
      return threadJsonForAgent(ctx, v);
    });
  }
  if (value && typeof value === 'object') {
    const out = {};
    Object.keys(value).forEach(function (k) {
      out[k] = threadJsonForAgent(ctx, value[k]);
    });
    return out;
  }
  return value;
}

function threadsList(ctx) {
  const rows = _threads.summaries(ctx);
  const st = _threads.stats(ctx);
  if (JSON_MODE) {
    jsonOut(threadJsonForAgent(ctx, { threads: rows, stats: st }));
    return;
  }
  if (!rows.length) {
    print('No threads yet.');
    print('A thread gives one task a single name across accounts, so switching does not fragment it:');
    print('  ' + style.bold('keyflip threads create <slug> --title "…"') + ', then');
    print('  ' + style.bold('keyflip threads add <slug> <session-id>') + ' for every session that belongs to it.');
    print(
      style.dim('Not sure what is already split? ') +
        style.bold('keyflip threads suggest') +
        style.dim(' finds work two or more accounts have touched.'),
    );
    return;
  }
  rows.forEach(function (r, i) {
    print(
      '  [' +
        (i + 1) +
        '] ' +
        style.bold(r.slug) +
        '  ' +
        r.members +
        ' member(s): ' +
        r.sessions +
        ' session(s)' +
        (r.chats ? ', ' + r.chats + ' chat(s)' : '') +
        '  ' +
        style.dim(threadStamp(r.updatedAt)),
    );
    if (r.title && _threads.slugify(r.title) !== r.slug) print('        ' + style.dim('“' + r.title + '”'));
    print(
      '        ' +
        style.dim(
          r.accounts.length
            ? 'accounts: ' + r.accounts.join(', ') + (r.inferred ? '  (' + r.inferred + ' inferred)' : '')
            : 'no account attributed yet (`keyflip sessions attribute` to guess, `assign` to state)',
        ),
    );
    if (r.corrupt) print('        ' + style.warn('⚠ unreadable thread file: ' + r.file));
    else if (r.droppedMembers)
      print('        ' + style.warn('⚠ ' + r.droppedMembers + ' invalid member(s) ignored in ' + r.file));
  });
  print('');
  if (st.spanning.length)
    print(
      style.ok('✓') +
        ' ' +
        st.spanning.length +
        ' thread(s) span more than one account: ' +
        st.spanning.slice(0, 6).join(', ') +
        (st.spanning.length > 6 ? ', …' : ''),
    );
  if (st.noAccount)
    print(
      style.warn('⚠ ') +
        st.noAccount +
        ' member(s) of ' +
        st.noAccountSlugs.slice(0, 6).join(', ') +
        (st.noAccountSlugs.length > 6 ? ', …' : '') +
        ' have no account resolved — `threads open` would resume them as the CURRENT account.' +
        style.dim(
          '  Fix: keyflip sessions attribute   (or assign by hand: keyflip sessions assign <session-id> <account>)',
        ),
    );
  print(
    style.dim('Merged view: ') +
      style.bold('keyflip threads show <slug> --timeline') +
      style.dim('   ·   continue it: ') +
      style.bold('keyflip threads open <slug>'),
  );
  if (st.mirrorEnabled)
    print(
      style.dim(
        'ℹ threads.mirror is ON: merged conversation text may exist in ' +
          _threads.mirrorDir(ctx) +
          ' (' +
          st.mirrorFiles +
          ' file(s), 0600, never versioned or backed up). Off: keyflip config set threads.mirror false',
      ),
    );
}

// A thread is a POINTER, and only an exact id stays followable after a month of new sessions. Every
// other keyflip surface accepts a unique prefix — `threads suggest` prints 8-char ids itself — so a
// prefix is accepted here and expanded against the transcript index before it is written. Two outcomes
// the user has to decide about: several sessions share the prefix (refused, candidates listed — which
// conversation a thread means is not keyflip's guess), and nothing local matches (kept verbatim: work
// on the user's other machine is still that work, and dropping the pointer would lose it).
// Returns the member plus the resolution, so the caller can tell "expanded from a prefix" apart from
// "no transcript here" without re-searching. Undefined when the prefix was ambiguous (already reported).
function threadResolveMember(ctx, member, idx) {
  if (member.kind !== 'session')
    return { member: member, res: { matched: null, expanded: false, unknown: false, original: member.id } };
  const r = _threads.resolveSessionId(ctx, member.id, idx);
  if (r.ambiguous.length)
    return fail(
      '"' +
        member.id +
        '" is the start of ' +
        r.ambiguous.length +
        ' sessions (' +
        r.ambiguous
          .slice(0, 4)
          .map(function (id) {
            return id.slice(0, 8);
          })
          .join(', ') +
        (r.ambiguous.length > 4 ? ', …' : '') +
        ') — give a longer id',
    );
  const expanded = r.id !== member.id;
  member.id = r.id;
  // ONLY the project key is stored, never a label copied out of the transcript. The first user message
  // is where a pasted API key lives, and threads/*.json is git-versioned and rides along with
  // `migrate` — a pointer file that quotes conversation prose would break the one rule of this feature.
  // The preview still SHOWS in `threads show`, because expand() reads it live from the transcript.
  if (r.matched) member.project = r.matched.project;
  return {
    member: member,
    res: { matched: r.matched, expanded: expanded, unknown: !!r.unknown, original: r.original },
  };
}

function threadsCreate(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const slug = pos[0];
  const title = flagVal(rest, '--title');
  if (!slug && !title) return fail(THREADS_USAGE);
  let member = threadMemberFromFlags(rest);
  if (member) {
    const r = threadResolveMember(ctx, member, _threads.index(ctx));
    if (!r) return;
    member = r.member;
  }
  try {
    const t = _threads.create(ctx, {
      slug: slug,
      title: title || undefined,
      notes: flagVal(rest, '--notes') || '',
      member: member || undefined,
    });
    print(
      style.ok('✅') +
        ' created thread ' +
        style.bold(t.slug) +
        (t.title && t.title !== t.slug ? ' — ' + t.title : '') +
        '.',
    );
    print(
      style.dim('Add the sessions that belong to it: ') +
        style.bold('keyflip threads add ' + t.slug + ' <session-id>') +
        style.dim('   (ids: keyflip sessions --here)'),
    );
    jsonOut(threadJsonForAgent(ctx, { created: t }));
  } catch (e) {
    fail(e.message);
  }
}

// `--chat` / `--cloud` marks a claude.ai conversation uuid. A local session id and a chat uuid are
// BOTH UUIDs, so keyflip cannot tell them apart from the string alone — the flag is the only honest
// answer, and `threads show` then reads it through that account's cookie snapshot instead of claiming
// it can see a server-side conversation.
function threadMemberFromFlags(rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const isChat = rest.indexOf('--chat') !== -1 || rest.indexOf('--cloud') !== -1;
  const explicit = flagVal(rest, isChat ? '--chat-id' : '--session');
  const id = explicit || pos[1] || null;
  const out = { kind: isChat ? 'chat' : 'session', id: id };
  const account = flagVal(rest, '--account');
  const label = flagVal(rest, '--label');
  if (account) out.account = account;
  if (label) out.label = label;
  return out.id ? out : null;
}

function threadsAdd(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const slug = pos[0];
  const t = threadAt(ctx, slug);
  if (!t) return;
  let member = threadMemberFromFlags(rest);
  if (!member) return fail('which session or chat? ' + THREADS_USAGE);
  if (member.account) {
    const name = core.resolveProfile(ctx, member.account);
    if (!name) return fail("no such account: '" + member.account + "' (see: keyflip list)");
    member.account = name;
  }
  // Fill in what is visible NOW — the exact id, the project key (a fast path back to the file) and a
  // label — and say out loud when the id resolves to nothing on this machine. A thread MAY name work
  // that lives on another computer, so that is a note, not a refusal.
  const idx = _threads.index(ctx);
  const r = threadResolveMember(ctx, member, idx);
  if (!r) return;
  member = r.member;
  if (member.kind === 'session') {
    if (r.res.unknown && !member.label) {
      print(
        style.dim(
          'ℹ no transcript for ' +
            member.id.slice(0, 8) +
            ' on this machine — added anyway. It will show as missing in `threads show` until that folder exists.',
        ),
      );
    } else if (r.res.expanded)
      print(style.dim('ℹ "' + r.res.original + '" expands to the full id ' + member.id + ' — the thread stores that.'));
    const already = _threads.threadsFor(ctx, 'session', member.id).filter(function (r) {
      return r.slug !== t.slug;
    });
    if (already.length)
      print(
        style.warn('⚠') +
          ' that session is already in ' +
          style.bold(already.length === 1 ? already[0].slug : already.length + ' threads') +
          ' — a thread is a name, not a container, so this is allowed. Re-check with: keyflip threads where ' +
          member.id.slice(0, 8),
      );
  } else if (!member.account) {
    print(
      style.dim(
        'ℹ a cloud chat with no --account is read with the LIVE desktop-app cookie. To pin it to a saved account ' +
          '(whose own cookie snapshot `keyflip chat get` uses): keyflip threads add ' +
          t.slug +
          ' ' +
          member.id.slice(0, 8) +
          ' --chat --account <name>',
      ),
    );
  }
  try {
    const out = _threads.addMember(ctx, t.slug, member);
    print(
      style.ok('✅') +
        ' ' +
        member.kind +
        ' ' +
        style.bold(member.id.slice(0, 8)) +
        (member.account ? ' as ' + (profiles.email(ctx.configDir, member.account) || member.account) : '') +
        ' is now part of ' +
        style.bold(t.slug) +
        ' (' +
        out.members.length +
        ' member(s)).',
    );
    jsonOut(
      threadJsonForAgent(ctx, {
        added: { thread: t.slug, member: out.members[out.members.length - 1] || member },
        thread: out,
      }),
    );
  } catch (e) {
    fail(e.message);
  }
}

function threadsRemove(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const slug = pos[0];
  const t = threadAt(ctx, slug);
  if (!t) return;
  if (!pos[1]) return fail('which member? usage: keyflip threads remove <slug> <id|kind:id>');
  try {
    const r = _threads.removeMember(ctx, t.slug, pos[1]);
    if (!r)
      return fail("no member of '" + t.slug + "' matches '" + pos[1] + "' (see: keyflip threads show " + t.slug + ')');
    print(
      style.ok('✅') +
        ' unlinked ' +
        style.bold(r.removed.kind + ':' + r.removed.id.slice(0, 8)) +
        ' from ' +
        style.bold(t.slug) +
        '. The conversation itself was not touched.',
    );
    jsonOut(threadJsonForAgent(ctx, { removed: r.removed, thread: r.thread }));
  } catch (e) {
    fail(e.message);
  }
}

function threadMembersOf(ctx, t, opts) {
  const idx = opts.idx || _threads.index(ctx);
  const assigned = opts.assigned || _threads.assignments(ctx);
  // `sources` is the provenance sidecar (#50), read once per command like the assignment map:
  // it is what lets a member print "inferred" instead of pretending a guess is the user's word.
  const sources = opts.sources || attrib.sources(ctx);
  return _threads.expand(ctx, t, { index: idx, assigned: assigned, sources: sources });
}

function printThreadMembers(exp) {
  exp.rows.forEach(function (r, i) {
    const who = r.account
      ? style.bold(r.account) + (r.provenance === 'inferred' ? style.dim(' (inferred)') : '')
      : style.dim('unassigned');
    const head =
      '  [' +
      (i + 1) +
      '] ' +
      style.bold(r.kind + ' ' + r.id.slice(0, 8)) +
      '  ' +
      who +
      '  ' +
      style.dim(threadStamp(r.mtime));
    print(head);
    if (!r.resolved) {
      print('        ' + style.warn('⚠ ' + r.reason));
      return;
    }
    if (r.label) print('        ' + style.dim('“' + String(r.label).slice(0, 90) + '”'));
    print(
      '        ' +
        style.dim((r.cwd || '?') + ' · ' + fmtBytes(r.sizeBytes) + (r.cwdGone ? '  ⚠ folder missing — rebind?' : '')),
    );
    print(
      '        ' +
        style.dim('resume: ') +
        style.bold('cd ' + (r.cwd || '.') + ' && ' + r.resume.command + ' ' + r.resume.args.join(' ')) +
        (r.account ? style.dim('   (or keyflip resume ' + r.id.slice(0, 8) + ' --run)') : ''),
    );
  });
  if (exp.missing)
    print(
      style.dim(
        '\nℹ ' +
          exp.missing +
          ' member(s) do not resolve here. A thread is a set of POINTERS, so that is normal for work done on another machine — it is not a missing conversation.',
      ),
    );
}

function threadsShow(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const t = threadAt(ctx, pos[0]);
  if (!t) return;
  const wantTimeline = rest.indexOf('--timeline') !== -1;
  const wantMd = rest.indexOf('--md') !== -1 || (rest.indexOf('--format') !== -1 && flagVal(rest, '--format') === 'md');
  const limit = parseInt(flagVal(rest, '--limit'), 10);
  const maxTotal = Number.isNaN(limit) ? 200 : Math.max(0, limit);
  const idx = _threads.index(ctx);
  const assigned = _threads.assignments(ctx);
  const opts = { index: idx, assigned: assigned, maxTotal: maxTotal || undefined };
  if (rest.indexOf('--max-mib') !== -1) {
    const n = parseInt(flagVal(rest, '--max-mib'), 10);
    if (!Number.isNaN(n) && n > 0) opts.maxBytes = Math.min(512, n) * 1024 * 1024;
  }
  const exp = threadMembersOf(ctx, t, { idx: idx, assigned: assigned });
  const tl = wantTimeline || wantMd || rest.indexOf('--mirror') !== -1 ? _threads.timeline(ctx, t, opts) : null;
  if (JSON_MODE) {
    const payload = { thread: t, members: exp.rows, accounts: exp.accounts, missing: exp.missing };
    if (tl) {
      payload.timeline = tl.messages.slice(0, maxTotal || tl.messages.length);
      payload.unavailable = tl.unavailable;
      payload.droppedFromStart = tl.droppedFromStart;
      payload.cappedMembers = tl.cappedMembers;
    }
    jsonOut(threadJsonForAgent(ctx, payload));
    return;
  }
  if (wantMd) {
    // --md is this command's machine-readable form: it prints ONLY the document, so it pipes into a
    // file, a clipboard, or an agent context without a human header glued to the front. The header and
    // the member table belong to the default output below.
    print(_threads.toMarkdown(ctx, t, Object.assign({}, opts, { expand: exp, timeline: tl })));
    return;
  }
  print(style.bold(t.slug) + (t.title && t.title !== t.slug ? ' — ' + t.title : ''));
  if (t.notes) print(style.dim(t.notes));
  print(
    style.dim(
      'created ' +
        threadStamp(t.createdAt) +
        ' · updated ' +
        threadStamp(t.updatedAt) +
        ' · ' +
        exp.rows.length +
        ' member(s) across ' +
        Object.keys(exp.accounts).length +
        ' account(s)',
    ),
  );
  if (t.droppedMembers)
    print(
      style.warn('⚠ ') +
        t.droppedMembers +
        ' invalid member(s) were ignored — the file may be hand-edited: ' +
        _threads.fileFor(ctx, t.slug),
    );
  print('');
  if (!exp.rows.length) {
    print(style.dim('This thread has no members yet.'));
    print(
      '  ' +
        style.bold('keyflip threads add ' + t.slug + ' <session-id>') +
        style.dim('   (ids: keyflip sessions --here)'),
    );
    return;
  }
  printThreadMembers(exp);
  if (!tl) {
    print('');
    print(
      style.dim('One merged, chronological view: ') +
        style.bold('keyflip threads show ' + t.slug + ' --timeline') +
        style.dim('   ·   continue: ') +
        style.bold('keyflip threads open ' + t.slug),
    );
    return;
  }
  print('');
  print(
    style.bold('Timeline') +
      style.dim(
        ' (' +
          tl.messages.length +
          ' turn(s)' +
          (tl.droppedFromStart ? ', oldest ' + tl.droppedFromStart + ' dropped' : '') +
          ')',
      ),
  );
  if (tl.cappedMembers)
    print(
      style.warn('⚠ ') +
        tl.cappedMembers +
        ' transcript(s) hit the read cap — raise it: keyflip config set threads.mergeMaxMiB <1-512>',
    );
  if (tl.unavailable.length)
    print(style.dim('ℹ ' + tl.unavailable.length + ' member(s) contribute no turns (see the warning above each).'));
  let lastFrom = null;
  tl.messages.forEach(function (m) {
    const key = m.from.kind + ':' + m.from.id;
    if (key !== lastFrom) {
      print('');
      print(
        style.dim(
          '↪ ' +
            (m.from.account ? m.from.account + ' · ' : '') +
            m.from.kind +
            ' ' +
            m.from.id.slice(0, 8) +
            ' — ' +
            (m.from.label || ''),
        ),
      );
      lastFrom = key;
    }
    print(
      '  ' +
        style.dim(
          String(m.ts || '')
            .slice(0, 16)
            .replace('T', ' '),
        ) +
        ' ' +
        (m.role === 'assistant' ? style.dim('▸ ') : style.bold('▪ ')) +
        String(m.text || '(tool use)')
          .replace(/\s+/g, ' ')
          .slice(0, 160),
    );
  });
  if (!tl.messages.length) print('  ' + style.dim('no local turns in this thread yet'));
  print('');
  print(style.dim('Full document: ') + style.bold('keyflip threads show ' + t.slug + ' --md'));
}

async function threadsOpen(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const t = threadAt(ctx, pos[0]);
  if (!t) return;
  const exp = threadMembersOf(ctx, t, {});
  const next = _threads.newest(exp.rows);
  if (!next) {
    return fail(
      'nothing in "' +
        t.slug +
        '" is resumable on this machine (' +
        exp.rows.length +
        ' member(s): ' +
        (exp.rows
          .map(function (r) {
            return r.kind + ':' + r.id.slice(0, 8);
          })
          .join(', ') || 'none') +
        ') — see keyflip threads show ' +
        t.slug,
    );
  }
  if (JSON_MODE) {
    jsonOut(
      threadJsonForAgent(ctx, {
        thread: t.slug,
        sessionId: next.id,
        account: next.account || null,
        cwd: next.cwd,
        mtime: next.mtime,
        command: 'cd ' + (next.cwd || '.') + ' && ' + next.resume.command + ' ' + next.resume.args.join(' '),
      }),
    );
    return;
  }
  const others = exp.rows.filter(function (r) {
    return r.kind === 'session' && r.resolved && r.id !== next.id;
  });
  print('Continuing ' + style.bold(t.slug) + ' at its last write:');
  print(
    '  ' +
      style.bold(next.id.slice(0, 8)) +
      '  ' +
      (next.account ? style.bold(next.account) : style.dim('unassigned')) +
      '  ' +
      style.dim(threadStamp(next.mtime)),
  );
  if (next.label) print('  ' + style.dim('“' + String(next.label).slice(0, 90) + '”'));
  print('  ' + style.dim('cd ') + (next.cwd || '.'));
  print('  ' + style.bold(next.resume.command + ' ' + next.resume.args.join(' ')));
  if (next.account)
    print(
      style.dim('  ↳ or let keyflip run it isolated as that account (your active profile stays put): ') +
        style.bold('keyflip resume ' + next.id.slice(0, 8) + ' --run'),
    );
  if (others.length)
    print(
      style.dim(
        '  ℹ ' +
          others.length +
          ' earlier session(s) in this thread: ' +
          others
            .slice(0, 4)
            .map(function (r) {
              return r.id.slice(0, 8) + (r.account ? '@' + r.account : '');
            })
            .join(', '),
      ),
    );
  if (rest.indexOf('--run') !== -1) {
    const sub = [next.id, '--run'];
    if (next.account) sub.push('--as', next.account);
    if (rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1 || rest.indexOf('--force') !== -1) sub.push('-y');
    return cmdResume(ctx, sub);
  }
  print(style.dim('(add --run to launch it now)'));
}

function threadsWhere(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const id = pos[0];
  if (!id) return fail('usage: keyflip threads where <session-id|chat-uuid|prefix>');
  const hits = _threads.threadsFor(ctx, null, id);
  const idx = _threads.index(ctx);
  const loc = _threads.locate(ctx, id, idx);
  const assigned = _threads.assignments(ctx);
  if (JSON_MODE) {
    jsonOut(
      threadJsonForAgent(ctx, {
        id: id,
        threads: hits.map(function (r) {
          return { slug: r.slug, title: r.title, updatedAt: r.updatedAt };
        }),
        transcriptOnDisk: loc ? loc.file : null,
        assignedTo: assigned.get(id) || null,
      }),
    );
    return;
  }
  if (!hits.length) {
    print('No thread contains ' + style.bold(id.slice(0, 8)) + '.');
    print(
      loc
        ? style.dim('The transcript is here (' + loc.file + ') and is ') +
            (assigned.get(id) ? style.bold('assigned to ' + assigned.get(id)) : style.dim('not assigned to an account'))
        : style.dim('No local transcript matches that id either.'),
    );
    print(style.dim('Put it in one: ') + style.bold('keyflip threads create <slug> --session ' + id));
    return;
  }
  hits.forEach(function (r) {
    print(
      '  ' +
        style.bold(r.slug) +
        (r.title && r.title !== r.slug ? ' — ' + r.title : '') +
        style.dim('  updated ' + threadStamp(r.updatedAt)),
    );
  });
  print('');
  print(
    style.dim(
      hits.length +
        ' thread(s) name ' +
        id.slice(0, 8) +
        (loc ? '; transcript: ' + loc.file : '; no local transcript') +
        (assigned.get(id) ? '; account: ' + assigned.get(id) : ''),
    ),
  );
}

function threadsSuggest(ctx, rest) {
  const limit = parseInt(flagVal(rest, '--limit'), 10);
  let rows = [];
  try {
    rows = _threads.candidates(ctx, Number.isNaN(limit) ? {} : { limit: limit });
  } catch (e) {
    return fail(e.message);
  }
  if (JSON_MODE) {
    jsonOut(threadJsonForAgent(ctx, { candidates: rows }));
    return;
  }
  if (!rows.length) {
    print(style.ok('✓') + ' nothing looks fragmented.');
    print(
      style.dim(
        'Checked the newest ' +
          (limit || 400) +
          ' session(s): no project folder holds transcripts assigned to two or more different accounts.',
      ),
    );
    print(
      style.dim(
        'If the split is on purpose (different projects, same account) this stays empty — an unassigned session is not a switch. Assign first: keyflip sessions assign <id> <account>   ·   or let keyflip guess: keyflip sessions attribute --apply',
      ),
    );
    return;
  }
  print(
    style.warn('⚠') +
      ' ' +
      rows.length +
      ' project folder(s) have work spread over 2+ accounts and no thread covering it yet:\n',
  );
  rows.forEach(function (r) {
    print('  ' + style.bold(r.cwd || r.project));
    print(
      '    ' +
        style.dim(
          r.sessions +
            ' session(s) by ' +
            r.accounts.join(' + ') +
            ' · ' +
            r.unthreaded +
            ' not yet in a thread · last ' +
            threadStamp(r.newest.mtime),
        ),
    );
    print(
      '    ' +
        style.dim('name it: ') +
        style.bold(
          'keyflip threads create ' + (r.suggestedSlug || 'work') + ' --session ' + r.newest.sessionId.slice(0, 8),
        ),
    );
    r.open
      .slice(1, 5)
      .map(function (s) {
        return 'keyflip threads add ' + (r.suggestedSlug || 'work') + ' ' + s.sessionId.slice(0, 8);
      })
      .forEach(function (c) {
        print('      ' + style.dim('then: ') + style.bold(c));
      });
    print('');
  });
  print(style.dim('Widen the scan with --limit <n> (it reads the session index, not your transcripts).'));
}

function threadsMirror(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const t = threadAt(ctx, pos[0]);
  if (!t) return;
  const opts = { force: rest.indexOf('--force') !== -1 };
  if (rest.indexOf('--max-mib') !== -1) {
    const n = parseInt(flagVal(rest, '--max-mib'), 10);
    if (!Number.isNaN(n) && n > 0) opts.maxBytes = Math.min(512, n) * 1024 * 1024;
  }
  const r = _threads.mirror(ctx, t, opts);
  if (JSON_MODE) {
    jsonOut(threadJsonForAgent(ctx, { mirror: r }));
    if (!r.ok) return;
  }
  if (!r.ok) {
    if (r.reason === 'disabled') {
      print(
        style.warn('⚠ ') +
          'the mirror is OFF — ' +
          r.detail +
          '\n  keyflip only stores pointers unless you allow text on disk: ' +
          style.bold(r.fix),
      );
      return;
    }
    print(
      style.warn('⚠ ') +
        r.detail +
        '\n  The merged text would land in a state repo that can reach a remote. ' +
        r.fix +
        (opts.force ? '' : '\n  Re-run with ' + style.bold('--force') + ' once you are sure nothing pushes it.'),
    );
    return;
  }
  print(
    style.ok('✅') +
      ' mirrored ' +
      style.bold(t.slug) +
      ' → ' +
      r.path +
      style.dim(' (' + fmtBytes(r.bytes) + ', ' + r.mode + ')'),
  );
  if (r.forced) print(style.warn('⚠ ') + 'written despite a configured git remote (--force).');
  if (r.images && r.images.carried) print(style.dim('  · ' + r.images.carried + ' image(s) carried beside it'));
  if (r.images && r.images.note) print(style.warn('  · ' + r.images.note));
  print(style.dim('Remove the text again: ') + style.bold('keyflip threads unmirror ' + t.slug));
}

function threadsUnmirror(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const t = threadAt(ctx, pos[0]);
  if (!t) return;
  const r = _threads.unmirror(ctx, t);
  if (!r.ok) return fail('could not remove ' + r.path + ': ' + r.error);
  if (JSON_MODE) {
    jsonOut(threadJsonForAgent(ctx, { unmirrored: r }));
    return;
  }
  print(
    r.existed
      ? style.ok('✅') +
          ' removed the mirrored text for ' +
          style.bold(t.slug) +
          ' (' +
          r.path +
          '). The thread itself is unchanged.'
      : 'Nothing was mirrored for ' + style.bold(t.slug) + ' — no text on disk to remove.',
  );
}

async function threadsDrop(ctx, rest) {
  const pos = positionals(rest, THREADS_VALUE_FLAGS);
  const t = threadAt(ctx, pos[0]);
  if (!t) return;
  const autoYes = rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1 || rest.indexOf('--force') !== -1;
  if (!autoYes) {
    if (!process.stdin.isTTY)
      return fail(
        'dropping a thread needs confirmation — re-run with -y (it only forgets the NAME, never a conversation).',
      );
    print(
      'Forget the name ' +
        style.bold(t.slug) +
        style.dim(' (' + t.members.length + ' pointer(s))? No transcript, chat or account assignment is touched.'),
    );
    if (!(await confirm('Continue? [y/N] '))) {
      print('Cancelled.');
      return;
    }
  }
  const r = _threads.drop(ctx, t.slug);
  const mirrorFile = _threads.mirrorFileFor(ctx, t.slug);
  const mirrored = fs.existsSync(mirrorFile);
  print(style.ok('✅') + ' dropped thread ' + style.bold(t.slug) + ' — ' + r.members.length + ' pointer(s) forgotten.');
  if (mirrored)
    print(
      style.warn('⚠ ') +
        'its MIRRORED TEXT is still on disk at ' +
        mirrorFile +
        '\n  removing the name does not remove the conversation: ' +
        style.bold('keyflip threads unmirror ' + t.slug) +
        ' (or delete the file)',
    );
  print(style.dim('Undo through git: keyflip history | keyflip undo'));
  jsonOut({ dropped: { slug: t.slug, members: r.members.length, mirrorLeft: mirrored } });
}

async function cmdThreads(ctx, rest) {
  const sub = rest[0] && rest[0][0] !== '-' ? rest[0] : 'list';
  const args = rest[0] && rest[0][0] !== '-' ? rest.slice(1) : rest;
  switch (sub) {
    case 'list':
      return threadsList(ctx);
    case 'create':
      return threadsCreate(ctx, args);
    case 'add':
      return threadsAdd(ctx, args);
    case 'remove':
    case 'rm':
      return threadsRemove(ctx, args);
    case 'show':
    case 'get':
      return threadsShow(ctx, args);
    case 'open':
    case 'continue':
      return threadsOpen(ctx, args);
    case 'where':
      return threadsWhere(ctx, args);
    case 'suggest':
      return threadsSuggest(ctx, args);
    case 'mirror':
      return threadsMirror(ctx, args);
    case 'unmirror':
      return threadsUnmirror(ctx, args);
    case 'drop':
    case 'delete':
      return threadsDrop(ctx, args);
    default:
      return fail("unknown threads subcommand '" + rest[0] + "'. " + THREADS_USAGE);
  }
}

// E4: inject a message into a session non-interactively and print the reply —
// `claude -p "<message>" --resume <id>` in its project dir. Optionally AS another account
// (--as, or an assignment) and/or --fork (branch instead of appending). This is how you
// steer/continue a chat from another machine (keyflip carries the session; send drives it).
async function cmdSend(ctx, rest) {
  const sessionmap = _sessionmap;
  // Exclude the values of value-taking flags (--as/--message/-m) from positionals, else
  // e.g. `send <id> "hi" --as bob` would fold "bob" into the message body sent to Claude.
  const pos = positionals(rest, ['--as', '--message', '-m']);
  const id = pos[0];
  const mi = rest.indexOf('--message');
  const mm = rest.indexOf('-m');
  const message = mi !== -1 ? rest[mi + 1] : mm !== -1 ? rest[mm + 1] : pos.slice(1).join(' ');
  if (!id || !message) return fail('usage: keyflip send <id> "<message>" [--as <account>] [--fork]');
  let row;
  try {
    row = sessions.find(ctx, id);
  } catch (e) {
    return fail(e.message);
  }
  if (!row) return fail("no session matches '" + id + "'.");
  if (!_llm.available()) return fail('send needs Claude Code on PATH (`claude -p --resume`).');
  const sc = sessions.sendCommand(row, message, { fork: rest.indexOf('--fork') !== -1 });
  const cwd = row.cwd && fs.existsSync(row.cwd) ? row.cwd : process.cwd();

  // Which account to send as: explicit --as, else the session's assignment (A2), else current.
  const asI = rest.indexOf('--as');
  const asName = asI !== -1 ? rest[asI + 1] : sessionmap.get(ctx, row.sessionId);
  let env = process.env,
    em = null,
    resolved = null;
  if (asName) {
    resolved = core.resolveProfile(ctx, asName);
    if (!resolved) return fail("no such account: '" + asName + "'");
    em = profiles.email(ctx.configDir, resolved) || resolved;

    let dir;
    await withLock(ctx, function () {
      dir = session.prepareSession(ctx, resolved, { share: true, shareHistory: true, onNote: saySessionNote });
    });
    env = session.sessionEnv(ctx, dir).env;
  }
  if (JSON_MODE) {
    jsonOut({
      send: { session: row.sessionId, as: resolved || null, cwd: cwd, command: sc.command + ' ' + sc.args.join(' ') },
    });
    return;
  }
  print(
    'Sending to ' +
      style.bold(row.sessionId.slice(0, 8)) +
      (em ? ' as ' + em : '') +
      (rest.indexOf('--fork') !== -1 ? ' ' + style.dim('(forked)') : '') +
      ' via ' +
      style.bold('claude -p') +
      ' ' +
      style.dim('(spends quota)') +
      '…\n',
  );
  const bin = process.env.KEYFLIP_CLAUDE_BIN || 'claude';
  const r = _child_process.spawnSync(bin, sc.args, { stdio: 'inherit', cwd: cwd, env: env });
  if (resolved)
    await withLock(ctx, function () {
      try {
        saySessionNote(session.endSession(ctx, resolved).note);
      } catch (e) {
        /* best-effort */
      }
    });
  process.exitCode = typeof r.status === 'number' ? r.status : 1;
}

// A parallel session that ended with a login that was not saved (session.endSession).
function saySessionNote(note) {
  if (note) process.stderr.write(style.warn('⚠️  ') + note.replace(/\n/g, '\n   ') + '\n');
}

async function cmdResume(ctx, rest) {
  const sessionmap = _sessionmap;
  // positionals() knows --as takes a value, so `resume --as bob 5` resolves to `5`, not `bob`.
  const arg = positionals(rest, ['--as'])[0];
  if (!arg) return fail('usage: keyflip resume <number|session-id> [--run] [--as <account>]');
  let row;
  if (/^[0-9]{1,3}$/.test(arg)) {
    row = sessions.list(ctx, { limit: 200 })[parseInt(arg, 10) - 1];
  } else {
    try {
      row = sessions.find(ctx, arg);
    } catch (e) {
      return fail(e.message);
    }
  }
  if (!row) return fail('no such session: ' + arg);
  const rc = sessions.resumeCommand(row);
  const wantRun = rest.indexOf('--run') !== -1;

  // A2: resume AS a specific account (explicit --as, or a saved assignment when --run) —
  // isolated via CLAUDE_CONFIG_DIR so the machine's ACTIVE profile is NOT changed.
  const asI = rest.indexOf('--as');
  const explicitAs = asI !== -1 ? rest[asI + 1] : null;
  const assigned = sessionmap.get(ctx, row.sessionId);
  const asName = explicitAs || (wantRun ? assigned : null);
  if (asName) {
    const name = core.resolveProfile(ctx, asName);
    if (!name) return fail("no such account: '" + asName + "'");
    const em = profiles.email(ctx.configDir, name) || name;
    const cwd = rc.cwd && fs.existsSync(rc.cwd) ? rc.cwd : process.cwd();
    if (JSON_MODE) {
      jsonOut({ sessionId: row.sessionId, as: name, cwd: cwd, command: rc.command + ' ' + rc.args.join(' ') });
      return;
    }
    const autoYes = rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1 || rest.indexOf('--force') !== -1;
    if (!autoYes) {
      if (!process.stdin.isTTY) return fail('resuming as ' + em + ' launches a PARALLEL session — re-run with -y.');
      print(
        'Resume ' +
          row.sessionId.slice(0, 8) +
          ' as ' +
          style.bold(em) +
          ' — parallel (this terminal only); your active account stays unchanged.',
      );
      if (!(await confirm('Continue? [y/N] '))) {
        print('Cancelled.');
        return;
      }
    }

    let dir;
    await withLock(ctx, function () {
      dir = session.prepareSession(ctx, name, { share: true, shareHistory: true, onNote: saySessionNote });
    });
    const se = session.sessionEnv(ctx, dir);
    print('Resuming as ' + em + ' (this terminal only)…');
    const bin = process.env.KEYFLIP_CLAUDE_BIN || 'claude';
    const r = _child_process.spawnSync(bin, rc.args, { stdio: 'inherit', cwd: cwd, env: se.env });
    await withLock(ctx, function () {
      try {
        saySessionNote(session.endSession(ctx, name).note);
      } catch (e) {
        /* best-effort */
      }
    });
    process.exitCode = typeof r.status === 'number' ? r.status : 1;
    return;
  }

  if (JSON_MODE) {
    jsonOut({
      sessionId: row.sessionId,
      cwd: rc.cwd,
      command: rc.command + ' ' + rc.args.join(' '),
      assignedTo: assigned || null,
    });
    return;
  }
  if (wantRun) {
    if (rc.cwd && !fs.existsSync(rc.cwd))
      print(style.warn('⚠️  original directory is gone: ' + rc.cwd + ' — launching in the current directory.'));
    const cwd = rc.cwd && fs.existsSync(rc.cwd) ? rc.cwd : process.cwd();
    const bin = process.env.KEYFLIP_CLAUDE_BIN || 'claude';
    const r = _child_process.spawnSync(bin, rc.args, { stdio: 'inherit', cwd: cwd });
    process.exitCode = typeof r.status === 'number' ? r.status : 1;
    return;
  }
  print('Resume this session with:');
  print('  cd ' + (rc.cwd || '<dir>') + ' && ' + rc.command + ' ' + rc.args.join(' '));
  if (assigned)
    print(
      '  ↳ assigned to ' +
        (profiles.email(ctx.configDir, assigned) || assigned) +
        ' — ' +
        style.bold('keyflip resume ' + row.sessionId.slice(0, 8) + ' --run') +
        ' launches it as that account (no profile switch).',
    );
  else print('(or re-run with --run to launch it now; --as <account> to run it under another account)');
}

// #6 backup
function cmdBackup(ctx, rest) {
  const sub = rest[0] || 'now';
  if (sub === 'now' || sub === 'create') {
    const r = backup.create(ctx);
    print(
      style.ok('✅') + ' backup ' + r.name + '  (' + r.files + ' files, ' + Math.round(r.sizeBytes / 1024) + ' KB)',
    );
    jsonOut({ created: r.name, files: r.files });
    return;
  }
  if (sub === 'list') {
    const all = backup.list(ctx);
    if (JSON_MODE) {
      jsonOut({ backups: all });
      return;
    }
    if (!all.length) {
      print('No backups yet — make one: keyflip backup now');
      return;
    }
    all.forEach(function (b, i) {
      print('  [' + (i + 1) + '] ' + b.name + '   ' + Math.round(b.sizeBytes / 1024) + ' KB   ' + (b.mtime || ''));
    });
    return;
  }
  if (sub === 'restore') {
    if (!rest[1]) return fail('usage: keyflip backup restore <number|name>');
    const r = backup.restore(ctx, rest[1]);
    print(style.ok('✅') + ' restored ' + r.name + ' (' + r.files + ' files). A pre-restore safety backup was taken.');
    const has = (n) => fs.existsSync(path.join(ctx.configDir, n));
    if (has('fleet.json') && !has('fleet-key.json'))
      print(
        '  The key this machine signs its fleet commands with is private and in no backup. The next `keyflip fleet push`' +
          ' makes a new one; the other machines take it after `keyflip fleet trust ' +
          _fleet.identity(ctx).machineId +
          ' --passphrase-file <f>`.',
      );
    jsonOut({ restored: r.name });
    return;
  }
  if (sub === 'prune') {
    const keep = rest[1] ? parseInt(rest[1], 10) || backup.DEFAULT_KEEP : backup.DEFAULT_KEEP;
    const removed = backup.prune(ctx, keep);
    print('pruned ' + removed + ' old backup(s), kept ' + keep + '.');
    return;
  }
  return fail('usage: keyflip backup [now|list|restore <n>|prune [keep]]');
}

// #11 keyflip:// share URL
function cmdShare(ctx, rest) {
  const resource = provider.exists(ctx, rest[0])
    ? 'provider'
    : profiles.read(ctx.configDir, rest[0])
      ? 'account'
      : null;
  const name = rest[0];
  if (!name || !resource) return fail('usage: keyflip share <provider-or-account> [--no-secrets]');
  const url = share.build(ctx, resource, name, { noSecrets: rest.indexOf('--no-secrets') !== -1 });
  if (JSON_MODE) {
    jsonOut({ url: url, resource: resource });
    return;
  }
  if (resource === 'provider' && rest.indexOf('--no-secrets') === -1) {
    print(style.warn('⚠️  This link may carry the API key — treat it as a secret.'));
  }
  print(url);
}

// #44 — `keyflip secrets [list|tolerate|untolerate]`: manage what the history scan FINDS.
//
// The scan (#41) reports every secret-shaped object in the state repo's git history, and `doctor` marks
// that `✗` + "rotate the credential". Some of those findings are decisions, not accidents: a free-tier
// Google AI key sitting in the provider file it was written to is real, known, and not worth an alarm
// every time the user runs a diagnostic. `secrets tolerate` says so ONCE, in a versioned policy file,
// and three things follow: the finding stops being an alarm, the rotation advice stops being repeated,
// and — this is the part that is NOT an exemption — the path stays in `keyflip scrub-history`'s plan,
// because "unimportant" never means "fine to leave readable in an old commit".
//
// A rule names a PATH and/or a secret KIND, never a value. It cannot match on a value even by accident:
// that would put a fingerprint of a secret into the git-versioned state repo, the rule `chains` already
// holds. That is also why the note is redacted before it is stored.
async function cmdSecrets(ctx, rest) {
  const leakscan = _leakscan;
  const pol = _secretpolicy;
  const positional = [];
  const kinds = []; // --kind is repeatable: `--kind google-api-key --kind jwt`
  let note = null;
  let pathFlag = null;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--kind' || a === '--note' || a === '--path') {
      const v = rest[i + 1];
      if (v == null || v.charAt(0) === '-') continue; // a flag with no value is the flag being wrong, not a value
      i++;
      if (a === '--kind') kinds.push(v);
      else if (a === '--note') note = v;
      else pathFlag = v;
      continue;
    }
    if (a.charAt(0) === '-') continue;
    positional.push(a);
  }
  const verb = positional[0] || 'list';
  const wantRepo = function () {
    return _vcs.isRepo(ctx);
  };

  if (verb === 'tolerate' || verb === 'untolerate') {
    // `tolerate <path>`, `tolerate --path <path>`, or `--kind <kind>` alone (a kind that is ALWAYS fine,
    // anywhere) which becomes the explicit any-path rule.
    const target = pathFlag || positional[1] || (kinds.length && verb === 'tolerate' ? '*' : null);
    if (!target)
      return fail(
        'which path? ' +
          (verb === 'tolerate'
            ? 'keyflip secrets tolerate <path> [--kind <secret-kind>] — run keyflip secrets list to see them, or pass --kind alone for a kind that is always fine.'
            : 'keyflip secrets untolerate <path> — run keyflip secrets list to see the rules.'),
      );
    let action = null;
    if (verb === 'tolerate') {
      const r = pol.addRule(ctx, { path: target, kinds: kinds, note: note, now: ctx.now });
      if (!r.ok) return fail(r.reason);
      action = r.rule;
      print(
        style.ok('✅') +
          ' tolerated ' +
          style.bold(r.rule.path) +
          (r.rule.kinds.length
            ? style.dim(' (kind: ' + r.rule.kinds.join(', ') + ')')
            : style.dim(' (any kind on that path)')),
      );
      if (r.replaced) print(style.dim('  replaced the identical rule that was already there.'));
      if (r.noteRedacted)
        print(
          style.warn('⚠ ') +
            'the note was redacted before storing (' +
            r.noteRedacted +
            ' value(s)) — the policy file is git-versioned and never holds a secret.',
        );
    } else {
      const r = pol.removeRule(ctx, { path: target, kinds: kinds });
      if (!r.ok) return fail(r.reason);
      if (!r.removed.length) {
        print(style.dim('No rule on ') + style.bold(target) + ' — ' + r.reason + '.');
        jsonOut({ secrets: { action: verb, path: target, removed: [], rules: r.kept } });
        return;
      }
      action = { removed: r.removed };
      print(
        style.ok('✅') +
          ' removed ' +
          r.removed.length +
          ' rule(s) — ' +
          r.removed
            .map(function (x) {
              return x.path;
            })
            .join(', ') +
          ' — those findings are alarms again.',
      );
    }
    // The feedback that makes this trustworthy: what the change did to THIS scan, right now, before the
    // user has to run anything to find out. Read-only.
    const hist = wantRepo() ? leakscan.historyLeaks(ctx) : null;
    const cls = hist && hist.ok ? pol.classify(ctx, hist.leaks) : null;
    if (cls) {
      print(
        '  now silencing ' +
          style.bold(String(cls.tolerated.length)) +
          ' finding(s) over ' +
          pathsOf(cls.tolerated).length +
          ' path(s); ' +
          style.bold(String(cls.alarms.length)) +
          ' still an alarm.',
      );
      if (cls.broad.length)
        print(
          style.warn('⚠ ') +
            cls.broad.length +
            " broad rule(s) (a * or a trailing /), so they also cover anything NEW at that path — keyflip secrets list shows each one's reach.",
        );
      print(
        style.dim(
          '  keyflip scrub-history still removes every one of them — a toleration is an end to the ALARM, not an exemption from cleaning.',
        ),
      );
    }
    print(style.dim('  policy: ' + pol.FILE_NAME + ' in the state dir (versioned, value-free) · undo: keyflip undo'));
    jsonOut({
      secrets: {
        action: verb,
        rule: action,
        silenced: cls ? cls.tolerated.length : 0,
        silenced_paths: cls ? pathsOf(cls.tolerated) : [],
        alarms: cls ? cls.alarms.length : 0,
        still_scrubbed: cls ? pathsOf(cls.findings) : [],
      },
    });
    return;
  }

  // ---- list (default) ----
  const only = rest.indexOf('--alarms') !== -1;
  const policy = pol.load(ctx);
  const hist = wantRepo() ? leakscan.historyLeaks(ctx) : null;
  const cls = hist && hist.ok ? pol.classify(ctx, hist.leaks, { policy: policy }) : null;
  if (JSON_MODE) {
    jsonOut({
      secrets: {
        policy: {
          file: pol.FILE_NAME,
          exists: policy.exists,
          rules: policy.rules,
          dropped: policy.dropped,
          error: policy.error,
        },
        repo: wantRepo() ? undefined : 'no git repo in the state dir',
        history: hist ? historyJson(hist, cls) : null,
        alarms: cls ? cls.alarms.length : null,
        tolerated: cls ? cls.tolerated.length : null,
        keepsakes: keepsakeSummary(ctx),
      },
    });
    return;
  }
  print(
    style.bold('keyflip secrets') +
      ' — what the history scan found, and what keyflip has been told to expect' +
      style.dim('  (' + ctx.configDir + ')'),
  );
  if (hist === null)
    print(
      style.warn('⚠ ') +
        'the state dir is not a git repo — there is no history to judge. keyflip versioning on, then keyflip doctor --history.',
    );
  else if (!hist.ok) print(style.err('✗') + ' the history could not be read (' + hist.reason + ').');
  else {
    print(
      '  ' +
        style.dim(
          hist.scanned +
            ' blob(s) scanned' +
            (hist.skipped ? ', ' + hist.skipped + ' skipped as too large' : '') +
            (hist.truncated ? ' [capped — more objects exist]' : ''),
        ),
    );
    if (!hist.leaks.length)
      print(style.ok('✅') + ' no secret-shaped object and no secret-path capture is reachable in the history.');
    else {
      const rows = cls.findings.filter(function (f) {
        return !only || !f.tolerated;
      });
      rows.forEach(function (f) {
        print(
          '  ' +
            (f.tolerated ? style.dim('•') : style.err('✗')) +
            ' ' +
            (f.tolerated ? style.dim(f.file) : f.file) +
            style.dim(
              '  ·  ' +
                f.labels.join(', ') +
                (f.confidence === 'low' ? ' [weak match]' : '') +
                '  ·  ' +
                fmtBytes(f.bytes) +
                '  ·  ' +
                f.commits +
                ' commit(s)  ·  ' +
                (f.trackedNow ? 'still tracked' : 'history only'),
            ),
        );
        if (f.tolerated)
          print(
            '      ' +
              style.dim(
                '↳ tolerated by rule ' +
                  f.by +
                  (f.byNote ? ' — ' + f.byNote : '') +
                  '   (still scrubbed from history by keyflip scrub-history)',
              ),
          );
        else
          print(
            '      ' +
              style.dim(
                '↳ keyflip secrets tolerate ' +
                  JSON.stringify(f.file) +
                  (f.labels.length === 1 && f.labels[0] !== pol.PATH_ONLY_LABEL ? ' --kind ' + f.labels[0] : '') +
                  '   (if this one is expected)',
              ),
          );
      });
      print(
        '  ' +
          (cls.alarms.length ? style.err('✗ ') : style.ok('✓ ')) +
          cls.alarms.length +
          ' alarm(s), ' +
          style.dim(cls.tolerated.length + ' tolerated') +
          (only && cls.tolerated.length ? style.dim(' (' + cls.tolerated.length + ' hidden by --alarms)') : '') +
          ' — every one of them is still removed by keyflip scrub-history.',
      );
    }
  }
  print('');
  print(
    style.bold('policy') +
      (policy.exists ? style.dim('  (' + pol.FILE_NAME + ', versioned)') : style.dim('  (none yet)')),
  );
  if (policy.error)
    print(
      style.err('✗') +
        ' ' +
        pol.FILE_NAME +
        ' ' +
        policy.error +
        ' — keyflip applied NO rule, so the alarms above are complete.',
    );
  if (policy.dropped)
    print(
      style.warn('⚠ ') +
        policy.dropped +
        ' rule(s) in the file were not usable and were NOT applied — a rule needs a repo-relative path and known KIND(s).',
    );
  if (!policy.rules.length && !policy.error)
    print(style.dim('  no rule — every finding is an alarm. keyflip secrets tolerate <path> [--kind <kind>]'));
  else {
    const allLeaks = cls ? cls.findings : [];
    policy.rules.forEach(function (r) {
      const cov = pol.coverageOf(ctx, allLeaks, r);
      print(
        '  • ' +
          style.bold(r.path) +
          (r.kinds.length ? style.dim(' [' + r.kinds.join(', ') + ']') : style.dim(' [any kind]')) +
          style.dim(
            '  ·  ' +
              cov.findings +
              ' finding(s) over ' +
              cov.paths.length +
              ' path(s)' +
              (r.note ? '  ·  ' + r.note : ''),
          ),
      );
      if (r.path === '*' || r.path.indexOf('*') !== -1 || r.path.slice(-1) === '/')
        print(
          style.dim(
            '      ↳ a broad rule: it also covers anything NEW at that path. ' +
              (cov.paths.length > 1 ? 'Currently ' + cov.paths.join(', ') + '.' : 'That is fine while you mean it.'),
          ),
        );
    });
  }
  // Kept OUT of the policy on purpose, so say so rather than let the user think it is silenced.
  const keeps = keepsakeSummary(ctx);
  if (keeps.leaks)
    print(
      '\n  ' +
        style.warn('⚠ ') +
        keeps.leaks +
        ' keepsake(s) hold a secret shape. ' +
        style.bold('A policy never silences a keepsake') +
        " — that text is keyflip's own writing, it travels through recall/migrate/sync, and the fix is " +
        style.bold('keyflip memory audit --apply') +
        '.',
    );
}

function pathsOf(findings) {
  const out = [];
  findings.forEach(function (f) {
    if (out.indexOf(f.file) === -1) out.push(f.file);
  });
  return out;
}
// Counts only. A keepsake leak is reported next to the history findings so the user sees the whole
// picture in one command — and sees that `secrets tolerate` deliberately does not reach it.
function keepsakeSummary(ctx) {
  try {
    const a = _leakscan.keepsakeAudit(ctx, _memory);
    return { leaks: a.leaks.length, audited: a.audited };
  } catch (e) {
    return { leaks: 0, audited: 0 };
  }
}

// #13 diagnostics
// #41 — `keyflip scrub-history [--apply]`: remove secret-bearing paths from keyflip's OWN state-repo
// history. Untracking a file is not the same as removing it: every old commit still resolves the blob.
// DRY RUN by default; --apply refuses outright unless git-filter-repo exists (a hand-rolled rewrite
// can corrupt the repo) and always bundles the current history first.
async function cmdScrubHistory(ctx, rest) {
  const leakscan = _leakscan;
  const vcsmod = _vcs;
  if (!vcsmod.isRepo(ctx))
    return fail(
      'the state dir is not a git repo (' +
        ctx.configDir +
        ') — nothing versioned to scrub. Enable it with: keyflip versioning on',
    );
  const apply = rest.indexOf('--apply') !== -1;
  const yes = rest.indexOf('-y') !== -1 || rest.indexOf('--force') !== -1;
  // A leaked path that is STILL tracked is live state — scrubbing it deletes the working file too.
  // Opt-in only, so the default plan can never cost the user a file they are still using.
  const includeTracked = rest.indexOf('--include-tracked') !== -1;
  const mi = rest.indexOf('--max-blobs');
  const scanOpts = mi !== -1 ? { maxBlobs: parseInt(rest[mi + 1], 10) || undefined } : {};
  print(style.bold('keyflip scrub-history') + ' — ' + style.dim(ctx.configDir));
  const hist = leakscan.historyLeaks(ctx, scanOpts);
  if (!hist.ok) return fail('could not read the history (' + hist.reason + ').');
  // #44: the policy decides what is an ALARM in this report, never what is in the plan. A tolerated path
  // is scrubbed exactly like an alarming one — history cleanup is the thing toleration cannot opt out of.
  const pol = _secretpolicy.load(ctx);
  const cls = _secretpolicy.classify(ctx, hist.leaks, { policy: pol });
  print(
    '  scanned ' +
      style.bold(String(hist.scanned)) +
      ' blob(s)' +
      (hist.skipped ? ', skipped ' + hist.skipped + ' over the size cap' : '') +
      (hist.truncated ? ' ' + style.warn('[capped — more objects exist; raise --max-blobs]') : ''),
  );
  if (!hist.leaks.length) {
    print(style.ok('✅') + ' history is clean — no secret-shaped object and no secret-path capture is reachable.');
    jsonOut({ scrubHistory: { scanned: hist.scanned, leaks: [], plan: null, applied: false } });
    return;
  }
  const plan = leakscan.planScrub(ctx, hist.leaks, {
    now: ctx.now,
    includeTracked: includeTracked,
    policy: pol,
  });
  print(
    '  ' +
      (cls.alarms.length ? style.err('✗') : style.ok('✓')) +
      ' ' +
      hist.leaks.length +
      ' leaked object(s) across ' +
      (plan.paths.length + plan.skippedTracked.length) +
      ' path(s)' +
      (cls.tolerated.length ? style.dim(' — ' + cls.tolerated.length + ' tolerated, still scrubbed') : '') +
      ':',
  );
  cls.findings.forEach(function (l) {
    const tag = l.trackedNow ? 'still tracked' : 'history only';
    print(
      '    ' +
        (l.tolerated ? style.dim('•') : style.err('•')) +
        ' ' +
        (l.tolerated ? style.dim(l.file) : l.file) +
        style.dim(
          '  ·  ' +
            (l.kinds.length ? l.kinds.join(', ') : 'secret-path capture') +
            (l.confidence === 'low' ? ' [weak match]' : '') +
            '  ·  ' +
            fmtBytes(l.bytes) +
            '  ·  ' +
            l.commits +
            ' commit(s)  ·  ' +
            tag,
        ) +
        (l.tolerated ? style.dim('  ·  tolerated (' + l.by + ')') : ''),
    );
  });
  plan.warns.forEach(function (w) {
    print('  ' + style.warn('!') + ' ' + w);
  });
  if (plan.blockers.length) {
    plan.blockers.forEach(function (b) {
      print('  ' + style.err('✗') + ' ' + b);
    });
    jsonOut({
      scrubHistory: {
        scanned: hist.scanned,
        leaks: cls.findings,
        alarms: cls.alarms.length,
        tolerated: cls.tolerated.length,
        plan: plan,
        applied: false,
        blocked: true,
      },
    });
    return;
  }
  if (!apply) {
    print('\n' + style.dim('Dry run. --apply writes the bundle and rewrites history with git-filter-repo.'));
    jsonOut({
      scrubHistory: {
        scanned: hist.scanned,
        leaks: cls.findings,
        alarms: cls.alarms.length,
        tolerated: cls.tolerated.length,
        plan: plan,
        applied: false,
      },
    });
    return;
  }
  if (!yes && process.stdin.isTTY) {
    const ok = await confirm(
      'Rewrite ' +
        plan.paths.length +
        ' path(s) out of the state-repo history' +
        (plan.toleratedPaths.length
          ? ' (' + plan.toleratedPaths.length + ' tolerated by policy, still scrubbed)'
          : '') +
        '? [y/N] ',
    );
    if (!ok) {
      print('Cancelled — the history is untouched.');
      return;
    }
  } else if (!yes && !process.stdin.isTTY) {
    return fail('re-run with -y to confirm (this rewrites git history).');
  }
  const r = leakscan.applyScrub(ctx, hist.leaks, { now: ctx.now, includeTracked: includeTracked, policy: pol });
  if (!r.ok) return fail(r.reason + (r.restored ? ' — ' + r.restored : ''));
  print(
    style.ok('✅') +
      ' removed ' +
      r.removed.length +
      ' path(s) from history; backup bundle at ' +
      r.bundle +
      ' (0600).',
  );
  const after = leakscan.historyLeaks(ctx);
  const afterClass = after.ok ? _secretpolicy.classify(ctx, after.leaks, { policy: pol }) : null;
  print(
    after.ok && !after.leaks.length
      ? style.ok('✓') +
          ' re-scan is clean (' +
          after.scanned +
          ' blob(s)). Delete the bundle once you are sure you do not need it.'
      : style.warn('⚠') +
          ' re-scan still reports ' +
          after.leaks.length +
          ' object(s) — inspect before deleting the bundle.',
  );
  jsonOut({
    scrubHistory: {
      applied: true,
      removed: r.removed,
      removed_tolerated: plan.toleratedPaths,
      bundle: r.bundle,
      rescan: afterClass ? historyJson(after, afterClass) : historyJson(after),
    },
  });
}

// #39 — `keyflip chains [account] [--tighten [--apply]]`: what one account's login is actually MADE
// of, who can renew each piece, and where the chain therefore dies. Structural facts only: never
// reads a secret's content, never touches the Keychain, and writes nothing but a file mode under
// --tighten --apply. The value is the three failure modes that were otherwise invisible until a
// switch misbehaved: a capture is a copy of a store that kept MOVING; one browser profile / one app
// cookie jar can only ever hold ONE account; and a 644 cookie dump is readable by the whole machine.
async function cmdChains(ctx, rest) {
  const doTighten = rest.indexOf('--tighten') !== -1;
  const apply = rest.indexOf('--apply') !== -1;
  const only = rest.filter(function (a) {
    return a.length && a[0] !== '-';
  })[0];
  if (doTighten) {
    const t = _chains.tighten(ctx, { apply: apply });
    print(style.bold('keyflip chains --tighten') + ' — ' + style.dim(_chains.display(ctx, ctx.configDir)));
    if (!t.changed.length && !t.refused.length) {
      print(style.ok('✅') + ' no state-repo secret has a loose mode — nothing to do.');
      jsonOut({ chains: { tighten: t } });
      return;
    }
    t.changed.forEach(function (c) {
      print(
        '  ' +
          (apply ? style.ok('✓') : style.dim('•')) +
          ' ' +
          c.file +
          '  ' +
          c.from +
          ' → ' +
          c.to +
          (apply ? '' : style.dim('  (dry run)')),
      );
    });
    t.refused.forEach(function (r) {
      print('  ' + style.warn('!') + ' left alone: ' + r.file + ' — ' + r.reason);
    });
    if (!apply)
      print('\n' + style.dim('Dry run. --apply chmods these to 600 — nothing else, and never outside the state repo.'));
    else print(style.ok('✅') + ' tightened ' + t.changed.length + ' file(s); ' + t.remaining + ' still loose.');
    jsonOut({ chains: { tighten: t } });
    return;
  }

  // The scope belongs in the query, not in a post-hoc filter: chains(ctx, {account}) recomputes the
  // summary so a scoped report can never print whole-store counts it did not look at.
  const c = _chains.chains(ctx, only ? { account: only } : {});
  print(style.bold('keyflip chains') + ' — ' + style.dim(c.configDir));
  if (only && !c.accounts.length) print('  ' + style.warn('!') + ' no credentials are filed under "' + only + '"');
  const map = _chains.index(c.nodes);
  const nowMs = Date.parse(ctx.now()) || Date.now();
  const age = function (n) {
    if (!n.mtimeMs) return '';
    const days = Math.floor((nowMs - n.mtimeMs) / 86400000);
    return days <= 0 ? 'today' : days === 1 ? '1d' : days + 'd';
  };
  c.accounts.forEach(function (a) {
    print(
      '\n  ' +
        style.bold(a.account) +
        style.dim(
          '  ·  ' +
            a.present +
            ' held' +
            (a.missing ? ', ' + a.missing + ' not stored here' : '') +
            (a.unprobed ? ', ' + a.unprobed + ' in the Keychain (unprobed)' : '') +
            '  ·  renews with: ' +
            (a.renewableBy.join(' / ') || 'nothing') +
            '  ·  bottoms out at: ' +
            (a.roots.length ? a.roots.join(', ') : 'nothing traceable (a copy keyflip cannot interpret)'),
        ),
    );
    c.nodes
      .filter(function (n) {
        return n.account === a.account;
      })
      .forEach(function (n) {
        const state =
          n.exists === true
            ? [n.mode, fmtBytes(n.bytes), age(n)].filter(Boolean).join(' · ')
            : n.exists === null
              ? 'unprobed'
              : 'absent';
        const src = n.source && map[n.source] ? '← ' + n.source : '';
        print(
          '    • ' +
            (n.exists === true ? '' : n.exists === null ? style.dim('? ') : style.dim('– ')) +
            n.kind +
            '  ' +
            String(n.file) +
            style.dim('  ·  ' + state + (src ? '  ·  ' + src : '') + (n.secret ? '' : '  ·  not a credential')),
        );
      });
  });
  const shared = c.nodes.filter(function (n) {
    return n.account === null && n.secret && n.exists !== false && !n.synthetic;
  });
  if (shared.length) {
    print('\n  ' + style.dim('machine-wide stores (no single account owns these):'));
    shared.forEach(function (n) {
      print(
        '    • ' +
          n.kind +
          '  ' +
          String(n.file) +
          style.dim(
            '  ·  ' +
              (n.exists === null ? 'unprobed' : fmtBytes(n.bytes) + ' · ' + age(n)) +
              (n.note ? '  ·  ' + n.note : ''),
          ),
      );
    });
  }
  print('');
  if (!c.risks.length) {
    print(
      style.ok('✅') +
        ' every credential keyflip holds is filed under a known account, no older than its source, and private.',
    );
  } else {
    print(
      style.bold('  ' + c.risks.length + ' structural risk(s):') +
        ' ' +
        style.dim(c.summary.high + ' high, ' + c.summary.warn + ' advisory'),
    );
    c.risks.forEach(function (r) {
      print('    ' + (r.severity === 'high' ? style.err('✗') : style.warn('⚠')) + ' ' + r.kind + ': ' + r.detail);
      print('      ' + style.dim('↳ ' + r.fix));
    });
  }
  print(
    style.dim(
      '\n  Read-only: chains never opens a secret file (stats only) and never queries the Keychain, so a' +
        '\n  "keychain:" location is reported unprobed. Nothing here is written to the state repo.',
    ),
  );
  jsonOut({
    chains: {
      account: only || null,
      accounts: c.accounts,
      // Same reason as the MCP tool: this JSON gets pasted into agent chats and logged. The relative
      // path is the useful part; the absolute one maps the user's filesystem for no benefit.
      risks: c.risks.map(_chains.publicRisk),
      nodes: c.nodes.map(_chains.publicNode),
      summary: c.summary,
    },
  });
}

async function cmdDoctor(ctx, rest) {
  const r = await doctor.diagnose(ctx, { run: ctx.run || run, fetch: ctx.fetch });
  // `--history` is opt-in because it walks every blob keyflip ever committed (a few seconds, read-only).
  const wantHistory = rest.indexOf('--history') !== -1;
  if (wantHistory && !JSON_MODE) print('  … scanning git history (' + ctx.configDir + ')');
  const hist = wantHistory ? _leakscan.historyLeaks(ctx) : null;
  // #44: the scan stays broad, the VERDICT is the policy's. A finding the user has ruled "expected here"
  // is reported and counted separately, so `doctor`'s headline can be honest ("no alarms") without the
  // scan ever getting narrower.
  const histClass = hist && hist.ok ? _secretpolicy.classify(ctx, hist.leaks) : null;
  if (JSON_MODE) {
    jsonOut({ ok: r.ok, checks: r.checks, history: hist ? historyJson(hist, histClass) : undefined });
    return;
  }
  print('keyflip doctor:');
  r.checks.forEach(function (c) {
    const mark =
      c.ok === false
        ? style.err('✗')
        : c.ok === 'warn'
          ? style.warn('⚠')
          : c.ok === true
            ? style.ok('✓')
            : style.dim('•');
    print('  ' + mark + ' ' + c.name + (c.detail ? '  — ' + c.detail : ''));
    if (c.fix && c.ok !== true) print('      ' + style.dim('↳ ' + c.fix));
  });
  const warns = r.checks.filter(function (c) {
    return c.ok === 'warn';
  }).length;
  if (hist) printHistoryLeaks(hist, histClass);
  print('');
  // A reachable secret outranks advisory noise: `--history` was asked for, so its ✗ is the headline.
  // Only an ALARM outranks it, though — a tolerated finding is the user's own recorded decision, and
  // re-alarming on it every run is precisely the noise that gets `doctor` skipped.
  const alarms = histClass ? histClass.alarms : hist ? hist.leaks : [];
  const tolerated = histClass ? histClass.tolerated : [];
  const historyOnly = alarms.filter(function (l) {
    return !l.trackedNow;
  }).length;
  print(
    !r.ok
      ? style.err('Some checks need attention (see ✗ above).')
      : alarms.length
        ? style.warn(
            alarms.length +
              ' secret-bearing object(s) still an ALARM in git history (' +
              historyOnly +
              ' of them untracked — safe to scrub)' +
              (tolerated.length ? ', ' + tolerated.length + ' more tolerated by policy' : '') +
              ' — keyflip scrub-history',
          )
        : warns
          ? style.warn(warns + ' advisory warning(s) (⚠).')
          : style.ok('All good.'),
  );
  if (histClass && tolerated.length && !alarms.length)
    print(
      style.dim(
        '  (' +
          tolerated.length +
          ' history finding(s) are tolerated by your policy and still get scrubbed by keyflip scrub-history — keyflip secrets list)',
      ),
    );
  if (histClass && histClass.policyError)
    print(style.err('✗') + ' ' + _secretpolicy.FILE_NAME + ': ' + histClass.policyError + ' — no rule was applied.');
}

// `keyflip freshness [--json]` (alias `age`) — how fresh is every login keyflip would restore?
//
// The two credential families age differently, and this command says which is which:
//   - the CLI OAuth token renews itself (`keyflip refresh`, `--schedule` keeps doing it);
//   - a claude.ai sign-in (the desktop app's real login, and the browser's) CANNOT be renewed by
//     anything but a human: it ends 28 days after the sign-in, and the server can call it too old
//     sooner ("Sign in again"). keyflip measures its age from the cookie's creation time (never its
//     value) and learns the age at which the server has refused one.
// The only write: when the app is latched on that refusal right now, the age is recorded (ages only,
// in <configDir>/freshness/) so later warnings come before the banner.
async function cmdFreshness(ctx, rest) {
  const r = _sessionage.report(ctx);
  let recorded = null;
  if (r.stale && r.stale.stale) {
    try {
      recorded = _sessionage.noteStale(ctx, r.stale);
    } catch (e) {
      recorded = null;
    }
    if (recorded) r.staleAfterDays = _sessionage.staleAfterDays(ctx.configDir);
  }
  let activeEmail = null;
  try {
    activeEmail = core.currentEmail(ctx);
  } catch (e) {
    activeEmail = null;
  }
  const cli = {};
  r.accounts.forEach(function (a) {
    const live = !!(activeEmail && profiles.email(ctx.configDir, a.name) === activeEmail);
    let c;
    try {
      c = live ? verifymod.checkLiveCliToken(ctx, { liveAccount: a.name }) : verifymod.checkCliToken(ctx, a.name, {});
    } catch (e) {
      c = { state: 'none', detail: 'credential store unreadable' };
    }
    cli[a.name] = { live: live, state: c.state, detail: c.detail, refreshable: !!c.refreshable };
  });
  if (JSON_MODE) {
    jsonOut({
      staleAfterDays: r.staleAfterDays,
      stale: r.stale,
      recorded: recorded || undefined,
      live: r.live,
      accounts: r.accounts.map(function (a) {
        return Object.assign({ cli: cli[a.name] }, a);
      }),
    });
    return;
  }
  const mark = function (state) {
    if (state === 'fresh' || state === 'ok') return style.ok('✓');
    if (state === 'aging' || state === 'expiring' || state === 'warn' || state === 'unreadable') return style.warn('⚠');
    if (state === 'none' || state === 'signed-out') return style.dim('·');
    return style.err('✗');
  };
  const line = function (label, e) {
    if (!e) return;
    const text =
      e.state === 'unreadable'
        ? 'could not read the cookie jar'
        : e.state === 'signed-out'
          ? 'no claude.ai session'
          : _sessionage.fmt(e) + (e.state !== 'fresh' ? ' — ' + e.state : '');
    print('    ' + mark(e.state) + ' ' + (label + '         ').slice(0, 9) + text);
  };
  print('keyflip freshness:');
  print(
    style.dim(
      '  the CLI token renews itself (keyflip refresh); a claude.ai sign-in cannot — it lasts 28 days from\n' +
        '  the moment you signed in, and claude.ai may ask for a new one sooner.',
    ),
  );
  if (r.live.app || r.live.browsers.length) {
    print('');
    print('  right now');
    if (r.live.app) line('app', Object.assign({}, r.live.app));
    if (r.live.app && r.live.app.profile) print('      ' + style.dim('the desktop app is on ' + r.live.app.profile));
    r.live.browsers.forEach(function (b) {
      line(b.browser, b);
    });
  }
  r.accounts.forEach(function (a) {
    print('');
    print('  ' + style.bold(a.name) + (cli[a.name].live ? style.dim('  (the CLI is on this one)') : ''));
    const c = cli[a.name];
    print(
      '    ' + mark(c.state) + ' ' + 'cli      ' + (c.state === 'none' ? 'no saved CLI login' : c.detail || c.state),
    );
    if (a.app) line('app', a.app);
    else print('    ' + style.dim('·') + ' app      no saved app login');
    a.browsers.forEach(function (b) {
      line(b.browser, b);
    });
  });
  print('');
  if (r.stale && r.stale.stale)
    print(
      '  ' +
        style.warn('⚠') +
        ' the desktop app is showing "Sign in again": claude.ai refused ' +
        (r.stale.profile || 'its') +
        ' sign-in as too old' +
        (recorded ? ' (at ' + recorded.ageDays + ' days — recorded)' : '') +
        '.\n     Fix: sign in once in Claude' +
        (r.stale.profile ? ' as ' + r.stale.profile : '') +
        ', then ' +
        style.bold('keyflip add ' + (r.stale.profile || '<name>') + ' --app') +
        '.',
    );
  print(
    style.dim(
      r.staleAfterDays != null
        ? '  claude.ai has refused a sign-in at ' +
            r.staleAfterDays +
            ' days old here — captures at that age are flagged "aging".'
        : '  no stale-sign-in refusal seen yet; when one happens keyflip records the age and warns before it next time.',
    ),
  );
  const renewable = Object.keys(cli).filter(function (n) {
    return cli[n].state === 'warn' && cli[n].refreshable;
  });
  if (renewable.length)
    print(style.dim('  renew the CLI token(s) of ' + renewable.join(', ') + ' with: keyflip refresh --all'));
}

// A history finding is reported as KIND + PATH, never content: the terminal, the log file and any
// agent reading this output must not become a copy of the secret they are being warned about.
// `cls` (a secretpolicy.classify() result) adds the toleration verdict — `tolerated` + which rule — so a
// machine reader can tell an alarm from a known-and-accepted finding without re-reading the policy.
function historyJson(hist, cls) {
  // classify() preserves leak order, so findings[i] IS leaks[i].
  return {
    ok: hist.ok,
    reason: hist.reason || null,
    scanned: hist.scanned,
    skipped: hist.skipped,
    truncated: !!hist.truncated,
    alarms: cls ? cls.alarms.length : hist.leaks.length,
    tolerated: cls ? cls.tolerated.length : 0,
    // A policy that could not be read applies nothing — the payload must say so, or a reader would
    // assume the small alarm count came from rules that did not load.
    policy_error: cls ? cls.policyError : null,
    rules_dropped: cls ? cls.dropped : 0,
    leaks: hist.leaks.map(function (l, i) {
      const f = cls && cls.findings[i] ? cls.findings[i] : null;
      return {
        file: l.file,
        blob: l.blob,
        bytes: l.bytes,
        kinds: l.kinds,
        secretPath: !!l.secretPath,
        confidence: l.confidence || 'high',
        trackedNow: !!l.trackedNow,
        commits: l.commits,
        tolerated: f ? !!f.tolerated : undefined,
        by: f && f.by ? f.by : undefined,
      };
    }),
  };
}

function printHistoryLeaks(hist, cls) {
  if (!hist.ok) {
    print('  ' + style.warn('⚠') + ' history scan  — could not run (' + hist.reason + ')');
    return;
  }
  const alarms = cls ? cls.alarms : hist.leaks;
  const tolerated = cls ? cls.tolerated.length : 0;
  print(
    '  ' +
      (alarms.length ? style.err('✗') : style.ok('✓')) +
      ' history scan  — ' +
      alarms.length +
      ' alarm(s)' +
      (tolerated ? style.dim(' (' + tolerated + ' tolerated by policy)') : '') +
      ' in ' +
      hist.scanned +
      ' blob(s) scanned' +
      (hist.skipped ? ' (' + hist.skipped + ' skipped as too large)' : '') +
      (hist.truncated ? ' [scan capped — more objects exist]' : ''),
  );
  const rows = cls ? cls.findings : hist.leaks.map((l) => Object.assign({}, l, { labels: l.kinds }));
  rows.slice(0, 12).forEach(function (l) {
    print(
      '      ' +
        (l.tolerated ? style.dim('·') : style.err('•')) +
        ' ' +
        style.dim(
          l.file +
            '  ·  ' +
            (l.labels ? l.labels.join(', ') : l.kinds.length ? l.kinds.join(', ') : 'secret-path capture') +
            (l.confidence === 'low' ? ' [weak match]' : '') +
            '  ·  ' +
            l.commits +
            ' commit(s) still hold it' +
            (l.trackedNow ? ' · still tracked today' : ''),
        ) +
        (l.tolerated ? style.dim('  ·  tolerated by ' + l.by) : ''),
    );
  });
  if (rows.length > 12) print('      ' + style.dim('… ' + (rows.length - 12) + ' more'));
  if (alarms.length)
    print(
      '      ' + style.dim('↳ keyflip scrub-history            (the plan; --apply rewrites it after a bundle backup)'),
    );
  if (tolerated)
    print(
      '      ' +
        style.dim(
          '↳ keyflip secrets list             (what is silenced, by which rule — and scrub-history still cleans all of it)',
        ),
    );
}

function formatTestLine(name, r) {
  if (r && r.ok === true) return style.ok('✓') + ' ' + name + ': ok (' + r.ms + 'ms, http ' + r.httpStatus + ')';
  const res = r || { category: 'error' };
  return (
    style.err('✗') +
    ' ' +
    name +
    ': ' +
    res.category +
    (res.httpStatus ? ' (http ' + res.httpStatus + ')' : '') +
    (res.reason ? ' — ' + redact(String(res.reason)) : '')
  );
}

async function cmdTest(ctx, rest) {
  const all = rest.indexOf('--all') !== -1;
  const name = rest.filter(function (a) {
    return a.indexOf('-') !== 0;
  })[0];
  if ((all && name) || (!all && !name))
    return fail(
      'usage: keyflip test <provider> | --all   (fires one minimal real request to check auth + reachability)',
    );
  if (all) {
    const names = provider.list(ctx);
    if (!names.length) return fail('no providers to test (add one: keyflip provider add …)');
    const results = await doctor.runAll(
      names,
      function (n) {
        return doctor.testProvider(ctx, n);
      },
      4,
    );
    let ok = 0;
    let failed = 0;
    results.forEach(function (entry) {
      if (entry.result && entry.result.ok === true) ok++;
      else failed++;
    });
    if (failed > 0) process.exitCode = 1;
    if (JSON_MODE) {
      jsonOut({ results: results, ok: ok, failed: failed });
      return;
    }
    results.forEach(function (entry) {
      print(formatTestLine(entry.provider, entry.result));
    });
    print(ok + ' ok, ' + failed + ' failed');
    return;
  }
  if (!provider.exists(ctx, name)) return fail("no such provider: '" + name + "'");
  const r = await doctor.testProvider(ctx, name);
  if (JSON_MODE) {
    jsonOut({ provider: name, result: r });
    return;
  }
  print(formatTestLine(name, r));
}

// One Claude Code run in this terminal, with only the servers of an MCP set when one is named.
function spawnClaude(ctx, bin, args, env, mcpSet) {
  const mcp = mcpSet ? _mcprun.start(ctx, mcpSet, [bin].concat(args), { cli: 'claude', env: env }) : null;
  try {
    return _child_process.spawnSync(bin, mcp ? mcp.cmd.slice(1) : args, { stdio: 'inherit', env: mcp ? mcp.env : env });
  } finally {
    if (mcp) mcp.done();
  }
}

// `keyflip run --mcp <set>` with no account named or linked: the login this terminal already has. It is not a
// parallel session (nothing is copied, no token can be rotated away from another copy), so nothing is asked.
function runOnLiveLogin(ctx, bin, args, mcpSet) {
  const r = spawnClaude(ctx, bin, args, process.env, mcpSet);
  if (r.error) return fail('could not launch ' + bin + ': ' + r.error.message);
  process.exitCode = typeof r.status === 'number' ? r.status : 1;
}

// Parallel session: run Claude Code as <name> in THIS terminal only.
async function cmdRun(ctx, rest) {
  const sep = rest.indexOf('--');
  const fwd = sep === -1 ? [] : rest.slice(sep + 1);
  const mcpFlag = _mcprun.takeFlag(sep === -1 ? rest : rest.slice(0, sep));
  if (mcpFlag.error) return fail(mcpFlag.error);
  const own = mcpFlag.rest;
  const claudeBin = process.env.KEYFLIP_CLAUDE_BIN || 'claude';
  if (mcpFlag.set) {
    try {
      _mcprun.plan(ctx, mcpFlag.set, [claudeBin].concat(fwd), { cli: 'claude' }); // refuse before asking anything
    } catch (e) {
      return fail(e.message);
    }
  }
  const noShare = own.indexOf('--no-share') !== -1;
  const autoYes = own.indexOf('-y') !== -1 || own.indexOf('--yes') !== -1 || own.indexOf('--force') !== -1;
  const shareHistory = own.indexOf('--share-history') !== -1;
  let arg = own.filter(function (a) {
    return a.indexOf('-') !== 0;
  })[0];
  if (!arg) {
    const hit = links.lookup(ctx, process.cwd());
    if (hit) {
      arg = hit.name;
      print('Using linked account for this directory: ' + hit.name);
    } else if (mcpFlag.set) return runOnLiveLogin(ctx, claudeBin, fwd, mcpFlag.set);
    else
      return fail(
        'usage: keyflip run <name|number> [--no-share] [--share-history] [-y] [--mcp <set>] [-- <claude args>]\n(or link this directory once:  keyflip link <name>)',
      );
  }
  const name = core.resolveProfile(ctx, arg);
  if (!name) return fail("no such account: '" + arg + "'");
  const em = profiles.email(ctx.configDir, name) || name;

  // Policy engine: `run` ACTIVATES an account in this directory (isolated session), so it must be
  // constrained the same as a switch (no-op until rules exist; --force overrides).
  if (own.indexOf('--force') === -1) {
    try {
      _policy.enforce(ctx, { cwd: process.cwd(), account: name });
    } catch (e) {
      if (e && e.code === 'POLICY_DENIED') return fail(e.message + '  (override with --force)');
      throw e;
    }
  }

  // Risky: an in-session token refresh rotates this account's refresh token,
  // which can log out OTHER live copies of the same account. Ask first.
  if (!autoYes) {
    if (!process.stdin.isTTY) {
      return fail('run launches a PARALLEL session for ' + em + ' — re-run with -y to confirm.');
    }
    print('Parallel session: ' + em + ' will run ONLY in this terminal — every other');
    print('terminal, the desktop app and VS Code keep their current account.');
    print(style.warn('⚠️  If Claude refreshes the token in-session, OTHER live copies of this'));
    print(style.warn('   same account may get logged out.'));
    const ok = await confirm('Continue? [y/N] ');
    if (!ok) {
      print('Cancelled.');
      return;
    }
  }

  const rawWait = String(process.env.KEYFLIP_RUN_LOCK_WAIT_MS || '').trim();
  const parsedWait = /^[0-9]+$/.test(rawWait) ? Number(rawWait) : NaN;
  const waitMs = isFinite(parsedWait) && rawWait !== '' ? Math.min(300000, Math.max(50, parsedWait)) : 30000;
  let dir;
  let prepLock;
  try {
    prepLock = await lock.acquire(ctx.configDir, { timeoutMs: waitMs, onWait: sayLockWait });
  } catch (e) {
    if (lock.isBusy(e)) {
      fail(lock.busyMessage('parallel session', e, { waitedMs: waitMs }));
      process.exitCode = lock.EXIT_TEMPFAIL;
      return;
    }
    throw e;
  }
  let prepOk = false;
  try {
    dir = session.prepareSession(ctx, name, { share: !noShare, shareHistory: shareHistory, onNote: saySessionNote });
    prepOk = true;
  } finally {
    if (prepOk) keepHistory(ctx, ctx._vcsLabel || 'update');
    prepLock.release();
  }
  const se = session.sessionEnv(ctx, dir);
  se.scrubbed.forEach(function (k) {
    print('  ⚠️ ignoring ' + k + ' for this session (it would override the account).');
  });
  print('Launching Claude Code as ' + em + ' (this terminal only)…');
  logmod.log('run session: ' + name);
  const bin = claudeBin;
  const r = spawnClaude(ctx, bin, fwd, se.env, mcpFlag.set);
  let syncLock = null;
  try {
    syncLock = await lock.acquire(ctx.configDir, { timeoutMs: waitMs, onWait: sayLockWait });
  } catch (e) {
    if (lock.isBusy(e)) {
      process.stderr.write(
        style.warn('⚠️  ') +
          'could not sync session token back (' +
          lock.busyMessage('profile sync', e, { waitedMs: waitMs }) +
          ')\n',
      );
    } else {
      throw e;
    }
  }
  if (syncLock) {
    let syncOk = false;
    try {
      const ended = session.endSession(ctx, name);
      if (ended.result === 'saved') print('  ↳ session token rotated — saved back to the profile.');
      saySessionNote(ended.note);
      syncOk = true;
    } finally {
      if (syncOk) keepHistory(ctx, ctx._vcsLabel || 'update');
      syncLock.release();
    }
  }
  if (r.error) return fail('could not launch ' + bin + ': ' + r.error.message);
  process.exitCode = typeof r.status === 'number' ? r.status : 1;
}

// Headless account import from a RAW credentials blob (file or stdin).
async function cmdAddToken(ctx, rest, dryRun) {
  const force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1;
  const ti = rest.indexOf('--token');
  const srcArg = ti !== -1 && rest[ti + 1] && rest[ti + 1].indexOf('--') !== 0 ? rest[ti + 1] : null;
  const ei = rest.indexOf('--email');
  const email = ei !== -1 ? rest[ei + 1] : null;
  // The profile name is the first positional — excluding BOTH the --token value
  // and the --email value (so `--email a@b.c` can't be misparsed as the name).
  // Guard the -1 case: a missing flag must NOT exclude index 0 (the name).
  const tokValIdx = ti !== -1 ? ti + 1 : -1;
  const emailValIdx = ei !== -1 ? ei + 1 : -1;
  const name = rest.filter(function (a, i) {
    return a.indexOf('-') !== 0 && i !== tokValIdx && i !== emailValIdx;
  })[0];
  if (!name || !profiles.isValidName(name) || !srcArg) {
    return fail(
      'usage: keyflip add <name> --token <file|-> [--email a@b.c] [--force]\n(the raw credentials JSON is read from a file or stdin — NEVER pass it as an argument)',
    );
  }
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return fail("'" + email + "' is not a valid email address");
  }
  let raw;
  try {
    raw = readInput(srcArg);
  } catch (e) {
    return fail('could not read the credential: ' + e.message);
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    return fail('that is not valid credentials JSON');
  }
  if (
    !parsed ||
    !parsed.claudeAiOauth ||
    typeof parsed.claudeAiOauth.accessToken !== 'string' ||
    !parsed.claudeAiOauth.accessToken.trim()
  ) {
    return fail('credentials JSON must contain a non-empty claudeAiOauth.accessToken');
  }
  if (profiles.exists(ctx.configDir, name) && !force) {
    return fail("'" + name + "' already exists — pass --force to overwrite its credentials.");
  }
  if (dryRun) {
    print(style.bold('keyflip add --dry-run') + style.dim(' — nothing is written.'));
    print('  Would import the credential as ' + style.bold("'" + name + "'") + (email ? ' (' + email + ')' : '') + '.');
    jsonOut({ dryRun: true, surface: 'cli', account: name, email: email });
    return;
  }
  // Risky import: confirm on a TTY; piped stdin cannot prompt, so require --force.
  if (!force) {
    if (!process.stdin.isTTY) {
      return fail('importing a raw credential non-interactively requires --force (make sure you trust its source).');
    }
    print(style.warn("⚠️  You are importing a RAW login credential for '" + name + "'."));
    print('   Only do this with a credential you exported yourself or fully trust —');
    print('   whoever holds this token has full access to the account.');
    const ok = await confirm('Import it? [y/N] ');
    if (!ok) {
      print('Cancelled — nothing was imported.');
      return;
    }
  }
  // The login it replaces is kept (marked, when it may be another account's). A new login of the same account keeps what
  // else is known of the account.
  const old = profiles.read(ctx.configDir, name);
  const same = !!(old && email && String(old.email || '').toLowerCase() === email.toLowerCase());
  try {
    _loginwrite.writeSaved(ctx, name, raw.trim(), { unconfirmed: !same });
  } catch (e) {
    if (!e || e.code !== 'EKEEPLOGIN') throw e;
    return fail('nothing was imported: ' + e.message);
  }
  profiles.write(
    ctx.configDir,
    Object.assign(same ? old : { email: email || '', oauthAccount: email ? { emailAddress: email } : {}, userID: '' }, {
      name: name,
      savedAt: ctx.now(),
      tokenImport: true,
    }),
  );
  logmod.log('token import: ' + name);
  print(style.ok('✅') + " imported '" + name + "'" + (email ? ' (' + email + ')' : '') + '.');
}

// Self-upgrade: re-run whichever installer put this copy here (platform-aware).
async function cmdUpgrade(ctx) {
  if (JSON_MODE) return fail('upgrade is interactive and streams installer output — do not run it with --json');
  const method = update.detectInstallMethod(process.argv[1] || '');
  if (method === 'checkout') {
    // npm link / install.sh --link: the running code IS the working tree, so it is
    // already "installed" — updating means pulling, which we never do on the user's behalf.
    const root = update.checkoutRoot(process.argv[1] || '');
    print('keyflip runs from a source checkout (' + root + ') — it already tracks that tree.');
    print('Update it with:  git -C ' + JSON.stringify(root) + ' pull --ff-only');
    if (update.servicesAfterUpgrade(ctx.home).length)
      print('then restart the background daemon so it runs the new code:  keyflip daemon start');
    return;
  }
  const spawn = update.upgradeSpawn(method);
  if (!spawn) {
    return fail(
      "couldn't detect how keyflip was installed — upgrade manually with either:\n  " +
        update.upgradeCommand('installer') +
        '\n  ' +
        update.upgradeCommand('npm'),
    );
  }
  print('Upgrading (' + method + '):  ' + update.upgradeCommand(method));
  const r = _child_process.spawnSync(spawn.cmd, spawn.args, { stdio: 'inherit' });
  if (r.error)
    return fail(
      'could not run the upgrade (' +
        spawn.cmd +
        ' not found?): ' +
        r.error.message +
        '\nRun manually:  ' +
        update.upgradeCommand(method),
    );
  if (r.status !== 0)
    return fail('upgrade failed (exit ' + r.status + ') — run manually:  ' + update.upgradeCommand(method));
  print(style.ok('✅') + ' Upgraded — run keyflip version to confirm.');
  // The installed background jobs: rewritten and reloaded by the NEW binary (its plist paths, its code).
  update.servicesAfterUpgrade(ctx.home).forEach(function (argv) {
    const sr = _child_process.spawnSync(process.execPath, [process.argv[1]].concat(argv), { stdio: 'inherit' });
    if (sr.status !== 0)
      print(style.warn('⚠') + ' could not refresh the background job — run:  keyflip ' + argv.join(' '));
  });
}

// One-line answer to "which account am I on?" (both surfaces).
async function cmdStatus(ctx, rest) {
  rest = rest || [];
  // P2: the CLI account is the one the LIVE TOKEN belongs to. ~/.claude.json's label is only the
  // fallback, and a label that disagrees with the token is reported (and fixed with --fix).
  const fix = rest.indexOf('--fix') !== -1;
  const force = rest.indexOf('--force') !== -1;
  if (force && !fix) return fail('--force only goes with --fix:  keyflip status --fix --force');
  let id = null;
  try {
    id = await _identity.resolveLive(ctx, {});
  } catch (e) {
    id = null;
  }
  // An inference-only live token: the profile endpoint cannot answer for it (it needs user:profile).
  const scopeOnly = id && id.profileScope === false ? { scopes: id.scopes || [] } : null;
  let repaired = null;
  if (fix && force) {
    // The owner's override when the endpoint cannot answer: accepted only on a fingerprint match to
    // the account's LOGIN capture (identity.repairForced). Explicit only — no tick or MCP tool does it.
    try {
      const fr = await withLock(ctx, function () {
        return _identity.repairForced(ctx);
      });
      if (fr && fr.repaired) {
        repaired = {
          name: fr.to,
          email: fr.email,
          forced: true,
          from: fr.fromEmail || fr.from || null,
          evidence: fr.evidence,
        };
        logmod.log(
          'identity: FORCED label repair (status --fix --force) ' +
            (fr.fromEmail || fr.from || '(none)') +
            ' -> ' +
            fr.to +
            ' <' +
            fr.email +
            '>: the live token (fp ' +
            fr.evidence.fingerprint +
            ') is the login capture ' +
            fr.evidence.slot +
            '; profile endpoint not used' +
            (scopeOnly ? ' (token scopes: ' + scopeOnly.scopes.join(' ') + ', no user:profile)' : '') +
            '; credential untouched',
        );
        history.recordEvent(ctx, {
          kind: 'identity-repair',
          from: fr.from || null,
          to: fr.to,
          reason: 'forced by the owner (status --fix --force): the live token is the login capture ' + fr.evidence.slot,
        });
      } else if (fr && fr.already) repaired = null;
      else repaired = { error: 'not repaired: ' + ((fr && fr.reason) || 'unknown') };
      id = await _identity.resolveLive(ctx, { network: false });
    } catch (e) {
      repaired = { error: e.message };
    }
  } else if (id && id.mismatch && id.name && fix) {
    if (!id.verified) {
      // Offline, the token only matches keyflip's own store — and that store may be what is wrong.
      repaired = {
        error: scopeOnly
          ? 'not repaired: the live token is inference-only (scopes: ' +
            scopeOnly.scopes.join(' ') +
            ') and the profile endpoint answers 403 to it by design. If it is the token `keyflip login ' +
            id.name +
            ' --long-lived` captured, accept that capture: keyflip status --fix --force'
          : 'not repaired: Anthropic could not confirm whose token this is right now (the offline match may be a damaged saved login) — retry when the profile endpoint answers',
      };
    } else {
      try {
        // Under the switch lock: a switch landing in between must not be undone by this label write.
        repaired = await withLock(ctx, function () {
          return _identity.repairIfMismatched(ctx);
        });
        if (repaired && repaired.repaired) {
          repaired = { name: repaired.to, email: repaired.email };
          logmod.log('identity: repaired the ~/.claude.json label -> ' + repaired.name + ' (token said so)');
        } else repaired = null;
        id = await _identity.resolveLive(ctx, { network: false });
      } catch (e) {
        repaired = { error: e.message };
      }
    }
  }
  const cliEmail = (id && id.email) || core.currentEmail(ctx) || null;
  // One detection pass (on macOS config-only, without Keychain consent) → match a saved profile by org,
  // and keep the raw detection so an UNSAVED account still shows an email/org, not "unknown".
  let appName = null,
    appEmail = null,
    appLabel = null,
    appNote = '', // why the app's account is only a guess ('' = its login was read, or it has none)
    appDet = null;
  if (ctx.appDataDir) {
    // --read-keychain is the person's consent for every surface this command looks at.
    const appCtx = rest.indexOf('--read-keychain') !== -1 ? Object.assign({}, ctx, { allowKeychainPrompt: true }) : ctx;
    appDet = appauth.detectAppAccount(appCtx);
    const login = appauth.loginOf(appCtx, appDet);
    appName = login.profile || null;
    appNote = appauth.unconfirmedNote(appCtx, login);
    appEmail = appName ? profiles.email(ctx.configDir, appName) || null : null;
    appLabel =
      appEmail ||
      appName ||
      (appDet && appDet.email) ||
      (appDet && appDet.org ? appDet.org.slice(0, 8) + '… (unsaved)' : null);
  }
  const activeProvider = provider.readActive(ctx);
  // The server's verdict on the restored sign-in: session_stale_relogin latches mean the
  // app shows "Sign in again" even though the cookie jar looks healthy.
  let staleSt = null;
  if (ctx.appDataDir) {
    try {
      staleSt = _sessionage.staleRelogin(ctx, {});
    } catch (e) {
      staleSt = null;
    }
  }
  const cliName = (id && (id.name || id.likely)) || null;
  const tokInfo = oauth.tokenStatusForAccount(ctx, cliName, { isLive: true });
  // Headroom of the app's own account vs. the threshold autoswitch moves it at (the detection above is reused).
  let desktopSurface = null;
  if (ctx.appDataDir) {
    try {
      desktopSurface = _desktopsurface.read(ctx, { desktopAccount: () => appName });
    } catch {
      desktopSurface = null;
    }
  }
  const readKeychain = rest.indexOf('--read-keychain') !== -1;
  let browserSt = null;
  try {
    browserSt = _browserswitch.status(ctx, {
      run: ctx.run,
      readKeychain: readKeychain,
      noKeychainPrompt: !readKeychain,
    });
  } catch {
    browserSt = null;
  }
  jsonOut({
    cli: cliEmail
      ? {
          email: cliEmail,
          name: cliName,
          identitySource: (id && id.source) || null,
          identityVerified: !!(id && id.verified),
          labelEmail: (id && id.labelEmail) || null,
          labelMismatch: !!(id && id.mismatch),
          wrongCredentialIn: (id && id.wrongCredentialIn) || undefined,
          // Scopes are metadata, never the token: why the profile endpoint cannot confirm this login.
          tokenScopes: scopeOnly ? scopeOnly.scopes : undefined,
          profileEndpoint: scopeOnly ? 'no-profile-scope' : undefined,
          tokenExpiresAt: tokInfo.tokenExpiresAt,
          tokenKind: tokInfo.tokenKind,
          lastRefresh: tokInfo.lastRefresh,
        }
      : null,
    tokenExpiresAt: tokInfo.tokenExpiresAt,
    tokenKind: tokInfo.tokenKind,
    lastRefresh: tokInfo.lastRefresh,
    identityRepaired: repaired || undefined,
    app: appName
      ? { name: appName, email: appEmail }
      : appLabel
        ? { name: null, email: (appDet && appDet.email) || null, org: (appDet && appDet.org) || null, saved: false }
        : null,
    // Why `app` is only a guess (no Keychain access, ...); absent when the app's login was read.
    appUnconfirmed: appNote || undefined,
    appStaleRelogin:
      staleSt && staleSt.stale
        ? {
            at: staleSt.at,
            org: staleSt.org || null,
            profile: _sessionage.profileForOrg(ctx.configDir, staleSt.org) || null,
          }
        : undefined,
    browser:
      browserSt && browserSt.chrome
        ? {
            name: browserSt.chrome.name,
            account: browserSt.chrome.account,
            email: browserSt.chrome.email,
            signedIn: browserSt.chrome.signedIn,
            keychainSkipped: browserSt.chrome.keychainSkipped || undefined,
            rotated: false,
            note: 'not rotated',
          }
        : undefined,
    provider: activeProvider ? activeProvider.name : null,
    desktopApp: desktopSurface || undefined,
  });
  if (!JSON_MODE) {
    print(
      'Claude Code: ' +
        (cliEmail || 'not logged in') +
        (ctx.appDataDir
          ? '   ·   Desktop app: ' +
            (appLabel || 'unknown') +
            (appNote
              ? '  ' + style.dim('(' + appNote + ')')
              : !appLabel && appDet && appDetectHint(appDet.reason)
                ? '  (' + appDetectHint(appDet.reason) + ')'
                : '') +
            (staleSt && staleSt.stale
              ? '\n     ' +
                style.warn(
                  '⚠ claude.ai refused the saved sign-in (' +
                    staleSt.at.replace(/T.*$/, '') +
                    ') — it shows "Sign in again"',
                ) +
                '\n     Fix: sign in once in Claude as ' +
                (staleSt.profile ||
                  _sessionage.profileForOrg(ctx.configDir, staleSt.org) ||
                  appLabel ||
                  'this account') +
                ', then run: ' +
                style.bold(
                  'keyflip add ' +
                    (staleSt.profile || _sessionage.profileForOrg(ctx.configDir, staleSt.org) || appName),
                )
              : '')
          : ''),
    );
    if (cliEmail || tokInfo.tokenKind !== 'none') {
      print('  ' + oauth.formatTokenStatusLine(tokInfo, { isLive: true }));
    }
    if (id && id.source === 'label' && id.hasLive)
      print(
        style.dim(
          '  (CLI account read from the ~/.claude.json label — the token could not be matched to a saved account)',
        ),
      );
    if (id && id.mismatch)
      print(
        '  ' +
          style.warn('⚠ the live token belongs to ' + (id.email || id.name)) +
          ', but ~/.claude.json is labelled ' +
          (id.labelEmail || '(none)') +
          '.\n     Fix the label (the login is untouched): ' +
          style.bold(scopeOnly && !id.verified ? 'keyflip status --fix --force' : 'keyflip status --fix'),
      );
    if (repaired && !repaired.error)
      print(
        '  ' +
          style.ok('✅') +
          ' label repaired → ' +
          (repaired.email || repaired.name) +
          (repaired.forced
            ? style.dim(
                '  (forced: the live token is the login capture ' +
                  repaired.evidence.slot +
                  '; logged in ' +
                  path.join(ctx.configDir, 'logs', 'keyflip.log') +
                  ')',
              )
            : ''),
      );
    else if (repaired && repaired.error) print('  ' + style.warn('⚠ ' + repaired.error));
    if (id && id.mismatch && !id.verified)
      print(
        style.dim(
          scopeOnly
            ? '  (offline match only: the live token is inference-only (' +
                scopeOnly.scopes.join(' ') +
                '), so the profile endpoint cannot confirm it — it answers 403 without user:profile. --fix --force accepts a match to the login capture.)'
            : '  (offline match only: the endpoint has not confirmed it yet, so nothing is repaired automatically)',
        ),
      );
    if (id && id.wrongCredentialIn && id.wrongCredentialIn.length)
      print(
        '  ' +
          style.warn('⚠ the saved login of ' + id.wrongCredentialIn.join(', ')) +
          ' is actually ' +
          (id.email || id.name) +
          "'s token. Sign that account in again: " +
          style.bold('keyflip login ' + id.wrongCredentialIn[0]),
      );
    if (desktopSurface && desktopSurface.account) print('  ' + _desktopsurface.line(desktopSurface));
    if (browserSt && browserSt.chrome) {
      print('  ' + browserSt.chrome.name + ': ' + browserSt.chrome.label + style.dim(' (not rotated)'));
    }
    if (activeProvider) print('Endpoint: provider "' + activeProvider.name + '" (overrides the account for API calls)');
  }
}

const NO_APP_LOGIN = 'no saved desktop login for this profile';
function printAside(dir, opts) {
  print('  ' + style.warn('⚠') + ' ' + _desktoprestart.asideText(dir, opts) + '.');
}
// opts.kept: the login the app holds was saved to its account just now (preserveOutgoingAppLogin).
async function switchDesktopLogin(ctx, name, opts) {
  opts = opts || {};
  // Only touch config.json while the app is closed.
  const ask = Object.assign(guardOf(ctx), { closed: true }, opts.instanceUserDataDir ? null : { target: name });
  const put = await _guard.guarded(ctx, ask, function () {
    const apply = () => appauth.applyFromProfile(ctx, name, { instanceUserDataDir: opts.instanceUserDataDir });
    // What was saved just now is the main app's login: a clone has its own.
    return opts.kept && !opts.instanceUserDataDir ? apply() : _desktoprestart.withAside(ctx, name, apply, opts);
  });
  let a = put.value;
  if (put.answer === 'stop') a = { ok: false, reason: put.reason };
  if (put.answer === 'ask') a = { ok: false, reason: appauth.hasProfile(ctx, name) ? 'Claude is open' : NO_APP_LOGIN };
  if (!opts.instanceUserDataDir) _desktoprestart.loginPut(ctx, a);
  // A person switched the main app by hand: autoswitch must not undo it (desktophold.js). A rollback
  // only puts back what was there and a clone is another app, so neither sets the hold.
  if (a.ok && !opts.instanceUserDataDir && !opts.rollback)
    _desktophold.recordManual(ctx, name, { by: 'cli', asked: ctx.askedAt });
  if (a.ok)
    print('  ↳ switched the Claude desktop-app login' + (opts.instanceUserDataDir ? ' into instance' : '') + '.');
  else if (a.reason !== NO_APP_LOGIN) print('  ⚠️ desktop app NOT switched: ' + (a.reason || 'failed'));
  if (a.aside) printAside(a.aside, opts);
  return a;
}

// Did the app come back signed in? See appsignin.watch.
const verifyAppRelogin = _appsignin.watch;

// After a reopen, watch Claude's log for the server refusing the restored sign-in as too old
// (session_stale_relogin). Measured: the refusal lands ~2 s after "Starting app", so by the time
// verifyAppRelogin has polled it is usually there; a couple more short polls cover a slow launch.
// Returns sessionage.staleRelogin()'s verdict, or null when there is no log to read.
async function watchStaleRelogin(ctx, since, opts) {
  opts = opts || {};
  const nap = opts.sleep || sleep;
  const read =
    opts.read ||
    function () {
      return _sessionage.staleRelogin(ctx, { since: since });
    };
  const polls = typeof opts.polls === 'number' ? opts.polls : 2;
  const stepMs = typeof opts.stepMs === 'number' ? opts.stepMs : 1500;
  let v = null;
  for (let i = 0; i <= polls; i++) {
    if (i) await nap(stepMs);
    v = read();
    if (!v || !v.checked) return null;
    if (v.stale) return v;
  }
  return v;
}

// The sign-in age of the account's saved desktop-app capture (describe() shape), or null.
function targetAppSignIn(ctx, name) {
  return _appsignin.savedAge(ctx, name);
}

// True when both sides are non-empty addresses for the same mailbox.
// Comparison ignores case. A blank address matches nothing, so two profiles
// that never recorded an email are not treated as the same person.
function sameAccountEmail(a, b) {
  return appauth.sameAccountEmail(a, b);
}

// The saved profile the desktop app's OWN login currently matches, and whether that was read or is only a guess
// (appauth.loginOf). Asks for the Keychain when it has to: only for a switch a person started. `note` says in words
// why it is not confirmed. Callers that write must treat profile null and '' as "leave the files alone".
function liveAppLogin(ctx, keyMemo) {
  const asked = Object.assign({}, ctx, { allowKeychainPrompt: true, safeStorageMemo: keyMemo });
  const login = _switchfacts.appLogin(asked);
  return Object.assign({ note: appauth.unconfirmedNote(asked, login) }, login);
}

function appActiveProfile(ctx) {
  return liveAppLogin(ctx).profile;
}

// Before a switch overwrites the app's login, keep the account we are LEAVING
// recoverable: re-snapshot its token + its freshly-flushed Cookies DB into its own
// profile. A clean quit is exactly when Chromium writes sessionKey/cf_clearance to
// disk, so this is the moment a usable cookie exists — which is what later lets
// `keyflip chat --as <that account>` read its cloud chats without switching back.
// Only runs while the desktop app is CLOSED (its files are locked otherwise), and
// only on a CONFIRMED token decrypt: the allowlist-org fallback is a guess, and a
// wrong guess would overwrite a good capture with another account's blob (same rule
// `keyflip add` follows when it refuses to auto-name an unidentified app login).
function preserveOutgoingAppLogin(ctx, keyMemo) {
  if (!ctx.appDataDir || appctl.isDesktopAppRunning(ctx.platform)) return null;
  let det = null;
  try {
    det = appauth.detectAppAccount(Object.assign({}, ctx, { allowKeychainPrompt: true, safeStorageMemo: keyMemo }));
  } catch (e) {
    return null;
  }
  if (!det || det.reason || !det.org) return null;
  const cur = appauth.ownerOfLogin(ctx, det);
  if (!cur) return null; // never saved, or a different person's profile: nothing to update
  // Older than the saved one, which the person may have put back since (`keyflip restore-capture`): nothing to keep.
  if (appauth.liveSignInIsOlder(ctx, cur) === true) return { ok: true, older: true };
  let r = null;
  try {
    r = appauth.snapshotToProfile(ctx, cur, { preserve: true });
  } catch (e) {
    return null;
  }
  if (r && r.ok && r.cookies === 'ok')
    print("  ↳ kept '" + cur + "'s app login + session cookie fresh for later reads.");
  if (r && r.unfinished) print("  ↳ the app's login was not saved to '" + cur + "': " + r.reason + '.');
  if (r && !r.ok && !r.refused && !r.unfinished)
    print('  ' + style.warn('⚠') + " the app's login was not saved to '" + cur + "': " + r.reason + '.');
  return r && r.ok && r.cookies === 'ok' ? r : null; // the cookie is the login
}

// Capture the desktop app's CURRENT login into a profile — fully independent of
// the CLI (which may be logged out or on another account). Creates the profile if
// needed: identifies the app's account by decrypting its token cache (org uuid),
// mapping it to the app's per-account folders, and best-effort finding the email.
// A human hint for WHY the desktop account couldn't be auto-identified.
function appDetectHint(reason) {
  if (reason === 'keychain-locked') return 'Unlock your login keychain (it holds the app key), then retry.';
  if (reason === 'no-token-cache' || reason === 'decrypt-failed' || reason === 'unresolved-org')
    return 'Open the Claude desktop app and confirm it is signed in, then retry.';
  if (reason === 'no-desktop-config') return 'The Claude desktop app is not set up on this machine.';
  return null;
}

// The recovery line every "could not identify the app's account" hint carries (FAB-670).
const APP_ATTACH_NOTE =
  "An existing account is attached only when the app's login can be confirmed as that account; " +
  'otherwise sign in in the Claude app as that account and run `keyflip add` again.';

// FAB-670: may the live desktop login be written into an EXISTING slot? Only when it is confirmed to
// be that slot's account, in this order: the slot's stored account uuid is the token's own; else the
// slot's stored org is the live one from a confirmed decrypt (with a truthy `det.reason` the org is the
// allowlist guess of appauth's config-only fallback, which can name a stale account, so it confirms
// nothing); else the token's OWN email is the slot's email. A store-scanned email never confirms:
// keyflip's session sharing copies those records across accounts. Anything else is "not confirmed".
function appSlotConfirmed(args) {
  const det = (args && args.det) || {};
  const storedUuid = (args && args.storedUuid) || '';
  const storedOrg = (args && args.storedOrg) || '';
  const storedEmail = (args && args.storedEmail) || '';
  const tokenUuids = Array.isArray(det.tokenUuids) ? det.tokenUuids : [];
  const tokenHasUuid =
    tokenUuids.indexOf(storedUuid) !== -1 || (det.accountSource === 'token' && det.account === storedUuid);
  if (storedUuid && tokenHasUuid) return true;
  if (storedOrg && det.org && !det.reason && storedOrg === det.org) return true;
  if (det.emailSource === 'token' && det.email && storedEmail && sameAccountEmail(storedEmail, det.email)) return true;
  return false;
}

// Returns { ok, name?, email?, needName?, reason? } — printing is the caller's job.
function captureApp(ctx, nameArg, opts) {
  const dryRun = !!(opts && opts.dryRun);
  if (!ctx.appDataDir) return { ok: false, reason: 'macos-only' };
  let name = nameArg || null;
  if (name && !profiles.isValidName(name)) return { ok: false, reason: "invalid profile name: '" + name + "'" };

  // A dry run opens no Keychain window, like that of a switch, unless the person asks for the read (--read-keychain).
  const quiet = dryRun && !(opts && opts.readKeychain);
  const det = appauth.detectAppAccount(quiet ? ctx : Object.assign({}, ctx, { allowKeychainPrompt: true })) || {};
  if (quiet && det.reason === 'keychain-locked' && !appauth.canReadSafeStorage(ctx) && ctx.platform === 'darwin')
    return {
      ok: false,
      unread: true,
      cookies: appauth.liveAppSession(ctx, {}).signedIn ? 'ok' : 'incomplete',
    };
  // Incident 1 Dec 2026: `add --app` with the app signed in to one account saved it under another,
  // because the email came from scanning store files that keyflip's session sharing had copied across
  // accounts. The live token decides: its own email, or the saved profile whose account uuid it carries.
  // A store-scanned email is only a hint and never overrides either.
  const tokenUuids = Array.isArray(det.tokenUuids) ? det.tokenUuids : [];
  const byUuid = [];
  profiles.list(ctx.configDir).forEach(function (n) {
    const m = profiles.read(ctx.configDir, n);
    const au = m && m.oauthAccount && m.oauthAccount.accountUuid;
    if (!au) return;
    if (tokenUuids.indexOf(au) !== -1 || (det.accountSource === 'token' && det.account === au))
      byUuid.push({ n: n, email: m.email || '' });
  });
  const uuidHit = byUuid.length === 1 ? byUuid[0] : null;
  let email = det.emailSource === 'token' ? det.email : null;
  if (!email && uuidHit && uuidHit.email) email = uuidHit.email;
  const storeEmail = !email && !!det.email;
  if (!email) email = det.email || null;
  // A store-scanned email (not from the token, no profile with the token's account uuid) that a saved
  // profile on ANOTHER org already owns is a copied record's address, not this login's: drop it, so it
  // can neither pick that profile's slot nor be written into a new one.
  const weakEmail = det.emailSource !== 'token' && !uuidHit;
  if (weakEmail && email && !det.reason && det.org) {
    const otherOrg = profiles.list(ctx.configDir).some(function (n) {
      const m = profiles.read(ctx.configDir, n);
      const o = m && m.oauthAccount && m.oauthAccount.organizationUuid;
      return !!(m && sameAccountEmail(m.email, email) && o && o !== det.org);
    });
    if (otherOrg) email = null;
  }
  // The app's own login could not be read: org, account and e-mail come from its dated list, which can name the
  // account before this one. A new slot is saved without them.
  const configOnly = !!det.reason && det.reason !== 'unresolved-org';
  const asSlot = opts && opts.as ? String(opts.as) : null;
  if (asSlot) {
    if (!profiles.isValidName(asSlot)) return { ok: false, reason: "invalid profile name: '" + asSlot + "'" };
    name = asSlot;
  }

  if (!name && uuidHit && !det.reason) name = uuidHit.n;
  if (!name) {
    // Auto-identify ONLY from a CONFIRMED decrypt (det.reason == null). On any fallback
    // the org/email are guesses from possibly-stale config — auto-pairing them to a
    // profile could snapshot the LIVE account's tokens into the WRONG profile, so we
    // require an explicit name instead.
    if (!det.reason) {
      // A confirmed email decides. Pairing on the org id as well is what stored
      // the second person's desktop login over the first: teammates share that
      // id. Fall back to the org only when it cannot contradict an email — the
      // detected address is empty, the saved profile has none of its own, and
      // exactly one profile has that org. Several matches are not a guess; a
      // known email falls through to autoName below, otherwise the caller asks.
      const emailHits = [];
      const orgHits = [];
      profiles.list(ctx.configDir).forEach(function (n) {
        const m = profiles.read(ctx.configDir, n);
        if (!m) return;
        if (email) {
          if (sameAccountEmail(m.email, email)) emailHits.push(n);
          return;
        }
        if (det.org && m.oauthAccount && m.oauthAccount.organizationUuid === det.org)
          orgHits.push({ n: n, email: m.email || '' });
      });
      if (email) {
        if (emailHits.length === 1) name = emailHits[0];
      } else if (orgHits.length === 1 && !orgHits[0].email) {
        name = orgHits[0].n;
      }
      if (!name && email) name = core.autoName(ctx, email);
    }
    if (!name) return { ok: false, needName: true, reason: det.reason || null };
  }

  const existed = profiles.exists(ctx.configDir, name);
  if (configOnly && !existed) email = null;
  const stored = existed ? profiles.read(ctx.configDir, name) || {} : null;
  const storedEmail = (stored && stored.email) || '';
  // FAB-670 / FAB-5218: a store-scanned email that another saved slot already holds is a copied
  // address, not this login's: drop it for a new slot or an emailless slot being refreshed, so it
  // is neither written nor reported (the dry run reports null too).
  if (
    (!existed || !storedEmail) &&
    storeEmail &&
    email &&
    profiles.list(ctx.configDir).some(function (n) {
      if (n === name) return false;
      const m = profiles.read(ctx.configDir, n);
      return !!(m && sameAccountEmail(m.email, email));
    })
  )
    email = null;
  // Never save one account's login into another account's slot: a slot whose stored email differs from
  // the live one (or whose account uuid is not the live token's) is refused unless --as <slot> says so.
  if (existed && !asSlot) {
    const storedUuid = (stored.oauthAccount && stored.oauthAccount.accountUuid) || '';
    const tokenSaysOther =
      storedUuid && det.accountSource === 'token' && det.account && det.account !== storedUuid && !uuidHit;
    // Without an identity from the token, a confirmed org that differs from the slot's says it is another
    // account (personal accounts each have their own org).
    const storedOrg = (stored.oauthAccount && stored.oauthAccount.organizationUuid) || '';
    const orgSaysOther = weakEmail && !det.reason && det.org && storedOrg && storedOrg !== det.org;
    if ((storedEmail && email && !sameAccountEmail(storedEmail, email)) || tokenSaysOther || orgSaysOther) {
      return {
        ok: false,
        slotMismatch: true,
        reason:
          'the desktop app is signed in as ' +
          (email || 'another account') +
          ", but slot '" +
          name +
          "' belongs to " +
          (storedEmail || 'another account') +
          '; refusing to overwrite it. Save it under its own name with `keyflip add --app` (or a new name), ' +
          'or overwrite on purpose with `keyflip add --app --as ' +
          name +
          '`.',
      };
    }
    // FAB-670: no contradiction is not a confirmation. An existing slot (with or without a desktop
    // login of its own) takes the live login only when appSlotConfirmed says it is that account;
    // refused before any write and before the dry-run return, so --dry-run refuses the same way.
    if (!appSlotConfirmed({ det: det, storedUuid: storedUuid, storedOrg: storedOrg, storedEmail: storedEmail })) {
      return {
        ok: false,
        slotMismatch: true,
        reason:
          "cannot confirm that the desktop app is signed in to slot '" +
          name +
          "'" +
          (storedEmail ? ' (' + storedEmail + ')' : '') +
          ": the app's login matches neither the slot's account, its organization nor its email; " +
          'refusing to overwrite it. Sign in in the Claude app as that account and run `keyflip add` again, ' +
          'or save it under a new name with `keyflip add <new-name> --app`.',
      };
    }
  }
  // #52: a dry run must be PROVABLY write-free, so it stops before the first write and reports
  // what it WOULD do — the same contract `keyflip <account> --dry-run` already gives a switch.
  // The freshest evidence of the app's session (read-only) is what decides whether a real run
  // could capture a usable cookie, so plan on that rather than assuming success.
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      name: name,
      email: email,
      existed: existed,
      cookies: appauth.liveAppSession(ctx, {}).signedIn ? 'ok' : 'incomplete',
    };
  }
  if (!existed) {
    const oa = {};
    if (det.org && !configOnly) oa.organizationUuid = det.org;
    if (det.account && !configOnly) oa.accountUuid = det.account;
    if (email) oa.emailAddress = email;
    profiles.write(ctx.configDir, {
      name: name,
      email: email || '',
      oauthAccount: oa,
      appOnly: true,
      savedAt: ctx.now(),
    });
  }
  // --as is the deliberate overwrite: the identity check above did not run, so say so in the history.
  if (asSlot)
    history.recordEvent(ctx, {
      kind: 'identity-check-skipped',
      account: name,
      surface: 'app',
      reason: 'add --app --as: the identity check was skipped on purpose',
    });
  const r = appauth.snapshotToProfile(ctx, name);
  if (!r.ok) return { ok: false, reason: r.reason };
  // The login was read: the record of the app's account follows it (FAB-4800).
  if (!asSlot && !det.reason) _desktoprestart.writeDesktopAccountCache(ctx, name);
  return { ok: true, name: name, email: email, cookies: r.cookies, det: det, at: Date.now() };
}

// A fresh login may only exist in the app's memory — Chromium flushes cookies on
// a clean quit. Fix an incomplete capture by briefly closing the app. It asks a person, so it starts when the lock of the
// command is let go (withLock).
// `captured`: the answer of captureApp.
function repairAfterLock(ctx, captured) {
  ctx.afterLock = async function () {
    if ((await repairCookieCapture(ctx, captured)) !== 'ok') warnIncompleteCookies(captured.name);
  };
}

async function repairCookieCapture(ctx, captured) {
  const name = captured.name;
  if (!appctl.canManageApp(ctx.platform) || !appctl.isDesktopAppUp(ctx.platform)) return 'incomplete';
  if (!process.stdin.isTTY) return 'incomplete';
  const agreed = await turnsAgreed(ctx, false);
  const ok = await confirm(
    "Claude hasn't saved this fresh login to disk yet. Briefly close & reopen it to capture it? [y/N] ",
  );
  if (!ok) return 'incomplete';
  return await withLock(ctx, async function () {
    // Another keyflip may have worked while the question was open: only the login that was captured belongs in this slot.
    const now = appauth.detectAppAccount(Object.assign({}, ctx, { allowKeychainPrompt: true })) || {};
    const other = ['account', 'org', 'email'].some(function (k) {
      return now[k] && captured.det[k] && now[k] !== captured.det[k];
    });
    if (other || _guard.newerChoice(ctx, { target: name, since: captured.at })) {
      print('  ' + style.warn('⚠') + " Claude was not closed: its login is no longer the one saved as '" + name + "'.");
      return 'incomplete';
    }
    const keep = await _desktoprestart.keptOpen(ctx, null);
    if (keep) {
      print('  ' + style.warn('⚠') + ' Claude was not closed: ' + keep + '.');
      return 'incomplete';
    }
    print('Quitting Claude...');
    const quitRes = await quitClaudeApp(ctx, agreed);
    if (quitRes && quitRes.held) {
      print('  ' + style.warn('⚠') + ' ' + quitRes.message);
      return 'incomplete';
    }
    await waitForQuit(ctx);
    let status = 'incomplete';
    if (!appctl.isDesktopAppUp(ctx.platform)) {
      const r = appauth.snapshotToProfile(ctx, name);
      status = (r.ok && r.cookies) || 'incomplete';
    }
    print('Reopening Claude...');
    appctl.openClaude(ctx.platform);
    return status;
  });
}

function warnIncompleteCookies(name) {
  print("⚠️  The login cookie isn't captured for '" + name + "' yet, so switching the desktop app");
  print('   to it will NOT work. Quit Claude fully, reopen it, and run:  keyflip add');
}

const APP_NOT_READ =
  'Which account that is was not read: it needs Keychain access, and a dry run does not ask for it. ' +
  'To read it: add --read-keychain';

// Unified `add`: capture EVERYTHING that's currently logged in — the Claude Code
// (CLI) account and/or the desktop app's account — creating profiles as needed.
// `--app` limits it to the desktop app (use with a name when auto-detect can't
// identify which account the app is signed into).
async function cmdAdd(ctx, rest) {
  // #52: `add` writes to the git-versioned state repo and to a credential store, so like a switch
  // it must be plannable. --dry-run reports what it WOULD capture and stops before the first write
  // — INCLUDING the audit-log line, which is itself versioned into the state repo (same contract
  // as `keyflip <account> --dry-run`, which never logs `switch requested`).
  const dryRun = rest.indexOf('--dry-run') !== -1 || rest.indexOf('--plan') !== -1;
  if (dryRun) onlyPlans();
  else logmod.log('add invoked');
  if (rest.indexOf('--token') !== -1) return cmdAddToken(ctx, rest, dryRun);
  const appOnly = rest.indexOf('--app') !== -1;
  const readKeychain = rest.indexOf('--read-keychain') !== -1; // may a dry run ask for the Keychain?
  // --as <slot>: save the app login into this slot even when the slot holds another email (explicit).
  const asIdx = rest.indexOf('--as');
  const asSlot = asIdx !== -1 ? rest[asIdx + 1] || '' : null;
  if (asIdx !== -1 && (!asSlot || asSlot.indexOf('--') === 0)) return fail('--as needs a slot name: --as <name>');
  const nameArg = rest.filter(function (a, i) {
    return a.indexOf('--') !== 0 && !(asIdx !== -1 && i === asIdx + 1);
  })[0];

  if (appOnly) {
    const r = captureApp(ctx, nameArg || null, { dryRun: dryRun, as: asSlot, readKeychain: readKeychain });
    if (r.dryRun || r.unread) {
      if (r.cookies !== 'ok') {
        print(
          style.warn('⚠') + ' the app jar holds no claude.ai session cookie right now — a capture would be INCOMPLETE.',
        );
        print(
          style.dim('   sign in once in Claude (a restore cannot mint that cookie), then re-run without --dry-run.'),
        );
        return;
      }
      print(style.bold('keyflip add --dry-run') + style.dim(' — nothing is written.'));
      if (r.unread) {
        print('  Desktop app: signed in. ' + APP_NOT_READ);
        jsonOut({ dryRun: true, surface: 'app', account: null, email: null, cookies: r.cookies, note: APP_NOT_READ });
        return;
      }
      print(
        '  Desktop app: signed in as ' +
          style.bold("'" + r.name + "'") +
          (r.email ? ' (' + r.email + ')' : '') +
          (r.existed ? style.dim(' — profile exists, would be refreshed') : style.dim(' — new profile')),
      );
      print(
        '  Would write: ' +
          style.dim('app/' + r.name + '.json + app/' + r.name + '.cookies') +
          style.dim(' (session cookie ' + r.cookies + ')'),
      );
      print(style.dim('  ↳ re-run the same command without --dry-run to capture it.'));
      jsonOut({ dryRun: true, surface: 'app', account: r.name, email: r.email, cookies: r.cookies });
      return;
    }
    if (r.ok) {
      print("💾 Desktop app login: captured as '" + r.name + "'" + (r.email ? ' (' + r.email + ')' : '') + '.');
      if (r.cookies !== 'ok') repairAfterLock(ctx, r);
      return;
    }
    if (r.needName)
      return fail(
        "Couldn't auto-identify the app's account. Save it under a new name:  keyflip add <name> --app" +
          '\n  ↳ ' +
          APP_ATTACH_NOTE +
          (appDetectHint(r.reason) ? '\n  ↳ ' + appDetectHint(r.reason) : ''),
      );
    return fail(
      'Could not capture the desktop-app login: ' +
        (r.reason === 'macos-only' ? 'the desktop app store is macOS-only.' : r.reason),
    );
  }

  // Unified add: the CLI login is captured from a credential store, so a dry run reports it
  // (read-only) and never touches the store or the profile files.
  if (dryRun) {
    const cliEmail = core.currentEmail(ctx);
    const appRes = captureApp(ctx, cliEmail ? null : nameArg, { dryRun: true, readKeychain: readKeychain });
    const unread = !!appRes.unread && appRes.cookies === 'ok';
    if (!cliEmail && !appRes.ok && !unread) return fail('Nothing to capture. Log in in Claude first.');
    print(style.bold('keyflip add --dry-run') + style.dim(' — nothing is written.'));
    if (cliEmail) print('  Claude Code: would save the live CLI login for ' + style.bold(cliEmail));
    if (appRes.ok)
      print(
        '  Desktop app: would save ' +
          style.bold("'" + appRes.name + "'") +
          (appRes.email ? ' (' + appRes.email + ')' : '') +
          style.dim(' (session cookie ' + appRes.cookies + ')'),
      );
    else if (unread) print('  Desktop app: signed in. ' + APP_NOT_READ);
    else if (appRes.needName) print('  Desktop app: signed in, but its account could not be identified — name it.');
    print(style.dim('  ↳ re-run the same command without --dry-run to capture.'));
    jsonOut({
      dryRun: true,
      cli: cliEmail || null,
      app: appRes.ok
        ? { account: appRes.name, email: appRes.email, cookies: appRes.cookies }
        : unread
          ? { account: null, email: null, cookies: appRes.cookies, note: APP_NOT_READ }
          : null,
    });
    return;
  }

  let cliRes = null,
    cliErr = null,
    cliRefused = false; // there is a login, and it could not be saved
  try {
    cliRes = core.addCurrent(ctx, nameArg);
  } catch (e) {
    cliErr = (e && e.message) || String(e);
    cliRefused = !!e && ['ECAPTUREREFUSED', 'UNREADABLE', 'EKEYCHAIN'].indexOf(e.code) !== -1;
  }
  if (cliRes) {
    print(
      cliRes.refreshed
        ? "↻ CLI login: '" + cliRes.email + "' already saved as '" + cliRes.name + "' — refreshed."
        : "💾 CLI login: saved '" + cliRes.email + "' as '" + cliRes.name + "'.",
    );
    let dupWarn = null;
    try {
      dupWarn = _dupcred.saveWarning(ctx, cliRes.name);
    } catch (e) {
      dupWarn = null;
    }
    if (dupWarn) print(style.warn('⚠ ' + dupWarn));
  }

  // Desktop app: pass the explicit name through only when the CLI didn't take it
  // (otherwise auto-detect, so we never mis-pair the app with the wrong account).
  const appRes = captureApp(ctx, cliRes ? null : nameArg);
  if (appRes.ok) {
    print(
      "💾 Desktop app login: captured as '" + appRes.name + "'" + (appRes.email ? ' (' + appRes.email + ')' : '') + '.',
    );
    if (appRes.cookies !== 'ok') repairAfterLock(ctx, appRes);
  } else if (appRes.slotMismatch) {
    print(style.warn('⚠') + ' Desktop app login NOT saved: ' + appRes.reason);
  }
  if (cliRefused) fail('CLI login NOT saved: ' + cliErr);
  if (cliRefused && !appRes.ok) return;

  if (appRes.reason === 'no-desktop-config') appRes.needName = false; // no app here, so none that is signed in
  if (!cliRes && !appRes.ok) {
    if (appRes.slotMismatch) return fail('Desktop app login not saved: ' + appRes.reason);
    if (appRes.needName) {
      return fail(
        "The desktop app is signed in, but I couldn't identify its account.\n" +
          'Save it under a new name:  keyflip add <name> --app' +
          '\n  ↳ ' +
          APP_ATTACH_NOTE +
          (appDetectHint(appRes.reason) ? '\n  ↳ ' + appDetectHint(appRes.reason) : ''),
      );
    }
    return fail('Nothing to capture. Log in in Claude first.' + (cliErr ? '\n(CLI: ' + cliErr + ')' : ''));
  }
  if (cliRes && appRes.needName) {
    print("↳ The desktop app is signed in but its account couldn't be identified. If it's a");
    print('  different account than the CLI, save it under a new name:  keyflip add <name> --app');
    print('  ↳ ' + APP_ATTACH_NOTE);
    if (appDetectHint(appRes.reason)) print('  ↳ ' + appDetectHint(appRes.reason));
  }
  const anyIncomplete = profiles.list(ctx.configDir).some(function (n) {
    return capturedCliSafe(ctx, n) === false || !appauth.hasProfile(ctx, n);
  });
  if (anyIncomplete) print("Tip: 'keyflip list' shows what each account has captured ([cli|app]).");
}

// `keyflip login [name] --long-lived [--email x]` — one browser "Authorize" for a ONE-YEAR Claude
// Code token (the `claude setup-token` flow), stored beside the account's normal login. The token
// never reaches the screen: only the account and the expiry date are printed.
async function cmdLoginLongLived(ctx, name, email) {
  if (name && !profiles.exists(ctx.configDir, name) && !email)
    return fail("no saved account '" + name + "' — pass --email for a new one, or see: keyflip list");
  print(style.bold('keyflip login --long-lived') + ' — a one-year CLI token, one browser click.');
  print(
    'A browser will open' +
      (name || email ? ' for ' + style.bold(name || email) : '') +
      '. It must be signed into claude.ai as that account — then click ' +
      style.bold('Authorize') +
      '.',
  );
  let res;
  try {
    res = await loginmod.performLongLived(ctx, {
      name: name,
      email: email,
      mint: function (o) {
        return unlocked(function () {
          return longtoken.mint(o);
        });
      },
      open: function (url) {
        loginmod.openUrl(ctx, url);
      },
      print: function (url) {
        print(style.dim("browser didn't open? open this URL: ") + url + '\n');
      },
    });
  } catch (e) {
    logmod.log('login --long-lived failed: ' + (e.code || 'error'));
    if (e.code === 'mismatch')
      return fail(
        e.message +
          ' — nothing was saved.\nFix: run it again and open the URL it prints in a private window signed in as the right account.',
      );
    if (e.code === 'timeout') return fail('no authorization arrived within 10 minutes — nothing was saved.');
    if (e.code === 'EKEEPLOGIN') return fail('the one-year token was not saved: ' + e.message);
    return fail(e.message + ' — nothing was saved.');
  }
  logmod.log('login --long-lived ' + res.status + ' ' + res.name);
  print(
    '\n' +
      style.ok('✅') +
      ' ' +
      style.bold(res.name) +
      (res.email ? ' (' + res.email + ')' : '') +
      ' — one-year CLI token stored, valid until ' +
      style.bold(String(res.expiresAt).slice(0, 10)) +
      '.',
  );
  if (res.replacedProfile) print('   its normal login was dead, so switches now hand the CLI this token.');
  else if (!res.problems.length) print('   its normal login still works; this token takes over when that one dies.');
  if (res.replacedLive) print('   this is the account the machine is on — the CLI uses it right now.');
  print(
    style.dim(
      '   inference-only: chat, code and tools work; Remote Control and Claude in Chrome still need `keyflip login ' +
        res.name +
        '`.',
    ),
  );
  print(style.dim('   check it any time: keyflip verify ' + res.name));
  res.problems.forEach((m) => fail(m));
  return res.problems.length ? 1 : 0;
}

// `keyflip login [name] [--email x] [--console] [--sso]` — sign in to an account
// via the OFFICIAL `claude auth login`, in an ISOLATED CLAUDE_CONFIG_DIR so the
// user's real login is never disturbed, then capture the freshly-minted token as
// a keyflip profile. The only human step is approving in the browser.
async function cmdLogin(ctx, rest) {
  logmod.log('login invoked');
  if (JSON_MODE) return fail('login is interactive (opens a browser) — do not run it with --json');
  const ei = rest.indexOf('--email');
  const email = ei !== -1 ? rest[ei + 1] : null;
  const useConsole = rest.indexOf('--console') !== -1;
  const sso = rest.indexOf('--sso') !== -1;
  const fresh = rest.indexOf('--fresh') !== -1;
  const manual = rest.indexOf('--manual') !== -1 || rest.indexOf('--paste') !== -1;
  const emailValIdx = ei !== -1 ? ei + 1 : -1;
  const name =
    rest.filter(function (a, i) {
      return a.indexOf('-') !== 0 && i !== emailValIdx;
    })[0] || null;
  if (name && !profiles.isValidName(name))
    return fail("invalid profile name: '" + name + "' (allowed: A-Z a-z 0-9 . _ -)");
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail("'" + email + "' is not a valid email address");

  // --fresh: clear the browser's claude.ai session first, so the OAuth page prompts
  // a genuine login as the account you want (OAuth reuses whatever the browser is
  // signed into — otherwise it silently captures THAT account, not the one you meant).
  if (fresh && _browser.supported(ctx.platform)) {
    const browser = _browser;
    browser.installed(ctx.home, { platform: ctx.platform }).forEach(function (b) {
      const cr = browser.clearClaudeCookies(b, {});
      if (cr.ok) print(style.dim('· cleared ' + b.name + ' claude.ai session (backup: ' + cr.backup + ')'));
      else if (cr.reason === 'browser-running')
        print(
          style.warn('⚠️') +
            ' quit ' +
            b.name +
            ' first for --fresh to take effect (its claude.ai session is still active).',
        );
    });
  }

  if (rest.indexOf('--long-lived') !== -1) return cmdLoginLongLived(ctx, name, email);

  print(style.bold('keyflip login') + ' — sign in to a Claude account (your current login stays put).');
  print(
    'A browser will open. ' +
      (email || (name && profiles.email(ctx.configDir, name))
        ? 'Sign in as ' + style.bold(email || profiles.email(ctx.configDir, name))
        : 'Sign in to the account you want to add') +
      (manual
        ? ' — sign in however you like (email code, magic link); paste the code/URL when asked.\n'
        : ' and approve — then I capture it automatically.\n'),
  );

  if (manual && !process.stdin.isTTY)
    return fail('--manual is interactive — run it in a real terminal (it reads the pasted code from stdin).');

  let res;
  try {
    const o = { email: email, name: name, useConsole: useConsole, sso: sso, waitForPerson: unlocked };
    res = manual
      ? await loginmod.performLoginManual(ctx, o)
      : await loginmod.performLogin(ctx, Object.assign(o, { stdio: 'inherit' }));
  } catch (e) {
    if (e.code === 'mismatch') {
      return fail('mismatch: ' + e.message + '.\n' + e.help);
    }
    return fail(e.message + (e.code === 'no-cred' ? ' — nothing saved. (Please report this.)' : ''));
  }
  logmod.log('login ' + res.status + ' ' + res.name);
  saveBrowserSession(ctx, res.name); // stash its browser session for later `browser sync`
  print(
    '\n' +
      style.ok('✅') +
      ' ' +
      (res.status === 'refreshed' ? "refreshed the saved login of '" : "saved a new account '") +
      style.bold(res.name) +
      "'" +
      ' (' +
      (res.email || 'e-mail unknown') +
      ')' +
      (name && name !== res.name ? ", which is the name this account already has (not '" + name + "')" : '') +
      ' — your current login is untouched. Switch with: ' +
      style.bold('keyflip ' + res.name),
  );
  jsonOut({ login: true, name: res.name, email: res.email, refreshed: res.status === 'refreshed' });
}

// Capture whatever accounts are logged in RIGHT NOW (Claude Code CLI + desktop app)
// that aren't already saved. Mutates `captured` (a Set of lowercased emails) and
// returns the freshly-saved ones: [{ name, email, surface }].
function captureLive(ctx, captured) {
  const out = [];
  const cliEmail = core.currentEmail(ctx);
  if (cliEmail && !captured.has(cliEmail.toLowerCase())) {
    try {
      const r = core.addCurrent(ctx, null);
      if (r && r.email) {
        captured.add(r.email.toLowerCase());
        out.push({ name: r.name, email: r.email, surface: 'CLI' });
      }
    } catch (e) {
      logmod.log('setup: cli capture failed: ' + (e && e.message));
      print('  ' + style.warn('⚠') + ' the CLI login was not saved: ' + ((e && e.message) || e));
    }
  }
  if (ctx.appDataDir) {
    let appEmail = null;
    try {
      const d = appauth.detectAppAccount(Object.assign({}, ctx, { allowKeychainPrompt: true }));
      appEmail = d && d.email;
    } catch (e) {
      /* ignore */
    }
    if (appEmail && !captured.has(String(appEmail).toLowerCase())) {
      const r = captureApp(ctx, null);
      if (r && r.ok) {
        captured.add(String(r.email || appEmail).toLowerCase());
        out.push({ name: r.name, email: r.email, surface: 'app' });
      }
    }
  }
  return out;
}

// Wait until either a brand-new login appears (polled every 1.5s) or the user
// presses Enter / types 'd'. Uses ONE shared readline (`rl`) for the whole wizard
// — creating a fresh interface per round breaks stdin on the second prompt.
// Resolves { found } | { rescan } | { done }.
function waitForNextLogin(ctx, captured, rl, isClosed) {
  const onboard = _onboard;
  return new Promise(function (resolve) {
    if (isClosed()) return resolve({ done: true });
    let settled = false;
    function finish(v) {
      if (settled) return;
      settled = true;
      clearInterval(timer);
      rl.removeListener('line', onLine);
      rl.removeListener('close', onClose);
      resolve(v);
    }
    function onLine(a) {
      const s = (a || '').trim().toLowerCase();
      finish(s === 'd' || s === 'done' || s === 'q' || s === 'quit' ? { done: true } : { rescan: true });
    }
    function onClose() {
      finish({ done: true });
    }
    const timer = setInterval(function () {
      let found = null;
      try {
        found = onboard.firstNewLogin(ctx, captured);
      } catch (e) {
        /* ignore */
      }
      if (found) finish({ found: found });
    }, 1500);
    rl.on('line', onLine);
    rl.once('close', onClose);
  });
}

// `keyflip setup` — guided wizard that walks the user through logging into each
// account and captures it automatically. Solves the painful manual add-per-account.
async function cmdSetup(ctx, rest) {
  logmod.log('setup invoked');
  if (!process.stdin.isTTY) {
    return fail(
      '`keyflip setup` is an interactive wizard — run it directly in a terminal.\n' +
        'Non-interactive: log in, then `keyflip add` (once per account).',
    );
  }
  const onboard = _onboard;
  const captured = onboard.capturedEmails(ctx);
  let total = captured.size;

  print(style.bold('keyflip setup') + ' — save all your Claude accounts, one login at a time.');
  print('For each account you log in once (Claude Code and/or the desktop app) and I capture it.');
  print(style.dim('Your chats in ~/.claude/projects are never touched; your live login is only read.') + '\n');
  if (captured.size) print('Already saved: ' + style.bold(String(captured.size)) + ' account(s).');

  const first = captureLive(ctx, captured);
  first.forEach(function (g) {
    total++;
    print(
      '  ' +
        style.ok('✅') +
        " saved '" +
        style.bold(g.name) +
        "'" +
        (g.email ? ' (' + g.email + ')' : '') +
        ' [' +
        g.surface +
        ']',
    );
  });
  if (!first.length && !captured.size) {
    print(
      'No account is logged in yet. In Claude Code run ' +
        style.bold('/login') +
        ' (or open the desktop app and sign in).',
    );
  }

  // One readline for the whole wizard (a fresh one per round breaks stdin).
  const rl = _readline.createInterface({ input: process.stdin, output: process.stderr });
  let rlClosed = false;
  rl.once('close', function () {
    rlClosed = true;
  });
  const isClosed = function () {
    return rlClosed;
  };
  try {
    for (;;) {
      print('\n' + style.bold('Add another account?') + ' Switch to the next one:');
      print(
        '  • Claude Code:  ' +
          style.bold('/logout') +
          ' then ' +
          style.bold('/login') +
          '    • or the desktop app: sign out, sign in',
      );
      print(
        "I'll capture it automatically — press " +
          style.bold('Enter') +
          ' to rescan now, or type ' +
          style.bold('d') +
          ' when done.',
      );
      const ev = await unlocked(function () {
        return waitForNextLogin(ctx, captured, rl, isClosed);
      });
      if (ev.done) break;
      const got = captureLive(ctx, captured);
      if (got.length) {
        got.forEach(function (g) {
          total++;
          print(
            '  ' +
              style.ok('✅') +
              " saved '" +
              style.bold(g.name) +
              "'" +
              (g.email ? ' (' + g.email + ')' : '') +
              ' [' +
              g.surface +
              ']',
          );
        });
      } else {
        const now = core.currentEmail(ctx);
        print(
          '  ' +
            style.warn('…') +
            ' no new account detected' +
            (now ? ' (still ' + now + ')' : ' (signed out)') +
            ' — did you ' +
            style.bold('/logout') +
            ' then ' +
            style.bold('/login') +
            '? Try again, or type ' +
            style.bold('d') +
            '.',
        );
      }
    }
  } finally {
    rl.close();
  }

  print('\n' + style.ok('✅') + ' Done — ' + style.bold(String(total)) + ' account(s) saved.');
  print(
    'Switch anytime:  ' +
      style.bold('keyflip') +
      ' (menu) or ' +
      style.bold('keyflip <name>') +
      '.   See all:  ' +
      style.bold('keyflip list --usage'),
  );
  jsonOut({ setup: true, saved: total });
}

// `keyflip onboard` — the full guided first-run. For each account: drive a browser
// sign-in, capture it (CLI + browser), point the live CLI at it, sync all chats,
// then ask if you want to add another. A superset of `setup`. NB: the Claude desktop
// app has its OWN login (a separate token) that a browser sign-in can't mint, so
// onboard automates CLI + browser + chat-sync and GUIDES the optional desktop step.
// Inline provider (API-key endpoint) capture for the onboard wizard. Returns the
// provider name on success, or null if cancelled/failed. Reuses the wizard's rl.
async function onboardProvider(ctx, ask, rl) {
  const name = String(await ask('  Provider name (e.g. relay, openrouter, bedrock): ')).trim();
  if (!name) {
    print('  ' + style.warn('·') + ' cancelled (no name).');
    return null;
  }
  if (!profiles.isValidName(name)) {
    print('  ' + style.err('✗') + " invalid name '" + name + "'.");
    return null;
  }
  if (provider.exists(ctx, name)) {
    print('  ' + style.warn('·') + " a provider named '" + name + "' already exists — skipping.");
    return null;
  }
  const baseUrl = String(await ask('  Base URL (https://…): ')).trim();
  if (!/^https?:\/\//.test(baseUrl)) {
    print('  ' + style.err('✗') + ' the base URL must be an http(s) URL.');
    return null;
  }
  const schemeAns = String(
    await ask('  Auth header [Enter = bearer (ANTHROPIC_AUTH_TOKEN), a = api-key (ANTHROPIC_API_KEY)]: '),
  ).trim();
  const authScheme = /^a/i.test(schemeAns) ? 'api-key' : 'bearer';
  const typed = await unlocked(function () {
    return askHidden(rl, '  API key (input hidden; blank = none): ');
  });
  const key = typed.trim() || null;
  let meta;
  try {
    meta = provider.add(ctx, name, { baseUrl: baseUrl, authScheme: authScheme, key: key });
  } catch (e) {
    print('  ' + style.err('✗') + ' ' + e.message);
    return null;
  }
  logmod.log('onboard provider add ' + name);
  print('  ' + style.ok('✅') + " saved provider '" + name + "' → " + meta.baseUrl + (key ? '' : '  (no key stored)'));
  const useAns = String(await ask('  Route Claude Code to it now? [y/N] ')).trim();
  if (/^y(es)?$/i.test(useAns)) {
    try {
      const r = provider.use(ctx, name);
      print(
        '  ' +
          style.ok('✅') +
          ' Claude Code now uses ' +
          name +
          ' (' +
          r.baseUrl +
          '). Back to a subscription anytime: keyflip provider off.',
      );
    } catch (e) {
      print('  ' + style.warn('⚠') + ' saved, but could not activate it: ' + e.message);
    }
  }
  return name;
}

async function cmdOnboard(ctx, rest) {
  logmod.log('onboard invoked');
  if (!process.stdin.isTTY)
    return fail(
      "`keyflip onboard` is an interactive wizard — run it in a terminal (ideally NOT inside the Claude desktop app, so aligning surfaces can't interrupt it).",
    );
  const manual = rest.indexOf('--manual') !== -1 || rest.indexOf('--paste') !== -1;
  // Enterprise/SSO: apply to every OAuth sign-in in this run (#7).
  const sso = rest.indexOf('--sso') !== -1;
  const useConsole = rest.indexOf('--console') !== -1;

  print(style.bold('keyflip onboard') + ' — set your accounts up across every surface, one sign-in at a time.');
  print(
    style.dim(
      'Per account: sign in once in the browser → keyflip captures it, points the CLI + browser at it, and syncs your chats. Then it asks if you want another.',
    ),
  );
  print(style.dim('The Claude desktop app keeps its OWN login — to capture that too, sign the app in when prompted.'));
  print(
    style.dim(
      'Not a subscription? Choose "p" to add an API-key provider endpoint (relay/gateway/Bedrock/OpenRouter) instead.',
    ) + '\n',
  );

  // terminal:true is REQUIRED so readline manages echo (via _writeToOutput) — that is
  // the only thing askHidden() can mute. Without it (e.g. `onboard 2>file`, stderr not a
  // TTY → readline defaults to terminal:false), the TTY driver echoes the typed provider
  // API key in cleartext and the mute never fires.
  const rl = _readline.createInterface({ input: process.stdin, output: process.stderr, terminal: true });
  const ask = function (q) {
    return unlocked(function () {
      return new Promise(function (r) {
        rl.question(q, r);
      });
    });
  };
  const isDone = function (s) {
    return /^(d|done|q|quit|n|no)$/i.test(String(s || '').trim());
  };
  const isProvider = function (s) {
    return /^(p|provider)$/i.test(String(s || '').trim());
  };
  let count = 0,
    providers = 0;
  try {
    for (;;) {
      const ans = await ask(
        '\n' +
          style.bold(count === 0 && providers === 0 ? 'Add your first account' : 'Add another account') +
          '? [Enter = subscription sign-in, p = API-key provider, d = done] ',
      );
      if (isDone(ans)) {
        if (count > 0 || providers > 0) break;
        print('Add at least one account or provider (or Ctrl-C to quit).');
        continue;
      }
      if (isProvider(ans)) {
        if (await onboardProvider(ctx, ask, rl)) providers++;
        continue;
      }

      // Before each account AFTER the first: sign the browser OUT of the previous
      // account (quit it + clear its claude.ai session) so the next sign-in is a
      // fresh login — no manual "switch account" on the page.
      if (count > 0 && _browser.supported(ctx.platform)) {
        try {
          const browser = _browser;
          const napMs = function (ms) {
            return new Promise(function (r) {
              setTimeout(r, ms);
            });
          };
          let did = false;
          const list = browser.installed(ctx.home, { platform: ctx.platform });
          for (let i = 0; i < list.length; i++) {
            const b = list[i];
            if (browser.isRunning(b)) {
              browser.quit(b, exec.run);
              for (let t = 0; t < 24 && browser.isRunning(b); t++) {
                await napMs(250);
              }
            }
            const cr = browser.clearClaudeCookies(b, { force: true });
            if (cr.ok) did = true;
          }
          if (did)
            print('  ' + style.dim('· signed the browser out of the previous account — the next sign-in is fresh.'));
        } catch (e) {
          /* best-effort */
        }
      }

      let res;
      try {
        print(
          '  Opening the browser — sign in as the account you want' +
            (manual ? ' (paste the code/URL when asked)…' : ' and approve…'),
        );
        const o = { sso: sso, useConsole: useConsole, waitForPerson: unlocked };
        res = manual
          ? await loginmod.performLoginManual(ctx, o)
          : await loginmod.performLogin(ctx, Object.assign(o, { stdio: 'inherit' }));
      } catch (e) {
        print('  ' + style.err('✗') + " sign-in didn't complete: " + e.message);
        continue;
      }
      count++;
      print(
        '  ' + style.ok('✅') + ' captured ' + style.bold(res.name) + ' (' + (res.email || '?') + ') — CLI + browser.',
      );
      saveBrowserSession(ctx, res.name); // stash its browser session for later `browser sync`

      try {
        core.performSwitch(ctx, res.name);
        print('  ' + style.ok('✅') + ' CLI now on ' + res.name + '.');
      } catch (e) {
        print('  ' + style.warn('⚠') + " couldn't point the CLI at it: " + e.message);
      }

      // Desktop (Claude Desktop app): it keeps its OWN login that a browser sign-in
      // can't mint, so offer a guided capture — the user signs the app in, we snapshot.
      if (ctx.appDataDir) {
        const da = await ask(
          '  Capture the Claude Desktop app for this account too? Sign Claude Desktop into ' +
            style.bold(res.email || res.name) +
            ', then press Enter  [Enter = capture, s = skip] ',
        );
        if (!/^\s*s(kip)?\s*$/i.test(da)) {
          const ar = captureApp(ctx, null); // auto-detect whichever account the app is on now
          if (ar && ar.ok) print('  ' + style.ok('✅') + ' Claude Desktop captured (' + (ar.email || ar.name) + ').');
          else
            print(
              '  ' +
                style.warn('·') +
                ' desktop app not captured (' +
                ((ar && ar.reason) || 'is Claude Desktop signed into ' + (res.email || res.name) + '?') +
                ') — later: keyflip add --app',
            );
        }
        // Sync chats across accounts (only possible while the app is closed).
        if (!appctl.isDesktopAppUp(ctx.platform)) consolidateAndReport(ctx);
      }
    }
  } finally {
    rl.close();
  }

  print(
    '\n' +
      style.ok('✅') +
      ' Onboarding done — ' +
      style.bold(String(count)) +
      ' account(s)' +
      (providers ? ' + ' + style.bold(String(providers)) + ' provider(s)' : '') +
      ' set up. Switch anytime: ' +
      style.bold('keyflip <name>') +
      '   ·   see all: ' +
      style.bold('keyflip list'),
  );
  jsonOut({ onboard: true, added: count, providers: providers });
}

function emailDomain(em) {
  const s = String(em || '').trim();
  const at = s.lastIndexOf('@');
  return at !== -1 && at < s.length - 1 ? s.slice(at + 1) : '';
}

function emailDomainLabel(name, em) {
  const domain = emailDomain(em);
  const rawName = String(name || '').trim();
  const nameDom = emailDomain(rawName);
  const safeName = nameDom ? '@' + nameDom : rawName;
  if (safeName && domain) {
    if (safeName === '@' + domain) return safeName;
    return safeName + ' (@' + domain + ')';
  }
  if (domain) return '@' + domain;
  return safeName || 'this account';
}

function hasBrowserAuthFailure(res) {
  return !!(
    res &&
    Array.isArray(res.skipped) &&
    res.skipped.some(function (s) {
      return s && (s.reason === 'stale-session' || s.reason === 'wrong-org');
    })
  );
}

// A login of no saved account that a switch replaced in a browser: where its copy is.
function printReplacedLogins(asides) {
  (asides || []).forEach(function (a) {
    print(
      '  ' +
        style.warn('⚠') +
        ' ' +
        a.browser +
        ' was signed in to claude.ai with an account keyflip could not name. A copy of that login is in ' +
        a.path +
        '.',
    );
  });
}

// Print the browser leg of a switch (browserswitch.align). Every browser that did NOT end up on the
// target is named with the reason and the one command that finishes it — the whole point of an
// all-surfaces switch is that nothing is left on the old account without saying so.
function printBrowserLeg(name, em, res) {
  if (!res) return;
  res.preserved.forEach(function (p) {
    print('  ' + style.dim("↳ kept '" + p.account + "'s " + p.browser + ' claude.ai session fresh for later.'));
  });
  printReplacedLogins(res.asides);
  if (res.synced.length)
    print('  ' + style.ok('↳') + ' switched the browser claude.ai session (' + res.synced.join(', ') + ').');
  if (res.already.length)
    print('  ' + style.dim('↳ ' + res.already.join(', ') + ' claude.ai is already on this account.'));
  res.skipped.forEach(function (s) {
    if (s.reason === 'stale-session' || s.reason === 'wrong-org') {
      const detail =
        s.reason === 'wrong-org'
          ? 'restored session belongs to a different account'
          : 'saved claude.ai session was rejected by claude.ai (stale)';
      print(
        '  ' +
          style.err('✗') +
          ' FAIL ' +
          s.browser +
          ': ' +
          detail +
          ' — fresh login needed: open claude.ai in ' +
          s.browser +
          ' and sign in, then `keyflip browser sync`.',
      );
      return;
    }
    let why;
    if (s.reason === 'no-snapshot')
      why =
        'no saved claude.ai session for this account — sign in there once as ' +
        emailDomainLabel(name, em) +
        ', then `keyflip browser capture ' +
        name +
        '`';
    else if (s.reason === 'would-lose-tabs')
      why =
        'it is open and does not reopen its tabs after a quit, so it was left alone — `keyflip ' +
        name +
        ' --only browser` closes it and switches anyway (or turn on "Continue where you left off")';
    else if (s.reason === 'did-not-quit')
      why = 'it did not close — quit it, then `keyflip ' + name + ' --only browser`';
    else if (s.reason === 'outgoing-unsaved') why = 'the login it holds could not be kept (' + s.detail + ')';
    else why = 'its claude.ai session could not be written (' + s.reason + ')';
    print('  ' + style.warn('⏭') + ' browser ' + s.browser + ' NOT switched: ' + why + '.');
  });
  (res.unverified || []).forEach(function (u) {
    print(
      '  ' +
        style.warn('⚠') +
        ' ' +
        u.browser +
        ': could not verify the claude.ai session (' +
        (u.reason || 'network-error') +
        ') — not counting as verified.',
    );
  });
  printExtensionNote(res.withExtension);
}

// `browsers`: the names of the ones that have the Claude in Chrome extension (FAB-648). One line for all of them.
function printExtensionNote(browsers) {
  if (browsers && browsers.length)
    print('  ' + style.dim('↳ ' + browsers.join(', ') + ': ' + _switchplan.EXTENSION_FOLLOWS + '.'));
}

// `--only cli|app|browser[,…]` → which surfaces a switch moves. Default: all of them.
function parseSurfaces(rest) {
  const all = { cli: true, app: true, browser: true, only: false };
  let raw = null;
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '--only') raw = rest[i + 1] || '';
    else if (String(rest[i]).indexOf('--only=') === 0) raw = String(rest[i]).slice(7);
  }
  if (raw === null) return all;
  const want = String(raw)
    .split(',')
    .map(function (s) {
      return s.trim().toLowerCase();
    })
    .filter(Boolean);
  const out = { cli: false, app: false, browser: false, only: true };
  for (let j = 0; j < want.length; j++) {
    const w = want[j] === 'web' ? 'browser' : want[j] === 'desktop' ? 'app' : want[j];
    if (w !== 'cli' && w !== 'app' && w !== 'browser') return { error: want[j] };
    out[w] = true;
  }
  if (!out.cli && !out.app && !out.browser) return { error: raw || '(empty)' };
  return out;
}

// Best-effort: stash the current browser session under `name` (called after a
// capture, when the browser IS on that account).
function saveBrowserSession(ctx, name) {
  if (!_browser.supported(ctx.platform)) return;
  try {
    const browser = _browser;
    browser.installed(ctx.home, { platform: ctx.platform }).forEach(function (b) {
      browser.saveSession(ctx.configDir, name, b, {});
    });
  } catch (e) {
    /* best-effort */
  }
}

// `keyflip browser capture <account>` — save the browser's CURRENT claude.ai session
// under a named account, which is what makes `keyflip chat --as <account>` able to read
// that account's cloud history later. Note this is the opposite direction of
// `keyflip browser sync`, which WRITES a saved session back into the browser.
//
// Guarded on purpose: filing one account's cookies under another account's name would
// silently poison every later read of it, so a browser whose claude.ai org is known and
// differs from the named account is skipped, never saved.
function browserCapture(ctx, name, opts) {
  opts = opts || {};
  const browser = opts.browser || _browser;
  const installed = opts.installed || browser.installed(ctx.home, { platform: ctx.platform });
  const read =
    opts.readClaudeCookies ||
    function (b) {
      return browser.readClaudeCookies(b, opts.run ? { run: opts.run } : {});
    };
  const save =
    opts.saveSession ||
    function (n, b) {
      return browser.saveSession(ctx.configDir, n, b, {});
    };
  const emailOf =
    opts.emailOf ||
    function (n) {
      return n && profiles.email(ctx.configDir, n);
    };
  const orgOf =
    opts.orgOf ||
    function (n) {
      const m = n ? profiles.read(ctx.configDir, n) : null;
      return (m && m.oauthAccount && m.oauthAccount.organizationUuid) || null;
    };
  const labelOf =
    opts.labelOf ||
    function (org) {
      if (!org) return null;
      let lbl = null;
      profiles.list(ctx.configDir).forEach(function (n) {
        const m = profiles.read(ctx.configDir, n);
        if (m && m.oauthAccount && m.oauthAccount.organizationUuid === org) lbl = m.email || n;
      });
      return lbl;
    };
  const wantOrg = orgOf(name);
  const out = { name: name, email: emailOf(name), saved: [], skipped: [], withExtension: [] };
  installed.forEach(function (b) {
    let ck = null;
    try {
      ck = read(b);
    } catch (e) {
      ck = null;
    }
    if (!ck || !ck.cookie) {
      out.skipped.push({ browser: b.name, reason: 'no-readable-session' });
      return;
    }
    if (ck.org && wantOrg && ck.org !== wantOrg) {
      out.skipped.push({
        browser: b.name,
        reason: 'other-account',
        signedInAs: labelOf(ck.org) || ck.org.slice(0, 8) + '…',
      });
      return;
    }
    if (save(name, b)) {
      out.saved.push(b.name);
      if (_browser.hasClaudeExtension(b)) out.withExtension.push(b.name);
    } else out.skipped.push({ browser: b.name, reason: 'snapshot-failed' });
  });
  return out;
}

// `keyflip browser [status|logout]` — Phase 2/3: see and reset the BROWSER's
// claude.ai session, which the Claude Chrome extension inherits. A mismatch
// between the browser account and the active CLI/desktop account is exactly why
// the "Claude browser" extension refuses to connect.
async function cmdBrowser(ctx, rest) {
  logmod.log('browser invoked');
  const browser = ctx.browser || _browser;
  const runCmd = ctx.run || exec.run;
  const supported =
    typeof browser.supported === 'function' ? browser.supported(ctx.platform) : _browser.supported(ctx.platform);
  if (!supported)
    return fail(
      'browser session management is supported on macOS and Windows only for now (Linux cookie decryption is not wired up yet).',
    );
  const sub = rest[0] && rest[0].indexOf('-') !== 0 ? rest[0] : 'status';
  const bi = rest.indexOf('--browser');
  const only = bi !== -1 ? rest[bi + 1] : null;
  const force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1;
  const list = browser.installed(ctx.home, { platform: ctx.platform }).filter(function (b) {
    // `--browser chrome` means that browser — every profile it has; a full profile id
    // (`chrome-Profile-2`) narrows it to one.
    return !only || b.id === only || b.id.indexOf(only + '-') === 0;
  });
  if (!list.length)
    return fail(
      only
        ? "no installed browser with id '" + only + "' (chrome|brave|edge|arc)"
        : 'no supported Chromium browser found (Chrome/Brave/Edge/Arc).',
    );

  // The account the native-messaging host (and thus the extension) must match.
  let activeOrg = null,
    activeLabel = null;
  const st = loginmod.parseAuthStatus(runCmd('claude', ['auth', 'status'], undefined, { timeoutMs: 8000 }).stdout);
  if (st) {
    activeOrg = st.orgId;
    activeLabel = st.email;
  }

  // The two surfaces the extension can follow, and the saved account each is on right now.
  const nameOfOrg = activeOrg ? _browserswitch.orgOwner(ctx.configDir, activeOrg) : '';
  const cliName =
    nameOfOrg ||
    (function () {
      let n = null;
      profiles.list(ctx.configDir).forEach(function (p) {
        if (!n && activeLabel && profiles.email(ctx.configDir, p) === activeLabel) n = p;
      });
      return n;
    })() ||
    null;
  let desktopName = null;
  let desktopUnsaved = null;
  let desktopGuess = false;
  try {
    const det = sub !== 'logout' ? appauth.detectAppAccount(ctx) || {} : {};
    const dp = _browserplan.desktopProfile(ctx, det);
    desktopName = dp.name;
    desktopGuess = dp.guess;
    desktopUnsaved = !desktopName && (det.email || det.org) ? det.email || det.org.slice(0, 8) + '… (unsaved)' : null;
  } catch (e) {
    desktopName = null;
  }
  const shown = function (n) {
    return n ? profiles.email(ctx.configDir, n) || n : null;
  };
  const fi = rest.indexOf('--for');
  const forArg = fi !== -1 ? rest[fi + 1] : null;
  const forName = forArg && !_browserplan.isSurface(forArg) ? core.resolveProfile(ctx, forArg) : null;
  if (forArg && !_browserplan.isSurface(forArg) && !forName)
    return fail("--for: '" + forArg + "' is not cli, desktop or a saved account (see: keyflip list)");
  const posName = rest[1] && rest[1].indexOf('-') !== 0 && sub === 'sync' ? core.resolveProfile(ctx, rest[1]) : null;
  if (sub === 'sync' && rest[1] && rest[1].indexOf('-') !== 0 && !posName)
    return fail("no such saved account: '" + rest[1] + "' (see: keyflip list)");
  const surfaces = {
    cli: cliName,
    desktop: desktopName,
    target: _browserplan.resolveTarget({
      name: forName || posName,
      surface: _browserplan.isSurface(forArg) ? forArg : null,
      cli: cliName,
      desktop: desktopName,
    }),
  };

  if (sub === 'status') {
    const doCheck = rest.indexOf('--no-check') !== -1 ? false : rest.indexOf('--check') !== -1 ? true : !JSON_MODE;
    const bsSt = await _browserswitch.status(ctx, {
      browser: browser,
      installed: list,
      run: ctx.run,
      fetch: ctx.fetch,
      readKeychain: true,
      verify: doCheck ? ctx.verifyBrowser || ctx.verify || true : false,
    });
    const tOrg = surfaces.target.name ? _browserplan.orgOf(ctx, surfaces.target.name) : activeOrg;
    print('CLI account:     ' + style.bold(shown(cliName) || activeLabel || 'unknown'));
    print(
      'Desktop account: ' +
        style.bold(shown(desktopName) || desktopUnsaved || 'unknown / not signed in') +
        (desktopGuess ? ' (guess)' : ''),
    );
    if (surfaces.target.differ)
      print(
        style.warn('⚠ the CLI and the desktop app are on DIFFERENT accounts') +
          ' — the browser follows the target below; pick the other with --for desktop|cli.',
      );
    print(
      'Target for the browser: ' +
        style.bold(shown(surfaces.target.name) || 'none') +
        ' (' +
        surfaces.target.surface +
        ')',
    );
    let anyMismatch = false;
    const rows = (bsSt && bsSt.browsers) || [];
    rows.forEach(function (row) {
      if (!row.signedIn) {
        print('  ' + row.name + ': ' + style.dim(row.label));
        return;
      }
      const lbl = row.account ? emailDomainLabel(row.account, row.email) : 'signed in';
      const match = !!(row.org && tOrg && row.org === tOrg);
      if (!match || row.verified === false) anyMismatch = true;
      const verTag = !doCheck
        ? ''
        : row.verified === true
          ? '  ' + style.ok('verified')
          : row.verified === false
            ? '  ' + style.err('stale session')
            : '  ' + style.warn('unverified');
      print(
        '  ' +
          row.name +
          ': claude.ai = ' +
          style.bold(lbl) +
          '  (not rotated)' +
          verTag +
          '  ' +
          (row.verified === false
            ? style.err('✗ FAIL — fresh login needed')
            : match
              ? style.ok('✓ matches active')
              : style.warn('⚠ MISMATCH — the Claude browser extension will not connect')),
      );
    });
    if (anyMismatch)
      print(
        '\nFix: ' +
          style.bold('keyflip browser logout') +
          ' (clears the browser claude.ai session), then open claude.ai and sign in as ' +
          emailDomainLabel(cliName, activeLabel) +
          '.',
      );
    printExtensionNote(list.filter(_browser.hasClaudeExtension).map((b) => b.name));
    jsonOut({
      active: activeLabel || activeOrg,
      cli: shown(cliName),
      desktop: shown(desktopName),
      desktopGuess: desktopGuess,
      differ: surfaces.target.differ,
      target: surfaces.target.name || null,
      targetSurface: surfaces.target.surface,
      rotated: false,
      note: 'not rotated',
      browsers: rows.map(function (row) {
        return {
          id: row.id,
          name: row.name,
          signedIn: row.signedIn,
          label: row.signedIn ? (row.account ? emailDomainLabel(row.account, row.email) : 'signed in') : row.label,
          account: row.account,
          verified: row.verified,
          rotated: false,
          note: 'not rotated',
          match: !!(row.signedIn && row.org && tOrg && row.org === tOrg && row.verified !== false),
        };
      }),
    });
    return;
  }

  if (sub === 'logout') {
    print(
      'This clears the claude.ai session from: ' +
        list
          .map(function (b) {
            return b.name;
          })
          .join(', ') +
        '  (a backup of each Cookies DB is kept; other sites stay signed in).',
    );
    const running = list.filter(function (b) {
      return browser.isRunning(b);
    });
    if (running.length)
      print(
        style.warn('⚠️') +
          ' quit ' +
          running
            .map(function (b) {
              return b.name;
            })
            .join(', ') +
          ' first — the Cookies DB is locked while the browser is open' +
          (force ? ' (--force set: trying anyway).' : '.'),
      );
    if (!force) {
      if (!process.stdin.isTTY) return fail('re-run with --force to confirm (and quit the browser first).');
      const ok = await confirm('Proceed? [y/N] ');
      if (!ok) {
        print('Cancelled.');
        return;
      }
    }
    list.forEach(function (b) {
      const r = browser.clearClaudeCookies(b, { force: force });
      if (r.ok) print('  ' + style.ok('✅') + ' ' + b.name + ': claude.ai session cleared (backup: ' + r.backup + ').');
      else if (r.reason === 'browser-running')
        print('  ' + style.warn('⏭') + ' ' + b.name + ': still running — skipped (quit it, or --force).');
      else print('  ' + style.err('✗') + ' ' + b.name + ': ' + r.reason + (r.detail ? ' (' + r.detail + ')' : ''));
    });
    print(
      '\nNow open claude.ai in that browser and sign in as ' + style.bold(activeLabel || 'your active account') + '.',
    );
    return;
  }

  if (sub === 'capture') {
    // Save the browser's current claude.ai session UNDER an account (the active one by
    // default) so `keyflip chat --as <account>` can read its cloud history later.
    const ai = rest.indexOf('--account');
    const who = ai !== -1 ? rest[ai + 1] : rest[1] && rest[1].indexOf('-') !== 0 ? rest[1] : null;
    const name = who ? core.resolveProfile(ctx, who) : surfaces.target.name;
    if (who && !name) return fail("no such saved account: '" + who + "' (see: keyflip list)");
    if (!name)
      return fail(
        'which account? usage: keyflip browser capture [<name>|--account <name>]  (the browser must be signed in as it)',
      );
    print('Saving the browser claude.ai session as ' + style.bold(profiles.email(ctx.configDir, name) || name) + ' …');
    const r = browserCapture(ctx, name, { installed: list, browser: ctx.browser, run: ctx.run });
    r.saved.forEach(function (n) {
      print(
        '  ' + style.ok('✅') + ' ' + n + ': claude.ai session saved — `keyflip chat --as ' + name + '` can read it.',
      );
    });
    r.skipped.forEach(function (s) {
      if (s.reason === 'other-account')
        print(
          '  ' +
            style.err('✗') +
            ' ' +
            s.browser +
            ' is signed into claude.ai as ' +
            style.bold(s.signedInAs) +
            ", not '" +
            name +
            "' — nothing saved (filing it under the wrong account would poison every later read).",
        );
      else if (s.reason === 'snapshot-failed')
        print(
          '  ' +
            style.err('✗') +
            ' ' +
            s.browser +
            ': nothing saved: its cookies, or the session saved before, could not be read or written.',
        );
      else
        print(
          '  ' +
            style.warn('·') +
            ' ' +
            s.browser +
            ': no readable claude.ai session (sign into claude.ai there first).',
        );
    });
    printExtensionNote(r.withExtension);
    if (!r.saved.length) return fail("nothing saved for '" + name + "'.");
    jsonOut({ browserCapture: name, saved: r.saved, skipped: r.skipped });
    return;
  }
  if (sub === 'sync') {
    // Restore the saved browser session for an account. Prints the plan FIRST; restarting the
    // browser needs --yes (or an interactive yes), never a silent default.
    const yes = rest.indexOf('--yes') !== -1 || rest.indexOf('-y') !== -1 || force;
    const tgt = surfaces.target;
    if (tgt.ambiguous) {
      print(
        'The CLI is on ' +
          style.bold(shown(cliName)) +
          ' but the desktop app is on ' +
          style.bold(shown(desktopName)) +
          '.',
      );
      print(
        'Not guessing which one the browser should follow. Re-run with --for cli, --for desktop or --for <account>.',
      );
      jsonOut({ browserSync: null, planned: false, ambiguous: true, cli: shown(cliName), desktop: shown(desktopName) });
      process.exitCode = 1;
      return;
    }
    const name = tgt.name;
    if (!name) return fail('which account? usage: keyflip browser sync [<name>|--for cli|desktop|<name>] [--yes]');
    const label = profiles.email(ctx.configDir, name) || name;
    const p = _browserplan.plan(ctx, name, { installed: list, browser: ctx.browser, run: ctx.run });
    if (p.noSession) {
      _browserplan.noSessionSteps(label).forEach(function (l) {
        print('  ' + l);
      });
      jsonOut({ browserSync: name, planned: false, synced: [], reason: 'no-saved-session' });
      process.exitCode = 1;
      return;
    }
    _browserplan.planLines(p, label).forEach(function (l) {
      print('Plan: ' + l);
    });
    if (!yes) {
      if (!process.stdin.isTTY) {
        jsonOut({ browserSync: name, planned: true, plan: _browserplan.publicPlan(p), synced: [] });
        return fail('nothing was changed. Re-run with --yes to carry out the plan above.');
      }
      const ok = await confirm('Proceed? [y/N] ');
      if (!ok) {
        print('Cancelled. Nothing was changed.');
        process.exitCode = 1;
        return;
      }
    }
    const r = await _browserplan.execute(ctx, name, p, { browser: ctx.browser, run: runCmd, sleep: ctx.sleep });
    r.synced.forEach(function (n) {
      print('  ' + style.ok('✅') + ' ' + n + ': claude.ai session restored for ' + label + '.');
    });
    r.skipped.forEach(function (s) {
      const why =
        s.reason === 'outgoing-unsaved' ? 'the login it holds could not be kept: ' + s.detail : s.detail || s.reason;
      print('  ' + style.warn('⏭') + ' ' + s.browser + ' NOT synced (' + why + ').');
    });
    printReplacedLogins(r.asides);
    r.verify.forEach(function (v) {
      if (v.state === 'ok') print('  ' + style.ok('✓') + ' ' + v.browser + ': browser session is ' + label + '.');
      else
        print(
          '  ' +
            style.warn('⚠') +
            ' ' +
            v.browser +
            ': could not verify (' +
            v.state +
            (v.org ? ' ' + v.org : '') +
            ') — not reporting success.',
        );
    });
    printExtensionNote(r.withExtension);
    if (r.skipped.length && !r.synced.length) process.exitCode = 1;
    jsonOut({
      browserSync: name,
      planned: true,
      synced: r.synced,
      skipped: r.skipped,
      verified: r.verified,
      verify: r.verify,
      asides: r.asides,
    });
    return;
  }
  return fail(
    'usage: keyflip browser [status [--check]|logout|capture [<name>|--account <name>]|sync [<name>] [--for cli|desktop|<name>] [--yes]] [--browser chrome|brave|edge|arc] [--force]',
  );
}

// #8 desktop↔CLI tug-of-war: is the RUNNING desktop app on a DIFFERENT account than
// the one we just switched the CLI to? If so it can rewrite the shared login and undo
// an in-place (--force) swap. Uses detectActiveOrg (the config allowlist org) — NOT the
// token-decrypting detectAppAccount — so a fast --force never triggers a Keychain
// prompt. Pure; returns { risk, appLabel } (tests assert on it).
function desktopTugRisk(ctx, targetName) {
  if (ctx.platform !== 'darwin' || !ctx.appDataDir) return { risk: false };
  if (!appctl.isDesktopAppRunning(ctx.platform)) return { risk: false }; // app not running -> can't overwrite
  // A running-but-signed-OUT app can't rewrite anything; signOutApp leaves the stale
  // allowlist org, so corroborate with the live session cookie (still no Keychain access).
  try {
    if (!appauth.cookiesLookLoggedIn(appauth.cookiesPath(ctx))) return { risk: false };
  } catch (e) {
    return { risk: false };
  }
  let appOrg = null;
  try {
    appOrg = appauth.detectActiveOrg(ctx);
  } catch (e) {
    return { risk: false };
  } // allowlist org, no Keychain access
  if (!appOrg) return { risk: false }; // can't tell the app's account -> don't cry wolf
  const meta = profiles.read(ctx.configDir, targetName) || {};
  const wantOrg = meta.oauthAccount && meta.oauthAccount.organizationUuid;
  if (!wantOrg) return { risk: false }; // target org unknown -> can't compare
  if (appOrg === wantOrg) return { risk: false }; // app already on the target account -> no conflict
  // Label the app account from a saved profile if one matches, else the org prefix.
  let appLabel = appOrg.slice(0, 8) + '…';
  profiles.list(ctx.configDir).forEach(function (n) {
    const m = profiles.read(ctx.configDir, n);
    if (m && m.oauthAccount && m.oauthAccount.organizationUuid === appOrg) appLabel = m.email || n;
  });
  return { risk: true, appLabel: appLabel };
}

// The field merge's counts (appsessions.js: newest rename wins, archive is sticky), one line.
function fieldMergeLine(c, dry) {
  if (!c || !(c.titlesChanged || c.archivedChanged)) return null;
  return (
    (dry ? 'would change ' : 'changed ') +
    (c.titlesChanged || 0) +
    ' title(s) and ' +
    (c.archivedChanged || 0) +
    ' archive state(s) so every account agrees (newest rename wins, archive is sticky)' +
    (!dry && c.fieldBackups && c.fieldBackups.length ? '; backup: ' + c.fieldBackups.join(', ') : '')
  );
}

function consolidateAndReport(ctx) {
  // Never write into the app's session store while it is still open.
  if (appctl.isDesktopAppUp(ctx.platform)) return { ok: false, merged: 0, reason: 'Claude still running' };
  const c = appsessions.consolidate(ctx);
  if (c.ok && c.merged) print('  ↳ shared ' + c.merged + ' session pointer(s) so every account shows them all.');
  const fl = fieldMergeLine(c, false);
  if (fl) print('  ↳ ' + fl + '.');
  if (c.skippedRunning)
    print(
      '  ↳ skipped ' +
        c.skippedRunning +
        ' running instance clone(s); quit them and run `keyflip consolidate` to include their chats.',
    );
  return c;
}

// `keyflip kiro [status|list|capture|switch|check|usage|import|remove]` — the Kiro
// adapter. Kiro keeps TWO independent logins: the CLI in the macOS Keychain and
// the IDE in ~/.aws/sso/cache. This captures each surface separately, switches
// them together, and reads the IDE's own usage log. No token ever reaches stdout,
// argv or meta.json.
function kiroStamp(iso) {
  if (!iso) return 'unknown';
  return String(iso)
    .replace('T', ' ')
    .replace(/\.\d+Z$/, 'Z');
}
function kiroExpiry(iso) {
  if (!iso) return 'expiry unknown';
  const t = Date.parse(iso);
  if (!isFinite(t)) return 'expiry unknown';
  return t <= Date.now() ? 'EXPIRED (' + kiroStamp(iso) + ')' : 'expires ' + kiroStamp(iso);
}
function kiroNum(n) {
  if (typeof n !== 'number' || !isFinite(n)) return '?';
  return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}
function kiroSurfaceLine(surface) {
  if (!surface) return style.dim('not captured');
  if (surface.keychainSkipped) return style.dim('present in Keychain (pass --read-keychain to inspect)');
  const bits = [kiroExpiry(surface.expiresAt)];
  if (surface.hash) bits.push('client ' + surface.hash.slice(0, 8) + '…');
  bits.push(surface.registration ? 'registration ✓' : style.warn('registration missing'));
  return bits.join(' · ');
}

// `keyflip kiro apikey [add|list|test|remove]` — references to the Kiro API key (headless
// kiro-cli's KIRO_API_KEY) kept in the Keychain. The value is never printed or stored in keyflip files.
function cmdKiroApikey(ctx, args) {
  if (args[0] === 'exec') return _kiroexec.runExec(ctx, args.slice(1), { fail: fail });
  const o = _kiroapikey.parseArgs(args);
  // Said BEFORE macOS shows its own permission dialog (stderr, so --json output stays clean).
  const noticeLine = function (msg) {
    process.stderr.write(msg + '\n');
  };
  const sub = o.positional[0] || 'list';
  const acct = o.positional[1];
  try {
    if (sub === 'list') {
      const keys = _kiroapikey.listKeys(ctx, { length: o.length, notify: noticeLine });
      if (!keys.length)
        print('No Kiro API key references. Run: keyflip kiro apikey add <account> --keychain-service <name>');
      keys.forEach(function (k) {
        print(
          '  ' +
            style.bold(k.account) +
            '  ' +
            k.service +
            '  present: ' +
            (k.present ? 'yes' : 'no') +
            '  length: ' +
            (k.bytes == null ? 'unknown' : k.bytes) +
            (k.owned ? '  (keyflip-owned)' : ''),
        );
      });
      jsonOut({ apikeys: keys });
      return;
    }
    if (!acct) return fail('usage: keyflip kiro apikey ' + sub + ' <account>');
    if (sub === 'add') {
      let r;
      if (o.keyFile !== null) {
        if (o.keyFile !== '-') return fail('--key-file only accepts "-" (the key is read from stdin)');
        r = _kiroapikey.addByValue(ctx, acct, fs.readFileSync(0, 'utf8'), { length: o.length });
      } else {
        r = _kiroapikey.addByService(ctx, acct, o.keychainService, { length: o.length, notify: noticeLine });
      }
      print(
        style.ok('✓') +
          ' added Kiro API key ' +
          style.bold(r.account) +
          ' -> ' +
          r.service +
          ' (length ' +
          (r.bytes == null ? (o.length ? 'unknown' : 'not read') : r.bytes) +
          ')',
      );
      jsonOut({ added: r });
      return;
    }
    if (sub === 'remove' || sub === 'rm') {
      const r = _kiroapikey.removeKey(ctx, acct, { deleteItem: o.deleteItem }, {});
      print(
        style.ok('✓') +
          ' removed Kiro API key reference ' +
          style.bold(r.removed) +
          (r.itemDeleted ? ' and its Keychain item' : ''),
      );
      jsonOut(r);
      return;
    }
    if (sub === 'test') {
      const r = _kiroapikey.testKey(ctx, acct, { timeoutS: o.timeoutS }, {});
      print(
        (r.pass ? style.ok('PASS') : style.err('FAIL') + ' ' + r.category) +
          ' ' +
          acct +
          (r.credits ? '  ' + r.credits : ''),
      );
      if (!r.pass && r.detail) print(style.dim(r.detail));
      jsonOut({ test: r });
      if (!r.pass) process.exitCode = 1;
      return;
    }
    return fail("unknown kiro apikey command: '" + sub + "' (add|list|test|exec|remove)");
  } catch (e) {
    return fail(e.message);
  }
}

// The copies that src/savedlogin.js keeps, for the person: where they are.
function printKeptLogins(what, dirs) {
  dirs.forEach((d) => print(style.warn('·') + ' ' + what + d));
}

function printStayingLogins(stays) {
  if (!stays.length) return;
  print(style.warn('·') + ' still on this machine; look at each, and delete yourself what you do not need:');
  stays.forEach((x) => print('    ' + x.path + ' (' + x.why + ')'));
}

async function cmdKiro(ctx, rest) {
  logmod.log('kiro invoked');
  if (ctx.platform !== 'darwin') {
    return fail('Kiro account management is macOS-only for now (the CLI keeps its login in the macOS Keychain).');
  }
  const hasSub = rest[0] && rest[0].indexOf('-') !== 0;
  const sub = hasSub ? rest[0] : 'status';
  const args = hasSub ? rest.slice(1) : rest.slice();
  const positional = args.filter(function (a) {
    return a && a[0] !== '-';
  });
  const has = function (f) {
    return args.indexOf(f) !== -1;
  };
  if (sub === 'apikey') return cmdKiroApikey(ctx, args);
  const force = has('--force') || has('-y');
  const dryRun = has('--dry-run');
  const noVerify = has('--no-verify');
  const cliOnly = has('--cli-only');
  const ideOnly = has('--ide-only');
  if (cliOnly && ideOnly) return fail('choose one of --cli-only or --ide-only, not both.');

  if (sub === 'status' || sub === 'show') {
    const st = _kiro.status(ctx, { readKeychain: has('--read-keychain'), run: ctx.run });
    print(style.bold('Kiro live session'));
    if (st.live.cli) {
      const who = st.live.cli.keychainSkipped
        ? 'logged in (account not read; add --read-keychain)'
        : 'logged in (email unknown)';
      print('  CLI  ' + style.bold(st.live.email || who) + '  ' + kiroSurfaceLine(st.live.cli));
    } else {
      print('  CLI  ' + style.dim('not logged in (or its Keychain item is unreadable)'));
    }
    print(
      '  IDE  ' +
        (st.live.ide ? kiroSurfaceLine(st.live.ide) : style.dim('not signed in (' + _kiro.ideTokenPath(ctx) + ')')),
    );
    if (st.running.length) {
      print(style.warn('⚠') + ' running: ' + st.running.join(', ') + ' — quit it before switching (or pass --force).');
    }
    if (!st.accounts.length) {
      print('\nNo Kiro accounts saved yet. Run: ' + style.bold('keyflip kiro capture'));
    } else {
      print('\nSaved Kiro accounts (' + st.accounts.length + '):');
      st.accounts.forEach(function (a, i) {
        const active = st.live.email && a.email && a.email.toLowerCase() === st.live.email.toLowerCase();
        print(
          '  ' +
            (active ? style.ok('*') : ' ') +
            ' ' +
            (i + 1) +
            '. ' +
            style.bold(a.name) +
            (a.email ? '  ' + a.email : '') +
            (a.source === 'legacy-keychain' ? '  ' + style.dim('(imported)') : ''),
        );
        print('       CLI ' + kiroSurfaceLine(a.cli));
        print('       IDE ' + kiroSurfaceLine(a.ide));
      });
    }
    jsonOut(Object.assign({ surface: 'kiro' }, st));
    return;
  }

  if (sub === 'list') {
    const accounts = _kiro.listAccounts(ctx);
    if (!accounts.length) print('No Kiro accounts saved. Run: keyflip kiro capture');
    else {
      print('Saved Kiro accounts (' + accounts.length + '):');
      accounts.forEach(function (a, i) {
        print(
          '  ' +
            (i + 1) +
            '. ' +
            style.bold(a.name) +
            '  ' +
            (a.email || style.dim('(email unknown)')) +
            (a.source === 'legacy-keychain' ? '  ' + style.dim('(imported)') : ''),
        );
        print('       CLI ' + kiroSurfaceLine(a.cli));
        print('       IDE ' + kiroSurfaceLine(a.ide));
      });
    }
    jsonOut({ accounts: accounts });
    return;
  }

  if (sub === 'capture' || sub === 'save') {
    const surfaces = cliOnly ? ['cli'] : ideOnly ? ['ide'] : ['cli', 'ide'];
    const required = cliOnly ? ['cli'] : ideOnly ? ['ide'] : [];
    const fromAt = args.indexOf('--from');
    const from = fromAt === -1 ? undefined : args[fromAt + 1];
    if (fromAt !== -1 && !from) return fail('usage: keyflip kiro capture <name> --from <folder>');
    const r = _kiro.captureAccount(ctx, {
      name: positional.filter((a) => a !== from)[0],
      surfaces: surfaces,
      require: required,
      from: from,
    });
    print(
      style.ok('✓') +
        ' captured Kiro account ' +
        style.bold(r.slug) +
        (r.meta.email ? ' (' + r.meta.email + ')' : '') +
        ' — ' +
        [r.captured.cli ? 'CLI' : null, r.captured.ide ? 'IDE' : null]
          .filter(function (x) {
            return x;
          })
          .join(' + '),
    );
    if (r.missing.length) {
      print(
        style.warn('·') +
          ' no live ' +
          r.missing.join('/') +
          ' login found — that surface was left as previously captured.',
      );
    }
    if (r.ideNotSaved) {
      print(style.warn('·') + ' the Kiro IDE login in place was not saved: ' + r.ideNotSaved + '.');
      print('  Say whose it is: ' + style.bold('keyflip kiro capture <name> --ide-only'));
    }
    if (r.ideAssumed) {
      print(style.warn('·') + ' the Kiro IDE login names no account; it was saved as ' + r.slug + '.');
      print('  If Kiro is signed in as somebody else: ' + style.bold('keyflip kiro capture <name> --ide-only'));
    }
    printKeptLogins('the login that was saved there before is kept in ', r.kept);
    print(style.dim('  tokens live in ' + r.dir + ' (0600); meta.json holds no secrets.'));
    jsonOut({
      account: r.meta,
      captured: r.captured,
      missing: r.missing,
      ideNotSaved: r.ideNotSaved,
      ideAssumed: r.ideAssumed,
      kept: r.kept,
    });
    return;
  }

  if (sub === 'switch' || sub === 'use') {
    if (!positional[0]) return fail('usage: keyflip kiro switch <name|number|email> [--dry-run] [--force]');
    const r = _kiro.switchAccount(ctx, positional[0], { dryRun: dryRun, force: force, noVerify: noVerify });
    if (r.dryRun) {
      print(style.bold('Kiro switch plan (dry run — nothing was written)'));
      print(
        '  target: ' +
          style.bold(r.plan.target) +
          (r.plan.email ? '  ' + r.plan.email : '') +
          '  live now: ' +
          (r.plan.live.email || 'unknown'),
      );
      print('  would write CLI ' + kiroSurfaceLine(r.plan.write.cli));
      print('  would write IDE ' + kiroSurfaceLine(r.plan.write.ide));
      if (r.plan.running.length) {
        print(
          style.warn('⚠') +
            ' running: ' +
            r.plan.running.join(', ') +
            ' (the real switch will refuse without --force).',
        );
      }
      jsonOut({ dryRun: true, plan: r.plan });
      return;
    }
    print(style.ok('✓') + ' switched Kiro to ' + style.bold(r.target) + (r.email ? ' (' + r.email + ')' : ''));
    if (r.capturedOutgoing) {
      print('  ' + style.dim('saved the outgoing session as ') + style.bold(r.capturedOutgoing));
    }
    if (r.ideAside) {
      printKeptLogins('nothing saved says whose Kiro IDE login was in place, so no account got it. It is kept in ', [
        r.ideAside,
      ]);
      print('  To save it: ' + style.bold('keyflip kiro capture <name> --from ' + JSON.stringify(r.ideAside)));
    }
    if (r.refreshed) print('  ' + style.dim('the new token rotated while checking it — capture updated.'));
    if (!r.verified) {
      print(
        style.warn('⚠') +
          (noVerify
            ? ' identity check skipped (--no-verify).'
            : ' could not read the live identity after the switch (the token may be expired; run `kiro-cli user login`).'),
      );
    }
    jsonOut(r);
    return;
  }

  // A person at the Mac asks once whether the Kiro login can be read (FAB-3890): the only way, besides a restart,
  // to lift the stop that a read without an answer leaves behind. One read, at most 10 s, the value is thrown away.
  if (sub === 'check') {
    const r = _kiro.checkLogin(ctx, { run: ctx.run });
    if (r.readable) print(style.ok('✓') + ' the Kiro login can be read.');
    else print(style.warn('⚠') + ' the Kiro login was not read: ' + r.reason + '.');
    if (r.holdFile) print(style.warn('⚠') + ' background Kiro reads stay off: ' + r.holdFile + '.');
    jsonOut(r);
    if (!r.readable) process.exitCode = 1;
    return;
  }

  if (sub === 'usage') {
    const r = _kiro.usage(ctx, positional[0], {});
    if (!r.usage) {
      print('No Kiro IDE usage record found (is the Kiro IDE installed and has it fetched usage?).');
      jsonOut({ usage: null });
      return;
    }
    const u = r.usage;
    print(style.bold('Kiro IDE usage') + ' ' + style.dim('(latest log entry: ' + kiroStamp(u.seenAt) + ')'));
    print(
      '  ' +
        kiroNum(u.current) +
        ' / ' +
        kiroNum(u.limit) +
        ' ' +
        (u.unit || '') +
        (u.overage ? '  ' + style.warn('over by ' + kiroNum(u.overage)) : ''),
    );
    if (u.resetAt) print('  resets ' + kiroStamp(u.resetAt));
    if (u.subscriptionType) print('  plan ' + u.subscriptionType);
    if (u.userId) print('  IDE user ' + u.userId);
    if (r.account) {
      print(
        '  account ' +
          style.bold(r.account.name) +
          ': ' +
          (r.attributed
            ? style.ok('matched to this IDE user')
            : style.dim('not attributed (no userId recorded in its capture)')),
      );
    }
    jsonOut({ usage: r.usage, account: r.account, attributed: r.attributed });
    return;
  }

  if (sub === 'import') {
    if (!positional.length) return fail('usage: keyflip kiro import <slug> [slug...] [--force]');
    const r = _kiro.importLegacy(ctx, positional, { force: force });
    r.imported.forEach(function (a) {
      print(style.ok('✓') + ' imported ' + style.bold(a.name) + ' (legacy Keychain capture)');
      printKeptLogins('the login that was saved there before is kept in ', a.kept);
    });
    r.skipped.forEach(function (s) {
      print(style.dim('·') + ' skipped ' + s.name + ': ' + s.reason);
    });
    jsonOut(r);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    if (!positional[0]) return fail('usage: keyflip kiro remove <name|number> --force');
    const r = _kiro.removeAccount(ctx, positional[0], { force: force });
    print(style.ok('✓') + ' removed Kiro account ' + style.bold(r.removed));
    printStayingLogins(r.stays);
    jsonOut(r);
    return;
  }

  return fail(
    "unknown kiro command: '" +
      sub +
      "' (status|list|capture|switch|check|usage|import|remove|apikey). Try `keyflip kiro status`.",
  );
}

// `keyflip commandcode [status|list|capture|switch|backups|restore|remove]` — manage Command Code
// (`cmd`, npm `command-code`) accounts. ONE file owns every local surface: ~/.commandcode/auth.json
// is read by the CLI AND the shipped VS Code extension, so a switch flips both. The web dashboard
// is a separate browser login keyflip does not carry. `cmd login` is always the human step.
function ccIdentity(id) {
  if (!id) return style.dim('signed out');
  const bits = [style.bold(id.userName || id.userId || 'unknown')];
  if (id.keyName) bits.push(style.dim(id.keyName));
  if (id.authenticatedAt) bits.push(style.dim('signed in ' + id.authenticatedAt));
  return bits.join('  ');
}

function cmdCommandCode(ctx, rest) {
  logmod.log('commandcode invoked');
  const hasSub = rest[0] && rest[0].indexOf('-') !== 0;
  const sub = hasSub ? rest[0] : 'status';
  const args = hasSub ? rest.slice(1) : rest.slice();
  const positional = args.filter(function (a) {
    return a && a[0] !== '-';
  });
  const has = function (f) {
    return args.indexOf(f) !== -1;
  };
  const force = has('--force') || has('-y');
  const dryRun = has('--dry-run');
  const noVerify = has('--no-verify');

  if (sub === 'status' || sub === 'show') {
    const st = _commandcode.status(ctx, {});
    print(style.bold('Command Code live session') + ' ' + style.dim('(' + _commandcode.authPath(ctx) + ')'));
    print('  login  ' + ccIdentity(st.present ? st.identity : null));
    if (st.error) print('  ' + style.warn('⚠') + ' ' + st.error);
    if (st.identity && st.providers.length)
      print('  BYOK   ' + st.providers.join(', ') + ' ' + style.dim('(stored beside the login)'));
    if (st.provider || st.model)
      print('  model  ' + (st.model || 'unknown') + (st.provider ? '  ' + style.dim('via ' + st.provider) : ''));
    if (st.bin.onPath) print('  cmd    ' + st.bin.path);
    else if (st.bin.path) {
      print(
        '  cmd    ' +
          style.warn('not on PATH') +
          ' — installed under a version-managed Node: ' +
          st.bin.path +
          '\n         ' +
          style.dim(
            'switch Node (`fnm use <version>` / `nvm use <version>`) or link it, or `cmd` stays command-not-found.',
          ),
      );
    } else print('  cmd    ' + style.dim('not found on PATH or under fnm/nvm'));
    if (st.envOverride) {
      print(
        '  ' +
          style.warn('⚠') +
          ' ' +
          _commandcode.ENV_KEY +
          ' is exported — `cmd` uses THAT key, so a switch would look like it did nothing.',
      );
    }
    if (!st.accounts.length) {
      print('\nNo Command Code accounts saved yet. Run: ' + style.bold('keyflip commandcode capture'));
    } else {
      print('\nSaved Command Code accounts (' + st.accounts.length + '):');
      st.accounts.forEach(function (a, i) {
        const active =
          st.identity &&
          ((a.userId && st.identity.userId && a.userId === st.identity.userId) ||
            (a.userName && st.identity.userName && a.userName === st.identity.userName));
        print(
          '  ' +
            (active ? style.ok('*') : ' ') +
            ' ' +
            (i + 1) +
            '. ' +
            style.bold(a.name) +
            (a.userName ? '  ' + a.userName : '') +
            (a.providers && a.providers.length ? '  ' + style.dim('[' + a.providers.join(', ') + ']') : ''),
        );
      });
    }
    print('');
    print(style.dim('CLI + the VS Code extension share auth.json; the web dashboard is a separate login (by hand).'));
    jsonOut(st);
    return;
  }

  if (sub === 'list') {
    const accounts = _commandcode.listAccounts(ctx);
    if (!accounts.length) print('No Command Code accounts saved. Run: keyflip commandcode capture');
    else {
      print('Saved Command Code accounts (' + accounts.length + '):');
      accounts.forEach(function (a, i) {
        print(
          '  ' +
            (i + 1) +
            '. ' +
            style.bold(a.name) +
            '  ' +
            (a.userName || style.dim('(username unknown)')) +
            (a.providers && a.providers.length ? '  ' + style.dim('[' + a.providers.join(', ') + ']') : ''),
        );
        print('       ' + style.dim('captured ' + (a.capturedAt || '?') + ' · ' + (a.bytes || 0) + ' B'));
      });
    }
    jsonOut({ accounts: accounts });
    return;
  }

  if (sub === 'capture' || sub === 'save') {
    const r = _commandcode.capture(ctx, { name: positional[0] });
    print(
      style.ok('✓') +
        ' captured Command Code account ' +
        style.bold(r.slug) +
        (r.meta.userName ? ' (' + r.meta.userName + ')' : ''),
    );
    print(style.dim('  auth.json lives in ' + r.dir + ' (0600); meta.json holds no secret.'));
    jsonOut({ account: r.meta });
    return;
  }

  if (sub === 'switch' || sub === 'use') {
    if (!positional[0]) return fail('usage: keyflip commandcode switch <name|number|user> [--dry-run] [--no-verify]');
    const r = _commandcode.switchTo(ctx, positional[0], { dryRun: dryRun, noVerify: noVerify });
    if (r.dryRun) {
      print(style.bold('Command Code switch plan (dry run — nothing was written)'));
      print(
        '  target: ' +
          style.bold(r.plan.userName || r.plan.userId || '?') +
          '  live now: ' +
          (r.plan.live ? r.plan.live.userName : 'signed out'),
      );
      print('  would write ' + r.plan.file + ' (' + r.plan.write.bytes + ' B)');
      jsonOut({ dryRun: true, plan: r.plan });
      return;
    }
    print(
      style.ok('✓') +
        ' switched Command Code to ' +
        style.bold(r.slug) +
        (r.identity && r.identity.userName ? ' (' + r.identity.userName + ')' : ''),
    );
    if (r.capturedOutgoing) print('  ' + style.dim('saved the outgoing login as ') + style.bold(r.capturedOutgoing));
    if (r.backup) print('  ' + style.dim('previous auth.json backed up (' + path.basename(r.backup) + ')'));
    if (!r.verified) print(style.warn('⚠') + ' identity check skipped (--no-verify).');
    print('  ' + style.dim('already-running `cmd` sessions keep their old login until restarted.'));
    jsonOut(r);
    return;
  }

  if (sub === 'backups') {
    const list = _commandcode.listBackups(ctx);
    if (!list.length) print('No Command Code auth.json backups yet (one is written before every switch/restore).');
    else {
      print('Command Code auth.json backups (' + list.length + ', newest first):');
      list.forEach(function (b, i) {
        print(
          '  ' +
            (i + 1) +
            '. ' +
            style.bold(b.file) +
            '  ' +
            (b.userName || style.dim('unknown')) +
            '  ' +
            style.dim(b.bytes + ' B'),
        );
      });
    }
    jsonOut({ backups: list });
    return;
  }

  if (sub === 'restore') {
    if (!positional[0]) return fail('usage: keyflip commandcode restore <file|number> [--dry-run]');
    const r = _commandcode.restoreBackup(ctx, positional[0], { dryRun: dryRun, noVerify: noVerify });
    if (r.dryRun) {
      print(style.bold('Command Code restore plan (dry run — nothing was written)'));
      print('  would write ' + r.plan.file + ' (' + r.plan.write.bytes + ' B)');
      jsonOut({ dryRun: true, plan: r.plan });
      return;
    }
    print(style.ok('✓') + ' restored ' + style.bold(r.restored));
    if (r.backup) print('  ' + style.dim('the login it replaced was backed up too.'));
    jsonOut(r);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    if (!positional[0]) return fail('usage: keyflip commandcode remove <name|number> --force');
    const r = _commandcode.removeAccount(ctx, positional[0], { force: force });
    print(style.ok('✓') + ' removed Command Code account ' + style.bold(r.removed));
    jsonOut(r);
    return;
  }

  return fail(
    "unknown commandcode command: '" +
      sub +
      "' (status|list|capture|switch|backups|restore|remove). Try `keyflip commandcode status`.",
  );
}

// `keyflip <grok|qwen|kimi|hermes|droid|amp|kilocode> [status|list|capture|switch|backups|restore|remove]` —
// unified account capture & switch adapter for supported JSON-backed CLI surfaces.
function cmdCliSurface(ctx, surfaceId, rest) {
  logmod.log(surfaceId + ' invoked');
  const spec = _clisurfaces.getSpec(surfaceId);
  const hasSub = rest[0] && rest[0].indexOf('-') !== 0;
  const sub = hasSub ? rest[0] : 'status';
  const args = hasSub ? rest.slice(1) : rest.slice();
  const positional = args.filter(function (a) {
    return a && a[0] !== '-';
  });
  const has = function (f) {
    return args.indexOf(f) !== -1;
  };
  const force = has('--force') || has('-y');
  const dryRun = has('--dry-run');
  const noVerify = has('--no-verify');

  if (sub === 'status' || sub === 'show') {
    const st = _clisurfaces.status(ctx, surfaceId);
    print(style.bold(spec.label + ' live session'));
    if (st.signedIn) {
      const id = st.identity || {};
      print(
        '  ' +
          style.ok('logged in') +
          (id.userName ? '  ' + style.bold(id.userName) : '') +
          (id.userId ? '  ' + style.dim('[' + id.userId + ']') : ''),
      );
      print('  file   ' + style.dim(st.file));
    } else if (st.error) {
      print('  ' + style.warn('✗') + ' ' + st.file + ' is unreadable (' + st.error + ')');
    } else {
      print('  ' + style.dim('signed out') + '  (no ' + st.file + ')');
    }
    if (st.cli && st.cli.path) {
      print(
        '  bin    ' +
          st.cli.path +
          (st.cli.source && st.cli.source !== 'PATH' ? '  ' + style.warn('(' + st.cli.source + ')') : ''),
      );
    } else {
      print('  bin    ' + style.dim(spec.binary + ' not found on PATH'));
    }
    if (st.envOverride) {
      print(
        '  ' +
          style.warn('⚠') +
          ' ' +
          st.envKey +
          ' is exported in env — ' +
          spec.binary +
          ' may prefer that env var over ' +
          st.file,
      );
    }
    if (!st.accounts.length) {
      print('\nNo ' + spec.label + ' accounts saved yet. Run: ' + style.bold('keyflip ' + surfaceId + ' capture'));
    } else {
      print('\nSaved ' + spec.label + ' accounts (' + st.accounts.length + '):');
      st.accounts.forEach(function (a, i) {
        const active =
          st.identity &&
          ((a.userId && st.identity.userId && a.userId === st.identity.userId) ||
            (a.userName && st.identity.userName && a.userName === st.identity.userName));
        print(
          '  ' +
            (active ? style.ok('*') : ' ') +
            ' ' +
            (i + 1) +
            '. ' +
            style.bold(a.name) +
            (a.userName ? '  ' + a.userName : ''),
        );
      });
    }
    jsonOut(st);
    return;
  }

  if (sub === 'list') {
    const accounts = _clisurfaces.listAccounts(ctx, surfaceId);
    if (!accounts.length) print('No ' + spec.label + ' accounts saved. Run: keyflip ' + surfaceId + ' capture');
    else {
      print('Saved ' + spec.label + ' accounts (' + accounts.length + '):');
      accounts.forEach(function (a, i) {
        print('  ' + (i + 1) + '. ' + style.bold(a.name) + '  ' + (a.userName || style.dim('(identity unknown)')));
        print('       ' + style.dim('captured ' + (a.capturedAt || '?') + ' · ' + (a.bytes || 0) + ' B'));
      });
    }
    jsonOut({ surface: surfaceId, accounts: accounts });
    return;
  }

  if (sub === 'capture' || sub === 'save') {
    const r = _clisurfaces.capture(ctx, surfaceId, { name: positional[0] });
    print(
      style.ok('✓') +
        ' captured ' +
        spec.label +
        ' account ' +
        style.bold(r.slug) +
        (r.meta.userName ? ' (' + r.meta.userName + ')' : ''),
    );
    print(style.dim('  ' + spec.bundleFile + ' lives in ' + r.dir + ' (0600); meta.json holds no secret.'));
    jsonOut({ surface: surfaceId, account: r.meta });
    return;
  }

  if (sub === 'switch' || sub === 'use') {
    if (!positional[0])
      return fail('usage: keyflip ' + surfaceId + ' switch <name|number|user> [--dry-run] [--no-verify]');
    const r = _clisurfaces.switchTo(ctx, surfaceId, positional[0], { dryRun: dryRun, noVerify: noVerify });
    if (r.dryRun) {
      print(style.bold(spec.label + ' switch plan (dry run — nothing was written)'));
      print(
        '  target: ' +
          style.bold(r.plan.userName || r.plan.userId || '?') +
          '  live now: ' +
          (r.plan.live ? r.plan.live.userName : 'signed out'),
      );
      print('  would write ' + r.plan.file + ' (' + r.plan.write.bytes + ' B)');
      jsonOut({ surface: surfaceId, dryRun: true, plan: r.plan });
      return;
    }
    print(
      style.ok('✓') +
        ' switched ' +
        spec.label +
        ' to ' +
        style.bold(r.slug) +
        (r.identity && r.identity.userName ? ' (' + r.identity.userName + ')' : ''),
    );
    if (r.capturedOutgoing) print('  ' + style.dim('saved the outgoing login as ') + style.bold(r.capturedOutgoing));
    if (r.backup)
      print('  ' + style.dim('previous ' + spec.bundleFile + ' backed up (' + path.basename(r.backup) + ')'));
    if (!r.verified) print(style.warn('⚠') + ' identity check skipped (--no-verify).');
    jsonOut(r);
    return;
  }

  if (sub === 'backups') {
    const list = _clisurfaces.listBackups(ctx, surfaceId);
    if (!list.length) print('No ' + spec.label + ' backups yet (one is written before every switch/restore).');
    else {
      print(spec.label + ' backups (' + list.length + ', newest first):');
      list.forEach(function (b, i) {
        print(
          '  ' +
            (i + 1) +
            '. ' +
            style.bold(b.file) +
            '  ' +
            (b.userName || style.dim('unknown')) +
            '  ' +
            style.dim(b.bytes + ' B'),
        );
      });
    }
    jsonOut({ surface: surfaceId, backups: list });
    return;
  }

  if (sub === 'restore') {
    if (!positional[0]) return fail('usage: keyflip ' + surfaceId + ' restore <file|number> [--dry-run]');
    const r = _clisurfaces.restoreBackup(ctx, surfaceId, positional[0], { dryRun: dryRun, noVerify: noVerify });
    if (r.dryRun) {
      print(style.bold(spec.label + ' restore plan (dry run — nothing was written)'));
      print('  would write ' + r.plan.file + ' (' + r.plan.write.bytes + ' B)');
      jsonOut({ surface: surfaceId, dryRun: true, plan: r.plan });
      return;
    }
    print(style.ok('✓') + ' restored ' + style.bold(r.restored));
    jsonOut(r);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    if (!positional[0]) return fail('usage: keyflip ' + surfaceId + ' remove <name|number> --force');
    const r = _clisurfaces.removeAccount(ctx, surfaceId, positional[0], { force: force });
    print(style.ok('✓') + ' removed ' + spec.label + ' account ' + style.bold(r.removed));
    jsonOut(r);
    return;
  }

  return fail(
    'unknown ' +
      surfaceId +
      " command: '" +
      sub +
      "' (status|list|capture|switch|backups|restore|remove). Try `keyflip " +
      surfaceId +
      ' status`.',
  );
}

// `keyflip qoder [status|list|capture|switch|remove]` — the Qoder provider slot (qoder.js). No Qoder account is
// saved yet: signing in and running `keyflip qoder capture <name>` is the whole step.
async function cmdQoder(ctx, rest) {
  const sub = rest[0] && rest[0].indexOf('-') !== 0 ? rest[0] : 'status';
  const positional = (rest[0] && rest[0].indexOf('-') !== 0 ? rest.slice(1) : rest).filter((a) => a && a[0] !== '-');
  const force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1;
  if (sub === 'status' || sub === 'show') {
    const st = _qoder.status(ctx);
    print(style.bold('Qoder live session'));
    print(
      st.signedIn
        ? '  CLI  ' +
            style.ok('signed in') +
            ' as ' +
            st.email +
            (st.plan ? ' (' + st.plan + ')' : '') +
            (st.saved ? ' (saved as ' + st.slug + ')' : style.warn(' (not saved: keyflip qoder capture <name>)'))
        : '  CLI  ' + style.dim('not signed in (run qodercli, then /login)'),
    );
    jsonOut(Object.assign({ surface: 'qoder' }, st, { captures: _qoder.listCaptures(ctx) }));
    return;
  }
  if (sub === 'list') {
    const caps = _qoder.listCaptures(ctx);
    if (!caps.length) print('No Qoder accounts saved. Run: keyflip qoder capture <name>');
    else
      caps.forEach((a, i) =>
        print(
          '  ' +
            (i + 1) +
            '. ' +
            style.bold(a.slug) +
            '  ' +
            a.email +
            (a.switchable ? '' : style.dim('  (identity only: set qoder.authPaths to switch)')),
        ),
      );
    jsonOut({ accounts: caps });
    return;
  }
  if (sub === 'capture' || sub === 'save') {
    if (!positional[0]) return fail('usage: keyflip qoder capture <name>');
    const r = _qoder.capture(ctx, positional[0]);
    print(
      style.ok('✓') +
        ' captured Qoder account ' +
        style.bold(r.slug) +
        ' (' +
        r.email +
        ')' +
        (r.switchable ? '' : style.dim(' — identity only; set qoder.authPaths to make it switchable')),
    );
    jsonOut({ account: r });
    return;
  }
  if (sub === 'switch' || sub === 'use') {
    const slug = _qoder.resolveCapture(ctx, positional[0]);
    if (!slug) return fail('usage: keyflip qoder switch <name|number> (see `keyflip qoder list`)');
    const r = _qoder.switchTo(ctx, slug);
    print(style.ok('✓') + ' switched Qoder to ' + style.bold(slug) + ' (read back: ' + r.email + ')');
    jsonOut(r);
    return;
  }
  if (sub === 'remove' || sub === 'rm') {
    const slug = _qoder.resolveCapture(ctx, positional[0]);
    if (!slug) return fail('no such Qoder account: ' + JSON.stringify(positional[0] || ''));
    if (!force) return fail('this deletes the saved login for good; re-run with --force.');
    jsonOut(_qoder.removeCapture(ctx, slug));
    return;
  }
  return fail('usage: keyflip qoder [status|list|capture <name>|switch <name>|remove <name> --force]');
}

// `keyflip antigravity [status|list|capture|switch|remove]` — manage Antigravity (formerly Gemini CLI) accounts.
// Antigravity stores its OAuth token in the macOS Keychain under service "gemini", account "antigravity".
async function cmdAntigravity(ctx, rest) {
  logmod.log('antigravity invoked');
  if (ctx.platform !== 'darwin') {
    return fail(
      'Antigravity account management is macOS-only for now (the CLI keeps its login in the macOS Keychain).',
    );
  }
  const hasSub = rest[0] && rest[0].indexOf('-') !== 0;
  const sub = hasSub ? rest[0] : 'status';
  const args = hasSub ? rest.slice(1) : rest.slice();
  const positional = args.filter(function (a) {
    return a && a[0] !== '-';
  });
  const has = function (f) {
    return args.indexOf(f) !== -1;
  };
  const force = has('--force') || has('-y');
  const dryRun = has('--dry-run');

  if (sub === 'status' || sub === 'show') {
    const st = await _antigravity.status(ctx, { readKeychain: has('--read-keychain'), run: ctx.run });
    print(style.bold('Antigravity live session'));
    if (st.signedIn) {
      print(
        '  CLI  ' +
          style.ok('logged in') +
          (st.email ? ' as ' + st.email : '') +
          (st.saved
            ? ' (saved as ' + st.slug + ')'
            : st.email
              ? style.warn(' (not saved: keyflip antigravity capture <name>)')
              : '') +
          '  (keychain: gemini/antigravity)',
      );
    } else {
      print('  CLI  ' + style.dim('not logged in'));
      if (st.error) print('  ' + style.warn('⚠') + ' ' + st.error);
    }
    const captures = _antigravity.listCaptures(ctx);
    if (!captures.length) {
      print('\nNo Antigravity accounts saved yet. Run: ' + style.bold('keyflip antigravity capture'));
    } else {
      print('\nSaved Antigravity accounts (' + captures.length + '):');
      captures.forEach(function (a, i) {
        print('  ' + (i + 1) + '. ' + style.bold(a.slug) + (a.email ? '  ' + a.email : ''));
      });
    }
    jsonOut(Object.assign({ surface: 'antigravity' }, st, { captures: captures }));
    return;
  }

  if (sub === 'list') {
    const captures = _antigravity.listCaptures(ctx);
    if (!captures.length) print('No Antigravity accounts saved. Run: keyflip antigravity capture');
    else {
      print('Saved Antigravity accounts (' + captures.length + '):');
      captures.forEach(function (a, i) {
        print('  ' + (i + 1) + '. ' + style.bold(a.slug) + '  ' + (a.email || style.dim('(email unknown)')));
      });
    }
    jsonOut({ accounts: captures });
    return;
  }

  if (sub === 'capture' || sub === 'save') {
    const slug = positional[0];
    if (!slug) return fail('usage: keyflip antigravity capture <name>');
    const r = await _antigravity.capture(ctx, slug);
    print(
      style.ok('✓') +
        ' captured Antigravity account ' +
        style.bold(r.slug) +
        (r.email ? ' (' + r.email + ')' : '') +
        ' — CLI',
    );
    print(
      style.dim(
        '  token lives in ' +
          path.join(ctx.configDir, 'surfaces', 'antigravity', slug) +
          ' (0600); meta.json holds no secrets.',
      ),
    );
    if (r.kept) printKeptLogins('the login that was saved there before is kept in ', [r.kept]);
    jsonOut({ account: r });
    return;
  }

  if (sub === 'switch' || sub === 'use') {
    if (!positional[0]) return fail('usage: keyflip antigravity switch <name|number> [--dry-run] [--force]');
    if (dryRun) {
      const captures = _antigravity.listCaptures(ctx);
      const target = captures.find(function (a) {
        return a.slug === positional[0] || String(captures.indexOf(a) + 1) === positional[0];
      });
      if (!target) return fail('no saved account matching "' + positional[0] + '"');
      print(style.bold('Antigravity switch plan (dry run — nothing was written)'));
      print('  target: ' + style.bold(target.slug) + (target.email ? '  ' + target.email : ''));
      print('  would write CLI token to keychain (gemini/antigravity)');
      jsonOut({ dryRun: true, target: target });
      return;
    }
    const slug = _antigravity.resolveCapture(ctx, positional[0]);
    if (!slug) return fail("no such Antigravity account: '" + positional[0] + "' (see `keyflip antigravity list`)");
    const r = await _antigravity.switchTo(ctx, slug, { force: force });
    print(
      style.ok('✓') +
        (r.already
          ? ' Antigravity is on ' + style.bold(slug) + ' already; its login stays as it is'
          : ' switched Antigravity to ' + style.bold(slug)),
    );
    if (r.aside) printKeptLogins('the login that was in place is in no saved copy; it is kept in ', [r.aside]);
    jsonOut(r);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    if (!positional[0]) return fail('usage: keyflip antigravity remove <name|number> --force');
    const slug = _antigravity.resolveCapture(ctx, positional[0]);
    if (!slug) return fail("no such Antigravity account: '" + positional[0] + "' (see `keyflip antigravity list`)");
    if (!force) {
      print(
        'Would remove Antigravity account ' +
          style.bold(slug) +
          ' (' +
          path.join('surfaces', 'antigravity', slug) +
          ')',
      );
      return fail('this deletes the saved credential for good; re-run with --force.');
    }
    const r = _antigravity.removeCapture(ctx, slug);
    print(style.ok('✓') + ' removed Antigravity account ' + style.bold(r.removed));
    printStayingLogins(r.stays);
    jsonOut(r);
    return;
  }

  return fail(
    "unknown antigravity command: '" + sub + "' (status|list|capture|switch|remove). Try `keyflip antigravity status`.",
  );
}

// `keyflip chatgpt [status|list|capture|switch|refresh|backups|remove]` — ChatGPT.app and
// the Codex CLI share ONE credential file (~/.codex/auth.json), so one command
// manages both. Alias: `keyflip codex`.
function codexLeft(iso) {
  if (!iso) return 'unknown';
  const ms = new Date(iso).getTime() - Date.now();
  if (!isFinite(ms)) return 'unknown';
  if (ms <= 0) return 'expired';
  const m = Math.round(ms / 60000);
  if (m < 60) return m + 'm';
  const h = Math.round(m / 60);
  if (h < 48) return h + 'h';
  return Math.round(h / 24) + 'd';
}

async function cmdChatGPT(ctx, rest) {
  logmod.log('chatgpt invoked');
  const hasSub = rest[0] && rest[0].indexOf('-') !== 0;
  const sub = hasSub ? rest[0] : 'status';
  const args = hasSub ? rest.slice(1) : rest.slice();
  const positional = args.filter(function (a) {
    return a && a[0] !== '-';
  });
  const has = function (f) {
    return args.indexOf(f) !== -1;
  };
  const force = has('--force') || has('-y');
  const dryRun = has('--dry-run');
  const noVerify = has('--no-verify');

  if (sub === 'status' || sub === 'show') {
    const st = _codex.status(ctx);
    print(style.bold('ChatGPT / Codex live session') + '  ' + style.dim('(shared ' + st.path + ')'));
    if (st.live) {
      print(
        '  live  ' +
          style.bold(st.live.email || 'signed in (e-mail unknown)') +
          (st.live.plan ? '  ' + st.live.plan : '') +
          '  ' +
          style.dim('expires in ' + codexLeft(st.live.expiresAt)) +
          (st.live.hasRefreshToken ? '' : '  ' + style.warn('(no refresh token)')),
      );
      if (st.live.needsRefresh)
        print(
          '  ' +
            style.warn('⚠') +
            ' access token ' +
            (st.live.refreshReason === 'expired' ? 'has expired' : 'expires within 24h') +
            ' — run `keyflip chatgpt refresh`' +
            (st.live.hasRefreshToken ? '.' : ' (or sign in again).'),
        );
    } else if (st.liveMissing && st.suggest) {
      print('  live  ' + style.warn('missing') + ' — live login file is gone (' + st.path + ')');
      print(
        '  ' +
          style.warn('⚠') +
          ' newest saved copy is ' +
          style.bold(st.suggest) +
          ' — restore with: ' +
          style.bold('keyflip chatgpt switch ' + st.suggest),
      );
    } else {
      print('  live  ' + style.dim('not signed in') + (st.error ? '  ' + style.warn(st.error) : ''));
    }
    if (st.running.length)
      print('  app   ' + style.warn(st.running.join(', ') + ' running') + ' — quit before switching.');
    if (!st.accounts.length) {
      print('\nNo ChatGPT/Codex accounts saved yet. Run: ' + style.bold('keyflip chatgpt capture'));
    } else {
      print('\nSaved accounts (' + st.accounts.length + '):');
      st.accounts.forEach(function (a, i) {
        const active = st.live && a.email && st.live.email && a.email === st.live.email;
        const ageText = a.ageDays != null ? '  ' + style.dim('age ' + a.ageDays + 'd') : '';
        print(
          '  ' +
            (active ? style.ok('*') : ' ') +
            ' ' +
            (i + 1) +
            '. ' +
            style.bold(a.slug) +
            (a.email ? '  ' + a.email : '') +
            (a.plan ? '  ' + style.dim(a.plan) : '') +
            ageText +
            '  ' +
            style.dim('expires in ' + codexLeft(a.expiresAt)) +
            (a.needsRefresh ? '  ' + style.warn('refresh due') : ''),
        );
        if (a.maybeStale) {
          print(
            '      ' +
              style.warn('⚠') +
              " the saved copy's refresh token may be old" +
              (a.staleReason ? ' (' + a.staleReason + ')' : '') +
              ', capture again while this account is live (`keyflip chatgpt capture`).',
          );
        }
      });
    }
    jsonOut(Object.assign({ surface: 'codex' }, st));
    return;
  }

  if (sub === 'list') {
    const accounts = _codex.listCaptures(ctx);
    if (!accounts.length) print('No ChatGPT/Codex accounts saved. Run: keyflip chatgpt capture');
    else {
      print('Saved ChatGPT/Codex accounts (' + accounts.length + '):');
      accounts.forEach(function (a, i) {
        const ageText = a.ageDays != null ? '  ' + style.dim('age ' + a.ageDays + 'd') : '';
        print(
          '  ' +
            (i + 1) +
            '. ' +
            style.bold(a.slug) +
            '  ' +
            (a.email || style.dim('(email unknown)')) +
            (a.plan ? '  ' + a.plan : '') +
            ageText +
            '  ' +
            style.dim('expires in ' + codexLeft(a.expiresAt)),
        );
        if (a.maybeStale) {
          print(
            '      ' +
              style.warn('⚠') +
              " the saved copy's refresh token may be old" +
              (a.staleReason ? ' (' + a.staleReason + ')' : '') +
              ', capture again while this account is live (`keyflip chatgpt capture`).',
          );
        }
      });
    }
    jsonOut({ accounts: accounts });
    return;
  }

  if (sub === 'capture' || sub === 'save') {
    const r = _codex.capture(ctx, { name: positional[0] });
    print(
      style.ok('✓') + ' captured ChatGPT/Codex account ' + style.bold(r.slug) + (r.email ? ' (' + r.email + ')' : ''),
    );
    print(
      style.dim(
        '  auth.json lives in ' +
          _codex.accountDir(ctx, r.slug) +
          ' (0600); meta.json holds no secrets. ChatGPT.app and Codex CLI share this one login.',
      ),
    );
    jsonOut({ account: r });
    return;
  }

  if (sub === 'switch' || sub === 'use') {
    if (!positional[0])
      return fail('usage: keyflip chatgpt switch <name|number|email> [--dry-run] [--force] [--no-verify]');
    const swOpts = { dryRun: dryRun, force: force, noVerify: noVerify };
    if (ctx && ctx.fetch) swOpts.fetch = ctx.fetch;
    if (ctx && Array.isArray(ctx.running)) swOpts.running = ctx.running;
    const r = await _codex.switchTo(ctx, positional[0], swOpts);
    if (r.dryRun) {
      print(style.bold('ChatGPT/Codex switch plan (dry run — nothing was written)'));
      print(
        '  target: ' +
          style.bold(r.plan.target) +
          (r.plan.email ? '  ' + r.plan.email : '') +
          '  live now: ' +
          (r.plan.live.email || 'nobody'),
      );
      print(
        '  would write ' +
          r.plan.path +
          '  (' +
          r.plan.write.bytes +
          ' bytes, expires in ' +
          codexLeft(r.plan.write.expiresAt) +
          ')',
      );
      if (r.plan.running.length)
        print(
          style.warn('⚠') +
            ' running: ' +
            r.plan.running.join(', ') +
            ' (the real switch will refuse without --force).',
        );
      jsonOut({ dryRun: true, plan: r.plan });
      return;
    }
    print(style.ok('✓') + ' switched ChatGPT/Codex to ' + style.bold(r.slug) + (r.email ? ' (' + r.email + ')' : ''));
    if (r.capturedOutgoing) print('  ' + style.dim('saved the outgoing login as ') + style.bold(r.capturedOutgoing));
    if (r.backup) print('  ' + style.dim('previous auth.json backed up to ' + r.backup));
    if (r.verified === 'refresh')
      print('  ' + style.dim('verified via token refresh; restart ChatGPT/Codex to pick it up.'));
    else if (r.verified === 'file-only')
      print(
        '  ' +
          style.dim(
            'API-key login written and read back (file-only, no refresh token); restart ChatGPT/Codex to pick it up.',
          ),
      );
    else if (!r.verified) print('  ' + style.warn('⚠') + ' verification skipped (--no-verify).');
    else print('  ' + style.dim('read back and verified; restart ChatGPT/Codex to pick it up.'));
    if (r.expiresAt && new Date(r.expiresAt).getTime() <= Date.now())
      print(
        '  ' +
          style.warn('·') +
          ' the stored access token has expired — Codex will refresh it with its refresh token on first use.',
      );
    jsonOut(r);
    return;
  }

  if (sub === 'refresh') {
    const r = await _codex.refreshLive(ctx, { force: force });
    if (r.skipped === 'no-live-auth') return fail('no live ChatGPT/Codex login at ' + r.path + ' — sign in first.');
    if (r.skipped === 'unreadable') return fail('live auth.json is unreadable: ' + (r.error || 'unknown error'));
    if (r.skipped === 'not-due') {
      print(
        style.dim(
          'not due: the access token still has ' +
            codexLeft(r.expiresAt) +
            ' left (threshold 24h). Use --force to rotate now.',
        ),
      );
      jsonOut({ refresh: r });
      return;
    }
    if (r.skipped === 'running') {
      return fail(
        'quit ' +
          r.running.join(' and ') +
          ' first — a running app owns auth.json and would overwrite the rotated token.',
      );
    }
    print(
      style.ok('✓') +
        ' refreshed the live ChatGPT/Codex token' +
        (r.expiresAt ? '  (' + style.dim('expires in ' + codexLeft(r.expiresAt)) + ')' : ''),
    );
    if (r.updatedCaptures && r.updatedCaptures.length)
      print('  ' + style.dim('updated saved capture(s): ' + r.updatedCaptures.join(', ')));
    jsonOut({ refresh: r });
    return;
  }

  if (sub === 'backups' || sub === 'backup') {
    const ref = positional[0];
    if (!ref) {
      const rows = _codex.listBackups(ctx);
      if (JSON_MODE) {
        jsonOut({ backups: rows });
        return;
      }
      if (!rows.length) {
        print(style.dim('No auth.json backups yet — one is written before every switch or token refresh.'));
        return;
      }
      print(style.bold('Codex auth.json backups') + style.dim('  (' + rows.length + ', newest first)'));
      rows.forEach(function (b, i) {
        print(
          '  ' +
            String(i + 1).padStart(2) +
            '. ' +
            (b.email || style.warn('unreadable')) +
            (b.plan ? '  ' + b.plan : '') +
            '  ' +
            style.dim(codexLeft(b.expiresAt) + ' · ' + b.file),
        );
      });
      print(style.dim('Restore one with `keyflip chatgpt backups restore <number|file>`.'));
      return;
    }
    const restoreRef = positional[1] || ref;
    const r = _codex.restoreBackup(ctx, restoreRef, { dryRun: dryRun, force: force });
    if (!r.ok) {
      if (r.reason === 'not-found') return fail("no such backup: '" + restoreRef + "' (see `keyflip chatgpt backups`)");
      if (r.reason === 'corrupt') return fail('backup ' + r.file + ' is not a readable auth.json; not restoring.');
      if (r.reason === 'running')
        return fail(
          'quit ' +
            r.running.join(' and ') +
            ' first — a running app owns auth.json; use --force only if you know why.',
        );
      return fail('restore failed: ' + (r.reason || 'unknown'));
    }
    if (r.dryRun) {
      print(style.bold('Codex auth restore plan (dry run — nothing was written)'));
      print('  backup:  ' + r.plan.file);
      print('  account: ' + (r.plan.email || 'unreadable') + (r.plan.plan ? '  ' + r.plan.plan : ''));
      print('  would write ' + r.plan.path + '  (expires ' + codexLeft(r.plan.expiresAt) + ')');
      if (r.plan.running.length)
        print(
          style.warn('⚠') + ' running: ' + r.plan.running.join(', ') + ' (the real restore refuses without --force)',
        );
      jsonOut({ dryRun: true, plan: r.plan });
      return;
    }
    print(style.ok('✓') + ' restored ' + style.bold(r.email || r.restored) + ' to ' + r.path);
    if (r.previous) print('  ' + style.dim('the login it replaced was backed up to ' + r.previous));
    print(
      '  ' +
        (r.verified
          ? style.dim('read back byte-identical; restart ChatGPT/Codex to pick it up.')
          : style.warn('⚠') + ' read-back did not match the backup.'),
    );
    jsonOut(r);
    return;
  }

  if (sub === 'remove' || sub === 'rm') {
    if (!positional[0]) return fail('usage: keyflip chatgpt remove <name|number> --force');
    const slug = _codex.resolveCapture(ctx, positional[0]);
    if (!slug) return fail("no such ChatGPT/Codex account: '" + positional[0] + "' (see `keyflip chatgpt list`)");
    if (!force) return fail('this deletes the saved credential for good; re-run with --force.');
    const r = _codex.removeCapture(ctx, slug);
    print(style.ok('✓') + ' removed ChatGPT/Codex account ' + style.bold(r.removed));
    jsonOut(r);
    return;
  }

  return fail(
    "unknown chatgpt command: '" +
      sub +
      "' (status|list|capture|switch|refresh|backups|remove). Try `keyflip chatgpt status`.",
  );
}

// `keyflip refresh [<account>|--all] [--due] [--json]` — revive stored OAuth tokens BEFORE you need them.
// `--due` is accepted; `--all` only contacts the token endpoint for accounts that are due within
// `refresh.leadMinutes` (default 60 min).
// Switching is the wrong time to discover a token died: Anthropic rotates the refresh token on every
// use, so a capture that sat unused while the live session kept refreshing is now stale, and the
// only repair is either a refresh (which needs the credential to be idle) or a human login. This runs
// the same guarded refresh keyflip already does inside `switch`, but for every saved account at once,
// so a 15-min timer can keep all of them alive.
async function cmdRefresh(ctx, rest) {
  // `main()` consumes the global `--json` before the command ever sees `rest`, so reading it off
  // `rest` here was always false — `keyflip refresh --all --json` printed human prose. JSON_MODE is
  // the only truth.
  const asJson = JSON_MODE;
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1 || rest[0] === 'help') {
    print('usage: keyflip refresh [<account>|--all] [--due] [--json]');
    print('       keyflip refresh --schedule [-y] | --unschedule | --schedule-status');
    print('       keyflip refresh --daemon-start | --daemon-stop | --daemon-status | --metrics');
    print('');
    print('  --due is accepted; --all only contacts the token endpoint for accounts that are due');
    print('  (expiring within the lead time configured by `refresh.leadMinutes`, default 60 min).');
    print('  Accounts currently in use (the live login or active instances) are held back.');
    return;
  }
  // #36: `--schedule` / `--unschedule` / `--schedule-status` put this on a 15-minute timer
  // (launchd StartInterval 900s + RunAtLoad on macOS, */15 cron on Linux), so an ~8 h token cannot
  // expire while nobody is thinking about it. These are FLAGS, not subcommands: the first positional
  // argument here is an account name resolved by `core.resolveProfile`, so a bare `schedule`
  // would silently turn into "no saved account 'schedule'".
  const sched = rest.indexOf('--schedule') !== -1;
  const unsched = rest.indexOf('--unschedule') !== -1;
  const schedStatus = rest.indexOf('--schedule-status') !== -1;

  // Daemon mode flags for continuous background refresh
  const daemonStart = rest.indexOf('--daemon-start') !== -1;
  const daemonStop = rest.indexOf('--daemon-stop') !== -1;
  const daemonStatus = rest.indexOf('--daemon-status') !== -1;
  const showMetrics = rest.indexOf('--metrics') !== -1;

  if (schedStatus) {
    const st = _schedule.status(ctx, { job: 'refresh' });
    const rawState = oauth.readRefreshState(ctx);
    const stateAccounts = {};
    Object.keys(rawState).forEach(function (k) {
      if (k !== '_meta') stateAccounts[k] = rawState[k];
    });
    const lastRunIso = st.lastRun || oauth.lastRefreshRunAt(ctx) || null;
    const lastRunMs = lastRunIso ? Date.parse(lastRunIso) : 0;
    const isStale = Boolean(st.installed && (!lastRunMs || Date.now() - lastRunMs > 3600000));
    const outdated = Boolean(st.outdated);
    const intervalMin = outdated ? null : st.interval || (st.recorded && st.recorded.interval) || null;
    if (asJson) {
      jsonOut({
        refreshSchedule: Object.assign({}, st, {
          interval: intervalMin,
          outdated: outdated,
          lastRun: lastRunIso,
          staleWarning: isStale,
          accounts: stateAccounts,
        }),
      });
      return;
    }
    print(
      'Token refresh schedule: ' +
        (st.installed
          ? style.ok('scheduled') + ' (' + st.kind + (st.path ? ', ' + st.path : '') + ')'
          : style.warn('not scheduled')),
    );
    if (st.installed || outdated) {
      if (outdated) {
        print(
          '  ' +
            style.warn(
              '⚠ warning: refresh job is the old nightly schedule (tokens live ~8 h) — fix: keyflip refresh --schedule -y',
            ),
        );
      } else if (intervalMin) {
        print(
          '  ' +
            style.dim(
              'runs `keyflip refresh --all --due` every ' +
                intervalMin +
                ' min (loaded: ' +
                (st.loaded === true ? 'yes' : st.loaded === false ? 'NO' : 'n/a') +
                ')',
            ),
        );
      }
      print('  last run: ' + (lastRunIso || 'never'));
      if (isStale) {
        print(
          '  ' +
            style.warn(
              '⚠ warning: last refresh run is ' +
                (lastRunIso ? 'older than 1h (' + lastRunIso + ')' : 'missing (never ran)') +
                ' — re-run `keyflip refresh --schedule -y` to repair.',
            ),
        );
      }
      scheduleHealthLines(st).forEach(function (l) {
        print('  ' + l);
      });
    }
    const acctNames = Object.keys(stateAccounts);
    if (acctNames.length) {
      print('  per-account last results:');
      acctNames.forEach(function (n) {
        const entry = stateAccounts[n];
        print(
          '    ' +
            style.bold(n) +
            ': ' +
            (entry.lastResult || 'unknown') +
            (entry.lastAttemptAt ? ' at ' + entry.lastAttemptAt : '') +
            (entry.lastError ? ' (' + entry.lastError + ')' : ''),
        );
      });
    }
    return;
  }
  if (unsched) {
    const r = _schedule.uninstall(ctx, { job: 'refresh' });
    if (!r.ok && r.kind === 'unsupported') return fail('scheduling is macOS/Linux-only for now.');
    print(style.ok('✅') + ' token refresh ' + (r.existed === false ? 'was not scheduled.' : 'unscheduled.'));
    jsonOut({ refreshSchedule: { installed: false } });
    return;
  }
  if (sched) {
    if (!profiles.list(ctx.configDir).length)
      print(
        style.warn('·') + ' there are no saved accounts yet — the job has nothing to refresh until you capture one.',
      );
    print(
      'This installs a ' +
        (ctx.platform === 'darwin' ? 'launchd agent (StartInterval 900s + RunAtLoad)' : 'crontab entry (*/15)') +
        ' that runs ' +
        style.bold('keyflip refresh --all --due') +
        ' every 15 minutes.',
    );
    print(
      style.dim(
        '  It rotates expiring stored OAuth tokens for every inactive account while leaving the live login alone. It calls no model and spends no quota.',
      ),
    );
    print(style.dim('  Remove with: keyflip refresh --unschedule.'));
    if (rest.indexOf('-y') === -1 && rest.indexOf('--force') === -1) {
      if (!process.stdin.isTTY) return fail('re-run with -y to confirm.');
      if (!(await confirm('Install the 15-minute token-refresh schedule? [y/N] '))) {
        print('Cancelled.');
        return;
      }
    }
    const r = _schedule.install(ctx, { job: 'refresh', interval: 15 });
    if (!r.ok) return fail('could not schedule: ' + (r.reason || r.detail || 'unknown'));
    print(
      style.ok('✅') +
        ' scheduled token refresh every ' +
        r.interval +
        'm (' +
        r.kind +
        '). ' +
        style.dim('Status: keyflip refresh --schedule-status'),
    );
    if (r.log)
      print(
        style.dim('  It logs to ' + r.log + ' — an unattended job you cannot read after it ran cannot be debugged.'),
      );
    jsonOut({ refreshSchedule: { installed: true, interval: r.interval, kind: r.kind, log: r.log || null } });
    return;
  }

  // Daemon management commands
  if (daemonStatus) {
    const st = _schedule.status(ctx, { job: 'daemon' });
    if (asJson) {
      jsonOut({ refreshDaemon: st });
      return;
    }
    print(
      'Background refresh daemon: ' +
        (st.installed
          ? st.loaded === false
            ? // A KeepAlive job that launchd does not hold is not "running" — the plist is only an
              // instruction, and printing running from its existence would be a lie on a logout.
              style.warn('installed but NOT running (launchd is not holding it)')
            : style.ok('running') + ' (' + st.kind + (st.path ? ', ' + st.path : '') + ')'
          : style.warn('not running')),
    );
    if (st.installed) {
      if (st.log) print('  ' + style.dim('logs to ' + st.log));
      print(
        style.dim(
          '  Checks credential expiry every 5 minutes. Proactively refreshes Antigravity and the live ChatGPT/Codex login; Kiro uses reactive hash-check only.',
        ),
      );
    }
    return;
  }

  // Metrics display
  if (showMetrics) {
    const metricsPath = path.join(ctx.configDir, 'refresh-metrics.json');
    let metrics;
    try {
      metrics = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
    } catch (e) {
      return fail('No metrics available. Start the daemon first with: keyflip refresh --daemon-start');
    }

    if (asJson) {
      jsonOut({ refreshMetrics: metrics });
      return;
    }

    print('Refresh Daemon Metrics');
    print('═════════════════════');
    print('Started: ' + new Date(metrics.startedAt).toLocaleString());
    print('Last tick: ' + (metrics.totals.lastTick ? new Date(metrics.totals.lastTick).toLocaleString() : 'never'));
    print('');
    print('Totals:');
    print('  Checks:     ' + metrics.totals.checks);
    print('  Refreshes:  ' + metrics.totals.refreshes);
    print('  Failures:   ' + metrics.totals.failures);
    print('');

    const tools = Object.keys(metrics.tools);
    if (tools.length) {
      print('Per-account details:');
      tools.forEach((key) => {
        const m = metrics.tools[key];
        print('');
        print('  ' + style.bold(key));
        print('    Last check:    ' + (m.lastCheck ? new Date(m.lastCheck).toLocaleString() : 'never'));
        print('    Last refresh:  ' + (m.lastRefresh ? new Date(m.lastRefresh).toLocaleString() : 'never'));
        print('    Last failure:  ' + (m.lastFailure ? new Date(m.lastFailure).toLocaleString() : 'none'));
        print('    Consecutive failures: ' + m.consecutiveFailures);
        print(
          '    Stats:         ' +
            m.totalChecks +
            ' checks, ' +
            m.totalRefreshes +
            ' refreshes, ' +
            m.totalFailures +
            ' failures',
        );
      });
    }
    return;
  }

  if (daemonStop) {
    const r = _schedule.uninstall(ctx, { job: 'daemon' });
    if (!r.ok && r.kind === 'unsupported') return fail('daemon scheduling is macOS/Linux-only for now.');
    print(style.ok('✅') + ' background refresh daemon ' + (r.existed === false ? 'was not running.' : 'stopped.'));
    jsonOut({ refreshDaemon: { installed: false } });
    return;
  }
  if (daemonStart) {
    if (!profiles.list(ctx.configDir).length)
      print(
        style.warn('·') + ' there are no saved accounts yet — the daemon has nothing to monitor until you capture one.',
      );
    print(
      'This installs a ' +
        (ctx.platform === 'darwin' ? 'launchd KeepAlive agent' : '@reboot crontab entry') +
        ' that runs the ' +
        style.bold('background token refresh daemon') +
        ' continuously.',
    );
    print(
      style.dim(
        '  It checks credential expiry every 5 minutes and proactively refreshes Antigravity and the live ChatGPT/Codex login (never while the app runs). Kiro uses reactive-only hash comparison.',
      ),
    );
    print(style.dim('  Stop with: keyflip refresh --daemon-stop.'));
    if (rest.indexOf('-y') === -1 && rest.indexOf('--force') === -1) {
      if (!process.stdin.isTTY) return fail('re-run with -y to confirm.');
      if (!(await confirm('Install the background refresh daemon? [y/N] '))) {
        print('Cancelled.');
        return;
      }
    }
    const r = _schedule.install(ctx, { job: 'daemon' });
    if (!r.ok) return fail('could not start daemon: ' + (r.reason || r.detail || 'unknown'));
    print(
      style.ok('✅') +
        ' background refresh daemon started (' +
        r.kind +
        '). ' +
        style.dim('Status: keyflip refresh --daemon-status'),
    );
    if (r.log)
      print(style.dim('  It logs to ' + r.log + ' — a long-running process you can tail to watch refresh events.'));
    jsonOut({ refreshDaemon: { installed: true, kind: r.kind, log: r.log || null } });
    return;
  }
  const all = profiles.list(ctx.configDir);
  if (!all.length) return fail('no saved accounts.');
  const arg = rest.filter(function (a) {
    return a[0] !== '-';
  })[0];
  let names = all;
  if (arg && arg !== '--all') {
    const hit = core.resolveProfile(ctx, arg);
    if (!hit) return fail("no saved account '" + arg + "' — see: keyflip list");
    names = [hit];
  }
  // THE GUARD: rotating a refresh token under a live Claude session logs one surface out, so a
  // refresh is only safe while nothing is holding the credential.
  // Before it: this is the nightly job, so it is also where the claude.ai side gets LEARNED. A claude.ai
  // sign-in cannot be refreshed, but if the desktop app is showing "Sign in again" right now, its
  // sign-in age is recorded (ages only) so freshness/doctor/the switch plan warn before the next one.
  let staleNoted = null;
  try {
    staleNoted = _sessionage.noteStale(ctx, _sessionage.staleRelogin(ctx));
  } catch (e) {
    staleNoted = null;
  }
  if (staleNoted && !asJson)
    print(
      style.warn('·') +
        ' the desktop app is showing "Sign in again" (' +
        (staleNoted.profile || 'its account') +
        ', signed in ' +
        staleNoted.ageDays +
        ' days ago) — recorded; see keyflip freshness.',
    );
  const running = appctl.isClaudeRunning(ctx.platform);
  const instances = appctl.claudeInstances(ctx.home);
  const out = await oauth.refreshDue(ctx, {
    accounts: names,
    recordRun: true,
    asked: rest.indexOf('--due') === -1, // the schedule runs with --due
  });
  const nonHeldCompact = out.refreshed.map(function (r) {
    return { account: r.account, status: r.status };
  });
  if ((running || instances.length) && !out.refreshed.length) {
    // A refusal must be readable by a machine too: when only the live account is saved (or every
    // requested account is held), report the refusal explicitly.
    if (asJson) {
      jsonOut({
        refreshed: [],
        refused: running ? 'claude-code-running' : 'claude-instances-active',
        heldBack: out.heldBack,
        results: out.results,
        instances: instances.length,
        changed: false,
      });
      return 0;
    }
    print(
      style.warn('·') +
        ' ' +
        (running ? 'Claude Code is running on this machine' : instances.length + ' Claude instance(s) active') +
        ' — refreshing now would rotate a token something is still using.',
    );
    out.results.forEach(function (r) {
      if (r.status === 'held') {
        print(
          '   ' +
            style.dim('—') +
            ' ' +
            style.bold(r.account) +
            ' — held (' +
            (r.reason || 'the live login') +
            ', left alone)',
        );
      }
    });
    print(style.dim('  nothing was changed. Run this when the CLI is idle (or it will happen on the next switch).'));
    return 0;
  }
  if (out.heldBack.length && !asJson)
    print(
      style.dim(
        '  Claude is running — leaving ' +
          out.heldBack
            .map(function (n) {
              return n + ' (' + (out.heldWhy[n] || 'in use') + ')';
            })
            .join(', ') +
          ' alone; refreshing the others.',
      ),
    );
  const bad = out.results.filter(function (r) {
    return r.status === 'dead' || r.status === 'persist-failed' || r.status === 'refresh-failed';
  });
  const exitCode = bad.length ? 1 : 0;
  if (exitCode !== 0) process.exitCode = exitCode;
  if (asJson) {
    jsonOut(
      out.heldBack.length
        ? { refreshed: nonHeldCompact, heldBack: out.heldBack, results: out.results }
        : { refreshed: nonHeldCompact, results: out.results },
    );
    return exitCode;
  }
  const glyph = {
    refreshed: style.ok('✓'),
    fresh: style.ok('✓'),
    held: style.dim('—'),
    skipped: style.dim('—'),
    'long-lived': style.ok('✓'),
    busy: style.warn('·'),
    transient: style.warn('!'),
    dead: style.err('✗'),
    'refresh-failed': style.err('✗'),
    'persist-failed': style.err('✗'),
  };
  function describeResult(r) {
    if (r.status === 'refreshed') {
      return 'refreshed — token was expiring, refreshed and saved (the rotated refresh token is stored)';
    }
    if (r.status === 'fresh') {
      const expIn =
        typeof r.expiresInMs === 'number' ? ' (expires in ' + oauth.formatExpiresIn(r.expiresInMs) + ')' : '';
      return 'fresh' + expIn + ' — token still valid, nothing to do';
    }
    if (r.status === 'held') {
      return 'held (' + (r.reason || 'the live login') + ', left alone)';
    }
    if (r.status === 'long-lived') {
      return r.notRefreshable
        ? 'long-lived / not-refreshable — no refresh token stored'
        : 'long-lived — one-year --long-lived token covers the CLI (no refresh needed)';
    }
    if (r.status === 'busy') {
      return 'busy — lock held by another keyflip process, skipped this round';
    }
    if (r.status === 'dead' || r.status === 'refresh-failed') {
      return (
        'dead — refresh token rejected' + (r.error ? ' (' + r.error + ')' : '') + ' — run: keyflip login ' + r.account
      );
    }
    if (r.status === 'transient') {
      return 'transient — temporary failure' + (r.error ? ' (' + r.error + ')' : '') + ', will retry';
    }
    if (r.status === 'persist-failed') {
      return (
        'persist-failed — refreshed but NOT saved; stored refresh token is now STALE — run: ' +
        (r.kept ? 'keyflip restore-capture ' + r.account + ' --surface cli' : 'keyflip login ' + r.account)
      );
    }
    return 'skipped — no credential stored for this account';
  }
  out.results.forEach(function (r) {
    print('   ' + (glyph[r.status] || ' ') + ' ' + style.bold(r.account) + ' — ' + describeResult(r));
  });
  print('');
  const later = out.results.filter(function (r) {
    return ['transient', 'busy'].indexOf(r.status) !== -1;
  });
  if (later.length)
    print(
      style.warn(later.length + ' account(s) could not be renewed just now') +
        ' — ' +
        later
          .map(function (r) {
            return r.account;
          })
          .join(', ') +
        '. Run the same command again in a few minutes.',
    );
  if (bad.length || !later.length)
    print(
      bad.length
        ? style.err(bad.length + ' account(s) cannot be revived by refresh alone') +
            ' — ' +
            bad
              .map(function (b) {
                return b.account;
              })
              .join(', ') +
            '. Verify with: keyflip verify'
        : style.ok('Every stored token is alive or was refreshed.') + '  Details: keyflip verify',
    );
  return exitCode;
}

// `keyflip verify [account] [--usage] [--live] [--json]` — read every captured surface back the way
// its own application would, and report whether a switch to that account would actually WORK today.
// Exit codes are not proof: a successful write of a dead cookie, an expired token, or a JSON shape
// the tool refuses to parse all look like success until the app shows a sign-in screen.
// ---- login health (keyflip health / state / renew / restore-capture) ---------------------------

function healthGlyph(status) {
  if (status === 'ok') return style.ok('✓');
  if (status === 'needs-human') return style.err('✗');
  if (status === 'unknown' || status === 'keychain-unreadable') return style.warn('?');
  if (status === 'disabled') return style.dim('-');
  return style.dim('·'); // missing
}

function healthWhen(v) {
  return v ? String(v).slice(0, 16).replace('T', ' ') : '—';
}

function printHealthRows(rows) {
  const labels = {};
  _loginhealth.PROVIDERS.forEach(function (p) {
    labels[p.id] = p.label;
  });
  let last = null;
  rows.forEach(function (r) {
    if (r.provider !== last) {
      print('');
      print(style.bold(labels[r.provider] || r.provider));
      last = r.provider;
    }
    const renew =
      r.renewal === 'not-needed'
        ? 'no renewal needed'
        : r.renewal === 'automatic'
          ? 'renews without you'
          : r.renewal === 'human'
            ? 'needs a sign-in to renew'
            : 'renewal unknown';
    const lr =
      r.lastRefresh && r.lastRefresh.at
        ? ' · last renewal ' + healthWhen(r.lastRefresh.at) + ' ' + (r.lastRefresh.result || '')
        : '';
    print(
      '  ' +
        healthGlyph(r.status) +
        ' ' +
        r.account +
        ' [' +
        r.surface +
        '] ' +
        r.kind +
        ' · ends ' +
        healthWhen(r.expiresAt) +
        ' · ' +
        renew +
        lr +
        (r.status === 'needs-human'
          ? style.err(' · NEEDS YOU' + (r.humanBy ? ' by ' + healthWhen(r.humanBy) : ''))
          : ''),
    );
    if (r.reason && r.status !== 'ok') print('      ' + style.dim(r.reason));
    if (r.next && r.status !== 'ok') print('      → ' + r.next);
    else if (r.flags && r.flags.indexOf('no-long-lived-token') !== -1)
      print('      ' + style.dim('no one-year token yet → ' + r.next));
  });
}

async function cmdHealth(ctx, rest) {
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1) {
    print('usage: keyflip health [--json]');
    print('  One row per provider, account and surface: kind (oauth, long-lived, cookie, api-key, sso),');
    print('  when it ends, the last renewal and its result, whether it renews without you, and the next action.');
    print('  A login that needs you within 72 hours is marked NEEDS YOU. Read-only.');
    return;
  }
  const asJson = JSON_MODE || rest.indexOf('--json') !== -1;
  const h = await _loginhealth.collect(ctx, {});
  if (asJson) {
    if (JSON_MODE) jsonOut(h);
    else process.stdout.write(JSON.stringify(Object.assign({ schemaVersion: JSON_SCHEMA_VERSION }, h)) + '\n');
    return;
  }
  print(style.bold('keyflip health') + style.dim(' — ' + h.at));
  printHealthRows(h.rows);
  print('');
  if (h.notices.length) {
    print(style.err(h.notices.length + ' login(s) need you within 72 h:'));
    h.notices.forEach(function (n) {
      print('  • ' + n.text + (n.fix ? '\n    → ' + n.fix : ''));
    });
  } else print(style.ok('Nothing needs you in the next 72 h.'));
}

// The runner/ledger half of `keyflip state`, for people.
function printNowState(now) {
  const acc = now.accounts || {};
  print(style.bold('Accounts'));
  Object.keys(acc).forEach(function (tool) {
    const a = acc[tool] || {};
    const parts = Object.keys(a).map(function (surface) {
      return surface + '=' + (a[surface] || '?');
    });
    print('  ' + tool + ': ' + parts.join('  '));
  });
  const r = now.runner || {};
  print(
    style.bold('Runner') +
      ' ' +
      (r.alive === null
        ? style.dim('unknown (process check unavailable)')
        : r.alive
          ? 'serving (pid ' + r.pid + ')'
          : style.dim('not running')),
  );
  if (r.alive !== false) print('  ' + style.dim(fmtLoopStats(now.runnerLoop)));
  if (!now.jobs.length) print('  no running jobs');
  now.jobs.forEach(function (j) {
    print(
      '  ' +
        j.id +
        '  ' +
        j.owner +
        (j.label ? ' [' + j.label + ']' : '') +
        '  pid=' +
        j.pid +
        (j.inCritical ? '  ' + style.err('CRITICAL(' + j.criticalReasons.join(',') + ')') : ''),
    );
  });
  const ps = now.pendingSwitch;
  if (ps && ps.flow)
    print(
      style.bold('Pending switch') +
        ' → ' +
        (ps.flow.target || '?') +
        ' at step ' +
        ps.flow.step +
        (ps.flow.stepStatus ? ' (' + ps.flow.stepStatus + ')' : '') +
        (ps.flow.reason ? ' — ' + ps.flow.reason : ''),
    );
  else if (ps && ps.recorded)
    print(
      style.bold('Pending switch') +
        ' (recorded) → ' +
        ps.recorded.targets.join(', ') +
        (ps.recorded.reason ? ' — ' + ps.recorded.reason : ''),
    );
  else print(style.bold('Pending switch') + ' none');
  const gates = now.gates || { waiting: [], failed: [] };
  (gates.waiting || []).forEach(function (g) {
    print(style.bold('Switch gate') + ' ' + g.tool + ': ' + style.warn(g.text));
  });
  (gates.failed || []).forEach(function (g) {
    print(style.bold('Switch gate') + ' ' + g.tool + ': ' + style.err(g.text) + style.dim(' (' + g.at + ')'));
  });
  print(style.bold('Recent') + ' (last ' + now.recent.length + ' ledger events)');
  now.recent.slice(-8).forEach(function (e) {
    print('  ' + e.ts + '  ' + e.kind + '  ' + (e.owner || e.tool || '-') + (e.result ? '  ' + e.result : ''));
  });
  print('');
}

async function cmdState(ctx, rest) {
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1) {
    print('usage: keyflip state [--json]');
    print('  "What is going on now", in one answer: the active account per tool and surface, the job');
    print('  runner and its running jobs with their critical sections, any pending desktop switch with');
    print('  its step and why it waits, the last 20 ledger events, and the login-health snapshot the');
    print('  refresh daemon writes every 15 minutes with its open "needs you" notices. Read-only.');
    return;
  }
  const asJson = JSON_MODE || rest.indexOf('--json') !== -1;
  const now = await _kfstate.state(ctx);
  delete now.loginHealth;
  const st = _loginhealth.readState(ctx);
  const snapshotFault = st ? null : _loginhealth.stateFault(ctx);
  if (now.unreadable.length) process.exitCode = 1;
  const out = st
    ? {
        at: st.at || null,
        renewedAt: st.renewedAt || null,
        notices: st.notices || [],
        renewals: st.renewals || {},
        rows: st.rows || [],
      }
    : {
        at: null,
        renewedAt: null,
        notices: [],
        renewals: {},
        rows: [],
        note:
          snapshotFault ||
          'no snapshot yet: the refresh daemon writes one every 15 minutes (keyflip refresh --daemon-start)',
      };
  // The login-health fields stay at the top level where they always were; the runner/ledger view is added.
  Object.assign(out, now);
  if (asJson) {
    if (JSON_MODE) jsonOut(out);
    else process.stdout.write(JSON.stringify(Object.assign({ schemaVersion: JSON_SCHEMA_VERSION }, out)) + '\n');
    return;
  }
  printNowState(now);
  now.unreadable.forEach(function (line) {
    print(style.err('❌ ') + line);
  });
  if (!st) {
    if (!snapshotFault) print(out.note); // else it is one of the lines above
    print('Live view: keyflip health');
    return;
  }
  print(
    style.bold('keyflip state') +
      style.dim(' — snapshot ' + healthWhen(out.at) + 'Z, last renewal pass ' + healthWhen(out.renewedAt) + 'Z'),
  );
  if (!out.notices.length) print(style.ok('No login needs you in the next 72 h.'));
  else {
    print(style.err(out.notices.length + ' login(s) need you:'));
    out.notices.forEach(function (n) {
      print('  • ' + n.text + (n.fix ? '\n    → ' + n.fix : ''));
    });
  }
  const unknown = out.rows.filter(function (r) {
    return r.status === 'unknown';
  }).length;
  if (unknown) print(style.dim(unknown + ' login(s) keyflip cannot read are listed as unknown in: keyflip health'));
}

async function cmdRenew(ctx, rest) {
  const pos = rest.filter(function (a) {
    return a[0] !== '-';
  });
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1 || rest.indexOf('--long-lived') === -1 || !pos[0]) {
    print('usage: keyflip renew --long-lived <account>');
    print('  One browser "Authorize" click for a one-year Claude CLI token for that account (the');
    print('  `claude setup-token` flow), stored beside its normal login: it stops needing a sign-in.');
    if (rest.indexOf('--help') === -1 && rest.indexOf('-h') === -1) process.exitCode = 2;
    return;
  }
  const name = core.resolveProfile(ctx, pos[0]);
  if (!name) return fail("no saved account '" + pos[0] + "' — see: keyflip list");
  return cmdLoginLongLived(ctx, name, profiles.email(ctx.configDir, name) || null);
}

async function cmdRestoreCapture(ctx, rest) {
  const asJson = JSON_MODE || rest.indexOf('--json') !== -1;
  function flag(n) {
    const i = rest.indexOf(n);
    return i !== -1 && rest[i + 1] && rest[i + 1][0] !== '-' ? rest[i + 1] : null;
  }
  const surface = flag('--surface');
  const from = flag('--from');
  const browserId = flag('--browser');
  const pos = rest.filter(function (a, i) {
    return a[0] !== '-' && !(i > 0 && ['--surface', '--from', '--browser'].indexOf(rest[i - 1]) !== -1);
  });
  const wantList = rest.indexOf('--list') !== -1;
  if (rest.indexOf('--help') !== -1 || rest.indexOf('-h') !== -1 || !pos[0] || (!surface && !wantList)) {
    print('usage: keyflip restore-capture <account> --surface app|cli|browser [--from <date>] [--browser <id>]');
    print('       keyflip restore-capture <account> --list [--surface app|cli|browser]');
    print('  Puts a saved login back from its dated backup (keyflip keeps the last 5 per account and');
    print('  surface, taken before every overwrite). The current capture is backed up first.');
    print("  It restores keyflip's SAVED copy only; switch to the account afterwards to use it.");
    if (rest.indexOf('--help') === -1 && rest.indexOf('-h') === -1) process.exitCode = 2;
    return;
  }
  const name = core.resolveProfile(ctx, pos[0]) || (profiles.isValidName(pos[0]) ? pos[0] : null);
  if (!name) return fail("invalid account name '" + pos[0] + "'");
  if (surface && _capturekeep.SURFACES.indexOf(surface) === -1)
    return failUsage("unknown surface '" + surface + "' (use app, cli or browser)");
  if (wantList) {
    const items = _capturekeep.list(ctx, name, surface || null).map(function (b) {
      return { surface: b.surface, stamp: b.stamp, files: b.files };
    });
    if (asJson) {
      if (JSON_MODE) jsonOut({ account: name, backups: items });
      else
        process.stdout.write(
          JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, account: name, backups: items }) + '\n',
        );
      return;
    }
    if (!items.length) return print('No capture backups for ' + name + (surface ? ' (' + surface + ')' : '') + '.');
    items.forEach(function (b) {
      print('  ' + b.surface + '  ' + b.stamp + '  ' + b.files.join(', '));
    });
    return;
  }
  const r = _capturekeep.restore(ctx, name, surface, { from: from, browser: browserId });
  logmod.log('restore-capture ' + name + ' ' + surface + ': ' + (r.ok ? 'ok ' + r.stamp : 'refused'));
  if (r.ok) {
    try {
      history.recordEvent(ctx, { kind: 'capture-restored', account: name, surface: surface, from: r.stamp });
    } catch (e) {
      /* ledger is best-effort */
    }
  }
  if (asJson) {
    const body = Object.assign({ account: name }, r);
    if (JSON_MODE) jsonOut(body);
    else process.stdout.write(JSON.stringify(Object.assign({ schemaVersion: JSON_SCHEMA_VERSION }, body)) + '\n');
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (!r.ok) return fail(r.reason);
  print(
    style.ok('✓') +
      ' restored ' +
      name +
      "'s " +
      surface +
      ' capture from ' +
      r.stamp +
      ' (the one it replaced is backed up).',
  );
  if (r.warning) print(style.warn('  ⚠ ' + r.warning));
  print(style.dim('  It is the saved copy; switch to ' + name + ' to use it.'));
}

async function cmdVerify(ctx, rest) {
  const asJson = rest.indexOf('--json') !== -1;
  const wantUsage = rest.indexOf('--usage') !== -1;
  const wantLive = rest.indexOf('--live') !== -1;
  const arg = rest.filter(function (a) {
    return a[0] !== '-';
  })[0];

  const all = profiles.list(ctx.configDir);
  if (!all.length) return fail('no saved accounts to verify.');
  let names = all;
  if (arg) {
    let hit = core.resolveProfile(ctx, arg);
    if (!hit)
      hit =
        all.filter(function (n) {
          return profiles.email(ctx.configDir, n) === arg || n.indexOf(arg) === 0;
        })[0] || null;
    if (!hit) return fail("no saved account '" + arg + "' — see: keyflip list");
    names = [hit];
  }

  // Which account is the machine actually on? That is the only one live checks describe.
  let liveAccount = null;
  try {
    const cur = core.currentEmail(ctx);
    all.forEach(function (n) {
      if (!liveAccount && profiles.email(ctx.configDir, n) === cur) liveAccount = n;
    });
  } catch (e) {
    liveAccount = null;
  }

  const results = await verifymod.verifyAll(ctx, {
    accounts: names,
    usage: wantUsage,
    live: wantLive,
    liveAccount: liveAccount,
    currentEmail: function (c) {
      return core.currentEmail(c);
    },
  });

  if (asJson) return print(JSON.stringify({ liveAccount: liveAccount, accounts: results }, null, 2));

  const glyph = { ok: style.ok('✓'), warn: style.warn('·'), fail: style.err('✗'), none: style.dim('—') };
  results.forEach(function (r) {
    print(
      (r.account === liveAccount ? ' → ' : '   ') +
        style.bold(r.account) +
        '  ' +
        (r.state === 'ok'
          ? style.ok(verifymod.HEADLINE.ok)
          : r.state === 'warn'
            ? style.warn(verifymod.HEADLINE.warn)
            : r.state === 'fail'
              ? style.err(verifymod.HEADLINE.fail)
              : style.dim(verifymod.HEADLINE.none)),
    );
    r.checks.forEach(function (c) {
      print('      ' + (glyph[c.state] || ' ') + ' ' + c.name + (c.detail ? ' — ' + c.detail : ''));
    });
  });
  const dead = results.filter(function (r) {
    return r.state === 'fail' || r.state === 'none';
  });
  print('');
  if (!dead.length)
    print(
      style.ok('Every listed account can be switched to.') +
        '  (' +
        results.length +
        ' checked' +
        (liveAccount ? ', live: ' + liveAccount : '') +
        ')',
    );
  else {
    print(
      style.err(dead.length + ' account(s) would NOT switch cleanly:') +
        '  ' +
        dead
          .map(function (d) {
            return d.account;
          })
          .join(', '),
    );
    print(
      style.dim(
        '  ↳ an expired stored token revives with `keyflip refresh`; a dead app cookie needs one human sign-in — do it while another account still works.',
      ),
    );
  }
  return 0;
}

// `keyflip consolidate [--watch [--interval N]] [--no-instances]` — sync every account's chat
// index so each one shows ALL conversations (gap #3/#4). The desktop app's store
// is locked while it runs, so a one-shot offers to bounce the app; --watch re-syncs
// on an interval whenever the app is closed (a foreground watcher, Ctrl-C to stop).
async function cmdConsolidate(ctx, rest) {
  const includeInstances = rest.indexOf('--no-instances') === -1;
  const instanceRoots = includeInstances ? appsessions.instanceRootsWithStore(ctx, appsessions.instanceRoots(ctx)) : [];
  if (!ctx.appDataDir && !instanceRoots.length)
    return fail('desktop chat sync is macOS/Windows-only (no Claude Desktop data dir here).');
  const watch = rest.indexOf('--watch') !== -1;
  const ii = rest.indexOf('--interval');
  const interval = ii !== -1 ? Math.max(5, parseInt(rest[ii + 1], 10) || 30) : 30;
  const autoYes = rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;

  // Runs under the lock, and looks there whether Claude is open: the keyflip that held the lock may have opened it.
  function syncNow() {
    if (appctl.isDesktopAppUp(ctx.platform)) return { ok: false, open: true };
    return appsessions.consolidate(ctx, { includeInstances: includeInstances });
  }
  async function syncLocked() {
    const l = await lock.acquire(ctx.configDir, { onWait: sayLockWait });
    try {
      return syncNow();
    } finally {
      l.release();
    }
  }

  // A dry run only READS the stores, so it works even while the app is open: its whole job
  // is to show the plan before anyone closes anything.
  if (rest.indexOf('--dry-run') !== -1) {
    const c = appsessions.consolidate(ctx, { includeInstances: includeInstances, dryRun: true });
    if (!c.ok) return fail('nothing to plan' + (c.reason ? ' (' + c.reason + ')' : '') + '.');
    print(
      'Dry run — would sync ' +
        style.bold(String(c.wouldMerge || 0)) +
        ' session pointer(s) across accounts (Recents: ' +
        (c.wouldCode || 0) +
        ', Cowork: ' +
        (c.wouldCowork || 0) +
        (c.instances ? ', instance clones: ' + c.instances : '') +
        ').',
    );
    (c.plan || []).slice(0, 10).forEach(function (p) {
      print('  ' + style.dim((p.instance || 'base') + ' ← ') + p.to);
    });
    const dfl = fieldMergeLine(c, true);
    if (dfl) print('Dry run — ' + dfl + ':');
    (c.fieldPlan || []).slice(0, 10).forEach(function (f) {
      print(
        '  ' +
          style.dim(f.record + ': ') +
          JSON.stringify(f.from.title || '') +
          (f.from.isArchived ? ' [archived]' : '') +
          ' → ' +
          JSON.stringify(f.to.title || '') +
          (f.to.isArchived ? ' [archived]' : ''),
      );
    });
    if (c.planTotal > (c.plan || []).length)
      print(style.dim('  … ' + (c.planTotal - (c.plan || []).length) + ' more (see --json for 50)'));
    if (c.skippedRunning)
      print(
        style.warn('⚠') +
          ' would skip ' +
          c.skippedRunning +
          ' running clone(s): ' +
          (c.runningLabels || []).join(', ') +
          '.',
      );
    print('Nothing was written. Apply with ' + style.bold('keyflip consolidate') + '.');
    return jsonOut({
      consolidated: {
        dryRun: true,
        wouldMerge: c.wouldMerge || 0,
        wouldCode: c.wouldCode || 0,
        wouldCowork: c.wouldCowork || 0,
        instances: c.instances || 0,
        skippedRunning: c.skippedRunning || 0,
        runningLabels: c.runningLabels || [],
        plan: (c.plan || []).map(function (p) {
          return { to: p.to, from: path.basename(p.from), instance: p.instance };
        }),
        planTotal: c.planTotal || 0,
        planTruncated: !!c.planTruncated,
        titlesChanged: c.titlesChanged || 0,
        archivedChanged: c.archivedChanged || 0,
        fieldPlan: c.fieldPlan || [],
      },
    });
  }

  if (watch) {
    print(
      'Watching — re-syncing chats across accounts every ' +
        interval +
        's while Claude Desktop is closed' +
        (includeInstances ? ' (including non-running instance clones)' : '') +
        '. Ctrl-C to stop.',
    );
    logmod.log('consolidate --watch started (' + interval + 's)');

    for (;;) {
      try {
        if (!appctl.isDesktopAppUp(ctx.platform)) {
          const c = await syncLocked();
          if (c.ok && c.merged)
            print(
              '  ' +
                style.ok('↳') +
                ' ' +
                c.merged +
                ' new session pointer(s) synced (' +
                new Date().toISOString() +
                ').',
            );
        }
      } catch (e) {
        // A transient failure (lock contention, a mid-write app) must NOT kill the
        // watcher — its contract is to keep re-syncing until Ctrl-C.
        logmod.log('consolidate --watch tick failed: ' + (e && e.message));
      }
      await sleep(interval * 1000);
    }
  }

  // one-shot
  if (!appctl.isDesktopAppUp(ctx.platform)) {
    const c = await syncLocked();
    if (c.open) return fail('Claude Desktop was opened meanwhile, so nothing was synced. Close it and re-run.');
    if (c.ok)
      print(
        style.ok('✅') +
          ' synced ' +
          (c.merged || 0) +
          ' session pointer(s) across accounts (Recents: ' +
          (c.code || 0) +
          ', Cowork: ' +
          (c.cowork || 0) +
          (c.instances ? ', instance clones: ' + c.instances : '') +
          ').',
      );
    else print(style.warn('·') + ' nothing to sync' + (c.reason ? ' (' + c.reason + ')' : '') + '.');
    const ofl = fieldMergeLine(c, false);
    if (ofl) print(style.ok('↳') + ' ' + ofl + '.');
    if (c.skippedRunning)
      print(
        style.warn('⚠') +
          ' skipped ' +
          c.skippedRunning +
          ' running clone(s): ' +
          (c.runningLabels || []).join(', ') +
          ' — quit them and re-run to include their chats.',
      );
    jsonOut({
      consolidated: {
        merged: c.merged || 0,
        code: c.code || 0,
        cowork: c.cowork || 0,
        instances: c.instances || 0,
        skippedRunning: c.skippedRunning || 0,
        titlesChanged: c.titlesChanged || 0,
        archivedChanged: c.archivedChanged || 0,
        fieldBackups: c.fieldBackups || [],
      },
    });
    return;
  }
  // App is open — its session store is locked. Offer to bounce it, else defer.
  if (appctl.canManageApp(ctx.platform) && (autoYes || process.stdin.isTTY)) {
    const agreed = await turnsAgreed(ctx, autoYes);
    if (!autoYes) {
      const ok = await confirm('Claude Desktop is open — close it to sync chats, then reopen it? [y/N] ');
      if (!ok) {
        print('Deferred — re-run with the app closed.');
        return;
      }
    }
    let c;
    // Quit, sync and reopen are one piece of work, like a switch.
    const l = await lock.acquire(ctx.configDir, { onWait: sayLockWait });
    try {
      const up = appctl.isDesktopAppUp(ctx.platform);
      let gq = null;
      if (up) {
        // Closing Claude to sync is a quit like a switch's: it passes the switch gate.
        gq = await gateBeforeQuit(ctx, 'claude-desktop', null, {
          sleep: function (ms) {
            return l.pause(function () {
              return sleep(ms);
            });
          },
        });
        if (!gq.ok) return fail('Claude was not closed, nothing was synced: ' + gq.reason);
        const keep = await _desktoprestart.keptOpen(ctx, null);
        if (keep) return fail('Claude was not closed, nothing was synced: ' + keep + '.');
        print('Quitting Claude...');
        const quitRes = await quitClaudeApp(ctx, agreed);
        if (quitRes && quitRes.held) return fail(quitRes.message + '. Nothing was synced; run it again.');
        await waitForQuit(ctx);
      }
      c = syncNow();
      if (c.open) return fail('Claude Desktop did not close, so nothing was synced. Quit it with Cmd+Q and re-run.');
      if (c.ok) print(style.ok('✅') + ' synced ' + (c.merged || 0) + ' session pointer(s) across accounts.');
      else print(style.warn('·') + ' nothing to sync' + (c.reason ? ' (' + c.reason + ')' : '') + '.');
      if (c.skippedRunning)
        print(
          style.warn('⚠') +
            ' skipped ' +
            c.skippedRunning +
            ' running clone(s) — quit them and re-run to include them.',
        );
      if (up) {
        print('Reopening Claude...');
        appctl.openClaude(ctx.platform);
        wakeAfterReopen(ctx, gq);
      }
    } finally {
      l.release();
    }
    jsonOut({
      consolidated: {
        merged: c.merged || 0,
        instances: c.instances || 0,
        skippedRunning: c.skippedRunning || 0,
        bounced: true,
      },
    });
    return;
  }
  return fail(
    'Claude Desktop is open — close it and re-run `keyflip consolidate` (its session store is locked while it runs).',
  );
}

function sleep(ms) {
  return new Promise(function (r) {
    setTimeout(r, ms);
  });
}
// Quit the Claude desktop app and say why when it stays open (see platform.js quitClaude: it presses
// only Claude's own quit confirmation, through Keyflip.app, and reports a missing permission exactly).
// The switch gate before keyflip quits an app for a switch (switchgate.js): wait while a keyflip run job
// of that tool is in a critical section, then record what the quit cuts. -> { ok, gate?, check?, reason? }
// It can wait half an hour: between two looks the locks this command holds are let go.
async function gateBeforeQuit(ctx, tool, account, deps) {
  return _switchgate.beforeQuit(
    ctx,
    { tool: tool, account: account || null, surface: 'app' },
    Object.assign(
      {
        onWait: function (why) {
          print('  ↳ ' + why + ' — the switch waits (see: keyflip state)');
        },
        sleep: function (ms) {
          return unlocked(function () {
            return sleep(ms);
          });
        },
      },
      deps || {},
    ),
  );
}

// After the reopen: wake the owners that waited or were cut (a notice each; switch.verify per owner).
function wakeAfterReopen(ctx, g) {
  _switchgate.afterReopen(ctx, g);
}

// What the guard (desktopguard.js) is asked for a command of a person.
function guardOf(ctx) {
  return {
    asked: ctx.askedAt,
    isRunning: function () {
      return appctl.isDesktopAppUp(ctx.platform);
    },
    isIgnored: function (s) {
      return _desktoprestart.isIgnoredBusySession(ctx, s);
    },
  };
}

// What a yes to closing Claude covers: with a flag (`sure`) whatever Claude does, else the sessions that are in a turn
// now, when the question is asked. For quitClaudeApp.
async function turnsAgreed(ctx, sure) {
  if (sure) return { cut: true };
  const scope = heldScope();
  if (scope && scope.yes && scope.yes.agreed) return scope.yes.agreed; // the question was asked before this run (locked)
  const agreed = { seen: await _guard.turnsNow(ctx, guardOf(ctx)) };
  if (scope) scope.agreed = agreed;
  return agreed;
}

// `ask`: target, seen or cut, see desktopguard.look. mayCut() runs when the guard said go, right before the quit; it may
// cut working sessions, and returns why Claude stays open after all, or null.
// -> platform.js's answer. When Claude stays open: { held: true, message, inTurn: a session works, kept: mayCut said so }
async function quitClaudeApp(ctx, ask, mayCut) {
  let kept = null;
  const shut = await _guard.guarded(ctx, Object.assign(guardOf(ctx), ask), async function () {
    kept = mayCut ? await mayCut() : null;
    if (kept) return null;
    return _claudequit.quitClaude(ctx);
  });
  if (shut.answer !== 'go' || kept)
    return {
      held: true,
      message: 'Claude was not closed: ' + (kept || shut.reason),
      inTurn: !!kept || shut.answer === 'ask',
      kept: !!kept,
    };
  const r = shut.value;
  if (r && r.result && r.result !== 'closed') print(style.warn('⚠️') + ' ' + r.message);
  else if (r && r.pressed) print(style.dim('  ' + r.message));
  return r;
}

async function waitForQuit(ctx, timeoutMs) {
  const deadline = timeoutMs || 20000;
  let waited = 0;
  while (appctl.isDesktopAppUp(ctx.platform) && waited < deadline) {
    await sleep(500);
    waited += 500;
  }
}

// Did the app come up after it was opened?
async function waitForOpen(ctx) {
  const deadline = ctx.openWaitMs !== undefined ? ctx.openWaitMs : 15000;
  for (let waited = 0; !appctl.isDesktopAppUp(ctx.platform); waited += 500) {
    if (waited >= deadline) return false;
    await sleep(500);
  }
  return true;
}

// Delete ALL of keyflip's saved data: every profile secret from the credential
// store, then the whole config dir. Shared by `reset` and `uninstall --purge`. What could not be deleted is said, and
// the command ends with exit code 1. -> { accounts, left: [where] }
function wipeKeyflipData(ctx) {
  const names = profiles.list(ctx.configDir);
  const kept = {}; // account name -> the store's names of what was not deleted
  names.forEach(function (n) {
    const items = [n, longtoken.storeName(n)].filter((item) => {
      try {
        return ctx.store.delProfile(item) === false;
      } catch (e) {
        return true; // the Keychain is locked or gives no answer
      }
    });
    if (items.length) kept[n] = items;
  });
  try {
    fs.rmSync(ctx.configDir, { recursive: true, force: true });
  } catch (e) {
    /* told below */
  }
  const still = fs.existsSync(ctx.configDir) ? profiles.list(ctx.configDir) : null;
  const left = (still ? [ctx.configDir] : []).concat(
    // with the names of the items: the next reset no longer knows the account, so these are deleted by hand
    Object.keys(kept).map(
      (n) => 'the saved login of ' + n + ' (' + kept[n].map((i) => 'keyflip:' + i).join(', ') + ')',
    ),
  );
  if (left.length) {
    process.exitCode = 1;
    print('  ' + style.warn('⚠️') + ' some keyflip data could not be deleted and may hold logins: ' + left.join(', '));
  }
  return { accounts: names.filter((n) => !kept[n] && !(still || []).includes(n)).length, left: left };
}

// Sign the machine OUT of Claude across every surface selected in `opts`
// (cli / browser / desktop). Shared by `reset --logout`.
// Never wipes saved keyflip profiles — only clears the LIVE sessions. Returns the
// surfaces actually signed out, or null after fail(): the guard did not say go, and nothing was changed.
async function logoutSurfaces(ctx, opts) {
  opts = opts || {};
  const out = [];
  const closeApps = !!opts.closeApps;
  const napMs = function (ms) {
    return new Promise(function (r) {
      setTimeout(r, ms);
    });
  };

  // The desktop app first: only here the guard can still say no, so nothing is closed or signed out before it is asked.
  const desktop = !!(opts.desktop && ctx.appDataDir);
  const wasRunning = desktop && appctl.isDesktopAppUp(ctx.platform);
  // Before the first signal: a session that the person said no to cutting keeps everything open.
  const quits = wasRunning && appctl.canManageApp(ctx.platform);
  const kept = closeApps || quits ? await _desktoprestart.keptOpen(ctx, null) : null;
  if (kept) {
    fail('Nothing was closed: ' + kept + ', so nothing was signed out.');
    return null;
  }
  // The person agreed to closing it: opts.agreed (turnsAgreed), or, without it, whatever it does.
  const ask = Object.assign({ target: _guard.SIGNED_OUT }, opts.agreed || { cut: true });
  if (desktop) {
    let held = null;
    if (quits) {
      const quitRes = await quitClaudeApp(ctx, ask);
      if (quitRes && quitRes.held) held = quitRes.message;
      else await waitForQuit(ctx);
    } else {
      const other = _guard.newerChoice(ctx, Object.assign(guardOf(ctx), ask));
      held = other && other.reason;
    }
    if (held) {
      fail(held + ', so nothing was signed out. Run it again to sign out anyway.');
      return null;
    }
  }

  // CLI: with closeApps, first terminate every running Claude Code process, then
  // clear the live credential. A session of the desktop app is signalled only when the app was asked to go as well.
  if (opts.cli) {
    if (closeApps) {
      const mayClose = Object.assign(guardOf(ctx), desktop ? ask : null, { cut: true });
      const shut = await _guard.guarded(ctx, mayClose, function () {
        let killed = 0;
        (appctl.claudeInstances(ctx.home) || []).forEach(function (i) {
          if (i.entrypoint === 'claude-desktop' && !desktop) return;
          try {
            process.kill(i.pid, 'SIGTERM');
            killed++;
          } catch (e) {
            /* already gone */
          }
        });
        if (killed) print('  ' + style.ok('✓') + ' closed ' + killed + ' running Claude Code process(es).');
      });
      if (shut.answer !== 'go') {
        fail(shut.reason + ', so nothing was signed out. Run it again to sign out anyway.');
        return null;
      }
    }
    loginmod.cliLogout(ctx);
    print('  ' + style.ok('✓') + ' signed out of Claude Code (CLI).');
    out.push('cli');
  }

  // Browser: with closeApps, quit each Chromium browser first (so its Cookies DB
  // unlocks), then clear its claude.ai session — the Claude extension logs out with
  // it. Without closeApps we refuse while it runs (clearing a live DB can corrupt it).
  if (opts.browser && _browser.supported(ctx.platform)) {
    const browser = _browser;
    const list = browser.installed(ctx.home, { platform: ctx.platform });
    if (!list.length) print('  ' + style.dim('· no Chromium browser to sign out.'));
    for (let i = 0; i < list.length; i++) {
      const b = list[i];
      if (closeApps && browser.isRunning(b)) {
        browser.quit(b, exec.run);
        for (let t = 0; t < 24 && browser.isRunning(b); t++) {
          await napMs(250);
        } // let it exit
      }
      const r = browser.clearClaudeCookies(b, { force: closeApps || !!opts.forceBrowser });
      if (r.ok) {
        print(
          '  ' +
            style.ok('✓') +
            ' ' +
            (closeApps ? 'closed ' + b.name + ' + cleared its' : 'cleared ' + b.name) +
            ' claude.ai session.',
        );
        out.push('browser:' + b.id);
      } else if (r.reason === 'browser-running')
        print('  ' + style.warn('⏭') + ' ' + b.name + ' is running — quit it, then re-run to clear its session.');
      else print('  ' + style.warn('⚠️') + ' ' + b.name + ': ' + r.reason);
    }
  }

  // Desktop app: it was quit above; sign it out, and — for a full close — leave it CLOSED.
  if (desktop) {
    const signedOut = await _guard.guarded(ctx, Object.assign(guardOf(ctx), ask, { closed: true }), function () {
      return appauth.signOutApp(ctx);
    });
    if (signedOut.answer === 'go') {
      const r = signedOut.value;
      if (r.ok) {
        print('  ' + style.ok('✓') + ' ' + (closeApps ? 'closed and ' : '') + 'signed out of the Claude desktop app.');
        out.push('desktop');
      }
      if (!closeApps && wasRunning && appctl.canManageApp(ctx.platform)) appctl.openClaude(ctx.platform);
    } else if (signedOut.answer === 'stop') {
      print('  ' + style.warn('⚠️') + ' The Claude desktop app was not signed out. ' + signedOut.reason + '.');
    } else {
      print('  ' + style.warn('⚠️') + ' Close the Claude desktop app, then re-run to sign it out.');
    }
  }
  return out;
}

// `keyflip logout [--browser] [--desktop] [--close] [-y]` — sign OUT of the LIVE session(s) while
// KEEPING every saved account (a friendlier, discoverable front door than `reset --logout`).
async function cmdLogout(ctx, rest) {
  const browser = rest.indexOf('--browser') !== -1 || rest.indexOf('--all') !== -1;
  const desktop = rest.indexOf('--desktop') !== -1 || rest.indexOf('--all') !== -1;
  const closeApps = rest.indexOf('--close') !== -1;
  const forced = rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1 || rest.indexOf('--force') !== -1;
  const names = ['Claude Code (CLI)']
    .concat(browser ? ['browser claude.ai'] : [])
    .concat(desktop ? ['desktop app'] : []);
  const agreed = desktop ? await turnsAgreed(ctx, forced || JSON_MODE) : null;
  if (!forced && !JSON_MODE) {
    if (!process.stdin.isTTY) return fail('refusing to log out non-interactively — pass -y.');
    print(
      'Sign out of the live ' +
        names.join(' + ') +
        ' session(s)? Your saved keyflip accounts are KEPT — switch back anytime.',
    );
    if (!(await confirm('Continue? [y/N] '))) {
      print('Cancelled.');
      return;
    }
  }
  const out = await withLock(ctx, function () {
    return logoutSurfaces(ctx, {
      cli: true,
      browser: browser,
      desktop: desktop,
      closeApps: closeApps,
      agreed: agreed,
    });
  });
  if (!out) return; // fail() said why
  if (JSON_MODE) {
    jsonOut({ loggedOut: out });
    return;
  }
  if (!out.length) print(style.dim('Nothing live to sign out.'));
}

// `keyflip reset` — FACTORY reset: DELETE all keyflip data (saved accounts,
// providers, backups, history, runtime state) while keeping keyflip installed.
// `--soft` keeps your accounts and only clears runtime state (proxy/breaker/cache/
// logs) + routes Claude Code back to the subscription. `--logout [--no-desktop]`
// also signs OUT of the live surfaces (CLI + browser + desktop).
async function cmdReset(ctx, rest) {
  logmod.log('reset invoked');
  const force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;
  const logout = rest.indexOf('--logout') !== -1 || rest.indexOf('--signout') !== -1;
  const noDesktop = rest.indexOf('--no-desktop') !== -1;
  const soft = rest.indexOf('--soft') !== -1;
  const names = profiles.list(ctx.configDir);
  const proxyUp = proxy.isRunning(ctx);
  // The sign-out comes before anything is deleted: the guard can stop it, and its record of the last choice is among the
  // data that goes.
  const signOutOf = function (agreed) {
    return { cli: true, browser: true, desktop: !noDesktop, closeApps: true, agreed: agreed };
  };

  if (soft) {
    // Gentle: KEEP accounts; clear only runtime state + route back to subscription.
    const derived = uninstallmod.derivedStatePaths(ctx).filter(function (d) {
      return fs.existsSync(d.path);
    });
    const active = provider.readActive(ctx);
    const provName = active && active.name;
    if (!derived.length && !proxyUp && !provName && !logout) {
      print('Nothing to reset — keyflip is already at a clean state.');
      jsonOut({ reset: 'soft', keptAccounts: names.length });
      return;
    }
    print('Soft reset — KEEP your ' + names.length + ' account(s); clear only runtime state:');
    if (derived.length)
      print(
        '  • clear: ' +
          derived
            .map(function (d) {
              return d.name;
            })
            .join(', '),
      );
    if (proxyUp) print('  • stop the running failover proxy');
    if (provName) print('  • route Claude Code back to your subscription (was provider ' + provName + ')');
    if (logout)
      print(
        '  • sign out of the live session: CLI' +
          (ctx.platform === 'darwin' ? ' + browser' : '') +
          (noDesktop ? '' : ' + desktop'),
      );
    const agreed = logout && !noDesktop ? await turnsAgreed(ctx, force) : null;
    if (!force) {
      if (!process.stdin.isTTY) return fail('Re-run with --force to confirm the soft reset.');
      const ok = await confirm('\nProceed? [y/N] ');
      if (!ok) {
        print('Cancelled — nothing was changed.');
        return;
      }
    }
    const out = logout ? await logoutSurfaces(ctx, signOutOf(agreed)) : [];
    if (!out) return; // fail() said why
    if (proxyUp) {
      try {
        await proxy.stop(ctx);
        print('  ✓ stopped the proxy.');
      } catch (e) {
        /* ignore */
      }
    }
    if (provName) {
      try {
        provider.useOfficial(ctx);
        print('  ✓ routed Claude Code back to your subscription.');
      } catch (e) {
        /* ignore */
      }
    }
    derived.forEach(function (d) {
      try {
        fs.rmSync(d.path, { recursive: true, force: true });
      } catch (e) {
        /* ignore */
      }
    });
    if (derived.length) print('  ✓ cleared runtime state.');
    print(
      style.ok('✅') +
        ' Soft reset complete — your ' +
        names.length +
        ' account(s) are intact.' +
        (logout ? ' Signed out of: ' + (out.join(', ') || 'nothing') + '.' : ''),
    );
    jsonOut({ reset: 'soft', keptAccounts: names.length, loggedOut: out });
    return;
  }

  // DEFAULT = FACTORY reset: delete everything keyflip saved (app stays installed).
  let appCount = 0,
    backupCount = 0;
  try {
    appCount = fs.readdirSync(path.join(ctx.configDir, 'app')).length;
  } catch (e) {
    /* none */
  }
  try {
    backupCount = fs.readdirSync(path.join(ctx.configDir, 'backups')).length;
  } catch (e) {
    /* none */
  }
  // Logins of the other tools, and the copies that src/savedlogin.js kept, count too: they are deleted as well.
  const loginDirs = ['surfaces', 'browser-sessions', 'kept-logins'].filter(function (d) {
    try {
      return fs.readdirSync(path.join(ctx.configDir, d)).length > 0;
    } catch (e) {
      return false;
    }
  });
  if (!names.length && !appCount && !backupCount && !loginDirs.length && !logout) {
    print('Nothing to reset — keyflip has no saved data.');
    jsonOut({ reset: 'factory', wiped: false });
    return;
  }
  print(style.warn('Factory reset') + ' — DELETES all keyflip data (keyflip stays installed):');
  print(
    '  • accounts: ' +
      (names.length ? names.join(', ') : 'none') +
      '  · captured app logins: ' +
      appCount +
      '  · backups: ' +
      backupCount +
      '  · Keychain keyflip:*',
  );
  if (loginDirs.length) print('  • other saved logins, and copies of replaced ones: ' + loginDirs.join(', '));
  print('  • providers, usage history, proxy/breaker state, caches, logs');
  if (logout)
    print(
      '  • SIGN OUT of the live session: CLI' +
        (ctx.platform === 'darwin' ? ' + browser' : '') +
        (noDesktop ? '  (leaving the desktop app signed in)' : ' + the desktop app'),
    );
  if (logout && !noDesktop && ctx.appDataDir)
    print('  • the backup of the desktop login that this sign-out makes: it is deleted too, so no copy is left');
  print(
    'Not deleted: ~/.claude/projects history' +
      (logout ? '.' : '; your live Claude login stays (add --logout to sign out).'),
  );
  print(style.dim('(Keep your accounts and only clear runtime glitches instead:  keyflip reset --soft)'));

  const agreed = logout && !noDesktop ? await turnsAgreed(ctx, force) : null;
  if (!force) {
    if (!process.stdin.isTTY)
      return fail(
        'Re-run with --force to confirm the factory reset — this DELETES your saved accounts (or use --soft to keep them).',
      );
    const ok = await confirm('\nDelete all keyflip data? [y/N] ');
    if (!ok) {
      print('Cancelled — nothing was changed.');
      return;
    }
  }
  // The sign-out closes Claude, and a no to cutting its agents is part of the data: read it before that is deleted.
  const kept = logout ? await _desktoprestart.keptOpen(ctx, null) : null;
  if (kept) return fail('nothing was reset: ' + kept + '.');
  const out = logout ? await logoutSurfaces(ctx, signOutOf(agreed)) : [];
  if (!out) return; // fail() said why
  if (proxyUp) {
    try {
      await proxy.stop(ctx);
      print('  ✓ stopped the proxy.');
    } catch (e) {
      /* ignore */
    }
  }
  const { accounts: n, left } = wipeKeyflipData(ctx);
  // Also sweep keyflip's stray artifacts OUTSIDE configDir (browser Cookies backups).
  if (_browser.supported(ctx.platform)) {
    try {
      const browser = _browser;
      browser.installed(ctx.home, { platform: ctx.platform }).forEach(function (b) {
        try {
          fs.rmSync(b.cookies + '.keyflip-bak', { force: true });
        } catch (e) {
          /* none */
        }
      });
    } catch (e) {
      /* best-effort */
    }
  }
  if (!left.length) print('  ✓ deleted all keyflip data (' + n + ' account(s)) and swept stray backups.');
  print(
    (left.length ? style.warn('⚠️') + ' Factory reset not complete.' : style.ok('✅') + ' Factory reset complete.') +
      (logout ? ' Signed out of: ' + (out.join(', ') || 'nothing') + '.' : ''),
  );
  jsonOut({ reset: 'factory', wiped: !left.length, accountsDeleted: n, loggedOut: out });
}

// `keyflip uninstall` — remove keyflip from this machine (npm-global or install.sh
// layout, auto-detected). Keeps saved data unless --purge. Never touches the live
// Claude login (use `reset --logout` first) or a source checkout.
async function cmdUninstall(ctx, rest) {
  logmod.log('uninstall invoked');
  const force = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;
  const purge = rest.indexOf('--purge') !== -1;
  let purged = false;
  const binPath = process.argv[1] || '';
  let real = binPath;
  try {
    real = fs.realpathSync(binPath);
  } catch (e) {
    /* keep */
  }
  const method = uninstallmod.classifyInstall(real, ctx.platform);
  const plan = uninstallmod.planUninstall({ method: method, home: ctx.home, platform: ctx.platform });
  const names = profiles.list(ctx.configDir);

  print('Uninstall keyflip from this machine:');
  if (method === 'dev') {
    print(
      '  • running from a source checkout (' + path.dirname(path.dirname(real)) + ') — that folder is left untouched',
    );
  } else if (method === 'npm') {
    print('  • ' + plan.npm.cmd + ' ' + plan.npm.args.join(' '));
  } else {
    plan.files.forEach(function (f) {
      print('  • remove ' + f.label + ': ' + f.path);
    });
  }
  if (purge) {
    print('  • PURGE keyflip data: ' + names.length + ' account(s), providers, backups, Keychain keyflip:*');
  } else {
    print('  • keep saved keyflip data (accounts/providers/backups) — add --purge to delete it too');
  }
  print('Not touched: your Claude login (run `keyflip reset --logout` first to sign out), ~/.claude/projects.');
  if (method === 'dev' && !purge) {
    print('\nNothing to do (source checkout, no --purge).');
    jsonOut({ uninstalled: false, method: method, purged: false });
    return;
  }

  if (!force) {
    if (!process.stdin.isTTY) return fail('Re-run with --force to confirm the uninstall.');
    const ok = await confirm('\nProceed? [y/N] ');
    if (!ok) {
      print('Cancelled — nothing was changed.');
      return;
    }
  }

  // Data first, so it still succeeds even if removing our own files fails midway.
  if (purge) {
    const wiped = wipeKeyflipData(ctx);
    purged = !wiped.left.length;
    if (purged) print('  ✓ purged keyflip data (' + wiped.accounts + ' account(s)).');
  }

  if (method === 'npm') {
    const r = _child_process.spawnSync(plan.npm.cmd, plan.npm.args, { stdio: 'inherit' });
    if (r.error || r.status !== 0)
      print(
        style.warn(
          '⚠️ could not auto-remove the npm package — run it yourself: ' + plan.npm.cmd + ' ' + plan.npm.args.join(' '),
        ),
      );
    else print('  ✓ removed the npm global package.');
  } else if (method !== 'dev') {
    const failed = [];
    plan.files.forEach(function (f) {
      try {
        fs.rmSync(f.path, { recursive: true, force: true });
      } catch (e) {
        failed.push(f.path);
      }
    });
    if (failed.length) print(style.warn('⚠️ could not remove (delete manually): ' + failed.join(', ')));
    else print('  ✓ removed keyflip program files' + (ctx.platform === 'darwin' ? ' and apps' : '') + '.');
    if (plan.pathNote) print('  • ' + plan.pathNote);
  }

  print(
    style.ok('✅') + ' keyflip uninstalled.' + (purge ? '' : ' (Saved data kept — re-run with --purge to remove it.)'),
  );
  jsonOut({ uninstalled: true, method: method, purged: purged });
}

async function cmdList(ctx, rest) {
  const list = core.listProfiles(ctx);
  // One detection pass → the saved profile the app is on (by org), plus a fallback
  // label so an UNSAVED signed-in account still shows an email/org, not "unknown".
  let appActive = null,
    appDet = null,
    appNote = ''; // why the app's account is only a guess ('' = its login was read, or it has none)
  if (ctx.appDataDir) {
    appDet = appauth.detectAppAccount(ctx);
    const login = appauth.loginOf(ctx, appDet);
    appActive = login.profile || null;
    appNote = appauth.unconfirmedNote(ctx, login);
  }
  const appFallbackLabel = appActive
    ? null
    : appDet && (appDet.email || (appDet.org ? appDet.org.slice(0, 8) + '… (unsaved)' : null));
  // "app ✓" below means a RESTORABLE capture exists. This is the other question: is the
  // app itself signed in right now? (It needs its session cookie to re-mint the token
  // cache at launch, so a capture can be perfect and the app still show sign-in.)
  let liveApp = null;
  if (ctx.appDataDir) {
    try {
      liveApp = appauth.liveAppSession(ctx, {});
    } catch (e) {
      liveApp = null;
    }
  }
  // The server's verdict on the restored sign-in: session_stale_relogin latches mean the
  // app shows "Sign in again" even though the cookie jar looks healthy.
  let staleSt = null;
  if (ctx.appDataDir) {
    try {
      staleSt = _sessionage.staleRelogin(ctx, {});
    } catch (e) {
      staleSt = null;
    }
  }
  const withUsage = (rest || []).indexOf('--usage') !== -1;
  let infos = null;
  if (withUsage && list.length) {
    const activeEntry = list.filter(function (e) {
      return e.active;
    })[0];
    infos = await usagemod.usageForProfiles(
      ctx,
      list.map(function (e) {
        return e.name;
      }),
      { liveFor: activeEntry ? activeEntry.name : null, recordHistory: true },
    );
  }
  // Which account is each browser's claude.ai session on? The Claude Chrome
  // extension inherits that session, so this is the "browser (extension)" surface.
  // Best-effort, macOS only.
  const browserOrgs = {}; // org uuid -> [browser names]
  const browserSaved = {}; // account -> true when a saved browser session exists
  let browsersPresent = 0;
  const browsersUnread = {}; // why -> [browser names] whose account was not read: never reported as signed out
  const unreadBrowser = function (b, why) {
    (browsersUnread[why] = browsersUnread[why] || []).push(b.name);
  };
  if (_browser.supported(ctx.platform)) {
    try {
      const browser = _browser;
      const inst = browser.installed(ctx.home, { platform: ctx.platform });
      browsersPresent = inst.length;
      inst.forEach(function (b) {
        // A SAVED browser session (what `browser sync` restores) counts for `web ✓`, live or not.
        profiles.list(ctx.configDir).forEach(function (n) {
          if (browser.loadSession(ctx.configDir, n, b)) browserSaved[n] = true;
        });
        if (ctx.platform !== 'darwin' || process.env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1') {
          const ck = browser.readClaudeCookies(b, {
            onUnread: function () {
              unreadBrowser(b, 'the cookies could not be read');
            },
          });
          if (_browserswitch.signedIn(ck) && ck && ck.org) {
            (browserOrgs[ck.org] = browserOrgs[ck.org] || []).push(b.name);
          } else if (_browserswitch.signedIn(ck)) unreadBrowser(b, 'signed in, but the account could not be read');
        } else unreadBrowser(b, 'needs Keychain access, run `keyflip browser status`');
      });
    } catch (e) {
      /* best-effort */
    }
  }
  function browserFor(name) {
    const m = profiles.read(ctx.configDir, name) || {};
    const org = m.oauthAccount && m.oauthAccount.organizationUuid;
    return org && browserOrgs[org] ? browserOrgs[org] : null;
  }

  const refreshState = oauth.readRefreshState(ctx);
  if (JSON_MODE) {
    let dupRefusals;
    try {
      dupRefusals = _dupcred.refusals(ctx) || {};
    } catch {
      dupRefusals = {};
    }
    jsonOut({
      accounts: list.map(function (e) {
        const web = browserFor(e.name);
        const tok = oauth.tokenStatusForAccount(ctx, e.name, {
          isLive: !!e.active,
          refreshState: refreshState,
        });
        return {
          index: e.index,
          name: e.name,
          email: e.email || null,
          cliCaptured: capturedCliSafe(ctx, e.name),
          appCaptured: appauth.hasProfile(ctx, e.name),
          browserSignedIn: !!web,
          browsers: web || undefined,
          activeCli: !!e.active,
          activeApp: e.name === appActive,
          enabled: e.enabled !== false,
          duplicateOf: e.duplicateOf || (dupRefusals[e.name] && dupRefusals[e.name].owner) || null,
          usage: infos ? (infos[e.name] && infos[e.name].usage) || null : undefined,
          usageStatus: infos ? (infos[e.name] && infos[e.name].status) || null : undefined,
          usageReadAt: infos ? (infos[e.name] && infos[e.name].readAt) || null : undefined,
          usageHttpStatus: infos ? (infos[e.name] && infos[e.name].httpStatus) || null : undefined,
          usageNote: infos ? (infos[e.name] && infos[e.name].note) || null : undefined,
          usageReason: infos ? (infos[e.name] && infos[e.name].reason) || null : undefined,
          retryAt: infos ? (infos[e.name] && infos[e.name].retryAt) || null : undefined,
          lastGood: infos ? (infos[e.name] && infos[e.name].lastGood) || null : undefined,
          lastGoodAt: infos ? (infos[e.name] && infos[e.name].lastGoodAt) || null : undefined,
          tokenExpiresAt: tok.tokenExpiresAt,
          tokenKind: tok.tokenKind,
          lastRefresh: tok.lastRefresh,
        };
      }),
      activeCli: core.currentEmail(ctx) || null,
      activeApp: appActive ? profiles.email(ctx.configDir, appActive) || appActive : null,
      // Why activeApp / browserSignedIn are not a reading (no Keychain access, ...); null = they were read.
      activeAppUnconfirmed: appNote || null,
      browsersUnread: Object.keys(browsersUnread).length ? [].concat(...Object.values(browsersUnread)) : null,
      appSessionLive: liveApp ? !!liveApp.signedIn && !(staleSt && staleSt.stale) : null,
      appSessionExpires: liveApp && liveApp.expiresAt ? liveApp.expiresAt : null,
      appStaleRelogin:
        staleSt && staleSt.stale
          ? {
              at: staleSt.at,
              org: staleSt.org || null,
              profile: _sessionage.profileForOrg(ctx.configDir, staleSt.org) || null,
            }
          : undefined,
    });
    return;
  }
  print('Saved accounts (' + ctx.configDir + '):');
  if (!list.length) {
    print("  (none yet — log in in Claude, then run 'keyflip add')");
  } else {
    const anyBrowser = browsersPresent > 0;
    list.forEach(function (e) {
      const cli = capturedCliSafe(ctx, e.name);
      const app = appauth.hasProfile(ctx, e.name);
      const web = browserFor(e.name);
      const tok = oauth.tokenStatusForAccount(ctx, e.name, {
        isLive: !!e.active,
        refreshState: refreshState,
      });
      const now = [];
      if (e.active) now.push('CLI');
      if (e.name === appActive) now.push(appNote ? 'app (not confirmed)' : 'app');
      if (web) now.push('browser');
      let usageCol = '';
      if (infos) {
        const info = infos[e.name] || {};
        // Not read just now: the last reading says more than the word alone, with its age beside it.
        const last = info.status !== 'ok' && info.lastGood && info.lastGoodAt;
        usageCol =
          '   [' +
          (info.status === 'ok' ? usagemod.fmt(info.usage) : info.status || '?') +
          (last ? ', ' + oauth.formatDurationCompact(Date.now() - last) + ' ago: ' + usagemod.fmt(info.lastGood) : '') +
          ']';
      }
      print(
        ' ' +
          (now.length ? '→' : ' ') +
          ' [' +
          e.index +
          '] ' +
          (e.email || e.name) +
          '   [cli ' +
          (cli === null ? '?' : cli ? '✓' : '—') +
          ' | app ' +
          (app ? '✓' : '—') +
          (anyBrowser ? ' | web ' + (web || browserSaved[e.name] ? '✓' : '—') : '') +
          ']' +
          usageCol +
          '   ' +
          oauth.formatTokenStatusLine(tok, { isLive: !!e.active }) +
          (e.enabled === false ? '   [disabled]' : '') +
          (e.duplicateOf ? '   [duplicate of ' + e.duplicateOf + ']' : '') +
          (now.length ? '   ← active: ' + now.join(' + ') : ''),
      );
    });
  }
  print('');
  print(
    'Active — Claude Code: ' +
      (core.currentEmail(ctx) || 'not logged in') +
      (ctx.appDataDir
        ? '   ·   desktop app: ' +
          (appActive ? profiles.email(ctx.configDir, appActive) || appActive : appFallbackLabel || 'unknown') +
          (appNote ? '   ' + style.dim('(' + appNote + ')') : '') +
          (staleSt && staleSt.stale
            ? '   ' +
              style.warn(
                '⚠ claude.ai refused the saved sign-in (' +
                  staleSt.at.replace(/T.*$/, '') +
                  ') — it shows "Sign in again"',
              ) +
              '\n     Fix: sign in once in Claude as ' +
              (staleSt.profile ||
                _sessionage.profileForOrg(ctx.configDir, staleSt.org) ||
                appActive ||
                'this account') +
              ', then run: ' +
              style.bold(
                'keyflip add ' +
                  (staleSt.profile || _sessionage.profileForOrg(ctx.configDir, staleSt.org) || appActive),
              )
            : liveApp && !liveApp.signedIn && fs.existsSync(ctx.appDataDir || '')
              ? style.dim('  (signed out on disk — it will open on its sign-in screen; see `keyflip doctor`)')
              : '')
        : ''),
  );
  if (browsersPresent > 0) {
    const orgs = Object.keys(browserOrgs);
    const unread = Object.keys(browsersUnread).map(function (why) {
      return 'not checked (' + browsersUnread[why].join(', ') + '): ' + why;
    });
    if (!orgs.length) {
      print('Browser (Claude extension): ' + style.dim(unread.join('; ') || 'signed out of claude.ai'));
    } else {
      const orgLabel = function (o) {
        let lbl = o.slice(0, 8) + '…';
        profiles.list(ctx.configDir).forEach(function (n) {
          const m = profiles.read(ctx.configDir, n);
          if (m && m.oauthAccount && m.oauthAccount.organizationUuid === o) lbl = m.email || n;
        });
        return lbl;
      };
      const labels = orgs.map(function (o) {
        return orgLabel(o) + ' (' + browserOrgs[o].join(', ') + ')';
      });
      const activeEntry = list.filter(function (e) {
        return e.active;
      })[0];
      const activeOrg = activeEntry
        ? ((profiles.read(ctx.configDir, activeEntry.name) || {}).oauthAccount || {}).organizationUuid
        : null;
      const mismatch = activeOrg && orgs.indexOf(activeOrg) === -1;
      print(
        'Browser (Claude extension): ' +
          labels.join('; ') +
          (mismatch
            ? '   ' +
              style.warn(
                '⚠ differs from the active account — the extension may not connect (fix: keyflip browser logout)',
              )
            : '') +
          (unread.length ? '   ' + style.dim(unread.join('; ')) : ''),
      );
    }
  }
}

// H3: git-backed versioning of keyflip's config/state (never secrets). history/undo/restore.
async function cmdVersion(ctx, rest) {
  const vcs = _vcs;
  const sub = rest[0];
  if (sub === 'on' || sub === 'enable') {
    const ok = vcs.enable(ctx);
    print(
      ok
        ? style.ok('✅') +
            ' versioning ON — every change is committed to ' +
            ctx.configDir +
            '/.git (secrets excluded).'
        : style.warn('·') + ' could not enable versioning (is git installed?).',
    );
    return;
  }
  if (sub === 'off' || sub === 'disable') {
    vcs.disable(ctx);
    print(style.ok('✅') + ' versioning OFF (history kept; re-enable: keyflip versioning on).');
    return;
  }
  const enabled = vcs.isEnabled(ctx),
    repo = vcs.isRepo(ctx);
  const gap = vcs.missed(ctx);
  const still = gap ? { standsStill: gap } : {};
  if (JSON_MODE) {
    jsonOut({ versioning: Object.assign({ enabled: enabled, repo: repo, git: vcs.gitAvailable() }, still) });
    return;
  }
  print(
    'Versioning: ' +
      (enabled ? style.ok('on') : style.warn('off')) +
      (repo ? '   (' + ctx.configDir + '/.git)' : vcs.gitAvailable() ? '' : '   (git not installed)'),
  );
  if (gap) print(style.warn('⚠') + ' the history stands still: ' + gap.why);
  const hist = vcs.log(ctx, 8);
  if (hist.length) {
    print('Recent changes:');
    hist.forEach(function (h) {
      print('  ' + h.ref + '  ' + h.date.slice(0, 16).replace('T', ' ') + '  ' + h.subject.replace(/^keyflip: /, ''));
    });
    print(
      '\nUndo the last: ' +
        style.bold('keyflip undo') +
        '   ·   restore a point: ' +
        style.bold('keyflip restore <ref>'),
    );
  } else if (repo) print('  (no changes recorded yet)');
}

function cmdHistory(ctx, rest) {
  const vcs = _vcs;
  const n = parseInt(rest[0], 10) || 20;
  const hist = vcs.readLog(ctx, n);
  const gap = vcs.missed(ctx);
  if (JSON_MODE) {
    jsonOut(Object.assign({ history: hist }, gap ? { standsStill: gap } : {}));
    return;
  }
  if (!hist.length) {
    print(vcs.isRepo(ctx) ? 'No changes recorded yet.' : 'Versioning is not set up yet (keyflip versioning on).');
    return;
  }
  if (gap) print(style.warn('⚠') + ' newer changes are not in this list: ' + gap.why);
  hist.forEach(function (h) {
    print('  ' + h.ref + '  ' + h.date.slice(0, 16).replace('T', ' ') + '  ' + h.subject.replace(/^keyflip: /, ''));
  });
  print(
    '\nUndo the last: ' + style.bold('keyflip undo') + '   ·   restore a point: ' + style.bold('keyflip restore <ref>'),
  );
}

function cmdUndo(ctx) {
  const r = _vcs.undo(ctx);
  if (!r.ok)
    return fail(
      'cannot undo: ' + (r.reason === 'nothing-to-undo' ? 'no earlier state recorded' : r.reason || 'unknown'),
    );
  print(style.ok('✅') + ' undid the last change (a revert was recorded — see keyflip history).');
  jsonOut({ undone: true });
}

function cmdRestore(ctx, rest) {
  const ref = rest[0];
  if (!ref) return fail('usage: keyflip restore <ref>   (list refs with: keyflip history)');
  const r = _vcs.restore(ctx, ref);
  if (!r.ok)
    return fail('restore failed: ' + (r.reason || 'unknown') + (r.detail ? ' (' + String(r.detail).trim() + ')' : ''));
  print(style.ok('✅') + ' restored keyflip state to ' + ref + '.');
  jsonOut({ restored: ref });
}

/**
 * Main CLI entry point: parses arguments and dispatches to the appropriate command handler.
 * @param {string[]} argv - Command-line arguments (without node and script path).
 * @returns {Promise<void>}
 */
function cmdToggleEnabled(ctx, rest, enabled) {
  const arg = rest[0];
  if (!arg) return fail('usage: keyflip ' + (enabled ? 'enable' : 'disable') + ' <name|number>');
  const name = core.resolveProfile(ctx, arg);
  if (!name) return fail("no such account: '" + arg + "'");
  core.setProfileEnabled(ctx, name, enabled);
  logmod.log((enabled ? 'enabled' : 'disabled') + ' profile ' + name);
  if (JSON_MODE) {
    jsonOut({ name: name, enabled: enabled });
    return;
  }
  print(
    style.ok('✅') +
      ' ' +
      name +
      ' is now ' +
      (enabled ? 'enabled' : 'disabled (skipped in auto-rotation and proxy failover)') +
      '.',
  );
}

async function cmdLaunchCmd(ctx, rest) {
  const positional = [];
  let surfaceId = 'claude';
  let shell = null;
  let prepare = false;
  let extraArgs = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--') {
      extraArgs = rest.slice(i + 1);
      break;
    }
    if (a === '--surface' && rest[i + 1]) {
      surfaceId = rest[++i];
    } else if (a.indexOf('--surface=') === 0) {
      surfaceId = a.slice(10);
    } else if (a === '--shell' && rest[i + 1]) {
      shell = rest[++i];
    } else if (a.indexOf('--shell=') === 0) {
      shell = a.slice(8);
    } else if (a === '--prepare') {
      prepare = true;
    } else if (a[0] !== '-') {
      positional.push(a);
    }
  }
  const arg = positional[0];
  if (!arg)
    return fail(
      'usage: keyflip launch-cmd <name|number> [--surface claude|codex|grok|qwen|kimi|hermes|droid|amp|kilocode|command-code] [--shell posix|powershell] [--prepare]',
    );
  const resolved = core.resolveProfile(ctx, arg) || arg;
  let out;
  const build = () =>
    session.launchCommand(ctx, resolved, {
      surface: surfaceId,
      args: extraArgs,
      prepare: prepare,
      onNote: saySessionNote,
    });
  try {
    out = prepare ? await withLock(ctx, build) : build(); // --prepare can save a login that the last session left
  } catch (e) {
    return fail(e && e.message ? e.message : String(e));
  }
  if (JSON_MODE) {
    jsonOut(out);
    return;
  }
  if (shell === 'powershell' || shell === 'pwsh') {
    print(out.powershell);
  } else if (shell === 'posix' || shell === 'sh' || shell === 'bash' || shell === 'zsh') {
    print(out.posix);
  } else {
    print(ctx.platform === 'win32' ? out.powershell : out.posix);
  }
}

// `<command> --help` / `-h` must only ever print help. Commands below answer it themselves (richer help),
// or hand their remaining arguments to another program, where `-h` belongs to that program:
// for those only a help flag in FIRST position counts, and nothing after `--` ever does.
const OWN_HELP_COMMANDS = [
  'hook',
  'agent',
  'conv',
  'conversations',
  'handoff',
  'refresh',
  'instance',
  'inst',
  'claude-profiles',
  'clp',
];
const PASSTHROUGH_COMMANDS = ['run', 'failover', 'swarm', 'launch-cmd', 'launch-command'];
const HELP_FLAGS = ['--help', '-h'];

// Arguments up to a bare `--`: what keyflip itself is being asked, as opposed to what it forwards.
function ownArgs(rest) {
  const dd = rest.indexOf('--');
  return dd === -1 ? rest : rest.slice(0, dd);
}

// What answers --dry-run with a plan: the whole command (true) or only these first words of it. Every other command would
// ignore the flag and act, `keyflip reset -y --dry-run` included, so it does nothing and says so (refusesDryRun).
const DRY_RUN = {
  add: true,
  agent: ['rehearse'],
  amp: ['switch', 'use', 'restore'],
  antigravity: ['switch', 'use'],
  autoswitch: ['plan'], // only shows, always
  chatgpt: ['switch', 'use', 'backups', 'backup'],
  commandcode: ['switch', 'use', 'restore'],
  consolidate: true,
  // Its query may hold any word; what writes is index, forget, pull, transfer, export and the like.
  conv: ['search', 'context', 'show', 'get', 'status', 'list', 'verify', 'capabilities'],
  droid: ['switch', 'use', 'restore'],
  failover: ['setup', 'run', 'resume'],
  grok: ['switch', 'use', 'restore'],
  hermes: ['switch', 'use', 'restore'],
  'import-env': true,
  kilocode: ['switch', 'use', 'restore'],
  kimi: ['switch', 'use', 'restore'],
  kiro: ['switch', 'use'],
  'launch-cmd': true, // hands its arguments on, as `run` and `swarm` do
  launcher: ['alfred'],
  migrate: ['import'],
  next: true,
  qwen: ['switch', 'use', 'restore'],
  run: true,
  sessions: ['share'],
  skill: ['add', 'sync'],
  swarm: true,
  switch: true,
};
function refusesDryRun(cmd, rest) {
  const own = ownArgs(rest);
  const entry = _commands.get(cmd); // null: an account name, that is a switch, or no command at all
  if (!entry || own.indexOf('--dry-run') === -1) return false;
  const has = Object.hasOwn(DRY_RUN, entry.name) ? DRY_RUN[entry.name] : [];
  if (has === true || has.indexOf(rest[0]) !== -1) return false;
  if (entry.name === 'conv' && own.some((a) => a === '--rescrub' || a === '--import-vectors')) return false;
  failUsage(
    '`keyflip ' +
      cmd +
      '` has no --dry-run' +
      ', so nothing was done' +
      (cmd === 'autoswitch'
        ? '; to see what it would decide: keyflip autoswitch plan'
        : has.length
          ? '; it has one for: ' + has.join(', ')
          : ''),
  );
  return true;
}

// True when the catalog answers: keyflip prints help and does nothing else.
function helpRequested(cmd, rest) {
  if (typeof cmd !== 'string' || OWN_HELP_COMMANDS.indexOf(cmd) !== -1) return false;
  const args = ownArgs(rest);
  if (PASSTHROUGH_COMMANDS.indexOf(cmd) !== -1) return args.length > 0 && HELP_FLAGS.indexOf(args[0]) !== -1;
  return args.some(function (a) {
    return HELP_FLAGS.indexOf(a) !== -1;
  });
}

// A command that prints its own help: let it, but skip the startup writes (migrations, update check).
function ownHelpRequested(cmd, rest) {
  return (
    OWN_HELP_COMMANDS.indexOf(cmd) !== -1 &&
    ownArgs(rest).some(function (a) {
      return HELP_FLAGS.indexOf(a) !== -1;
    })
  );
}

// One command's usage line and description from the catalog; the full reference for anything else
// (an unknown word may be an account name — asking it for help must never switch to it).
function printCommandHelp(cmd) {
  const entry = _commands.get(cmd);
  if (!entry) return usage();
  print(entry.usage);
  print('');
  print(entry.desc);
  print('');
  print('Full reference: keyflip help');
}

async function main(argv, injectedCtx) {
  // Global flags, valid anywhere before `--`.
  const ddIdx = argv.indexOf('--');
  const head = ddIdx === -1 ? argv : argv.slice(0, ddIdx);
  const tail = ddIdx === -1 ? [] : argv.slice(ddIdx);
  JSON_MODE = head.indexOf('--json') !== -1;
  const debug = head.indexOf('--debug') !== -1;
  argv = head
    .filter(function (a) {
      return a !== '--json' && a !== '--debug';
    })
    .concat(tail);

  const cmd = argv[0];
  const rest = argv.slice(1);
  KEYCHAIN_MARK = _keychainwait.mark();
  _desktoprestart.asidesOfRun.length = 0;
  sayUnreadKeychainOnExit();
  // Before anything is created, opened, logged or migrated: asking for help changes nothing.
  if (helpRequested(cmd, rest)) {
    printCommandHelp(cmd);
    return;
  }
  if (refusesDryRun(cmd, rest)) return;
  const ctx = injectedCtx || createContext();
  if (!injectedCtx) ctx._cliEntry = true;
  if (cmd === 'hook' && rest[0] === 'desktop-notice') {
    try {
      await cmdHookDesktopNotice(ctx, rest.slice(1));
    } catch {
      /* hook fast-path never throws */
    }
    return;
  }
  // Honor config ui.color=false (hard-disable color, like NO_COLOR). Re-made here because ctx —
  // and thus config — isn't available when the module-level `style` is first created. Only disables.
  try {
    if (_cfg.get(ctx, 'ui.color') === false) style = _styleModule.make(process.stdout, { color: false });
  } catch (e) {
    /* keep the default style */
  }
  logmod.init(ctx.configDir, debug);
  // H3: a descriptive label for the auto-version commit.
  ctx._vcsLabel = vcsLabel(cmd, rest);
  const helpOnly = ownHelpRequested(cmd, rest);
  if (!helpOnly) {
    try {
      _migrations.runMigrations(ctx);
    } catch (e) {
      /* never blocks startup */
    }
  }
  // Which command it was, by its catalog name: `keyflip <account>` counts as `switch`, never by the account.
  // A --dry-run promises to write nothing, so it is not counted.
  const entry = _commands.get(cmd);
  const named = entry ? entry.name : cmd !== undefined && core.resolveProfile(ctx, cmd) ? 'switch' : null;
  const counted = helpOnly || ownArgs(rest).indexOf('--dry-run') !== -1 ? null : named;
  if (counted) _callcount.called(ctx, 'cli', counted);
  try {
    await dispatch(ctx, cmd, rest);
  } catch (e) {
    fail(e && e.message ? e.message : String(e));
  }
  if (counted && process.exitCode) _callcount.failed(ctx, 'cli', counted);
  // Passive update notice — after the command; never for --json/menu/upgrade/clean.
  // Skip the passive update fetch for machine/interactive/long-lived commands: it
  // would corrupt the MCP stdio stream, delay `run`/`mcp` exit on a slow network,
  // or print a stray line during a destructive/JSON op.
  const NO_NOTICE = [
    'menu',
    'menubar',
    'launcher',
    'upgrade',
    'reset',
    'uninstall',
    'setup',
    'onboard',
    'login',
    'mcp',
    'run',
    'autoswitch',
    'failover',
    'install-skill',
    'statusline',
    'send',
    'panel',
    'agents',
    'foreign',
    'fleet',
    'swarm',
    'ui',
    'kiro',
    'hook',
    'agent',
    'quota',
    'pools',
    'pace',
    'limit',
    'exceptions',
  ];
  const skipNotice = JSON_MODE || helpOnly || cmd === undefined || NO_NOTICE.indexOf(cmd) !== -1;
  if (!skipNotice) {
    try {
      await update.maybeNotify(ctx, VERSION);
    } catch (e) {
      /* ignore */
    }
  }
}

async function dispatch(ctx, cmd, rest) {
  // Paywall gate (a NO-OP unless KEYFLIP_LICENSING is enabled) — one central check maps the command to
  // its tier and blocks it with a clear upgrade message when the license is insufficient.
  try {
    _lic.requireForName(ctx, cmd);
    const grace = _lic.graceNotice(ctx, cmd);
    if (grace) process.stderr.write(grace + '\n');
  } catch (e) {
    if (e && e.code === 'LICENSE_REQUIRED') return fail(e.message);
    throw e;
  }
  {
    switch (cmd) {
      case undefined:
        if (!process.stdin.isTTY) {
          usage();
          return;
        }
        return _menu.runMenu(ctx);
      case 'menu': // hidden: used by the launcher app; same as bare `keyflip`
        return _menu.runMenu(ctx);
      case 'add':
        return withLock(ctx, function () {
          return cmdAdd(ctx, rest);
        });
      case 'setup':
        return withLock(ctx, function () {
          return cmdSetup(ctx, rest);
        });
      case 'onboard':
        return withLock(ctx, function () {
          return cmdOnboard(ctx, rest);
        });
      case 'login':
        return withLock(ctx, function () {
          return cmdLogin(ctx, rest);
        });
      case 'logout':
        return cmdLogout(ctx, rest);
      case 'list':
        return cmdList(ctx, rest);
      case 'status':
        return cmdStatus(ctx, rest);
      case 'next':
        return withLock(ctx, function () {
          return cmdNext(ctx, rest);
        });
      case 'switch':
        // The spelled-out form of `keyflip <account>`. Only an account goes here, never another command's name.
        if (!core.resolveProfile(ctx, rest[0]))
          return fail(
            rest[0] ? "no such account: '" + rest[0] + "' (see: keyflip list)" : 'usage: keyflip switch <account>',
          );
        return withLock(ctx, function () {
          return cmdSwitch(ctx, rest);
        });
      case 'remove':
        return withLock(ctx, async function () {
          const n = core.resolveProfile(ctx, rest[0]);
          if (!n) return fail("no such account: '" + (rest[0] || '') + "'");
          // Never yank the account out from under what is using it.
          const em = profiles.email(ctx.configDir, n);
          const used = rest.indexOf('--force') === -1 ? core.removalBlocker(ctx, n) : null;
          if (used) return fail(used + ', or pass --force.');
          // Deleting a credential is IRREVERSIBLE — confirm unless forced. Non-interactive without a
          // flag fails closed rather than silently destroying an account.
          const forced = rest.indexOf('--force') !== -1 || rest.indexOf('-y') !== -1 || rest.indexOf('--yes') !== -1;
          if (!forced && !JSON_MODE) {
            if (!process.stdin.isTTY)
              return fail(
                "refusing to delete '" +
                  n +
                  "'" +
                  (em ? ' (' + em + ')' : '') +
                  ' non-interactively — pass --force to confirm.',
              );
            if (
              !(await confirm(
                'Delete account ' + style.bold(n) + (em ? ' (' + em + ')' : '') + '? ' + core.REMOVAL + ' [y/N] ',
              ))
            ) {
              print('Cancelled.');
              return;
            }
          }
          const gone = core.removeProfile(ctx, n);
          logmod.log('removed profile ' + n);
          print('🗑  removed: ' + n);
          if (gone.stays.length) print(style.warn('·') + ' still on this machine:');
          gone.stays.forEach((s) => print('    ' + s.path + style.dim('  (' + s.why + ')')));
          jsonOut({ removed: n, stays: gone.stays });
        });
      case 'provider':
        return cmdProvider(ctx, rest);
      case 'use':
        return withLock(
          ctx,
          function () {
            return cmdProviderUse(ctx, rest[0]);
          },
          'provider',
        );
      case 'speedtest':
        return cmdSpeedtest(ctx, rest);
      case 'doctor':
        return cmdDoctor(ctx, rest);
      case 'freshness':
      case 'age':
        return cmdFreshness(ctx, rest);
      case 'scrub-history':
        return cmdScrubHistory(ctx, rest);
      case 'secrets':
        // Reading the findings is read-only; writing a rule mutates versioned state, so it takes the
        // mutex and H3 commits the policy file right after (paths + kinds only, never a value).
        return ['tolerate', 'untolerate'].indexOf(rest[0]) !== -1
          ? withLock(
              ctx,
              function () {
                return cmdSecrets(ctx, rest);
              },
              'secrets',
            )
          : cmdSecrets(ctx, rest);
      case 'chains':
        return cmdChains(ctx, rest);
      case 'test':
        return cmdTest(ctx, rest);
      case 'usage':
        return cmdUsage(ctx, rest);
      case 'pools': {
        const poolsIo = {
          JSON_MODE: JSON_MODE,
          jsonOut: jsonOut,
          print: print,
          fail: fail,
          failUsage: failUsage,
          setExitCode: function (c) {
            process.exitCode = c;
          },
        };
        return rest[0] === 'record'
          ? withLock(
              ctx,
              function () {
                return _pools.runCli(ctx, rest, poolsIo);
              },
              'pool-records',
            )
          : _pools.runCli(ctx, rest, poolsIo);
      }
      case 'quota':
        return rest[0] === 'record'
          ? withLock(
              ctx,
              function () {
                return _quotatable.runCli(ctx, rest, {
                  JSON_MODE: JSON_MODE,
                  jsonOut: jsonOut,
                  print: print,
                  fail: fail,
                });
              },
              'quota-records',
            )
          : _quotatable.runCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
      case 'exceptions':
        return _exceptions.runCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
      case 'backup':
        return withLock(ctx, function () {
          return cmdBackup(ctx, rest);
        });
      case 'share':
        return cmdShare(ctx, rest);
      case 'mcpreg':
        return withLock(ctx, function () {
          return cmdMcpreg(ctx, rest);
        });
      case 'gateway':
        return withLock(
          ctx,
          function () {
            return cmdGateway(ctx, rest);
          },
          'claude-desktop',
        );
      case 'desktop':
        if (rest[0] === 'resume-pending') {
          // A plain read takes no lock: a switch that holds it must answer `switching: true`, not a
          // lock error, and a read must not make a config commit. Only --ack mutates, so only it locks;
          // a usage error is rejected before either path so it never takes the lock or commits config.
          const parsed = parseDesktopResumeArgs(rest);
          if (parsed.error) return cmdDesktopResumePending(ctx, rest, parsed);
          if (parsed.acks.length) {
            return withLock(
              ctx,
              function () {
                return cmdDesktopResumePending(ctx, rest, parsed);
              },
              'claude-desktop',
            );
          }
          return cmdDesktopResumePending(ctx, rest, parsed);
        }
        if (rest[0] === 'gateway-experimental') {
          return withLock(
            ctx,
            function () {
              return cmdGateway(ctx, ['use', rest[1], '--experimental']);
            },
            'claude-desktop',
          );
        }
        return fail(
          'usage: keyflip desktop <resume-pending [--json] [--ack <id>...] | gateway-experimental <provider>>',
        );
      case 'sync':
        return cmdSync(ctx, rest);
      case 'group':
      case 'groups':
        return rest[0] === 'tag' || rest[0] === 'untag'
          ? withLock(ctx, function () {
              return cmdGroup(ctx, rest);
            })
          : cmdGroup(ctx, rest);
      case 'budget':
        return rest[0] === 'set' || rest[0] === 'clear' || budgetkeys.writes(rest)
          ? withLock(ctx, function () {
              return cmdBudget(ctx, rest);
            })
          : cmdBudget(ctx, rest);
      case 'api':
        // add/set/remove write the state file (set also rewrites it) and add may write the
        // credential store; the reads do not.
        return rest[0] === 'add' || rest[0] === 'set' || rest[0] === 'remove'
          ? withLock(ctx, function () {
              return cmdApi(ctx, rest);
            })
          : cmdApi(ctx, rest);
      case 'llm':
        // `set`/`off` write config.json; `status`/`test` do not.
        return rest[0] === 'set' || rest[0] === 'off' || rest[0] === 'reset'
          ? withLock(ctx, function () {
              return cmdLlm(ctx, rest);
            })
          : cmdLlm(ctx, rest);
      case 'import-env':
        return withLock(ctx, function () {
          return cmdImportEnv(ctx, rest);
        });
      case 'shell-init':
        return cmdShellInit(rest);
      case 'notify':
        return rest[0] === 'set' || rest[0] === 'off'
          ? withLock(ctx, function () {
              return cmdNotify(ctx, rest);
            })
          : cmdNotify(ctx, rest);
      case 'run-job':
        return cmdRunJob(ctx, rest);
      case 'jobs':
        return rest[0] === 'clear'
          ? withLock(ctx, function () {
              return cmdJobs(ctx, rest);
            })
          : cmdJobs(ctx, rest);
      case 'fanout':
      case 'fan-out':
        return cmdFanout(ctx, rest);
      case 'cost':
        return cmdCost(ctx, rest);
      case 'team':
        return cmdTeam(ctx, rest);
      case 'policy':
        return ['allow', 'deny', 'remove', 'rm', 'default'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdPolicy(ctx, rest);
            })
          : cmdPolicy(ctx, rest);
      case 'vault':
        return rest[0] === 'use' || rest[0] === 'off'
          ? withLock(ctx, function () {
              return cmdVault(ctx, rest);
            })
          : cmdVault(ctx, rest);
      case 'post':
        return cmdPost(ctx, rest);
      case 'route':
        return rest[0] === 'set' || rest[0] === 'clear' || rest[0] === 'arbitrage'
          ? withLock(ctx, function () {
              return cmdRoute(ctx, rest);
            })
          : cmdRoute(ctx, rest);
      case 'cache':
        return rest[0] === 'purge'
          ? withLock(ctx, function () {
              return cmdCache(ctx, rest);
            })
          : cmdCache(ctx, rest);
      case 'swarm':
        return rest[0] === 'drain' || rest[0] === 'trust' || rest[0] === 'untrust'
          ? withLock(ctx, function () {
              return cmdSwarm(ctx, rest);
            })
          : cmdSwarm(ctx, rest);
      case 'license':
        return rest[0] === 'activate' || rest[0] === 'deactivate' || rest[0] === 'trial'
          ? withLock(ctx, function () {
              return cmdLicense(ctx, rest);
            })
          : cmdLicense(ctx, rest);
      case 'config':
        return rest[0] === 'set' || rest[0] === 'unset'
          ? withLock(
              ctx,
              function () {
                return cmdConfig(ctx, rest);
              },
              'config',
            )
          : cmdConfig(ctx, rest);
      case 'ui':
        return cmdUi(ctx, rest);
      case 'surfaces':
        return cmdSurfaces(ctx, rest);
      case 'codexbar':
        return cmdCodexbar(ctx, rest);
      case 'brain':
        return cmdBrain(ctx, rest);
      case 'versioning':
        return cmdVersion(ctx, rest);
      case 'history':
        return cmdHistory(ctx, rest);
      case 'log':
      case 'auditlog':
        return cmdAuditLog(ctx, rest);
      case 'undo':
        // The general lock: undo rewrites the files that every other command changes under it.
        return withLock(ctx, function () {
          return cmdUndo(ctx);
        });
      case 'restore':
        return withLock(ctx, function () {
          return cmdRestore(ctx, rest);
        });
      case 'handover':
        return cmdHandover(ctx, rest);
      case 'consolidate':
        return cmdConsolidate(ctx, rest);
      case 'refresh':
        return cmdRefresh(ctx, rest).then(async function (rc) {
          // The scheduled pass (--all --due, every 15 min) also runs keyflip's quota agent once an hour:
          // read every pool, keep the history line, raise or close the pool exceptions. Measures only.
          if (
            rest.indexOf('--all') !== -1 &&
            rest.indexOf('--due') !== -1 &&
            process.env.KEYFLIP_POOLS_WATCH !== 'off'
          ) {
            try {
              await _pools.watchIfDue(ctx);
            } catch (e) {
              /* the quota agent must never fail the token refresh */
            }
          }
          return rc;
        });
      case 'verify':
        return cmdVerify(ctx, rest);
      case 'health':
        return cmdHealth(ctx, rest);
      case 'state':
        return cmdState(ctx, rest);
      case 'pace':
        return _pacecli.paceCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
      case 'limit':
        return _limitcli.limitCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
      case 'daemon':
        return _daemoncli.daemonCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
      case 'renew':
        return cmdRenew(ctx, rest);
      case 'restore-capture':
        return cmdRestoreCapture(ctx, rest);
      case 'memory':
        return rest[0] === 'remove' || rest[0] === 'rm'
          ? withLock(ctx, function () {
              return cmdMemory(ctx, rest);
            })
          : cmdMemory(ctx, rest);
      case 'dream':
        return cmdDream(ctx, rest);
      case 'recall':
        return cmdRecall(ctx, rest);
      case 'conv':
      case 'conversations':
        return cmdConv(ctx, rest);
      case 'settings':
        return rest[0] === 'set' || rest[0] === 'unset'
          ? withLock(
              ctx,
              function () {
                return cmdSettings(ctx, rest);
              },
              'claude-settings',
            )
          : cmdSettings(ctx, rest);
      case 'retention':
        return cmdRetention(ctx, rest);
      case 'statusline':
        return rest[0] === 'install' || rest[0] === 'uninstall' || rest[0] === 'remove'
          ? withLock(
              ctx,
              function () {
                return cmdStatusline(ctx, rest);
              },
              'claude-settings',
            )
          : cmdStatusline(ctx, rest);
      case 'panel':
        return cmdPanel(ctx, rest);
      case 'menubar':
        return cmdMenubar(ctx, rest);
      case 'launcher':
        return cmdLauncher(ctx, rest);
      case 'foreign':
        return cmdForeign(ctx, rest);
      // ---- Wave 4: Context Layer (portable project memory in .keyflip/) ----
      case 'context':
      case 'ctx':
        // `.keyflip/` is project-dir state (not configDir). `context sync mode` is the one
        // mutation that touches configDir-independent files; cmdContext takes no configDir lock.
        return cmdContext(ctx, rest);
      case 'rules':
        return rest[0] === 'import' || (rest[0] === 'emit' && rest.indexOf('--write') !== -1)
          ? withLock(ctx, function () {
              return cmdRules(ctx, rest);
            })
          : cmdRules(ctx, rest);
      case 'checkpoint':
      case 'checkpoints':
        return rest[0] === 'create' || rest[0] === 'save'
          ? withLock(ctx, function () {
              return cmdCheckpoint(ctx, rest);
            })
          : cmdCheckpoint(ctx, rest);
      case 'handoff':
        return cmdHandoff(ctx, rest);
      case 'fleet':
        return rest[0] === 'push' || rest[0] === 'collect'
          ? withLock(ctx, function () {
              return cmdFleet(ctx, rest);
            })
          : cmdFleet(ctx, rest);
      case 'sessions':
        return cmdSessions(ctx, rest);
      case 'threads':
        // Browsing a thread is read-only; naming one, linking one, or writing its mirror takes the
        // mutex, so a thread file can never be half-written by a racing switch — and H3 versions the
        // pointer change right after (the mirror itself is git-ignored, so nothing but metadata lands).
        return ['create', 'add', 'remove', 'rm', 'drop', 'delete', 'mirror', 'unmirror'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdThreads(ctx, rest);
            })
          : cmdThreads(ctx, rest);
      case 'resume':
        return cmdResume(ctx, rest);
      case 'send':
        return cmdSend(ctx, rest);
      case 'cowork':
        return cmdCowork(ctx, rest);
      case 'chat':
        return cmdChat(ctx, rest);
      case 'browser':
        return cmdBrowser(ctx, rest);
      case 'kiro':
        return ['capture', 'save', 'switch', 'use', 'import', 'remove', 'rm'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdKiro(ctx, rest);
            })
          : cmdKiro(ctx, rest);
      case 'commandcode':
      case 'command-code':
        return ['capture', 'save', 'switch', 'use', 'restore', 'remove', 'rm'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdCommandCode(ctx, rest);
            })
          : cmdCommandCode(ctx, rest);
      case 'grok':
      case 'qwen':
      case 'kimi':
      case 'hermes':
      case 'droid':
      case 'amp':
      case 'kilocode':
        return ['capture', 'save', 'switch', 'use', 'restore', 'remove', 'rm'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdCliSurface(ctx, cmd, rest);
            })
          : cmdCliSurface(ctx, cmd, rest);
      case 'qoder':
        return ['capture', 'save', 'switch', 'use', 'remove', 'rm'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdQoder(ctx, rest);
            })
          : cmdQoder(ctx, rest);
      case 'antigravity':
      case 'agy':
        return ['capture', 'save', 'switch', 'use', 'remove', 'rm'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdAntigravity(ctx, rest);
            })
          : cmdAntigravity(ctx, rest);
      case 'chatgpt':
      case 'codex':
        return ['capture', 'save', 'switch', 'use', 'remove', 'rm', 'refresh'].indexOf(rest[0]) !== -1
          ? withLock(ctx, function () {
              return cmdChatGPT(ctx, rest);
            })
          : cmdChatGPT(ctx, rest);
      case 'instance':
      case 'inst':
        return cmdInstance(ctx, rest);
      // Backward compat alias for claude-profiles
      case 'claude-profiles':
      case 'clp':
        return cmdClaudeProfilesCompat(ctx, rest);
      case 'skill':
        return cmdSkill(ctx, rest);
      case 'proxy':
        return cmdProxy(ctx, rest);
      case 'cooldown':
        return cmdCooldown(ctx, rest);
      case 'tier':
      case 'tiers':
        return cmdTier(ctx, rest);
      case 'hook':
        return rest[0] === 'install' || rest[0] === 'uninstall' || rest[0] === 'remove'
          ? withLock(
              ctx,
              function () {
                return cmdHook(ctx, rest);
              },
              'claude-settings',
            )
          : cmdHook(ctx, rest);
      case 'agent':
        return rest[0] === 'abort' // rehearse takes it for its flow only
          ? withLock(
              ctx,
              function () {
                return cmdAgent(ctx, rest);
              },
              'claude-desktop',
            )
          : cmdAgent(ctx, rest);
      case '__proxy-serve': // hidden: the detached background server process
        return proxyServe(ctx, rest);
      case 'mcp':
        return cmdMcp(ctx, rest);
      case 'install-skill':
        return cmdInstallSkill(ctx, rest);
      case 'autoswitch':
        return cmdAutoswitch(ctx, rest);
      case 'failover':
        return cmdFailover(ctx, rest);
      case 'link':
        return cmdLink(ctx, rest);
      case 'enable':
        return withLock(ctx, function () {
          return cmdToggleEnabled(ctx, rest, true);
        });
      case 'disable':
        return withLock(ctx, function () {
          return cmdToggleEnabled(ctx, rest, false);
        });
      case 'launch-cmd':
      case 'launch-command':
        return cmdLaunchCmd(ctx, rest);
      case 'run':
        // `run --owner <tool>:<name> -- cmd` and `run list|status|…` are the job runner; `run <account>`
        // is still a parallel Claude session.
        if (
          _runnercli.isRunnerInvocation(rest, function (n) {
            return profiles.exists(ctx.configDir, n);
          })
        )
          return _runnercli.runCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
        return cmdRun(ctx, rest);
      case 'ledger':
        return _runnercli.ledgerCli(ctx, rest, { JSON_MODE: JSON_MODE, jsonOut: jsonOut, print: print, fail: fail });
      case 'export':
        return cmdExport(ctx, rest);
      case 'import':
        return withLock(ctx, function () {
          return cmdImport(ctx, rest);
        });
      case 'migrate':
        // `import` locks the whole (fast) file-read+apply; `pull` locks only its write
        // internally so the network fetch + confirm prompt don't hold the mutex.
        return rest[0] === 'import'
          ? withLock(ctx, function () {
              return cmdMigrate(ctx, rest);
            })
          : cmdMigrate(ctx, rest);
      case 'transfer':
        return cmdTransfer(ctx, rest); // `pull` locks only its write internally
      case 'agents':
        return cmdAgents(ctx, rest);
      case 'upgrade':
        return cmdUpgrade(ctx);
      case 'reset':
        return withLock(ctx, function () {
          return cmdReset(ctx, rest);
        });
      case 'uninstall':
        return withLock(ctx, function () {
          return cmdUninstall(ctx, rest);
        });
      case 'version':
      case '--version':
      case '-v':
        print('keyflip ' + VERSION);
        return;
      case 'help':
      case '--help':
      case '-h':
        usage();
        return;
      default: {
        // `keyflip <name|number>` switches directly.
        if (core.resolveProfile(ctx, cmd))
          return withLock(ctx, function () {
            return cmdSwitch(ctx, [cmd].concat(rest));
          });
        // Not the whole reference: it is some 500 lines long and pushed this line off the screen.
        fail("unknown command or account '" + cmd + "' — accounts: keyflip list, commands: keyflip help");
        return;
      }
    }
  }
}

// ---- Generic multi-instance management (tool-agnostic) ----

// `keyflip handover <account> [--close-old] [--wait <seconds>]` — a second Claude window on that account.
async function cmdHandover(ctx, rest) {
  const arg = rest.find(function (a, i) {
    return a[0] !== '-' && rest[i - 1] !== '--wait';
  });
  if (!arg) return fail('usage: keyflip handover <account> [--close-old] [--wait <seconds>]');
  const name = core.resolveProfile(ctx, arg);
  if (!name) return fail("no such profile: '" + arg + "' (see: keyflip list)");
  const wi = rest.indexOf('--wait');
  const wait = wi !== -1 ? parseInt(rest[wi + 1], 10) : undefined;
  if (wi !== -1 && !(wait >= 0)) return fail('--wait takes a number of seconds');
  const res = await _handover.handover(
    ctx,
    name,
    { closeOld: rest.indexOf('--close-old') !== -1, waitSeconds: wait },
    { run: ctx.run },
  );
  if (JSON_MODE) {
    jsonOut({ handover: res });
    if (!res.ok) process.exitCode = 1;
    return;
  }
  if (!res.ok) return fail(res.message);
  print(style.ok('✅') + ' ' + res.message);
  print('  What moves:');
  res.moves.forEach(function (m) {
    print('    + ' + m);
  });
  print('  What does not:');
  res.staysBehind.forEach(function (m) {
    print('    - ' + m);
  });
  res.warnings.forEach(function (w) {
    print('  ' + style.warn('⚠') + ' ' + w);
  });
  if (res.closeOld) print('  ' + (res.closeOld.closed ? style.ok('✓') : style.warn('⚠')) + ' ' + res.closeOld.reason);
}

// The quit gate governs only the tools the switch gate knows (INSTANCE_TOOLS). Any other tool has
// nothing to wait for, so it must get no gate at all rather than a function that would throw when
// asked. The set is closed on purpose: only an own INSTANCE_TOOLS key passes, so an unknown or
// prototype-derived name never reaches gateBeforeQuit. Kept as its own function so the guard is
// exercised by a test without a real process list.
function instanceGate(tool, ctx, account) {
  if (!Object.prototype.hasOwnProperty.call(_switchgate.INSTANCE_TOOLS, tool)) return undefined;
  return function () {
    return _desktoprestart.instanceClose(ctx, tool, () => gateBeforeQuit(ctx, tool, account));
  };
}

async function cmdInstance(ctx, rest) {
  const sub = rest[0];
  const tool = rest[1];
  const account = rest[2];

  if (!sub || sub === 'list' || sub === 'ls') {
    // If tool specified, filter by tool; else show all
    let allInstances;
    try {
      allInstances = tool ? instances.listInstances(tool) : getAllInstances();
    } catch (e) {
      return fail(e.message); // unknown tool: list the supported adapters, don't dump a stack
    }

    if (JSON_MODE) {
      jsonOut({ instances: allInstances });
      return;
    }

    if (!allInstances.length) {
      print('No instances created yet.');
      print('');
      print('Supported tools: ' + Object.keys(instances.TOOL_ADAPTERS).join(', '));
      print('Create one:  keyflip instance create <tool> <account-slug>');
      print('Example:     keyflip instance create claude yahoo');
      return;
    }

    print('AI Tool Instances (Isolated)');
    print('═════════════════════════════');

    // Group by tool
    const byTool = {};
    allInstances.forEach((inst) => {
      if (!byTool[inst.tool]) byTool[inst.tool] = [];
      byTool[inst.tool].push(inst);
    });

    Object.keys(byTool).forEach((toolName) => {
      print('');
      print('  ' + style.bold(toolName.toUpperCase()));
      byTool[toolName].forEach((p) => {
        const status = p.running ? style.ok('● running') + ' (PID ' + p.pid + ')' : style.dim('○ stopped');

        // Get LIVE update state
        const updateInfo = instances.updateState(p.tool, p.userDataDir, p.appPath);
        let updateStatus = '';
        if (updateInfo.state === 'disabled') {
          updateStatus = style.ok('updates off');
        } else if (updateInfo.state === 'enabled') {
          updateStatus = style.warn('updates ON');
        } else if (updateInfo.state === 'uncontrollable') {
          updateStatus = style.dim('uncontrollable (' + updateInfo.mechanism + ')');
        } else if (updateInfo.state === 'invalid') {
          updateStatus = style.warn('config unreadable');
        }

        print('    ' + style.bold(p.slug));
        print('      Status:  ' + status);
        print('      Updates: ' + updateStatus);
        print('      Data:    ' + p.userDataDir);
        if (p.createdAt) {
          print('      Created: ' + new Date(p.createdAt).toLocaleDateString());
        }
      });
    });
    print('');
    return;
  }

  if (sub === 'create') {
    if (!tool || !account) {
      return fail('usage: keyflip instance create <tool> <account-slug>');
    }

    try {
      const inst = instances.createInstance(tool, account);
      print('');
      print(style.ok('✅') + ' Instance created for ' + tool + '/' + account);
      print('  Launch with: keyflip instance launch ' + tool + ' ' + account);
      jsonOut({ instance: inst });
    } catch (e) {
      return fail(e.message);
    }
    return;
  }

  if (sub === 'launch' || sub === 'start' || sub === 'open') {
    if (!tool || !account) {
      return fail('usage: keyflip instance launch <tool> <account-slug> [--alongside]');
    }
    const alongside = rest.indexOf('--alongside') !== -1;

    // The process list and the main-app check come first: the tool's own app (its main executable, not
    // a helper) refuses the launch before the quit gate is asked. The gate is asked only when another
    // copy will actually be closed; `launchInstance` checks again right before it signals anything.
    let plan;
    try {
      plan = instances.checkLaunch(tool, account, { alongside: alongside });
    } catch (e) {
      return fail(e.message);
    }
    if (plan.code === 'main-app-running') return fail(plan.message, { code: 'main-app-running' });

    let res;
    try {
      res = await instances.launchInstance(tool, account, {
        alongside: alongside,
        gate: instanceGate(tool, ctx, account),
        end: function (act) {
          return _desktoprestart.instanceEnd(ctx, tool, act);
        },
      });
    } catch (e) {
      wakeAfterReopen(ctx, e.gate);
      return fail(e.message);
    }
    wakeAfterReopen(ctx, res.gate);
    if (res.code === 'main-app-running') return fail(res.message, { code: 'main-app-running' });
    if (res.code === 'quit-gate-refused') return fail(res.message);
    if (JSON_MODE) {
      // The gate is internal switch state for the caller's ledger, not part of the command's JSON.
      const pub = Object.assign({}, res);
      delete pub.gate;
      jsonOut({ instance: pub });
    }
    print(style.ok('✅') + ' ' + (res && res.message ? res.message : 'Launching ' + tool + ' for ' + account));
    return;
  }

  if (sub === 'focus' || sub === 'bring') {
    if (!tool || !account) {
      return fail('usage: keyflip instance focus <tool> <account-slug>');
    }

    try {
      instances.focusInstance(tool, account);
      print(style.ok('✅') + ' Focused ' + tool + ' instance for ' + account);
    } catch (e) {
      return fail(e.message);
    }
    return;
  }

  if (sub === 'kill' || sub === 'stop' || sub === 'close') {
    if (!tool || !account) {
      return fail('usage: keyflip instance kill <tool> <account-slug>');
    }

    let gq = null;
    const gate = instanceGate(tool, ctx, account);
    if (gate) {
      gq = await gate();
      if (!gq.ok) return fail('not killed: ' + gq.reason);
    }
    let res;
    try {
      res = await _desktoprestart.instanceEnd(ctx, tool, function () {
        return instances.killInstance(tool, account);
      });
    } catch (e) {
      wakeAfterReopen(ctx, gq);
      return fail(e.message);
    }
    wakeAfterReopen(ctx, gq);
    if (!res.ok) return fail('not killed: ' + res.reason);
    res = res.value;
    if (JSON_MODE) jsonOut({ instance: res });
    print(style.ok('✅') + ' ' + (res && res.message ? res.message : 'Killed ' + tool + ' instance for ' + account));
    return;
  }

  if (sub === 'harden') {
    // Universal across adapters: each one knows its own switch (Claude config, ChatGPT plist),
    // and tools without one are reported as such instead of silently "fixed".
    let targets;
    try {
      targets = !tool
        ? instances.listAllInstances()
        : account
          ? [{ tool: tool, slug: account }]
          : instances.listInstances(tool);
    } catch (e) {
      return fail(e.message);
    }
    if (!targets.length) {
      return fail(tool ? 'No instances found for ' + tool + '.' : 'No instances created yet.');
    }

    const results = [];
    targets.forEach((t) => {
      try {
        const state = instances.hardenInstance(t.tool, t.slug);
        results.push({ tool: t.tool, slug: t.slug, state: state.state, method: state.control || null });
        if (JSON_MODE) return;
        const label = t.tool + '/' + t.slug;
        if (state.state === 'disabled') {
          print(
            style.ok('✅') +
              ' ' +
              label +
              ' — auto-updates disabled' +
              (state.control ? ' (' + state.control + ')' : ''),
          );
        } else if (state.state === 'uncontrollable') {
          print(style.dim('○') + ' ' + label + ' — no keyflip switch for its updater (' + state.mechanism + ')');
        } else {
          print(style.warn('⚠') + ' ' + label + ' — still ' + state.state + (state.reason ? ': ' + state.reason : ''));
        }
      } catch (e) {
        results.push({ tool: t.tool, slug: t.slug, error: e.message });
        if (!JSON_MODE) print(style.err('✖') + ' ' + t.tool + '/' + t.slug + ': ' + e.message);
      }
    });
    if (JSON_MODE) jsonOut({ hardened: results });
    return;
  }

  if (sub === 'enable-all') {
    if (!tool) {
      return fail('usage: keyflip instance enable-all <tool>');
    }

    // Create instances for all saved accounts
    const accounts = profiles.list(ctx.configDir);
    if (!accounts.length) {
      return fail('No saved accounts found. Capture an account first.');
    }

    print('Creating instances for ' + accounts.length + ' ' + tool + ' accounts...');
    print('');

    let successCount = 0;
    let skipCount = 0;

    accounts.forEach((acc) => {
      const slug = acc.name || acc.slug;
      if (instances.hasInstance(tool, slug)) {
        print('  ' + style.dim('○') + ' ' + slug + ' (already exists)');
        skipCount++;
      } else {
        try {
          instances.createInstance(tool, slug);
          print('  ' + style.ok('✅') + ' ' + slug);
          successCount++;
        } catch (e) {
          print('  ' + style.err('✖') + ' ' + slug + ': ' + e.message);
        }
      }
    });

    print('');
    print(
      style.ok('✅') +
        ' Done: ' +
        successCount +
        ' created, ' +
        skipCount +
        ' skipped, ' +
        (accounts.length - successCount - skipCount) +
        ' failed',
    );
    print('');
    print('Launch any instance:  keyflip instance launch <tool> <account>');
    print('List all:             keyflip instance list');
    return;
  }

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    print('Generic AI Tool Instance Manager');
    print('');
    print('Usage:');
    print('  keyflip instance list [tool]                  List all instances (optionally filter by tool)');
    print('  keyflip instance create <tool> <account>      Create isolated instance for a tool+account');
    print('  keyflip instance launch <tool> <account> [--alongside]   Launch isolated instance');
    print('  keyflip instance focus <tool> <account>       Focus running instance window');
    print('  keyflip instance kill <tool> <account>        Kill running instance');
    print('  keyflip instance harden [tool] [account]      Apply the available auto-update switch (all by default)');
    print('  keyflip instance enable-all <tool>            Create instances for all saved accounts');
    print('');
    print('Supported tools:');
    Object.keys(instances.TOOL_ADAPTERS).forEach((t) => {
      const adapter = instances.TOOL_ADAPTERS[t];
      print('  • ' + t + ' — ' + adapter.name + (adapter.supportsMultiInstance ? ' (multi-instance)' : ''));
    });
    print('');
    print('Each instance gets:');
    print('  • Independent .app clone (APFS copy-on-write, ~zero disk cost)');
    print('  • Isolated user data (cookies, sessions never expire across accounts)');
    print('  • Auto-updates off where the app exposes a switch (Claude config, ChatGPT Info.plist)');
    print('  • Separate config directory, passed to the app when the tool defines a config env');
    print('');
    print('Why use this?');
    print('  Solves session expiry/rotation problems — each account maintains its own');
    print('  session indefinitely. No more "Sign in again" or token rotation issues.');
    return;
  }

  return fail("unknown subcommand '" + sub + "'. Use: keyflip instance help");
}

// Helper: get all instances across all tools
function getAllInstances() {
  return instances.listAllInstances();
}

// Backward compat: claude-profiles → instance claude
async function cmdClaudeProfilesCompat(ctx, rest) {
  const sub = rest[0];

  // Map old subcommands to new generic ones
  if (!sub || sub === 'list' || sub === 'ls') {
    return cmdInstance(ctx, ['list', 'claude']);
  }

  if (sub === 'create') {
    const account = rest[1];
    if (!account) return fail('usage: keyflip claude-profiles create <account>');
    return cmdInstance(ctx, ['create', 'claude', account]);
  }

  if (sub === 'launch' || sub === 'start' || sub === 'open') {
    const account = rest[1];
    if (!account) return fail('usage: keyflip claude-profiles launch <account>');
    return cmdInstance(ctx, ['launch', 'claude', account]);
  }

  if (sub === 'focus' || sub === 'bring') {
    const account = rest[1];
    if (!account) return fail('usage: keyflip claude-profiles focus <account>');
    return cmdInstance(ctx, ['focus', 'claude', account]);
  }

  if (sub === 'kill' || sub === 'stop' || sub === 'close') {
    const account = rest[1];
    if (!account) return fail('usage: keyflip claude-profiles kill <account>');
    return cmdInstance(ctx, ['kill', 'claude', account]);
  }

  if (sub === 'enable-all') {
    return cmdInstance(ctx, ['enable-all', 'claude']);
  }

  if (sub === 'help' || sub === '--help' || sub === '-h') {
    print('⚠️  DEPRECATED: keyflip claude-profiles is now part of generic instance manager');
    print('');
    print('Use instead:');
    print('  keyflip instance list claude');
    print('  keyflip instance create claude <account>');
    print('  keyflip instance launch claude <account>');
    print('');
    print('Full help: keyflip instance help');
    return;
  }

  return fail('unknown subcommand. Use: keyflip instance help');
}

export {
  rollbackToPrevious,
  main,
  helpRequested,
  usage,
  positionals,
  onboardProvider,
  desktopTugRisk,
  appActiveProfile,
  preserveOutgoingAppLogin,
  captureApp,
  appSlotConfirmed,
  browserCapture,
  verifyAppRelogin,
  formatAutoswitchTickLine,
  cmdAutoswitch,
  cmdFailover,
  instanceGate,
  switchDesktopLogin,
  consolidateAndReport,
  waitForQuit,
  convWatchLockWaitMinutes,
  convWatchTick,
  convShardWaitLoop,
  convBuildExitCode,
  parseConvWaitLock,
  validateConvWaitLock,
  convReportText,
  vcsLabel,
};
