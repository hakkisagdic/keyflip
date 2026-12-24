// Generic multi-instance manager — isolated app instances per tool + account.
// Each instance gets:
// - Independent .app clone (APFS copy-on-write, near-zero disk overhead)
// - Isolated user data directory (cookies, sessions, configs)
// - Best-effort auto-update hardening (Info.plist keys only work when the app's updater
//   reads them; verified: ChatGPT bundles Sparkle, Claude ships Squirrel and ignores them)
// - Custom config env var for MCP/server isolation
//
// Tool adapters define per-app behavior. Currently supported: claude, kiro, chatgpt, cursor.
// Security: No secrets in git, 0600 permissions on sensitive dirs, zero-dep (macOS only).
import fs from 'fs';
import path from 'path';
import os from 'os';
import { run } from './exec.js';
import { atomicWrite } from './fsutil.js';

// A SHORT base on purpose. Kiro's main process puts a Unix-domain socket at
// <userData>/1.3.-main.sock, and macOS caps sun_path at 103 characters; under
// ~/Library/Application Support/keyflip-instances EVERY Kiro clone failed to start with
// `listen EINVAL` (even a 10-char account slug reached 104). ~/.keyflip-instances leaves
// ~65 characters for the slug, which covers normal account names.
const INSTANCES_BASE = path.join(os.homedir(), '.keyflip-instances');
const LEGACY_INSTANCES_BASE = path.join(os.homedir(), 'Library/Application Support/keyflip-instances');
let legacyChecked = false;
// Instances created before the move are still the user's data; keep them visible. Renaming is
// same-volume and atomic. If it fails (permissions, foreign mount) we do NOT delete anything.
function adoptLegacyBase() {
  if (legacyChecked) return;
  legacyChecked = true;
  try {
    if (!fs.existsSync(INSTANCES_BASE) && fs.existsSync(LEGACY_INSTANCES_BASE)) {
      fs.renameSync(LEGACY_INSTANCES_BASE, INSTANCES_BASE);
    }
  } catch (e) {
    /* best-effort: a failed move leaves the old tree untouched */
  }
}
const INFO_PLIST_PATH = 'Contents/Info.plist';

// --- Tool adapters ---
//
// Verification status (checked against real installs, 2026-10-21):
// - claude:  /Applications/Claude.app installed, Electron (ElectronAsarIntegrity present).
//            Ships Squirrel.framework, NOT Sparkle — Info.plist keys cannot stop its updater,
//            so disableAutoUpdate is false (it used to claim otherwise).
// - kiro:    /Applications/Kiro.app installed, bundle dev.kiro.desktop, Electron (ElectronAsarIntegrity)
// - chatgpt: /Applications/ChatGPT.app installed, bundle com.openai.codex, Electron +
//            Sparkle.framework (SUPublicEDKey present; SUFeedURL/SUEnableAutomaticChecks are
//            absent and get inserted). Plist hardening applies here, best-effort.
// - cursor:  standard path, NOT installed on the verification machine — createInstance()
//            fails with a clear error if the app is missing, so no silent wrong behavior.
//
// All four are Electron/Chromium apps, so --user-data-dir isolates cookies + sessions.
// configEnv is best-effort: `open` goes through LaunchServices, which may not inherit our
// environment, so the flag is the reliable isolation mechanism; the env var is only a hint.
const TOOL_ADAPTERS = {
  claude: {
    name: 'Claude',
    appName: 'Claude.app',
    baseAppPath: '/Applications/Claude.app',
    userDataFlag: '--user-data-dir',
    configEnv: 'CLAUDE_CONFIG_DIR',
    supportsMultiInstance: true,
    // Squirrel updater, not Sparkle: Info.plist patching is inert. Claude does expose its own
    // config switch (`disableAutoUpdates` in userData/config.json), which is what we seed.
    disableAutoUpdate: false,
    autoUpdateConfig: { file: 'config.json', key: 'disableAutoUpdates', value: true },
  },
  kiro: {
    name: 'Kiro',
    appName: 'Kiro.app',
    baseAppPath: '/Applications/Kiro.app',
    userDataFlag: '--user-data-dir',
    configEnv: null, // no documented config-dir env for the desktop app
    supportsMultiInstance: true,
    // Kiro ships no Sparkle keys; its updater (if any) is not plist-controlled, so do not
    // pretend to disable it. An updated clone is harmless — it just replaces that clone's bundle.
    disableAutoUpdate: false,
  },
  chatgpt: {
    name: 'ChatGPT',
    appName: 'ChatGPT.app',
    baseAppPath: '/Applications/ChatGPT.app',
    userDataFlag: '--user-data-dir',
    configEnv: null,
    supportsMultiInstance: true,
    disableAutoUpdate: true, // Sparkle present; keys are inserted (best-effort)
  },
  cursor: {
    name: 'Cursor',
    appName: 'Cursor.app',
    baseAppPath: '/Applications/Cursor.app',
    userDataFlag: '--user-data-dir',
    configEnv: null, // VS Code-style apps take --extensions-dir / --user-data-dir per profile
    supportsMultiInstance: true,
    disableAutoUpdate: false, // Cursor updates via its own channel; not plist-controlled
  },
};

