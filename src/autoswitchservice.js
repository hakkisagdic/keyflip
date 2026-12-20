// The autoswitch PILOT as an unattended background service. `keyflip autoswitch` alone is a
// foreground loop you must keep a terminal open for — so it never runs when you actually need it.
// This installs a scheduled `keyflip autoswitch --once -y` that fires on an INTERVAL (macOS launchd
// StartInterval; Linux cron */N) so account rotation happens on its own while you keep using Claude.
//
// Command-activated, NOT a hidden daemon: the user explicitly installs/removes it. Runner + home are
// injectable so tests never touch the real launchctl/crontab. Sibling of schedule.js (dream's
// nightly CALENDAR job); this one is INTERVAL-based and left separate so dream stays untouched.
//
// It must fail LOUDLY. The first version exec'd whatever `which keyflip` said — an fnm per-shell
// shim with `#!/usr/bin/env node` — and launchd, which has no node on its PATH, exited 127 on every
// run for days while `status` said "installed". Now: the job is `<absolute node> <absolute script>`
// (selfbin.js), install refuses an argv that cannot run, the job writes its output to a log, and
// status reads launchd's last exit code back.
import fs from 'fs';
import path from 'path';
import os from 'os';
import { fileURLToPath } from 'url';
import { run } from './exec.js';
import * as selfbin from './selfbin.js';
import * as _config from './config.js';

const LABEL = 'com.keyflip.autoswitch';
const CRON_MARK = '# keyflip-autoswitch (managed by keyflip)';
const COMMIT_FILE = '.commit';
const COPY_META_FILE = '.service-meta.json';
const RELEASES_DIR = 'releases';
const CURRENT_LINK = 'current';
const MANAGED_BY = 'keyflip-autoswitch-service';
const SHA_RE = /^[0-9a-f]{40}$/i;
const RELEASE_DIR_RE = /^[0-9a-f]{12}-[0-9]+-[0-9]+(?:-[0-9]+)?$/;
// eslint-disable-next-line no-control-regex
const CTRL_RE = /[\u0000-\u001f\u007f]/;

function xmlEsc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
function xmlUnesc(s) {
  return String(s).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}
// One POSIX shell word. Paths can hold spaces; the cron line runs under `/bin/sh -c`.
function shq(s) {
  s = String(s);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(s) ? s : "'" + s.replace(/'/g, "'\\''") + "'";
}

// `<absolute node> <absolute keyflip script> autoswitch --once -y …` (or a real native binary).
function autoswitchCommand(opts) {
  opts = opts || {};
  // threshold/strategy/group are bounded/whitelisted at the source so they can never carry shell
  // metacharacters into the Linux cron `/bin/sh -c` line.
  const args = ['autoswitch', '--once', '-y'];
  const th = parseInt(opts.threshold, 10);
  if (!isNaN(th)) args.push('--threshold', String(Math.min(100, Math.max(50, th))));
  if (_config.STRATEGIES.indexOf(opts.strategy) !== -1) args.push('--strategy', opts.strategy);
  if (opts.group && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.group)) args.push('--group', opts.group);
  if (opts.forceScript && opts.script) {
    return { exec: selfbin.nodePath(opts), args: [path.resolve(opts.script)].concat(args) };
  }
  const self = selfbin.resolveSelf({
    run: opts.run,
    fs: opts.fs,
    execPath: opts.execPath,
    fallbackScript: opts.script,
  });
  // A scheduled tick is non-interactive: --once does exactly one check, -y skips the confirm.
  const c = selfbin.argvFor(self, args);
  if (self.pathCopy) c.pathCopy = self.pathCopy; // the PATH's `keyflip` is another (older) copy
  return c;
}

function defaultRepoDir() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

function defaultCopyDir(home) {
  return path.join(home || os.homedir(), '.local', 'share', 'keyflip', 'service');
}

function validateGitRef(ref) {
  if (typeof ref !== 'string') return null;
  const s = ref.trim();
  if (!s || s.length > 256 || CTRL_RE.test(s)) return null;
  if (s.startsWith('-') || s.startsWith('/') || s.endsWith('/') || s.endsWith('.') || s.endsWith('.lock')) return null;
  if (s.indexOf('..') !== -1 || s.indexOf('@{') !== -1 || s.indexOf('//') !== -1) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(s)) return null;
  return s;
}

function canonicalPath(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(cur)) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    tail.unshift(path.basename(cur));
    cur = parent;
  }
  let base = cur;
  try {
    base = (fs.realpathSync.native || fs.realpathSync)(cur);
  } catch {
    base = cur;
  }
  return tail.length ? path.join.apply(path, [base].concat(tail)) : base;
}

