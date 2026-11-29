// Desktop UI automation driver over `agent-desktop` with hard safety guard and macOS Vision OCR fallback.
// Degrades cleanly to `{ available: false }` when `agent-desktop` (or `swiftc` for OCR) is absent.
// Never writes AX trees, screen text, emails, or screenshots to logs or persistent storage.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { run as _execRun } from '../exec.js';
import * as _spawnguard from '../spawnguard.js';
import * as _profiles from '../profiles.js';
import * as _log from '../log.js';
import { decide as _decide, isSafeQuitButton } from './rules.js';
import * as _guard from './guard.js';

const AGENT_DESKTOP_BIN = 'agent-desktop';
const INTERACTIVE_ROLES = new Set(['axbutton', 'axlink', 'axmenuitem', 'axcheckbox', 'axradiobutton']);
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const MAX_TREE_DEPTH = 64;

function isExecutableFile(candidate, platform) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (platform === 'win32') return true;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function scanPathForTool(toolName, pathEnv, platform) {
  const dirs = String(pathEnv || '')
    .split(path.delimiter)
    .filter(Boolean);
  const names = platform === 'win32' ? [toolName + '.exe', toolName] : [toolName];
  for (let i = 0; i < dirs.length; i++) {
    for (let j = 0; j < names.length; j++) {
      const candidate = path.join(dirs[i], names[j]);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }
  return null;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function findTool(toolName, opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  if (typeof opts.which === 'function') {
    const res = opts.which(toolName);
    return typeof res === 'string' && res.trim() ? res.trim() : null;
  }
  if (toolName === AGENT_DESKTOP_BIN && opts.bin !== undefined) {
    return typeof opts.bin === 'string' && opts.bin.trim() ? opts.bin.trim() : null;
  }
  if (toolName === 'swiftc' && opts.swiftc !== undefined) {
    return typeof opts.swiftc === 'string' && opts.swiftc.trim() ? opts.swiftc.trim() : null;
  }
  if (typeof opts.path === 'string') {
    return scanPathForTool(toolName, opts.path, platform);
  }
  if (typeof opts.run === 'function') {
    const cmd = platform === 'win32' ? 'where' : 'which';
    try {
      const r = opts.run(cmd, [toolName]);
      if (r && r.code === 0) {
        const line = String(r.stdout || '')
          .split(/\r?\n/)
          .map(function (l) {
            return l.trim();
          })
          .find(Boolean);
        if (line) {
          const base = path.basename(line);
          const re = new RegExp('^' + escapeRegExp(toolName) + '(\\.exe)?$', 'i');
          if (re.test(base)) return line;
        }
      }
    } catch {
      return null;
    }
    return null;
  }
  if (_spawnguard.active()) return null;
  return scanPathForTool(toolName, process.env.PATH || '', platform);
}

function findBinary(opts) {
  return findTool(AGENT_DESKTOP_BIN, opts);
}

function firstNonEmptyString(values) {
  for (let i = 0; i < values.length; i++) {
    if (typeof values[i] === 'string' && values[i].trim()) return values[i].trim();
  }
  return '';
}

function parseJsonSafe(raw) {
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

// Isolated parsing boundary for assumed `agent-desktop` snapshot JSON.
function normalizeTree(raw) {
  const parsed = typeof raw === 'string' ? parseJsonSafe(raw) : raw;
  const root =
    parsed && typeof parsed === 'object' ? (parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed) : {};
  const app = typeof root.app === 'string' ? root.app.trim() : '';
  const windowTitle = firstNonEmptyString([root.window, root.title]);
  let url = typeof root.url === 'string' ? root.url.trim() : '';

  const nodes = [];
  const seen = new Set();

  function visit(item, depth) {
    if (!item || typeof item !== 'object' || depth > MAX_TREE_DEPTH) return;
    if (seen.has(item)) return;
    seen.add(item);

    if (Array.isArray(item)) {
      for (let i = 0; i < item.length; i++) visit(item[i], depth + 1);
      return;
    }

    const role = typeof item.role === 'string' ? item.role.trim() : '';
    const subrole = typeof item.subrole === 'string' ? item.subrole.trim() : '';
    const ref = typeof item.ref === 'string' ? item.ref.trim() : '';
    const name = firstNonEmptyString([item.name, item.title, item.label, item.description]);
    const nodeUrl = typeof item.url === 'string' ? item.url.trim() : '';
    if (!url && nodeUrl) url = nodeUrl;

    const secure = _guard.isSecureRole({
      role: role,
      subrole: subrole,
      secure: item.secure,
      type: item.type,
    });
    const rawValue = !secure && typeof item.value === 'string' ? item.value.trim() : '';
    const interactive =
      typeof item.interactive === 'boolean'
        ? item.interactive
        : Boolean(ref && INTERACTIVE_ROLES.has(role.toLowerCase()));

    if (ref || role || name || rawValue || nodeUrl) {
      nodes.push({
        ref: ref,
        role: role,
        subrole: subrole,
        name: name,
        value: rawValue,
        url: nodeUrl,
        secure: secure,
        interactive: interactive,
      });
    }

    const childLists = [item.tree, item.nodes, item.elements, item.children];
    for (let c = 0; c < childLists.length; c++) {
      if (Array.isArray(childLists[c])) {
        for (let k = 0; k < childLists[c].length; k++) {
          visit(childLists[c][k], depth + 1);
        }
      }
    }
  }

  const topList = Array.isArray(root) ? root : root.tree || root.nodes || root.elements || root.children || [];
  visit(topList, 0);

  const buttons = nodes.filter(function (n) {
    return (n.interactive || INTERACTIVE_ROLES.has(n.role.toLowerCase())) && Boolean(n.name);
  });

  const texts = [];
  if (windowTitle) texts.push(windowTitle);
  nodes.forEach(function (n) {
    if (n.secure) return;
    if (n.name && texts.indexOf(n.name) === -1) texts.push(n.name);
    if (n.value && texts.indexOf(n.value) === -1) texts.push(n.value);
  });

  const text = texts.join('\n');
  const hasSecureField = nodes.some(function (n) {
    return n.secure || _guard.isSecureRole(n);
  });
  const isChallenge = _guard.isChallengeUrl(url) || _guard.hasChallengeText(windowTitle + ' ' + text);

  return {
    app: app,
    title: windowTitle,
    url: url,
    nodes: nodes,
    buttons: buttons,
    texts: texts,
    text: text,
    hasSecureField: hasSecureField,
    isChallenge: isChallenge,
  };
}

function extractEmails(str) {
  if (typeof str !== 'string' || !str) return [];
  return str.match(EMAIL_RE) || [];
}

function nodeMatchesEmail(node, targetEmail) {
  if (!node || !targetEmail) return false;
  const want = String(targetEmail).trim().toLowerCase();
  if (!want) return false;
  const candidates = [node.name, node.value].filter(Boolean);
  for (let i = 0; i < candidates.length; i++) {
    const found = extractEmails(candidates[i]);
    for (let j = 0; j < found.length; j++) {
      if (found[j].toLowerCase() === want) return true;
    }
  }
  return false;
}

function classifyScreen(tree, opts) {
  opts = opts || {};
  tree = tree || normalizeTree({});
  const buttonNames = tree.buttons.map(function (b) {
    return b.name;
  });

  // Hard safety boundary always wins before any classification or model choice.
  const screenVerdict = _guard.checkScreen({
    title: tree.title,
    text: tree.text,
    url: tree.url,
    nodes: tree.nodes,
    buttons: buttonNames,
    hasSecureField: tree.hasSecureField,
    isChallenge: tree.isChallenge,
  });
  if (!screenVerdict.allowed) {
    return {
      kind: 'hard-boundary',
      action: 'needs-person',
      reason: screenVerdict.reason,
      hasSecureField: tree.hasSecureField,
      isChallenge: true,
      buttons: buttonNames,
    };
  }

  // 1. Desktop quit confirmation
  const quitBtn = tree.buttons.find(function (b) {
    return isSafeQuitButton(b.name) && !_guard.isForbiddenButton(b.name);
  });
  if (quitBtn && (opts.context === 'quit' || /quit|çık/i.test(tree.title + ' ' + tree.text) || tree.app === 'Claude')) {
    return {
      kind: 'quit-confirm',
      action: 'safe-confirm',
      safeButton: quitBtn.name,
      safeRef: quitBtn.ref,
      buttons: buttonNames,
    };
  }

  // 2. Chrome Google account chooser
  const isGoogleChooserUrl =
    /^https?:\/\/accounts\.google\.[^/]+\/.*(?:accountchooser|oauthchooseaccount|o\/oauth2)/i.test(tree.url || '');
  const hasChooserText = /choose\s+an\s+account|bir\s+hesap\s+seçin/i.test(tree.title + ' ' + tree.text);
  const emailNodes = tree.nodes.filter(function (n) {
    return Boolean(n.ref) && extractEmails(n.name + ' ' + n.value).length > 0 && !_guard.isForbiddenButton(n.name);
  });
  if ((isGoogleChooserUrl || hasChooserText) && emailNodes.length > 0) {
    const match = opts.email
      ? emailNodes.find(function (n) {
          return nodeMatchesEmail(n, opts.email);
        })
      : null;
    return {
      kind: 'google-account-chooser',
      action: match ? 'pick-account' : 'needs-person',
      accountRef: match ? match.ref : null,
      matched: Boolean(match),
      reason: match ? null : opts.email ? 'account-not-listed' : 'no-target-email',
      buttons: buttonNames,
    };
  }

  // 3. Desktop login screen
  const ssoBtn = tree.buttons.find(function (b) {
    return /continue\s+with\s+google|google\s+ile\s+devam/i.test(b.name) && !_guard.isForbiddenButton(b.name);
  });
  if (ssoBtn) {
    return {
      kind: 'desktop-login',
      action: 'sso',
      isLoginScreen: true,
      hasSsoOption: true,
      ssoButton: ssoBtn.name,
      ssoRef: ssoBtn.ref,
      buttons: buttonNames,
    };
  }
  if (/sign\s+in|log\s+in|giriş\s+yap/i.test(tree.title + ' ' + tree.text)) {
    return {
      kind: 'desktop-login',
      action: 'needs-person',
      isLoginScreen: true,
      hasSsoOption: false,
      ssoButton: null,
      ssoRef: null,
      buttons: buttonNames,
    };
  }

  // 4. Unknown screen
  return {
    kind: 'unknown',
    action: 'unknown',
    buttons: buttonNames,
  };
}

function parseCliResponse(res) {
  if (!res) return { ok: false, errorCode: 'NO_RESPONSE', data: null };
  const parsed = parseJsonSafe(res.stdout) || parseJsonSafe(res.stderr);
  const errorCode =
    (parsed &&
      (parsed.code ||
        parsed.errorCode ||
        (parsed.error && typeof parsed.error === 'object' ? parsed.error.code : null))) ||
    null;
  const failed = res.code !== 0 || (parsed && parsed.ok === false) || Boolean(errorCode);
  return {
    ok: !failed,
    errorCode: errorCode || (failed ? 'CLI_ERROR' : null),
    parsed: parsed,
  };
}

function resolveRefInTree(tree, opts) {
  if (!tree || !Array.isArray(tree.nodes)) return null;
  if (typeof opts.resolveRef === 'function') {
    const custom = opts.resolveRef(tree);
    if (typeof custom === 'string' && custom) {
      const found = tree.nodes.find(function (n) {
        return n.ref === custom;
      });
      return found || { ref: custom, name: opts.label || '', role: opts.role || '' };
    }
    if (custom && typeof custom === 'object' && custom.ref) return custom;
    return null;
  }
  if (opts.label) {
    const want = String(opts.label).trim().toLowerCase();
    return (
      tree.nodes.find(function (n) {
        return n.ref && n.name && n.name.trim().toLowerCase() === want;
      }) || null
    );
  }
  return null;
}

function sanitizeLogLabel(label) {
  if (typeof label !== 'string') return '';
  const trimmed = label.trim();
  if (!trimmed || trimmed.indexOf('@') !== -1 || trimmed.indexOf('://') !== -1) return '';
  return trimmed.slice(0, 64);
}

function createDriver(opts) {
  opts = opts || {};
  const bin = findBinary(opts);
  const run = typeof opts.run === 'function' ? opts.run : _execRun;
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 10000;
  const logFn = typeof opts.log === 'function' ? opts.log : _log.log;
  const lastSnapshots = new Map();

  function logAction(step, label, result) {
    const safe = sanitizeLogLabel(label);
    try {
      logFn('ui: ' + step + (safe ? ' ' + safe : '') + ' -> ' + result);
    } catch {
      /* logging must never fail UI flow */
    }
  }

  if (!bin) {
    const unavailable = async function () {
      return { available: false, ok: false, reason: 'agent-desktop-missing' };
    };
    return {
      available: false,
      bin: null,
      snapshot: unavailable,
      click: unavailable,
      typeFixed: unavailable,
      readText: unavailable,
    };
  }

  async function snapshot(app) {
    const targetApp = typeof app === 'string' && app ? app : 'Claude';
    const res = run(bin, ['snapshot', '--app', targetApp, '-i', '--compact'], undefined, { timeoutMs: timeoutMs });
    const parsed = parseCliResponse(res);
    if (!parsed.ok || !parsed.parsed) {
      logAction('snapshot', targetApp, parsed.errorCode || 'failed');
      return {
        available: true,
        ok: false,
        tree: null,
        errorCode: parsed.errorCode || 'INVALID_JSON',
      };
    }
    const tree = normalizeTree(parsed.parsed);
    lastSnapshots.set(targetApp, tree);
    logAction('snapshot', targetApp, 'ok');
    return {
      available: true,
      ok: true,
      tree: tree,
      errorCode: null,
    };
  }

  async function click(ref, clickOpts) {
    clickOpts = clickOpts || {};
    const appName = clickOpts.app || '';
    const tree = clickOpts.tree || (appName ? lastSnapshots.get(appName) : null) || null;
    const targetNode =
      clickOpts.targetNode ||
      (tree && Array.isArray(tree.nodes)
        ? tree.nodes.find(function (n) {
            return n.ref === ref;
          })
        : null);
    const label = clickOpts.label || (targetNode && targetNode.name) || '';
    const role = clickOpts.role || (targetNode && targetNode.role) || '';
    const safeLabel = clickOpts.safeLogLabel !== undefined ? clickOpts.safeLogLabel : label;

    const verdict = _guard.checkAction(
      {
        type: 'click',
        ref: ref,
        label: label,
        role: role,
        url: clickOpts.url,
        targetNode: targetNode,
      },
      tree,
    );
    if (!verdict.allowed) {
      logAction('click', '', 'denied:' + verdict.reason);
      return {
        available: true,
        ok: false,
        denied: true,
        outcome: verdict.outcome,
        reason: verdict.reason,
      };
    }

    const res = run(bin, ['click', ref], undefined, { timeoutMs: timeoutMs });
    const parsed = parseCliResponse(res);
    if (parsed.ok) {
      logAction('click', safeLabel, 'ok');
      return { available: true, ok: true, ref: ref, retried: false };
    }

    if (
      (parsed.errorCode === 'STALE_REF' || parsed.errorCode === 'AMBIGUOUS_TARGET') &&
      !clickOpts._retried &&
      appName
    ) {
      const fresh = await snapshot(appName);
      if (!fresh.ok || !fresh.tree) {
        logAction('click', safeLabel, 'retry-snapshot-failed');
        return {
          available: true,
          ok: false,
          errorCode: parsed.errorCode,
          retried: true,
        };
      }
      const nextNode = resolveRefInTree(fresh.tree, Object.assign({}, clickOpts, { label: label, role: role }));
      const nextRef = nextNode ? nextNode.ref : null;
      const freshVerdict = _guard.checkAction(
        {
          type: 'click',
          ref: nextRef,
          label: (nextNode && nextNode.name) || label,
          role: (nextNode && nextNode.role) || role,
          url: clickOpts.url,
          targetNode: nextNode,
        },
        fresh.tree,
      );
      if (!freshVerdict.allowed) {
        logAction('click', '', 'denied:' + freshVerdict.reason);
        return {
          available: true,
          ok: false,
          denied: true,
          outcome: freshVerdict.outcome,
          reason: freshVerdict.reason,
          retried: true,
        };
      }
      if (!nextRef) {
        logAction('click', safeLabel, 'ref-not-found');
        return {
          available: true,
          ok: false,
          errorCode: parsed.errorCode,
          retried: true,
        };
      }
      const retryRes = run(bin, ['click', nextRef], undefined, { timeoutMs: timeoutMs });
      const retryParsed = parseCliResponse(retryRes);
      logAction('click', safeLabel, retryParsed.ok ? 'ok-after-retry' : retryParsed.errorCode || 'failed');
      return {
        available: true,
        ok: retryParsed.ok,
        ref: nextRef,
        errorCode: retryParsed.ok ? null : retryParsed.errorCode,
        retried: true,
      };
    }

    logAction('click', safeLabel, parsed.errorCode || 'failed');
    return {
      available: true,
      ok: false,
      ref: ref,
      errorCode: parsed.errorCode,
      retried: false,
    };
  }

  async function typeFixed(ref, key, typeOpts) {
    typeOpts = typeOpts || {};
    const appName = typeOpts.app || '';
    const tree = typeOpts.tree || (appName ? lastSnapshots.get(appName) : null) || null;
    const targetNode =
      typeOpts.targetNode ||
      (tree && Array.isArray(tree.nodes)
        ? tree.nodes.find(function (n) {
            return n.ref === ref;
          })
        : null);
    const role = typeOpts.role || (targetNode && targetNode.role) || '';

    const verdict = _guard.checkAction(
      {
        type: 'typeFixed',
        ref: ref,
        textKey: key,
        role: role,
        url: typeOpts.url,
        targetNode: targetNode,
      },
      tree,
    );
    if (!verdict.allowed) {
      logAction('typeFixed', typeof key === 'string' ? key : '', 'denied:' + verdict.reason);
      return {
        available: true,
        ok: false,
        denied: true,
        outcome: verdict.outcome,
        reason: verdict.reason,
      };
    }

    const res = run(bin, ['type', ref, '--stdin'], verdict.fixedText, { timeoutMs: timeoutMs });
    const parsed = parseCliResponse(res);
    if (parsed.ok) {
      logAction('typeFixed', key, 'ok');
      return { available: true, ok: true, ref: ref, key: key, retried: false };
    }

    if (
      (parsed.errorCode === 'STALE_REF' || parsed.errorCode === 'AMBIGUOUS_TARGET') &&
      !typeOpts._retried &&
      appName
    ) {
      const fresh = await snapshot(appName);
      if (!fresh.ok || !fresh.tree) {
        logAction('typeFixed', key, 'retry-snapshot-failed');
        return {
          available: true,
          ok: false,
          errorCode: parsed.errorCode,
          retried: true,
        };
      }
      const nextNode = resolveRefInTree(fresh.tree, typeOpts);
      const nextRef = nextNode ? nextNode.ref : null;
      const freshVerdict = _guard.checkAction(
        {
          type: 'typeFixed',
          ref: nextRef,
          textKey: key,
          role: (nextNode && nextNode.role) || typeOpts.role,
          url: typeOpts.url,
          targetNode: nextNode,
        },
        fresh.tree,
      );
      if (!freshVerdict.allowed) {
        logAction('typeFixed', key, 'denied:' + freshVerdict.reason);
        return {
          available: true,
          ok: false,
          denied: true,
          outcome: freshVerdict.outcome,
          reason: freshVerdict.reason,
          retried: true,
        };
      }
      if (!nextRef) {
        logAction('typeFixed', key, 'ref-not-found');
        return {
          available: true,
          ok: false,
          errorCode: parsed.errorCode,
          retried: true,
        };
      }
      const retryRes = run(bin, ['type', nextRef, '--stdin'], freshVerdict.fixedText, { timeoutMs: timeoutMs });
      const retryParsed = parseCliResponse(retryRes);
      logAction('typeFixed', key, retryParsed.ok ? 'ok-after-retry' : retryParsed.errorCode || 'failed');
      return {
        available: true,
        ok: retryParsed.ok,
        ref: nextRef,
        key: key,
        errorCode: retryParsed.ok ? null : retryParsed.errorCode,
        retried: true,
      };
    }

    logAction('typeFixed', key, parsed.errorCode || 'failed');
    return {
      available: true,
      ok: false,
      ref: ref,
      key: key,
      errorCode: parsed.errorCode,
      retried: false,
    };
  }

  async function readText(app, readOpts) {
    readOpts = readOpts || {};
    const snap = await snapshot(app);
    if (snap.ok && snap.tree && snap.tree.texts.length) {
      return {
        available: true,
        ok: true,
        lines: snap.tree.texts.slice(),
        text: snap.tree.text,
        source: 'ax',
      };
    }
    if (readOpts.ocrFallback) {
      const ocr = await readScreenshotText(readOpts);
      return Object.assign({ source: 'ocr' }, ocr);
    }
    return {
      available: true,
      ok: Boolean(snap.ok),
      lines: snap.tree ? snap.tree.texts.slice() : [],
      text: snap.tree ? snap.tree.text : '',
      source: 'ax',
      errorCode: snap.errorCode || null,
    };
  }

  return {
    available: true,
    bin: bin,
    snapshot: snapshot,
    click: click,
    typeFixed: typeFixed,
    readText: readText,
  };
}

function checkOcrAvailable(opts) {
  opts = opts || {};
  const platform = opts.platform || process.platform;
  if (platform !== 'darwin') {
    return { available: false, reason: 'non-darwin', swiftc: null };
  }
  const swiftc = findTool('swiftc', opts);
  if (!swiftc) {
    return { available: false, reason: 'swiftc-missing', swiftc: null };
  }
  return { available: true, reason: null, swiftc: swiftc };
}

async function ocrImage(pngPath, opts) {
  opts = opts || {};
  const avail = checkOcrAvailable(opts);
  if (!avail.available) {
    return { available: false, ok: false, lines: [], text: '', reason: avail.reason };
  }
  const run = typeof opts.run === 'function' ? opts.run : _execRun;
  const timeoutMs = opts.timeoutMs !== undefined ? opts.timeoutMs : 15000;
  const swiftPath = opts.ocrSwiftPath || path.join(path.dirname(fileURLToPath(import.meta.url)), 'ocr.swift');
  const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-ocr-bin-'));
  const outBin = path.join(buildDir, 'ocr');
  try {
    const comp = run(avail.swiftc, [swiftPath, '-o', outBin], undefined, { timeoutMs: timeoutMs });
    if (!comp || comp.code !== 0) {
      return { available: true, ok: false, lines: [], text: '', reason: 'swiftc-compile-failed' };
    }
    const execRes = run(outBin, [pngPath], undefined, { timeoutMs: timeoutMs });
    if (!execRes || execRes.code !== 0) {
      return { available: true, ok: false, lines: [], text: '', reason: 'ocr-exec-failed' };
    }
    const parsed = parseJsonSafe(execRes.stdout);
    const lines =
      parsed && Array.isArray(parsed.lines)
        ? parsed.lines.filter(function (l) {
            return typeof l === 'string' && l.trim();
          })
        : [];
    return {
      available: true,
      ok: true,
      lines: lines,
      text: lines.join('\n'),
    };
  } finally {
    fs.rmSync(buildDir, { recursive: true, force: true });
  }
}

async function readScreenshotText(opts) {
  opts = opts || {};
  const avail = checkOcrAvailable(opts);
  if (!avail.available) {
    return { available: false, ok: false, lines: [], text: '', reason: avail.reason };
  }
  const run = typeof opts.run === 'function' ? opts.run : _execRun;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-ocr-img-'));
  const pngPath = path.join(tmpDir, 'screen.png');
  try {
    if (typeof opts.capture === 'function') {
      await opts.capture(pngPath);
    } else if (opts.pngBuffer) {
      fs.writeFileSync(pngPath, opts.pngBuffer);
    } else {
      const cap = run('screencapture', ['-x', '-t', 'png', pngPath], undefined, {
        timeoutMs: opts.timeoutMs !== undefined ? opts.timeoutMs : 10000,
      });
      if (!cap || cap.code !== 0) {
        return { available: true, ok: false, lines: [], text: '', reason: 'screencapture-failed' };
      }
    }
    return await ocrImage(pngPath, opts);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function createDesktopUi(ctx, deps) {
  deps = deps || {};
  const driver = createDriver(deps);
  if (!driver.available) {
    return { available: false };
  }
  const decideFn =
    typeof deps.decide === 'function'
      ? deps.decide
      : function (point, state, o) {
          return _decide(point, state, o);
        };

  async function inspectDialog(_c) {
    const snap = await driver.snapshot('Claude');
    if (!snap.ok || !snap.tree || !snap.tree.buttons.length) return null;
    const classified = classifyScreen(snap.tree, { context: 'quit' });
    return {
      kind: classified.kind,
      buttons: classified.buttons,
      safeButton: classified.safeButton || null,
      safeRef: classified.safeRef || null,
      title: snap.tree.title,
      text: snap.tree.text,
      url: snap.tree.url,
      hasSecureField: snap.tree.hasSecureField,
      isChallenge: Boolean(snap.tree.isChallenge || classified.kind === 'hard-boundary'),
    };
  }

  async function clickButton(_c, name) {
    const snap = await driver.snapshot('Claude');
    if (!snap.ok || !snap.tree) {
      return { available: true, ok: false, reason: snap.errorCode || 'snapshot-failed' };
    }
    const want = String(name || '')
      .trim()
      .toLowerCase();
    const btn =
      snap.tree.buttons.find(function (b) {
        return b.name.trim().toLowerCase() === want;
      }) ||
      snap.tree.buttons.find(function (b) {
        return isSafeQuitButton(b.name);
      });
    if (!btn || !btn.ref) {
      return { available: true, ok: false, reason: 'button-not-found' };
    }
    return await driver.click(btn.ref, {
      app: 'Claude',
      label: btn.name,
      role: btn.role,
      tree: snap.tree,
      resolveRef: function (freshTree) {
        const b =
          freshTree.buttons.find(function (x) {
            return x.name.trim().toLowerCase() === want;
          }) ||
          freshTree.buttons.find(function (x) {
            return isSafeQuitButton(x.name);
          });
        return b || null;
      },
    });
  }

  async function checkLoginScreen(_c) {
    const snap = await driver.snapshot('Claude');
    if (!snap.ok || !snap.tree) return null;
    const classified = classifyScreen(snap.tree, { context: 'verify' });
    return {
      kind: classified.kind,
      isLoginScreen: Boolean(classified.isLoginScreen),
      hasSsoOption: Boolean(classified.hasSsoOption),
      ssoButton: classified.ssoButton || null,
      ssoRef: classified.ssoRef || null,
      hasSecureField: Boolean(snap.tree.hasSecureField),
      isChallenge: Boolean(snap.tree.isChallenge || classified.kind === 'hard-boundary'),
      buttons: classified.buttons,
      title: snap.tree.title,
      text: snap.tree.text,
      url: snap.tree.url,
    };
  }

  async function clickSso(c) {
    const snap = await driver.snapshot('Claude');
    if (!snap.ok || !snap.tree) {
      return { available: true, ok: false, outcome: 'needs-person', reason: snap.errorCode || 'snapshot-failed' };
    }
    const classified = classifyScreen(snap.tree, { context: 'login' });
    if (classified.kind === 'hard-boundary') {
      return { available: true, ok: false, denied: true, outcome: 'needs-person', reason: classified.reason };
    }
    if (classified.kind === 'desktop-login' && classified.ssoRef) {
      const res = await driver.click(classified.ssoRef, {
        app: 'Claude',
        label: classified.ssoButton,
        role: 'AXButton',
        tree: snap.tree,
        resolveRef: function (freshTree) {
          const fc = classifyScreen(freshTree, { context: 'login' });
          if (fc.kind === 'desktop-login' && fc.ssoRef) {
            return { ref: fc.ssoRef, name: fc.ssoButton, role: 'AXButton' };
          }
          return null;
        },
      });
      return Object.assign({ outcome: res.ok ? 'sso' : res.outcome || 'needs-person' }, res);
    }
    if (classified.kind === 'unknown') {
      const k4 = await decideFn(
        'K4',
        {
          context: 'login',
          title: snap.tree.title,
          buttons: classified.buttons,
          hasSecureField: snap.tree.hasSecureField,
          isChallenge: snap.tree.isChallenge,
        },
        { ctx: c || ctx },
      );
      return { available: true, ok: false, outcome: k4.choice, decision: k4 };
    }
    return {
      available: true,
      ok: false,
      outcome: classified.action || 'needs-person',
      reason: classified.reason || null,
    };
  }

  async function pickGoogleAccount(c, targetOrOpts) {
    let email = '';
    let appName = 'Google Chrome';
    if (typeof targetOrOpts === 'string') {
      const activeCtx = c || ctx;
      email = activeCtx && activeCtx.configDir ? _profiles.email(activeCtx.configDir, targetOrOpts) : '';
    } else if (targetOrOpts && typeof targetOrOpts === 'object') {
      if (targetOrOpts.app) appName = targetOrOpts.app;
      if (targetOrOpts.email) email = targetOrOpts.email;
      else if (targetOrOpts.target) {
        const activeCtx = c || ctx;
        email = activeCtx && activeCtx.configDir ? _profiles.email(activeCtx.configDir, targetOrOpts.target) : '';
      }
    }
    const snap = await driver.snapshot(appName);
    if (!snap.ok || !snap.tree) {
      return { available: true, ok: false, outcome: 'needs-person', reason: snap.errorCode || 'snapshot-failed' };
    }
    const classified = classifyScreen(snap.tree, { email: email });
    if (classified.kind === 'hard-boundary') {
      return { available: true, ok: false, denied: true, outcome: 'needs-person', reason: classified.reason };
    }
    if (classified.kind === 'google-account-chooser' && classified.matched && classified.accountRef) {
      const targetNode = snap.tree.nodes.find(function (n) {
        return n.ref === classified.accountRef;
      });
      const res = await driver.click(classified.accountRef, {
        app: appName,
        label: targetNode && targetNode.name,
        role: targetNode && targetNode.role,
        safeLogLabel: 'google-account-row',
        tree: snap.tree,
        resolveRef: function (freshTree) {
          const fc = classifyScreen(freshTree, { email: email });
          if (fc.kind === 'google-account-chooser' && fc.matched && fc.accountRef) {
            return freshTree.nodes.find(function (n) {
              return n.ref === fc.accountRef;
            });
          }
          return null;
        },
      });
      return Object.assign({ outcome: res.ok ? 'picked' : res.outcome || 'needs-person' }, res);
    }
    return {
      available: true,
      ok: false,
      outcome: 'needs-person',
      reason: classified.reason || 'account-not-matched',
    };
  }

  async function handleScreen(c, app, hOpts) {
    hOpts = hOpts || {};
    const snap = await driver.snapshot(app || 'Claude');
    if (!snap.ok || !snap.tree) {
      return { available: true, ok: false, outcome: 'needs-person', reason: snap.errorCode || 'snapshot-failed' };
    }
    const screenVerdict = _guard.checkScreen({
      title: snap.tree.title,
      text: snap.tree.text,
      url: snap.tree.url,
      nodes: snap.tree.nodes,
      buttons: snap.tree.buttons.map(function (b) {
        return b.name;
      }),
      hasSecureField: snap.tree.hasSecureField,
      isChallenge: snap.tree.isChallenge,
    });
    if (!screenVerdict.allowed) {
      return { available: true, ok: false, denied: true, outcome: 'needs-person', reason: screenVerdict.reason };
    }
    const classified = classifyScreen(snap.tree, hOpts);
    if (classified.kind === 'quit-confirm') {
      if (hOpts.act === false) return Object.assign({ available: true, ok: true }, classified);
      const res = await driver.click(classified.safeRef, {
        app: app || 'Claude',
        label: classified.safeButton,
        role: 'AXButton',
        tree: snap.tree,
      });
      return Object.assign(
        { kind: classified.kind, outcome: res.ok ? 'safe-confirm' : res.outcome || 'needs-person' },
        res,
      );
    }
    if (classified.kind === 'desktop-login' && classified.action === 'sso') {
      if (hOpts.act === false) return Object.assign({ available: true, ok: true }, classified);
      const res = await driver.click(classified.ssoRef, {
        app: app || 'Claude',
        label: classified.ssoButton,
        role: 'AXButton',
        tree: snap.tree,
      });
      return Object.assign({ kind: classified.kind, outcome: res.ok ? 'sso' : res.outcome || 'needs-person' }, res);
    }
    if (classified.kind === 'google-account-chooser' && classified.action === 'pick-account') {
      if (hOpts.act === false) return Object.assign({ available: true, ok: true }, classified);
      const res = await driver.click(classified.accountRef, {
        app: app || 'Google Chrome',
        safeLogLabel: 'google-account-row',
        tree: snap.tree,
      });
      return Object.assign(
        { kind: classified.kind, outcome: res.ok ? 'pick-account' : res.outcome || 'needs-person' },
        res,
      );
    }
    if (classified.action === 'needs-person') {
      return {
        available: true,
        ok: false,
        kind: classified.kind,
        outcome: 'needs-person',
        reason: classified.reason || null,
      };
    }
    const k4 = await decideFn(
      'K4',
      {
        context: hOpts.context || 'unknown',
        title: snap.tree.title,
        buttons: classified.buttons,
        hasSecureField: snap.tree.hasSecureField,
        isChallenge: snap.tree.isChallenge,
      },
      { ctx: c || ctx },
    );
    return {
      available: true,
      ok: false,
      kind: classified.kind,
      outcome: k4.choice,
      decision: k4,
    };
  }

  return {
    available: true,
    snapshot: driver.snapshot,
    click: driver.click,
    typeFixed: driver.typeFixed,
    readText: driver.readText,
    inspectDialog: inspectDialog,
    clickButton: clickButton,
    checkLoginScreen: checkLoginScreen,
    clickSso: clickSso,
    pickGoogleAccount: pickGoogleAccount,
    handleScreen: handleScreen,
  };
}

export {
  AGENT_DESKTOP_BIN,
  findBinary,
  findTool,
  normalizeTree,
  classifyScreen,
  createDriver,
  createDesktopUi,
  ocrImage,
  readScreenshotText,
};
