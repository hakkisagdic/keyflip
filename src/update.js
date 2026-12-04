// Passive update notice + self-upgrade. The check fetches the repo's package.json
// version at most once per 24h (cached in <configDir>/.update-check.json), is
// timeout-boxed, and can never block or fail a command.
import fs from 'fs';
import path from 'path';
import { atomicWrite } from './fsutil.js';

const RAW_PKG_URL = 'https://raw.githubusercontent.com/hakkisagdic/keyflip/main/package.json';
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;

function cachePath(ctx) {
  return path.join(ctx.configDir, '.update-check.json');
}

function cmpVersions(a, b) {
  // 1 if a>b
  const pa = String(a).split('.').map(Number),
    pb = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1;
    if ((pa[i] || 0) < (pb[i] || 0)) return -1;
  }
  return 0;
}

// Latest known version (cached or freshly fetched); null when unknown.
async function latestVersion(ctx, opts) {
  opts = opts || {};
  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  try {
    const c = JSON.parse(fs.readFileSync(cachePath(ctx), 'utf8'));
    if (c && c.at && nowMs - c.at < CHECK_EVERY_MS) return c.latest || null;
  } catch (e) {
    /* no cache */
  }
  const doFetch = opts.fetch || (typeof fetch !== 'undefined' ? fetch : null);
  if (!doFetch) return null;
  let latest = null;
  try {
    const res = await doFetch(RAW_PKG_URL, {
      signal:
        typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(opts.timeoutMs || 2000)
          : undefined,
    });
    if (res && res.ok) latest = (await res.json()).version || null;
  } catch (e) {
    latest = null;
  }
  try {
    atomicWrite(cachePath(ctx), JSON.stringify({ at: nowMs, latest: latest }), 0o600);
  } catch (e) {
    /* ignore */
  }
  return latest;
}

// Print a one-line stderr notice when a newer version exists. Never throws.
async function maybeNotify(ctx, currentVersion, opts) {
  opts = opts || {};
  if (opts.suppress) return null;
  try {
    const latest = await latestVersion(ctx, opts);
    if (latest && cmpVersions(latest, currentVersion) > 0) {
      (opts.stderr || process.stderr).write(
        'ℹ️  keyflip ' + latest + ' is available (you have ' + currentVersion + ') — run: keyflip upgrade\n',
      );
      return latest;
    }
  } catch (e) {
    /* never block a command on this */
  }
  return null;
}

// `npm install -g git+…` without --install-links makes npm >= 9 SYMLINK the global
// package to its temporary clone dir, which npm then deletes — a dead `keyflip` bin.
const NPM_GIT_ARGS = ['install', '-g', '--install-links', 'git+https://github.com/hakkisagdic/keyflip.git'];

function realBin(binPath) {
  try {
    return fs.realpathSync(binPath);
  } catch (e) {
    return binPath;
  }
}

// The source checkout the bin runs from (npm link / install.sh --link), or null.
function checkoutRoot(binPath) {
  const root = path.dirname(path.dirname(realBin(binPath)));
  return fs.existsSync(path.join(root, '.git')) && fs.existsSync(path.join(root, 'package.json')) ? root : null;
}

// How was this copy installed?
// -> 'installer' (install.sh copy) | 'npm' | 'checkout' (git working tree) | 'unknown'
function detectInstallMethod(binPath) {
  const real = realBin(binPath);
  if (real.indexOf(path.join('.local', 'share', 'keyflip')) !== -1) return 'installer';
  if (real.indexOf('node_modules') !== -1) return 'npm';
  if (checkoutRoot(binPath)) return 'checkout';
  return 'unknown';
}

// Human-readable command (for messages/manual fallback).
function upgradeCommand(method, platform) {
  platform = platform || process.platform;
  if (method === 'installer') {
    return platform === 'win32'
      ? 'irm https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.ps1 | iex'
      : 'curl -fsSL https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.sh | bash';
  }
  if (method === 'npm') return 'npm ' + NPM_GIT_ARGS.join(' ');
  return null;
}

// The actual { cmd, args } to spawn — platform-appropriate, no shell assumptions
// (bash isn't present on Windows). npm is invoked directly (npm.cmd on Windows).
function upgradeSpawn(method, platform) {
  platform = platform || process.platform;
  if (method === 'npm') {
    return {
      cmd: platform === 'win32' ? 'npm.cmd' : 'npm',
      args: NPM_GIT_ARGS.slice(),
    };
  }
  if (method === 'installer') {
    if (platform === 'win32') {
      return {
        cmd: 'powershell',
        args: [
          '-NoProfile',
          '-Command',
          'irm https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.ps1 | iex',
        ],
      };
    }
    return {
      cmd: 'bash',
      args: ['-lc', 'curl -fsSL https://raw.githubusercontent.com/hakkisagdic/keyflip/main/install.sh | bash'],
    };
  }
  return null;
}

// After an upgrade the background services must run the new code from a freshly written job: a
// long-running daemon keeps the old code in memory, and its launchd plist may name an interpreter or a
// script path the upgrade moved (an fnm node version, an old global node_modules). -> the keyflip
// argv lists to run with the NEW binary: `daemon start` rewrites dev.keyflip.daemon's plist from the
// current install and reloads it. Only what is installed is touched; nothing is installed anew.
function servicesAfterUpgrade(home, platform, fsx) {
  fsx = fsx || fs;
  if ((platform || process.platform) !== 'darwin') return [];
  const plist = path.join(home, 'Library', 'LaunchAgents', 'dev.keyflip.daemon.plist');
  let installed = false;
  try {
    installed = fsx.existsSync(plist);
  } catch {
    installed = false;
  }
  return installed ? [['daemon', 'start']] : [];
}

export {
  servicesAfterUpgrade,
  latestVersion,
  maybeNotify,
  cmpVersions,
  detectInstallMethod,
  checkoutRoot,
  upgradeCommand,
  upgradeSpawn,
  RAW_PKG_URL,
};