function getAdapter(tool) {
  const adapter = TOOL_ADAPTERS[tool];
  if (!adapter) {
    throw new Error(`Unsupported tool: ${tool}. Available: ${Object.keys(TOOL_ADAPTERS).join(', ')}`);
  }
  return adapter;
}

// --- Instance paths ---

function instancesDir() {
  adoptLegacyBase();
  return INSTANCES_BASE;
}

function instanceDir(tool, accountSlug) {
  adoptLegacyBase();
  return path.join(INSTANCES_BASE, tool, accountSlug);
}

// --- Auto-update policy ---
//
// An isolated clone is only useful if a self-update does not replace its bundle underneath a
// signed-in session. There is no universal switch, so the adapter decides:
//   claude  → the app's own config.json key `disableAutoUpdates` (seeded on create)
//   chatgpt → the Info.plist Sparkle keys inserted on create
//   others  → nothing keyflip can flip; report it instead of pretending
function readConfigUpdateState(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (_) {
    return {
      state: 'enabled',
      present: false,
      path: file,
      reason: 'config.json absent (the app default is auto-updates on)',
    };
  }
  let cfg;
  try {
    cfg = JSON.parse(raw);
  } catch (_) {
    return { state: 'invalid', present: true, path: file, reason: 'config.json is not valid JSON' };
  }
  // Claude resolves `autoUpdate.disabled ?? disableAutoUpdates` — mirror that precedence.
  const value =
    cfg && cfg.autoUpdate && cfg.autoUpdate.disabled !== undefined
      ? cfg.autoUpdate.disabled
      : cfg && cfg.disableAutoUpdates;
  return { state: value === true ? 'disabled' : 'enabled', present: true, path: file };
}

function readSparkleUpdateState(plistPath) {
  if (!fs.existsSync(plistPath)) {
    return { state: 'unknown', path: plistPath, reason: 'Info.plist missing' };
  }
  const r = run('plutil', ['-p', plistPath]);
  if (r.code !== 0) {
    return { state: 'unknown', path: plistPath, reason: 'Info.plist unreadable' };
  }
  // Both keys are required: checks explicitly off AND an empty feed.
  const checksOff = /"SUEnableAutomaticChecks"\s*=>\s*false/.test(r.stdout);
  const feedEmpty = /"SUFeedURL"\s*=>\s*""/.test(r.stdout);
  return { state: checksOff && feedEmpty ? 'disabled' : 'enabled', path: plistPath };
}

function updateMechanism(appPath) {
  if (!appPath) return null;
  if (fs.existsSync(path.join(appPath, 'Contents/Frameworks/Sparkle.framework'))) return 'sparkle';
  if (fs.existsSync(path.join(appPath, 'Contents/Frameworks/Squirrel.framework'))) return 'squirrel';
  return null;
}

// Live update state for one app (base install or instance clone), read on demand so doctor
// never trusts the creation-time metadata.
function updateState(tool, userDataDir, appPath) {
  const mechanism = updateMechanism(appPath);
  if (tool === 'claude' && userDataDir) {
    return Object.assign(
      { mechanism: mechanism || 'squirrel', control: 'config' },
      readConfigUpdateState(path.join(userDataDir, 'config.json')),
    );
  }
  if (tool === 'chatgpt' && appPath) {
    return Object.assign(
      { mechanism: mechanism || 'sparkle', control: 'plist' },
      readSparkleUpdateState(path.join(appPath, INFO_PLIST_PATH)),
    );
  }
  return {
    state: mechanism ? 'uncontrollable' : 'unknown',
    mechanism: mechanism || 'unknown',
    control: null,
    path: appPath || null,
    reason: mechanism ? 'no keyflip switch for this updater' : 'no recognized updater framework',
  };
}

// Write the app's own switch into a userData/config.json that may not exist yet. Electron apps
// create this file on first launch, so an empty/absent file is the normal pre-launch state.
function seedConfigSwitch(adapter, userDataDir) {
  const cfgPath = path.join(userDataDir, adapter.autoUpdateConfig.file);
  let cfg = {};
  try {
    if (fs.existsSync(cfgPath)) cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch (_) {
    cfg = {}; // unreadable config: start clean rather than refusing to harden
  }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) cfg = {};
  cfg[adapter.autoUpdateConfig.key] = adapter.autoUpdateConfig.value;
  // Claude's nested `autoUpdate.disabled` wins over the flat key; flip it too when present so the
  // switch is actually effective, while leaving the rest of that object untouched.
  if (cfg.autoUpdate && typeof cfg.autoUpdate === 'object' && !Array.isArray(cfg.autoUpdate)) {
    cfg.autoUpdate.disabled = adapter.autoUpdateConfig.value;
  }
  atomicWrite(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 0o600);
  return cfgPath;
}