function isSameOrInside(child, parent) {
  const rel = path.relative(parent, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function isPlainFile(filePath) {
  try {
    return fs.lstatSync(filePath).isFile();
  } catch {
    return false;
  }
}

function safeCurrentTarget(copyDir) {
  const linkPath = path.join(copyDir, CURRENT_LINK);
  let st;
  try {
    st = fs.lstatSync(linkPath);
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      return { exists: false, valid: true, targetRel: null, targetAbs: null, releaseName: null };
    }
    return { exists: true, valid: false, detail: (e && e.message) || 'cannot stat copy-dir/current' };
  }
  if (!st.isSymbolicLink()) {
    return { exists: true, valid: false, detail: 'copy-dir/current exists and is not a symlink' };
  }
  let rawTarget;
  try {
    rawTarget = fs.readlinkSync(linkPath);
  } catch (e) {
    return { exists: true, valid: false, detail: (e && e.message) || 'cannot read copy-dir/current symlink' };
  }
  const targetAbs = path.resolve(copyDir, rawTarget);
  const releasesRoot = path.resolve(copyDir, RELEASES_DIR);
  if (!isSameOrInside(targetAbs, releasesRoot) || targetAbs === releasesRoot) {
    return { exists: true, valid: false, detail: 'copy-dir/current points outside releases/' };
  }
  return {
    exists: true,
    valid: true,
    targetRel: rawTarget,
    targetAbs: targetAbs,
    releaseName: path.basename(targetAbs),
  };
}

function readCommitFile(filePath) {
  if (!isPlainFile(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, 'utf8').trim();
    return SHA_RE.test(raw) ? raw.toLowerCase() : null;
  } catch {
    return null;
  }
}

function readMetaFile(filePath) {
  if (!isPlainFile(filePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (typeof parsed.commit !== 'string' || !SHA_RE.test(parsed.commit.trim())) return null;
    if (typeof parsed.repoDir !== 'string' || !parsed.repoDir.trim()) return null;
    if (typeof parsed.updatedAt !== 'string' || !parsed.updatedAt.trim()) return null;
    if (parsed.managedBy !== undefined && parsed.managedBy !== MANAGED_BY) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isManagedServiceCopyDir(dir) {
  const commit = readCommitFile(path.join(dir, COMMIT_FILE));
  const meta = readMetaFile(path.join(dir, COPY_META_FILE));
  if (!commit || !meta) return false;
  if (meta.commit.trim().toLowerCase() !== commit) return false;
  const cur = safeCurrentTarget(dir);
  if (cur.exists && !cur.valid) return false;
  if (cur.exists) {
    try {
      return fs.statSync(cur.targetAbs).isDirectory() && isPlainFile(path.join(cur.targetAbs, 'bin', 'keyflip.js'));
    } catch {
      return false;
    }
  }
  return isPlainFile(path.join(dir, 'bin', 'keyflip.js'));
}

function validateCopyDir(copyDir, repoDir) {
  if (
    typeof copyDir !== 'string' ||
    !copyDir.trim() ||
    copyDir.length > 4096 ||
    CTRL_RE.test(copyDir) ||
    copyDir !== copyDir.trim()
  ) {
    return {
      ok: false,
      reason: 'invalid-copy-dir',
      detail: 'copy-dir must be a non-empty path without control characters or surrounding whitespace',
    };
  }
  const resolvedCopy = path.resolve(copyDir);
  const resolvedRepo = path.resolve(repoDir);
  let exists = false;
  try {
    const st = fs.lstatSync(resolvedCopy);
    if (st.isSymbolicLink()) {
      return { ok: false, reason: 'copy-dir-symlink', detail: 'copy-dir must not be a symlink' };
    }
    if (!st.isDirectory()) {
      return { ok: false, reason: 'copy-dir-not-directory', detail: 'copy-dir exists and is not a directory' };
    }
    exists = true;
  } catch (e) {
    if (!e || e.code !== 'ENOENT') {
      return { ok: false, reason: 'invalid-copy-dir', detail: (e && e.message) || 'cannot stat copy-dir' };
    }
  }
  const canonicalCopy = canonicalPath(resolvedCopy);
  const canonicalRepo = canonicalPath(resolvedRepo);
  if (resolvedCopy === path.parse(resolvedCopy).root || canonicalCopy === path.parse(canonicalCopy).root) {
    return { ok: false, reason: 'invalid-copy-dir', detail: 'copy-dir cannot be the filesystem root' };
  }
  if (isSameOrInside(resolvedCopy, resolvedRepo) || isSameOrInside(canonicalCopy, canonicalRepo)) {
    return {
      ok: false,
      reason: 'copy-dir-inside-repo',
      detail: 'copy-dir must not be the repository checkout or inside it',
    };
  }
  if (isSameOrInside(resolvedRepo, resolvedCopy) || isSameOrInside(canonicalRepo, canonicalCopy)) {
    return {
      ok: false,
      reason: 'copy-dir-parent-of-repo',
      detail: 'copy-dir must not be a parent directory of the repository checkout',
    };
  }
  if (exists) {
    let entries;
    try {
      entries = fs.readdirSync(resolvedCopy);
    } catch (e) {
      return { ok: false, reason: 'invalid-copy-dir', detail: (e && e.message) || 'cannot read copy-dir' };
    }
    if (entries.length > 0) {
      const cur = safeCurrentTarget(resolvedCopy);
      if (cur.exists && !cur.valid) {
        return { ok: false, reason: 'corrupt-copy-dir', detail: cur.detail };
      }
      if (!isManagedServiceCopyDir(resolvedCopy)) {
        return {
          ok: false,
          reason: 'unmanaged-copy-dir',
          detail:
            'copy-dir already exists, is not empty, and is not an existing keyflip service copy (missing valid .commit and .service-meta.json markers)',
        };
      }
    }
  }
  return { ok: true, path: resolvedCopy };
}

function readCopyCommit(copyDir) {
  if (!copyDir) return null;
  const cur = safeCurrentTarget(copyDir);
  if (cur.exists && cur.valid) {
    const c = readCommitFile(path.join(cur.targetAbs, COMMIT_FILE));
    if (c) return c;
  }
  return readCommitFile(path.join(copyDir, COMMIT_FILE));
}

function readCopyMeta(copyDir) {
  if (!copyDir) return null;
  const cur = safeCurrentTarget(copyDir);
  if (cur.exists && cur.valid) {
    const m = readMetaFile(path.join(cur.targetAbs, COPY_META_FILE));
    if (m) return m;
  }
  return readMetaFile(path.join(copyDir, COPY_META_FILE));
}

function copyDirFromArgv(argv) {
  if (!Array.isArray(argv) || argv.length < 2) return null;
  const script = argv[1];
  if (typeof script !== 'string' || !/[\\/]bin[\\/]keyflip\.js$/.test(script)) return null;
  const parent = path.resolve(path.dirname(script), '..');
  if (path.basename(parent) === CURRENT_LINK) {
    const root = path.dirname(parent);
    if (readCopyCommit(root)) return root;
  }
  return readCopyCommit(parent) ? parent : null;
}

function writeFileAtomic(filePath, content, mode, suffix) {
  const tmpPath = filePath + '.tmp.' + suffix;
  try {
    fs.writeFileSync(tmpPath, content, { mode: mode });
    fs.renameSync(tmpPath, filePath);
  } catch (e) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      /* ignore */
    }
    throw e;
  }
}

function resolveGitRef(repoDir, ref, runner) {
  const safeRef = validateGitRef(ref);
  if (!safeRef) return { ok: false, detail: 'invalid git ref' };
  const r = runner('git', ['-C', repoDir, 'rev-parse', '--verify', safeRef + '^{commit}']);
  if (!r || r.code !== 0) {
    return { ok: false, detail: (r && r.stderr && String(r.stderr).trim()) || 'git rev-parse failed' };
  }
  const sha = String(r.stdout || '').trim();
  if (!SHA_RE.test(sha)) return { ok: false, detail: 'unexpected commit id from git rev-parse' };
  return { ok: true, sha: sha.toLowerCase() };
}

function checkCleanTree(repoDir, runner) {
  const r = runner('git', ['-C', repoDir, 'status', '--porcelain']);
  if (!r || r.code !== 0) {
    return {
      ok: false,
      reason: 'git-error',
      detail: (r && r.stderr && String(r.stderr).trim()) || 'git status failed',
    };
  }
  if (String(r.stdout || '').trim() !== '') {
    return { ok: false, reason: 'dirty-tree', detail: 'working tree has uncommitted or untracked changes' };
  }
  return { ok: true };
}

function syncServiceCopy(opts) {
  opts = opts || {};
  const runner = opts.run || run;
  const repoDir = opts.repoDir ? path.resolve(opts.repoDir) : defaultRepoDir();
  const dirCheck = validateCopyDir(opts.copyDir, repoDir);
  if (!dirCheck.ok) return dirCheck;
  const resolvedCopy = dirCheck.path;
  const ref = opts.ref !== undefined ? opts.ref : 'origin/main';
  const requireClean = opts.requireClean !== false;
  const requireOriginMain = opts.requireOriginMain !== false;

  if (requireClean) {
    const clean = checkCleanTree(repoDir, runner);
    if (!clean.ok) return Object.assign({ copyDir: resolvedCopy }, clean);
  }

  if (opts.fetch === true) {
    const fetchRes = runner('git', ['-C', repoDir, 'fetch', 'origin', 'main']);
    if (!fetchRes || fetchRes.code !== 0) {
      return {
        ok: false,
        reason: 'fetch-failed',
        detail: (fetchRes && fetchRes.stderr && String(fetchRes.stderr).trim()) || 'git fetch origin main failed',
        copyDir: resolvedCopy,
      };
    }
  }

  const refRes = resolveGitRef(repoDir, ref, runner);
  if (!refRes.ok) {
    return { ok: false, reason: 'bad-ref', detail: refRes.detail, copyDir: resolvedCopy };
  }

  const originRes = resolveGitRef(repoDir, 'origin/main', runner);
  if (requireOriginMain) {
    if (!originRes.ok) {
      return { ok: false, reason: 'no-origin-main', detail: originRes.detail, copyDir: resolvedCopy };
    }
    if (refRes.sha !== originRes.sha) {
      const originDesc = opts.fetch ? 'origin/main' : 'local origin/main (unfetched tracking ref)';
      return {
        ok: false,
        reason: 'not-origin-main',
        detail:
          'ref ' +
          ref +
          ' (' +
          refRes.sha.slice(0, 12) +
          ') is not the tip of ' +
          originDesc +
          ' (' +
          originRes.sha.slice(0, 12) +
          ')',
        commit: refRes.sha,
        originMainCommit: originRes.sha,
        copyDir: resolvedCopy,
      };
    }
  }

  const nowMs = opts.nowMs !== undefined ? opts.nowMs : Date.now();
  const parentDir = path.dirname(resolvedCopy);
  const baseName = path.basename(resolvedCopy);
  const stageDir = path.join(parentDir, '.' + baseName + '.stage.' + process.pid + '.' + nowMs);
  const tarFile = stageDir + '.tar';

  function cleanupStage() {
    try {
      fs.rmSync(tarFile, { force: true });
    } catch {
      /* ignore */
    }
    try {
      fs.rmSync(stageDir, { recursive: true, force: true });
    } catch {
      /* ignore */
    }
  }

  try {
    fs.mkdirSync(stageDir, { recursive: true });
    if (typeof opts.copyFiles === 'function') {
      opts.copyFiles(stageDir, refRes.sha);
    } else {
      const arch = runner('git', ['-C', repoDir, 'archive', '--format=tar', '--output=' + tarFile, refRes.sha]);
      if (!arch || arch.code !== 0) {
        cleanupStage();
        return {
          ok: false,
          reason: 'archive-failed',
          detail: (arch && arch.stderr && String(arch.stderr).trim()) || 'git archive failed',
          copyDir: resolvedCopy,
        };
      }
      const ext = runner('tar', ['-xf', tarFile, '-C', stageDir]);
      try {
        fs.rmSync(tarFile, { force: true });
      } catch {
        /* ignore */
      }
      if (!ext || ext.code !== 0) {
        cleanupStage();
        return {
          ok: false,
          reason: 'extract-failed',
          detail: (ext && ext.stderr && String(ext.stderr).trim()) || 'tar extract failed',
          copyDir: resolvedCopy,
        };
      }
    }

    const entryScript = path.join(stageDir, 'bin', 'keyflip.js');
    if (!fs.existsSync(entryScript)) {
      cleanupStage();
      return {
        ok: false,
        reason: 'missing-entrypoint',
        detail: 'copied ref has no bin/keyflip.js',
        copyDir: resolvedCopy,
      };
    }

    if (opts.installProdDeps !== false) {
      let deps = null;
      try {
        const pkg = JSON.parse(fs.readFileSync(path.join(stageDir, 'package.json'), 'utf8'));
        deps = pkg && pkg.dependencies && Object.keys(pkg.dependencies).length > 0 ? pkg.dependencies : null;
      } catch {
        deps = null;
      }
      if (deps) {
        if (path.resolve(stageDir) === repoDir) {
          cleanupStage();
          return {
            ok: false,
            reason: 'invalid-stage-dir',
            detail: 'refusing to run npm ci inside repository checkout',
            copyDir: resolvedCopy,
          };
        }
        const npmRes = runner('npm', ['ci', '--omit=dev'], undefined, { cwd: stageDir });
        if (!npmRes || npmRes.code !== 0) {
          cleanupStage();
          return {
            ok: false,
            reason: 'npm-ci-failed',
            detail: (npmRes && npmRes.stderr && String(npmRes.stderr).trim()) || 'npm ci --omit=dev failed',
            copyDir: resolvedCopy,
          };
        }
      }
    }

    const metaObj = {
      managedBy: MANAGED_BY,
      commit: refRes.sha,
      repoDir: repoDir,
      ref: String(ref),
      originMainRefSource: opts.fetch ? 'fetched' : 'local-tracking',
      updatedAt: new Date(nowMs).toISOString(),
    };

    fs.writeFileSync(path.join(stageDir, COMMIT_FILE), refRes.sha + '\n', { mode: 0o644 });
    fs.writeFileSync(path.join(stageDir, COPY_META_FILE), JSON.stringify(metaObj, null, 2) + '\n', { mode: 0o644 });

    const prevCur = safeCurrentTarget(resolvedCopy);
    if (prevCur.exists && !prevCur.valid) {
      cleanupStage();
      return { ok: false, reason: 'corrupt-copy-dir', detail: prevCur.detail, copyDir: resolvedCopy };
    }
    const prevReleaseName = prevCur.exists && prevCur.valid ? prevCur.releaseName : null;

    const releasesDir = path.join(resolvedCopy, RELEASES_DIR);
    fs.mkdirSync(releasesDir, { recursive: true });
    let relName = refRes.sha.slice(0, 12) + '-' + nowMs + '-' + process.pid;
    let seq = 1;
    while (fs.existsSync(path.join(releasesDir, relName))) {
      relName = refRes.sha.slice(0, 12) + '-' + nowMs + '-' + process.pid + '-' + seq;
      seq += 1;
    }
    const releaseDir = path.join(releasesDir, relName);
    fs.renameSync(stageDir, releaseDir);

    if (typeof opts.onBeforeSwap === 'function') {
      opts.onBeforeSwap({
        copyDir: resolvedCopy,
        releaseDir: releaseDir,
        script: path.join(resolvedCopy, CURRENT_LINK, 'bin', 'keyflip.js'),
      });
    }

    const tmpLink = path.join(resolvedCopy, '.' + CURRENT_LINK + '.tmp.' + process.pid + '.' + nowMs);
    const currentLink = path.join(resolvedCopy, CURRENT_LINK);
    const relTarget = path.join(RELEASES_DIR, relName);
    try {
      fs.symlinkSync(relTarget, tmpLink);
      fs.renameSync(tmpLink, currentLink);
    } catch (swapErr) {
      try {
        fs.rmSync(tmpLink, { force: true });
      } catch {
        /* ignore */
      }
      try {
        fs.rmSync(releaseDir, { recursive: true, force: true });
      } catch {
        /* ignore */
      }
      throw swapErr;
    }

    const suffix = process.pid + '.' + nowMs;
    writeFileAtomic(path.join(resolvedCopy, COMMIT_FILE), refRes.sha + '\n', 0o644, suffix);
    writeFileAtomic(
      path.join(resolvedCopy, COPY_META_FILE),
      JSON.stringify(Object.assign({ release: relName }, metaObj), null, 2) + '\n',
      0o644,
      suffix,
    );

    try {
      const releaseEntries = fs.readdirSync(releasesDir);
      for (let i = 0; i < releaseEntries.length; i++) {
        const entryName = releaseEntries[i];
        if (entryName === relName || entryName === prevReleaseName) continue;
        if (!RELEASE_DIR_RE.test(entryName)) continue;
        const oldPath = path.join(releasesDir, entryName);
        try {
          if (fs.lstatSync(oldPath).isDirectory()) {
            fs.rmSync(oldPath, { recursive: true, force: true });
          }
        } catch {
          /* ignore */
        }
      }
    } catch {
      /* ignore */
    }

    return {
      ok: true,
      copyDir: resolvedCopy,
      releaseDir: releaseDir,
      script: path.join(resolvedCopy, CURRENT_LINK, 'bin', 'keyflip.js'),
      commit: refRes.sha,
      originMainCommit: originRes.ok ? originRes.sha : null,
      originMainRefSource: opts.fetch ? 'fetched' : 'local-tracking',
      fetched: !!opts.fetch,
      originMainNote: opts.fetch
        ? 'fetched origin/main from remote'
        : 'compared against local remote-tracking ref origin/main (not fetched; pass --fetch or run git fetch origin first)',
      repoDir: repoDir,
    };
  } catch (e) {
    cleanupStage();
    return {
      ok: false,
      reason: 'copy-failed',
      detail: (e && e.message) || String(e),
      copyDir: resolvedCopy,
    };
  }
}

// Interval in seconds, clamped so a runaway config can't hammer the endpoint (min 60s) or drift
// uselessly long (max 6h). launchd wants seconds; cron gets whole minutes (min 1).
function intervalSec(opts) {
  return Math.min(21600, Math.max(60, parseInt(opts && opts.interval, 10) || 300));
}

// Where the job's stdout+stderr go. Without it a job that fails every time is indistinguishable
// from one that never ran.
function logPath(home) {
  return path.join(home || os.homedir(), 'Library', 'Logs', 'autoswitch-keyflip.log');
}
function cronLogPath(home) {
  return path.join(home || os.homedir(), '.cache', 'keyflip', 'autoswitch.log');
}

// ---- macOS launchd (StartInterval) ----
function plistPath(home) {
  return path.join(home || os.homedir(), 'Library', 'LaunchAgents', LABEL + '.plist');
}
function buildPlist(opts) {
  opts = opts || {};
  const c = opts.command || autoswitchCommand(opts);
  const prog = [c.exec]
    .concat(c.args)
    .map(function (a) {
      return '      <string>' + xmlEsc(a) + '</string>';
    })
    .join('\n');
  const log = xmlEsc(logPath(opts.home));
  return (
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
    '<plist version="1.0">\n  <dict>\n' +
    '    <key>Label</key><string>' +
    LABEL +
    '</string>\n' +
    '    <key>ProgramArguments</key>\n    <array>\n' +
    prog +
    '\n    </array>\n' +
    // Anything the tick spawns (ps, security, osascript, open) must resolve without a login shell.
    '    <key>EnvironmentVariables</key>\n    <dict>\n      <key>PATH</key><string>' +
    xmlEsc(selfbin.jobPath(c.exec)) +
    '</string>\n    </dict>\n' +
    '    <key>StartInterval</key><integer>' +
    intervalSec(opts) +
    '</integer>\n' +
    '    <key>StandardOutPath</key><string>' +
    log +
    '</string>\n' +
    '    <key>StandardErrorPath</key><string>' +
    log +
    '</string>\n' +
    '    <key>RunAtLoad</key><true/>\n  </dict>\n</plist>\n'
  );
}
// ProgramArguments back out of an installed plist (status/doctor read what launchd will run).
function plistArgs(text) {
  const block = /<key>ProgramArguments<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(String(text || ''));
  if (!block) return null;
  return (block[1].match(/<string>([\s\S]*?)<\/string>/g) || []).map(function (s) {
    return xmlUnesc(s.replace(/<\/?string>/g, ''));
  });
}
// Copy an existing plist to `<plist>.bak.<ts>` (or `.<seq>` on same-millisecond collision)
// exclusively so an earlier backup is never overwritten. Returns the backup path, or null when no
// plist existed.
function backupPlist(plistFile, nowMs) {
  if (!fs.existsSync(plistFile)) return null;
  const ts = nowMs !== undefined && nowMs !== null ? nowMs : Date.now();
  const base = plistFile + '.bak.' + ts;
  for (let seq = 0; ; seq += 1) {
    const candidate = seq === 0 ? base : base + '.' + seq;
    try {
      fs.copyFileSync(plistFile, candidate, fs.constants.COPYFILE_EXCL);
      return candidate;
    } catch (e) {
      if (e && e.code === 'EEXIST') continue;
      throw e;
    }
  }
}
function installLaunchd(opts) {
  opts = opts || {};
  const runner = opts.run || run;
  const p = plistPath(opts.home);
  let copySync = null;
  let cmdOpts = opts;
  if (opts.copyDir) {
    copySync = syncServiceCopy({
      repoDir: opts.repoDir,
      copyDir: opts.copyDir,
      ref: opts.ref,
      fetch: opts.fetch,
      requireClean: opts.requireClean,
      requireOriginMain: opts.requireOriginMain,
      installProdDeps: opts.installProdDeps,
      run: runner,
      copyFiles: opts.copyFiles,
      onBeforeSwap: opts.onBeforeSwap,
      nowMs: opts.nowMs,
    });
    if (!copySync.ok) {
      return {
        ok: false,
        reason: copySync.reason,
        detail: copySync.detail,
        copyDir: copySync.copyDir,
        path: p,
      };
    }
    cmdOpts = Object.assign({}, opts, { script: copySync.script, forceScript: true });
  }
  const c = autoswitchCommand(cmdOpts);
  // Refuse to schedule something that cannot run: a 127 every two minutes is worse than no service,
  // because `status` used to call it installed.
  const bad = selfbin.problems(c, { fs: opts.fs });
  if (bad.length) return { ok: false, reason: 'unrunnable', detail: bad.join('; '), path: p };
  const writePlist =
    typeof opts.writePlist === 'function'
      ? opts.writePlist
      : function (plistFile, content) {
          fs.writeFileSync(plistFile, content);
        };
  let backupPath;
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.mkdirSync(path.dirname(logPath(opts.home)), { recursive: true });
    backupPath = backupPlist(p, opts.nowMs);
    writePlist(p, buildPlist(Object.assign({}, cmdOpts, { command: c })));
  } catch (e) {
    return { ok: false, reason: 'write-failed', detail: e.message };
  }
  runner('launchctl', ['unload', p]); // idempotent
  const r = runner('launchctl', ['load', p]);
  return {
    ok: !r || r.code === 0,
    path: p,
    backupPath: backupPath || undefined,
    intervalSec: intervalSec(opts),
    log: logPath(opts.home),
    exec: c.exec,
    args: c.args,
    pathCopy: c.pathCopy || undefined,
    copyDir: copySync ? copySync.copyDir : undefined,
    commit: copySync ? copySync.commit : undefined,
  };
}
function uninstallLaunchd(opts) {
  opts = opts || {};
  const runner = opts.run || run;
  const p = plistPath(opts.home);
  const existed = fs.existsSync(p);
  runner('launchctl', ['unload', p]);
  try {
    fs.rmSync(p, { force: true });
  } catch (e) {
    /* ignore */
  }
  return { ok: true, path: p, existed: existed };
}

// `launchctl list` rows: "<pid|-> <status> <label>". status is the last exit code, or a negative
// signal number. -> { loaded, pid, lastExit } (lastExit null = never exited yet).
function launchdState(runner) {
  const r = runner('launchctl', ['list']);
  if (!r || r.code !== 0) return { loaded: null, pid: null, lastExit: null };
  const lines = String(r.stdout || '').split('\n');
  for (let i = 0; i < lines.length; i++) {
    const cols = lines[i].trim().split(/\s+/);
    if (cols.length >= 3 && cols[cols.length - 1] === LABEL) {
      const pid = /^[0-9]+$/.test(cols[0]) ? parseInt(cols[0], 10) : null;
      const st = /^-?[0-9]+$/.test(cols[1]) ? parseInt(cols[1], 10) : null;
      return { loaded: true, pid: pid, lastExit: st };
    }
  }
  return { loaded: false, pid: null, lastExit: null };
}

// What a last exit code means, in words — 127 is the one this module was rewritten for.
function explainExit(code) {
  if (code === null || code === undefined) return null;
  if (code === 0) return 'ok';
  if (code === 127) return 'command not found (the program or its interpreter is not on launchd PATH)';
  if (code === 126) return 'not executable';
  if (code < 0) return 'killed by signal ' + -code;
  return 'exited with ' + code + ' (see the log)';
}

// ---- Linux crontab (*/N minutes) ----
function cronLine(opts) {
  opts = opts || {};
  const c = opts.command || autoswitchCommand(opts);
  const everyMin = Math.max(1, Math.round(intervalSec(opts) / 60));
  const spec =
    everyMin >= 60 ? '0 */' + Math.min(23, Math.round(everyMin / 60)) + ' * * *' : '*/' + everyMin + ' * * * *';
  return (
    spec +
    ' ' +
    [c.exec].concat(c.args).map(shq).join(' ') +
    ' >>' +
    shq(cronLogPath(opts.home)) +
    ' 2>&1  ' +
    CRON_MARK
  );
}
function readCron(runner) {
  const r = runner('crontab', ['-l']);
  return r && r.code === 0 ? String(r.stdout || '') : '';
}
function installCron(opts) {
  opts = opts || {};
  const runner = opts.run || run;
  let copySync = null;
  let cmdOpts = opts;
  if (opts.copyDir) {
    copySync = syncServiceCopy({
      repoDir: opts.repoDir,
      copyDir: opts.copyDir,
      ref: opts.ref,
      fetch: opts.fetch,
      requireClean: opts.requireClean,
      requireOriginMain: opts.requireOriginMain,
      installProdDeps: opts.installProdDeps,
      run: runner,
      copyFiles: opts.copyFiles,
      onBeforeSwap: opts.onBeforeSwap,
      nowMs: opts.nowMs,
    });
    if (!copySync.ok) {
      return { ok: false, reason: copySync.reason, detail: copySync.detail, copyDir: copySync.copyDir };
    }
    cmdOpts = Object.assign({}, opts, { script: copySync.script, forceScript: true });
  }
  const c = autoswitchCommand(cmdOpts);
  const bad = selfbin.problems(c, { fs: opts.fs });
  if (bad.length) return { ok: false, reason: 'unrunnable', detail: bad.join('; ') };
  try {
    fs.mkdirSync(path.dirname(cronLogPath(opts.home)), { recursive: true });
  } catch (e) {
    /* the redirect then fails visibly in cron's mail, not silently */
  }
  const kept = readCron(runner)
    .split('\n')
    .filter(function (l) {
      return l.trim() && l.indexOf(CRON_MARK) === -1;
    });
  kept.push(cronLine(Object.assign({}, cmdOpts, { command: c })));
  const r = runner('crontab', ['-'], kept.join('\n') + '\n');
  return {
    ok: !!(r && r.code === 0),
    intervalSec: intervalSec(opts),
    log: cronLogPath(opts.home),
    copyDir: copySync ? copySync.copyDir : undefined,
    commit: copySync ? copySync.commit : undefined,
  };
}
function uninstallCron(opts) {
  opts = opts || {};
  const runner = opts.run || run;
  const all = readCron(runner).split('\n');
  const kept = all.filter(function (l) {
    return l.trim() && l.indexOf(CRON_MARK) === -1;
  });
  const existed = all.some(function (l) {
    return l.indexOf(CRON_MARK) !== -1;
  });
  const r = runner('crontab', ['-'], kept.length ? kept.join('\n') + '\n' : '');
  return { ok: !!(r && r.code === 0), existed: existed };
}

function refresh(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  let copyDir = opts.copyDir || null;
  if (!copyDir && ctx && ctx.platform === 'darwin') {
    try {
      const p = plistPath(opts.home);
      if (fs.existsSync(p)) {
        copyDir = copyDirFromArgv(plistArgs(fs.readFileSync(p, 'utf8')));
      }
    } catch {
      copyDir = null;
    }
  }
  if (!copyDir) copyDir = defaultCopyDir(opts.home);
  const meta = readCopyMeta(copyDir);
  const repoDir = opts.repoDir || (meta && meta.repoDir) || defaultRepoDir();
  return syncServiceCopy({
    repoDir: repoDir,
    copyDir: copyDir,
    ref: opts.ref || 'origin/main',
    fetch: opts.fetch,
    requireClean: true,
    requireOriginMain: true,
    installProdDeps: opts.installProdDeps,
    run: runner,
    copyFiles: opts.copyFiles,
    onBeforeSwap: opts.onBeforeSwap,
    nowMs: opts.nowMs,
  });
}
// ---- platform dispatch ----
function install(ctx, opts) {
  opts = Object.assign({}, opts);
  if (ctx.platform === 'darwin') return Object.assign({ kind: 'launchd' }, installLaunchd(opts));
  if (ctx.platform === 'linux') return Object.assign({ kind: 'cron' }, installCron(opts));
  return { ok: false, kind: 'unsupported', reason: 'the autoswitch service is macOS/Linux-only for now' };
}
function uninstall(ctx, opts) {
  opts = Object.assign({}, opts);
  if (ctx.platform === 'darwin') return Object.assign({ kind: 'launchd' }, uninstallLaunchd(opts));
  if (ctx.platform === 'linux') return Object.assign({ kind: 'cron' }, uninstallCron(opts));
  return { ok: false, kind: 'unsupported' };
}
function argOf(args, flag) {
  const i = (args || []).indexOf(flag);
  return i !== -1 && i + 1 < args.length ? args[i + 1] : null;
}
// installed ≠ working. `healthy` is true only when the job is installed, loaded, its argv can run,
// and its last run (if any) exited 0. `problems` says what to fix; `fix` is the command.
function status(ctx, opts) {
  opts = opts || {};
  const runner = opts.run || run;
  if (ctx.platform === 'darwin') {
    const p = plistPath(opts.home);
    if (!fs.existsSync(p)) return { kind: 'launchd', installed: false, healthy: false, path: p };
    let argv = null;
    try {
      argv = plistArgs(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      argv = null;
    }
    const out = { kind: 'launchd', installed: true, path: p, log: logPath(opts.home) };
    const problems =
      argv && argv.length
        ? selfbin.problems({ exec: argv[0], args: argv.slice(1) }, { fs: opts.fs })
        : ['the plist has no ProgramArguments'];
    out.program = argv ? argv[0] : null;
    out.threshold = argv ? parseInt(argOf(argv, '--threshold'), 10) || null : null;
    out.strategy = argv ? argOf(argv, '--strategy') : null;
    // Not written into the job: the tick reads them from keyflip config on every run.
    out.policySource = out.threshold && out.strategy ? 'job' : out.threshold || out.strategy ? 'job+config' : 'config';
    if (!out.threshold) {
      try {
        out.threshold = _config.get(ctx, 'autoswitch.threshold');
      } catch (e) {
        out.threshold = null;
      }
    }
    if (!out.strategy) {
      try {
        out.strategy = _config.get(ctx, 'autoswitch.strategy');
      } catch (e) {
        out.strategy = null;
      }
    }
    const ls = launchdState(runner);
    out.loaded = ls.loaded;
    out.pid = ls.pid;
    out.lastExit = ls.lastExit;
    out.lastExitMeaning = explainExit(ls.lastExit);
    if (ls.loaded === false) problems.push('the plist exists but launchd has not loaded it');
    if (ls.lastExit !== null && ls.lastExit !== 0) problems.push('last run failed: ' + explainExit(ls.lastExit));
    const detectedCopyDir = opts.copyDir ? path.resolve(opts.copyDir) : copyDirFromArgv(argv);
    out.copyDir = detectedCopyDir || null;
    out.copyCommit = detectedCopyDir ? readCopyCommit(detectedCopyDir) : null;
    out.originMainCommit = null;
    out.originMainRefSource = null;
    out.originMainNote = null;
    out.matchesOriginMain = null;
    if (out.copyCommit) {
      const meta = readCopyMeta(detectedCopyDir);
      const repoDir = opts.repoDir || (meta && meta.repoDir) || defaultRepoDir();
      const originRes = resolveGitRef(repoDir, 'origin/main', runner);
      if (originRes.ok) {
        out.originMainCommit = originRes.sha;
        out.originMainRefSource = 'local-tracking';
        out.originMainNote =
          'compared against local remote-tracking ref origin/main (run git fetch origin to verify remote)';
        out.matchesOriginMain = out.copyCommit === originRes.sha;
        if (!out.matchesOriginMain) {
          out.copyWarning =
            'service copy (' +
            out.copyCommit.slice(0, 12) +
            ') differs from local origin/main (' +
            originRes.sha.slice(0, 12) +
            ') — run: git fetch origin && keyflip autoswitch service refresh';
        }
      }
    }
    out.problems = problems;
    out.healthy = problems.length === 0;
    if (!out.healthy) out.fix = 'keyflip autoswitch install   (rewrites the job with an absolute node path)';
    return out;
  }
  if (ctx.platform === 'linux') {
    const line = readCron(runner)
      .split('\n')
      .filter(function (l) {
        return l.indexOf(CRON_MARK) !== -1;
      })[0];
    if (!line) return { kind: 'cron', installed: false, healthy: false };
    return { kind: 'cron', installed: true, healthy: true, log: cronLogPath(opts.home) };
  }
  return { kind: 'unsupported', installed: false, healthy: false };
}

export {
  LABEL,
  CRON_MARK,
  COMMIT_FILE,
  COPY_META_FILE,
  autoswitchCommand,
  intervalSec,
  buildPlist,
  plistArgs,
  cronLine,
  plistPath,
  logPath,
  cronLogPath,
  defaultRepoDir,
  defaultCopyDir,
  readCopyCommit,
  readCopyMeta,
  copyDirFromArgv,
  validateCopyDir,
  isManagedServiceCopyDir,
  resolveGitRef,
  checkCleanTree,
  syncServiceCopy,
  launchdState,
  explainExit,
  installLaunchd,
  uninstallLaunchd,
  installCron,
  uninstallCron,
  install,
  uninstall,
  refresh,
  status,
};