// The Info.plist keys above are sealed by the app's code signature, so patching them makes the
// clone unlaunchable (`launchd job spawn failed`, POSIX 163). Re-signing only the OUTER bundle
// ad-hoc is enough and leaves Apple's nested helpers untouched; the entitlements must not contain
// Apple-issued identifiers (application-identifier/team-id/aps/keychain groups) or AMFI rejects
// the signature. disable-library-validation is required because the main binary now has a
// different signer from the bundled Electron/Codex frameworks it loads.
const ADHOC_ENTITLEMENTS =
  '<?xml version="1.0" encoding="UTF-8"?>\n' +
  '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
  '<plist version="1.0"><dict>\n' +
  '<key>com.apple.security.cs.allow-jit</key><true/>\n' +
  '<key>com.apple.security.cs.allow-unsigned-executable-memory</key><true/>\n' +
  '<key>com.apple.security.cs.disable-library-validation</key><true/>\n' +
  '<key>com.apple.security.network.client</key><true/>\n' +
  '<key>com.apple.security.device.audio-input</key><true/>\n' +
  '<key>com.apple.security.device.camera</key><true/>\n' +
  '<key>com.apple.security.automation.apple-events</key><true/>\n' +
  '<key>com.apple.security.files.user-selected.read-write</key><true/>\n' +
  '<key>com.apple.security.personal-information.calendars</key><true/>\n' +
  '</dict></plist>\n';

function resignAdhoc(appPath, instanceDir) {
  const entPath = path.join(instanceDir, '.sign-entitlements.plist');
  try {
    atomicWrite(entPath, ADHOC_ENTITLEMENTS, 0o600);
    const r = run(
      'codesign',
      ['--force', '--sign', '-', '--options', 'runtime', '--entitlements', entPath, appPath],
      null,
      { timeoutMs: 120000 },
    );
    return r.code === 0;
  } catch (e) {
    return false;
  } finally {
    try {
      fs.unlinkSync(entPath);
    } catch (_) {
      /* ignore */
    }
  }
}

// Patch the plist AND keep the clone launchable. If signing fails, put the original plist back:
// the untouched clone still verifies and starts, it just keeps its updater (honest but useful).
function hardenPlistKeepingSignature(appPath, baseApp, instanceDir) {
  if (!hardenPlist(appPath)) return false;
  if (resignAdhoc(appPath, instanceDir)) return true;
  try {
    fs.copyFileSync(path.join(baseApp, INFO_PLIST_PATH), path.join(appPath, INFO_PLIST_PATH));
  } catch (_) {
    /* If the restore fails the caller still reports the live plist state honestly. */
  }
  return false;
}

// Best-effort Sparkle hardening. The base plist often has NO SUEnableAutomaticChecks key
// (verified on Claude + Kiro), so -replace alone fails; fall back to insert.
function hardenPlist(appPath) {
  const plistPath = path.join(appPath, INFO_PLIST_PATH);
  if (!fs.existsSync(plistPath)) return false;
  const setKey = (key, type, value) => {
    const replaced = run('plutil', ['-replace', key, type, value, plistPath]);
    if (replaced.code === 0) return true;
    const inserted = run('plutil', ['-insert', key, type, value, plistPath]);
    return inserted.code === 0;
  };
  const okChecks = setKey('SUEnableAutomaticChecks', '-bool', 'false');
  const okFeed = setKey('SUFeedURL', '-string', '');
  return okChecks || okFeed;
}

// Apply whatever switch this adapter has to an existing instance, then re-read the live state so
// callers (doctor, CLI) report what actually landed instead of what was intended.
function hardenInstance(tool, accountSlug, base) {
  const adapter = getAdapter(tool);
  const instance = getInstance(tool, accountSlug, base);
  if (!instance) {
    throw new Error(`No instance found for ${tool}/${accountSlug}`);
  }
  // A running app owns config.json in memory and rewrites it on exit; writing underneath it would
  // look hardened now and silently revert later. Only config-controlled tools need the guard.
  if (adapter.autoUpdateConfig && instance.running) {
    throw new Error(
      `Instance ${tool}/${accountSlug} is running — quit it first with ` +
        `\`keyflip instance kill ${tool} ${accountSlug}\`, then re-run harden`,
    );
  }
  if (adapter.autoUpdateConfig) seedConfigSwitch(adapter, instance.userDataDir);
  if (adapter.disableAutoUpdate) hardenPlistKeepingSignature(instance.appPath, adapter.baseAppPath, instance.dir);
  const state = updateState(tool, instance.userDataDir, instance.appPath);
  // Keep profile.json honest: in old instances it echoed the adapter flag, not the live state.
  try {
    const metaPath = path.join(instance.dir, 'profile.json');
    let meta = {};
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')) || {};
    } catch (_) {
      meta = {};
    }
    meta.autoUpdateDisabled = state.state === 'disabled';
    meta.autoUpdateMethod = state.control || null;
    atomicWrite(metaPath, JSON.stringify(meta, null, 2) + '\n', 0o600);
  } catch (_) {
    // metadata is advisory
  }
  return state;
}

function pidFile(tool, accountSlug, base) {
  return path.join(base || instancesDir(), tool, accountSlug, 'instance.pid');
}

// --- Profile discovery & metadata ---

function listInstances(tool, base) {
  getAdapter(tool); // reject unknown tools instead of silently returning []
  const toolDir = path.join(base || instancesDir(), tool);
  if (!fs.existsSync(toolDir)) return [];

  const entries = fs.readdirSync(toolDir);
  return entries
    .filter((name) => {
      const p = path.join(toolDir, name);
      return fs.statSync(p).isDirectory();
    })
    .map((slug) => {
      const dir = path.join(toolDir, slug);
      const metaPath = path.join(dir, 'profile.json');
      let meta = {};
      try {
        if (fs.existsSync(metaPath)) {
          meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
        }
      } catch (_) {
        // ignore corrupt meta
      }

      const adapter = getAdapter(tool);
      const pid = findRunningPid(tool, slug, base);

      return {
        tool: tool,
        slug: slug,
        dir: dir,
        appPath: path.join(dir, adapter.appName),
        userDataDir: path.join(dir, 'User Data'),
        configDir: path.join(dir, 'Config'),
        createdAt: meta.createdAt || null,
        autoUpdateDisabled: meta.autoUpdateDisabled || false,
        running: pid !== null,
        pid: pid,
      };
    });
}

function getInstance(tool, accountSlug, base) {
  const dir = path.join(base || instancesDir(), tool, accountSlug);
  if (!fs.existsSync(dir)) return null;

  const instances = listInstances(tool, base);
  return instances.find((p) => p.slug === accountSlug) || null;
}

// Every instance across every known adapter — what `keyflip instance list` and the MCP
// `keyflip_instances` tool render when no tool is given.
function listAllInstances(base) {
  const all = [];
  Object.keys(TOOL_ADAPTERS).forEach((tool) => {
    try {
      all.push(...listInstances(tool, base));
    } catch (_) {
      // an adapter whose dir is unreadable must not hide the others
    }
  });
  return all;
}

// --- PID tracking ---

function writePid(tool, accountSlug, pid, base) {
  const p = pidFile(tool, accountSlug, base);
  try {
    fs.writeFileSync(p, String(pid), { mode: 0o600 });
  } catch (_) {
    // ignore
  }
}

function readPid(tool, accountSlug, base) {
  const p = pidFile(tool, accountSlug, base);
  try {
    if (fs.existsSync(p)) {
      return parseInt(fs.readFileSync(p, 'utf8').trim(), 10);
    }
  } catch (_) {
    // ignore
  }
  return null;
}

function clearPid(tool, accountSlug, base) {
  const p = pidFile(tool, accountSlug, base);
  try {
    if (fs.existsSync(p)) {
      fs.unlinkSync(p);
    }
  } catch (_) {
    // ignore
  }
}

function findRunningPid(tool, accountSlug, base) {
  const pid = readPid(tool, accountSlug, base);
  if (!pid) return null;

  // Check if process is actually alive
  try {
    const result = run('kill', ['-0', String(pid)]);
    if (result.code === 0) {
      return pid;
    }
  } catch (_) {
    // process not found
  }

  // Stale PID file
  clearPid(tool, accountSlug, base);
  return null;
}

// --- Instance creation ---

function ensureBaseApp(adapter) {
  if (!fs.existsSync(adapter.baseAppPath)) {
    throw new Error(`${adapter.appName} not found at ${adapter.baseAppPath}. Please install it first.`);
  }
  return adapter.baseAppPath;
}

function createInstance(tool, accountSlug) {
  const adapter = getAdapter(tool);
  const baseApp = ensureBaseApp(adapter);
  const dir = instanceDir(tool, accountSlug);

  if (fs.existsSync(dir)) {
    throw new Error(`Instance already exists for ${tool}/${accountSlug} at ${dir}`);
  }

  console.log(`[instances] Creating ${adapter.name} instance for ${accountSlug}...`);

  // Create instance directory structure
  fs.mkdirSync(dir, { recursive: true });
  const userDataDir = path.join(dir, 'User Data');
  const configDir = path.join(dir, 'Config');
  fs.mkdirSync(userDataDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  // Seed the app's own update switch before first launch (Claude: userData/config.json).
  if (adapter.autoUpdateConfig) {
    console.log('[instances] Disabling auto-updates via the app config...');
    seedConfigSwitch(adapter, userDataDir);
  }

  // Clone app using APFS copy-on-write (-c flag)
  const appClone = path.join(dir, adapter.appName);
  console.log(`[instances] Cloning ${adapter.appName} (APFS clone, near-zero disk cost)...`);
  const cpResult = run('cp', ['-cR', baseApp, appClone]);
  if (cpResult.code !== 0) {
    // Fallback to regular copy if -c not supported
    console.warn('[instances] APFS clone failed, falling back to regular copy...');
    const cpFallback = run('cp', ['-R', baseApp, appClone]);
    if (cpFallback.code !== 0) {
      throw new Error(`Failed to clone ${adapter.appName}: ${cpFallback.stderr}`);
    }
  }

  // Best-effort auto-update hardening by patching Info.plist. Only apps whose updater reads
  // these keys (Sparkle) are affected; Squirrel-based apps ignore them.
  if (adapter.disableAutoUpdate) {
    console.log('[instances] Hardening auto-update keys (best-effort)...');
    if (!hardenPlistKeepingSignature(appClone, baseApp, dir)) {
      console.warn('[instances] Could not disable auto-updates (non-fatal: this clone may update itself)');
    }
  }

  // Set permissions
  try {
    fs.chmodSync(dir, 0o700);
    fs.chmodSync(userDataDir, 0o700);
    fs.chmodSync(configDir, 0o700);
  } catch (_) {
    // ignore
  }

  // Read the live switch rather than echoing adapter intent: plutil/config writes can fail.
  const liveUpdate = updateState(tool, userDataDir, appClone);

  // Write instance metadata
  const meta = {
    tool: tool,
    slug: accountSlug,
    createdAt: new Date().toISOString(),
    baseApp: baseApp,
    autoUpdateDisabled: liveUpdate.state === 'disabled',
    autoUpdateMethod: liveUpdate.control || null,
    userDataDir: userDataDir,
    configDir: configDir,
  };
  atomicWrite(path.join(dir, 'profile.json'), JSON.stringify(meta, null, 2) + '\n', 0o600);

  console.log(`[instances] ✅ Instance created for ${tool}/${accountSlug}`);
  console.log(`  Location: ${dir}`);
  console.log(`  App clone: ${appClone}`);
  console.log(`  User data: ${userDataDir}`);
  console.log(`  Config: ${configDir}`);

  return {
    tool: tool,
    slug: accountSlug,
    dir: dir,
    appPath: appClone,
    userDataDir: userDataDir,
    configDir: configDir,
  };
}

// --- Instance management ---

// The process list is read as `ps -axo pid=,command=` text. Tests inject `opts.listProcesses`
// returning an array of { pid, command }; a missing, empty or throwing list is a failure, never
// "no processes running".
function readProcesses(opts) {
  if (opts && typeof opts.listProcesses === 'function') {
    let list;
    try {
      list = opts.listProcesses();
    } catch (e) {
      return { ok: false, processes: [], reason: (e && e.message) || 'process list unreadable' };
    }
    if (!Array.isArray(list) || list.length === 0) {
      return { ok: false, processes: [], reason: 'process list unreadable' };
    }
    const processes = list
      .map((p) => ({ pid: Number(p && p.pid), command: String((p && p.command) || '') }))
      .filter((p) => p.pid > 0);
    if (!processes.length) return { ok: false, processes: [], reason: 'process list unreadable' };
    return { ok: true, processes: processes };
  }
  const r = run('ps', ['-axo', 'pid=,command=']);
  if (!r || r.code !== 0) return { ok: false, processes: [], reason: 'ps failed' };
  const processes = [];
  String(r.stdout || '')
    .split('\n')
    .forEach(function (line) {
      const m = /^\s*([0-9]+)\s+(.*)$/.exec(line);
      if (m) processes.push({ pid: parseInt(m[1], 10), command: m[2] });
    });
  if (!processes.length) return { ok: false, processes: [], reason: 'process list empty' };
  return { ok: true, processes: processes };
}

// A process belongs to a copy only when its command line STARTS with a path inside the copy's own
// directory, or names `--user-data-dir` with such a path. A pid recorded earlier proves nothing, and
// an app path that merely appears in another program's arguments must never qualify.
function belongsToDir(command, dir) {
  const cmd = String(command || '');
  if (!cmd) return false;
  const needle = dir + path.sep; // boundary-safe: "work" must not match "work2"
  if (cmd.indexOf(needle) === 0) return true;
  const re = /(?:^|\s)--user-data-dir(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"']+))/g;
  let m;
  while ((m = re.exec(cmd))) {
    const value = m[1] || m[2] || m[3] || '';
    if (value === dir || value.indexOf(needle) === 0) return true;
  }
  return false;
}

// Every live process that belongs to this copy (its main program and its helpers), by ownership.
function pidsForDir(dir, processes) {
  const out = [];
  (processes || []).forEach(function (p) {
    if (p.pid && p.pid !== process.pid && belongsToDir(p.command, dir)) out.push(p.pid);
  });
  return out;
}

function pidInTable(processes, pid) {
  return (processes || []).some((p) => p.pid === pid);
}

// The main executable inside an app bundle: <App>.app/Contents/MacOS/<App>.
function mainExecutablePath(appPath) {
  return path.join(appPath, 'Contents', 'MacOS', path.basename(appPath, '.app'));
}

// A main program is that executable itself (or it with arguments), never a helper elsewhere in the
// bundle: `<App>.app/Contents/Frameworks/...` must not prove the app runs.
function isMainProgram(command, exe) {
  const cmd = String(command || '');
  if (!cmd || !exe) return false;
  return cmd === exe || cmd.indexOf(exe + ' ') === 0;
}

// The copy's own main executable, not a helper: <dir>/<App>.app/Contents/MacOS/<App>.
function mainProgramPath(dir, adapter) {
  return mainExecutablePath(path.join(dir, adapter.appName));
}

function pidOfMainProgram(processes, dir, adapter) {
  const exe = mainProgramPath(dir, adapter);
  for (const p of processes || []) {
    if (p.pid && p.pid !== process.pid && isMainProgram(p.command, exe)) return p.pid;
  }
  return null;
}

// The tool's real app runs from its own install path, not from a keyflip copy under the instances
// folder, and only when its main executable runs — a helper inside /Applications/<App>.app does not
// mean the app is up.
function mainAppRunning(adapter, processes) {
  const exe = mainExecutablePath(adapter.baseAppPath);
  return (processes || []).some(function (p) {
    return p.pid !== process.pid && isMainProgram(p.command, exe);
  });
}

// Read-only directory listing for the other copies of a tool: no pid probe, no stale-pid cleanup.
function otherInstanceDirs(tool, accountSlug, base) {
  const toolDir = path.join(base || instancesDir(), tool);
  let entries;
  try {
    entries = fs.readdirSync(toolDir);
  } catch (_) {
    return [];
  }
  return entries
    .filter((name) => name !== accountSlug)
    .map((name) => path.join(toolDir, name))
    .filter(function (p) {
      try {
        return fs.statSync(p).isDirectory();
      } catch (_) {
        return false;
      }
    });
}

// Read-only launch preflight: reads the process list and decides what a launch would do, without
// changing anything (no focus, no signal, no start). `launchInstance` runs it again right before it
// acts, so the decision and the signals use the same fresh table.
// -> { ok, code, message, pid, adapter, instance, processes, closeByDir, closePids }
function checkLaunch(tool, accountSlug, opts) {
  opts = opts || {};
  const adapter = getAdapter(tool);
  const instance = instanceInfo(tool, accountSlug, opts.base);
  const plan = {
    ok: false,
    code: null,
    message: '',
    pid: null,
    adapter: adapter,
    instance: instance,
    processes: [],
    closeByDir: [],
    closePids: [],
  };
  if (!instance) {
    plan.code = 'no-instance';
    plan.message = `No instance found for ${tool}/${accountSlug}. Create it first.`;
    return plan;
  }

  // A missing, empty or throwing list is a failure, never "nothing runs".
  const table = readProcesses(opts);
  if (!table.ok) {
    plan.code = 'process-list-unreadable';
    plan.message =
      `Cannot read the process list, so keyflip cannot tell which ${adapter.name} processes belong to a copy. ` +
      'Nothing was closed or started.';
    return plan;
  }
  plan.processes = table.processes;

  const alongside = opts.alongside === true;

  // The tool's own main app is running (its main executable, not a helper): refuse before any gate.
  if (!alongside && mainAppRunning(adapter, table.processes)) {
    plan.code = 'main-app-running';
    plan.message =
      `${adapter.appName} is running. A sign-in link could open in the wrong window, and keyflip does not ` +
      `close ${adapter.appName}. Quit it first, or re-run with --alongside to start the copy next to it.`;
    return plan;
  }

  // This account's copy already runs only when its own main program runs; leftover helpers do not
  // count, so a copy whose window is gone is started again.
  const ownPid = pidOfMainProgram(table.processes, instance.dir, adapter);
  if (ownPid) {
    plan.code = 'already-running';
    plan.pid = ownPid;
    plan.message = `${adapter.name} for ${accountSlug} is already running; brought it to the front.`;
    return plan;
  }

  // The other copies a launch would close: their own pids, by directory. With --alongside nothing is
  // closed. The tool's real app is not a copy and is never in this set.
  if (!alongside) {
    otherInstanceDirs(tool, accountSlug, opts.base).forEach(function (otherDir) {
      const pids = pidsForDir(otherDir, table.processes);
      if (pids.length) {
        plan.closeByDir.push({ dir: otherDir, pids: pids });
        plan.closePids = plan.closePids.concat(pids);
      }
    });
  }

  plan.ok = true;
  plan.code = 'ready';
  return plan;
}

// Signals go through process.kill, never a shell command, and are injectable for tests.
function signalPid(pid, sig, opts) {
  const send =
    (opts && opts.signal) ||
    function (p, s) {
      return process.kill(p, s);
    };
  try {
    send(pid, sig);
    return true;
  } catch (_) {
    return false;
  }
}

function focusPid(pid, opts) {
  if (opts && typeof opts.focus === 'function') return opts.focus(pid);
  try {
    run('osascript', [
      '-e',
      `tell application "System Events" to set frontmost of first process whose unix id is ${pid} to true`,
    ]);
  } catch (_) {
    /* best effort */
  }
}

const PID_LOOKUP_TIMEOUT_MS = 10000;
const PID_LOOKUP_INTERVAL_MS = 250;

// After the start, find the window pid inside the copy's own directory: its main program, never a
// helper and never the first pattern hit. Up to 10 seconds; a failed read or no hit records no pid.
async function awaitInstancePid(dir, adapter, opts) {
  const raw = opts && typeof opts.lookupTimeoutMs === 'number' ? opts.lookupTimeoutMs : PID_LOOKUP_TIMEOUT_MS;
  const timeoutMs = Math.max(0, Math.min(PID_LOOKUP_TIMEOUT_MS, raw));
  const intervalMs = opts && typeof opts.pollIntervalMs === 'number' ? opts.pollIntervalMs : PID_LOOKUP_INTERVAL_MS;
  const sleep = (opts && opts.sleep) || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const table = readProcesses(opts);
    if (!table.ok) return { pid: null, reason: 'process list unreadable' };
    const pid = pidOfMainProgram(table.processes, dir, adapter);
    if (pid) return { pid: pid, reason: null };
    if (Date.now() >= deadline) return { pid: null, reason: 'no process found' };
    await sleep(intervalMs);
  }
}

// Instance paths for launch/kill without probing the recorded pid: the process list decides what is
// running, not the pid file.
function instanceInfo(tool, accountSlug, base) {
  const adapter = getAdapter(tool);
  const dir = path.join(base || instancesDir(), tool, accountSlug);
  if (!fs.existsSync(dir)) return null;
  return {
    tool: tool,
    slug: accountSlug,
    dir: dir,
    appPath: path.join(dir, adapter.appName),
    userDataDir: path.join(dir, 'User Data'),
    configDir: path.join(dir, 'Config'),
    pid: readPid(tool, accountSlug, base),
  };
}

// The gate result is for the caller's ledger (wakeAfterReopen), not for `--json` or any structured
// output: keep it readable but non-enumerable, so JSON.stringify never serializes internal switch state.
function withGate(res, gate) {
  Object.defineProperty(res, 'gate', { value: gate, enumerable: false, configurable: true });
  return res;
}

function quitGateRefused(gate) {
  return withGate(
    {
      started: false,
      pid: null,
      code: 'quit-gate-refused',
      message: 'not launched, nothing was closed: ' + ((gate && gate.reason) || 'the quit gate refused'),
    },
    gate || null,
  );
}

async function launchInstance(tool, accountSlug, opts) {
  opts = opts || {};
  const alongside = opts.alongside === true;
  const base = opts.base;

  // Decide what a preflight plan means; returns a result for the caller, or null to go on. A failed
  // read is a failure, never "ready": it throws, carrying the gate so the caller can still wake owners.
  const settle = function (plan, gate) {
    let res = null;
    if (plan.code === 'main-app-running') {
      res = { started: false, pid: null, code: plan.code, message: plan.message };
    } else if (plan.code === 'already-running') {
      focusPid(plan.pid, opts);
      res = { started: false, pid: plan.pid, code: plan.code, message: plan.message };
    } else if (!plan.ok) {
      const err = new Error(plan.message);
      err.gate = gate;
      throw err;
    }
    return res ? withGate(res, gate) : null;
  };

  // The same preflight the command runs: the process list and the main-app check come first; helpers
  // never count as running.
  const first = checkLaunch(tool, accountSlug, opts);
  const adapter = first.adapter;
  const instance = first.instance;
  let gate = null;
  let early = settle(first, gate);
  if (early) return early;

  // Another copy runs, so one signal is coming: ask the quit gate first (once, before the first
  // signal). `--alongside` closes nothing, and no gate is set for a tool outside the instance set.
  if (first.closePids.length && typeof opts.gate === 'function') {
    gate = await opts.gate();
    if (!gate || gate.ok !== true) return quitGateRefused(gate);
  }

  // The gate can wait up to half an hour. Read the table and decide again right before signalling or
  // starting: a pid captured before the wait may now be gone or reused by a foreign program, and the
  // main app or this copy may have started meanwhile. A failed read still carries the gate, so the
  // caller can wake the owners it paused.
  const recheck = function () {
    try {
      return checkLaunch(tool, accountSlug, opts);
    } catch (e) {
      if (e && typeof e === 'object' && gate) e.gate = gate;
      throw e;
    }
  };
  let plan = recheck();
  early = settle(plan, gate);
  if (early) return early;

  // The first plan had nothing to close, but a copy appeared while we looked, so the gate was not
  // asked yet. Ask it now, before the first signal, and read once more after that wait.
  if (plan.closePids.length && gate === null && typeof opts.gate === 'function') {
    gate = await opts.gate();
    if (!gate || gate.ok !== true) return quitGateRefused(gate);
    plan = recheck();
    early = settle(plan, gate);
    if (early) return early;
  }

  // Close the other copies' own pids only; never the tool's app, never with --alongside.
  const closed = [];
  const closeOthers = function () {
    plan.closeByDir.forEach(function (entry) {
      entry.pids.forEach(function (pid) {
        if (signalPid(pid, 'SIGTERM', opts)) closed.push(pid);
      });
    });
  };
  if (plan.closePids.length && typeof opts.end === 'function') {
    // opts.end (desktoprestart.instanceEnd) waits for the lock and can still say no: the table is read again behind it.
    let shut;
    try {
      shut = await opts.end(function () {
        plan = recheck();
        early = settle(plan, gate);
        if (!early) closeOthers();
      });
    } catch (e) {
      if (e && typeof e === 'object' && gate) e.gate = gate;
      throw e;
    }
    // With the gate's own result: the owners it held back are told that they can go on.
    if (!shut.ok) return withGate(quitGateRefused(shut), gate);
    if (early) return early;
  } else closeOthers();

  // Launch with --user-data-dir and (when the tool defines one) a config env var. The starter is
  // injectable for tests; the real one goes through `open`.
  const env = Object.assign({}, process.env);
  if (adapter.configEnv) env[adapter.configEnv] = instance.configDir;
  const start =
    opts.start ||
    function (appPath, userDataFlag, userDataDir, startEnv) {
      return run('open', ['-a', appPath, '--args', `${userDataFlag}=${userDataDir}`], undefined, { env: startEnv });
    };
  let result;
  try {
    result = start(instance.appPath, adapter.userDataFlag, instance.userDataDir, env);
  } catch (e) {
    if (e && typeof e === 'object') e.gate = gate;
    throw e;
  }
  if (!result || result.code !== 0) {
    const err = new Error(`Failed to launch ${adapter.name}: ${(result && result.stderr) || 'unknown error'}`);
    err.gate = gate;
    throw err;
  }

  const found = await awaitInstancePid(instance.dir, adapter, opts);
  if (found.pid) {
    writePid(tool, accountSlug, found.pid, base);
    return withGate(
      {
        started: true,
        pid: found.pid,
        code: alongside ? 'alongside-started' : 'started',
        closed: closed,
        message: `Launched ${adapter.name} for ${accountSlug} (PID ${found.pid}).`,
      },
      gate,
    );
  }
  return withGate(
    {
      started: true,
      pid: null,
      code: 'started-no-pid',
      closed: closed,
      message:
        `Started ${adapter.name} for ${accountSlug}, but keyflip could not find the window process inside the ` +
        'copy, so no pid was recorded.',
    },
    gate,
  );
}

function focusInstance(tool, accountSlug) {
  const instance = getInstance(tool, accountSlug);
  if (!instance) {
    throw new Error(`No instance found for ${tool}/${accountSlug}`);
  }

  if (!instance.running || !instance.pid) {
    throw new Error(`Instance ${tool}/${accountSlug} is not running`);
  }

  const adapter = getAdapter(tool);
  console.log(`[instances] Focusing ${adapter.name} instance for ${accountSlug}...`);

  // Use AppleScript to bring window to front
  try {
    run('osascript', [
      '-e',
      `tell application "System Events" to set frontmost of first process whose unix id is ${instance.pid} to true`,
    ]);
  } catch (_) {
    console.warn('[instances] Failed to focus window');
  }
}

async function killInstance(tool, accountSlug, opts) {
  opts = opts || {};
  const adapter = getAdapter(tool);
  const instance = instanceInfo(tool, accountSlug, opts.base);
  if (!instance) {
    throw new Error(`No instance found for ${tool}/${accountSlug}`);
  }
  const base = opts.base;

  const first = readProcesses(opts);
  if (!first.ok) {
    throw new Error(
      `Cannot read the process list, so keyflip cannot tell which ${adapter.name} processes belong to this ` +
        'copy. Nothing was signalled.',
    );
  }

  // Ownership is decided by the fresh process list. The recorded pid never stands on its own.
  const owned = pidsForDir(instance.dir, first.processes);
  const recorded = instance.pid;
  const recordedOwned = !!(recorded && owned.indexOf(recorded) !== -1);
  const recordedForeign = !!(recorded && !recordedOwned && pidInTable(first.processes, recorded));

  if (!owned.length) {
    if (recorded) clearPid(tool, accountSlug, base);
    return {
      killed: false,
      signalled: [],
      code: recorded ? 'gone' : 'not-running',
      message: recorded
        ? `The ${adapter.name} window for ${accountSlug} is gone; nothing was signalled and the recorded pid was cleared.`
        : `Instance ${tool}/${accountSlug} is not running`,
    };
  }

  console.log(`[instances] Killing ${adapter.name} instance for ${accountSlug}...`);

  // SIGTERM only the pids that belong to this copy right now.
  const signalled = [];
  owned.forEach(function (pid) {
    if (signalPid(pid, 'SIGTERM', opts)) signalled.push(pid);
  });
  if (recorded && !recordedOwned) clearPid(tool, accountSlug, base);

  return (async function () {
    // Give the app time to unwind, then re-read: SIGKILL only what still belongs to this copy.
    const delayMs = typeof opts.killDelayMs === 'number' ? Math.max(0, opts.killDelayMs) : 2000;
    const sleep = opts.sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    await sleep(delayMs);

    const after = readProcesses(opts);
    if (!after.ok) {
      clearPid(tool, accountSlug, base);
      return {
        killed: true,
        signalled: signalled,
        forceKilled: [],
        code: 'killed-unknown-leftovers',
        message:
          `Signalled ${adapter.name} for ${accountSlug}, but the process list could not be read afterwards, so ` +
          'leftover helper processes are unknown. The recorded pid was cleared.',
      };
    }

    const leftover = pidsForDir(instance.dir, after.processes);
    leftover.forEach(function (pid) {
      signalPid(pid, 'SIGKILL', opts);
    });
    clearPid(tool, accountSlug, base);

    const foreignNote = recordedForeign
      ? ' The recorded pid now belongs to another program, so it was not signalled.'
      : '';
    return {
      killed: true,
      signalled: signalled,
      forceKilled: leftover,
      code: 'killed',
      message:
        `Killed ${adapter.name} instance for ${accountSlug}` +
        (leftover.length ? ` (force-killed ${leftover.length} leftover process(es))` : '') +
        '.' +
        foreignNote,
    };
  })();
}

// --- Integration helpers ---

function hasInstance(tool, accountSlug) {
  return fs.existsSync(instanceDir(tool, accountSlug));
}

export {
  instancesDir,
  listInstances,
  listAllInstances,
  getInstance,
  createInstance,
  hasInstance,
  checkLaunch,
  launchInstance,
  focusInstance,
  killInstance,
  updateState,
  hardenInstance,
  TOOL_ADAPTERS,
};
