// Static audit of src/ for prompt-capable macOS Keychain calls (FAB-3890).
// Every call site that reads Keychain data (`find-generic-password` with -w/-g, kfkc stat/cmp/get,
// or SecItemCopyMatching with kSecReturnData) must be explicitly allowlisted here with its reason
// and documented in docs/KEYCHAIN.md so a new prompt-capable read cannot slip onto a default path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DOC_PATH = path.join(ROOT, 'docs', 'KEYCHAIN.md');

const ALLOWLIST = [
  {
    file: 'src/accountdir.js',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Isolated account directory copy; existence-probed without -w first in dirCopies.',
  },
  {
    file: 'src/antigravity.js',
    kind: 'security-w',
    anchor: 'KEYCHAIN_SERVICE',
    count: 1,
    reason: 'Explicit capture/switch/opt-in status; default status and liveIdentity skip on darwin.',
  },
  {
    file: 'src/appauth.js',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    reason: 'Desktop Safe Storage key; gated on ctx.allowKeychainPrompt or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/browser.js',
    kind: 'security-w',
    anchor: 'b.service',
    count: 1,
    reason: 'Explicit browser capture/sync/status; skipped by default in cmdList, switchfacts, resetread, and MCP browser_status.',
  },
  {
    file: 'src/chat.js',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    reason: 'Explicit `keyflip chat` command; background resetread.webUsage skips on darwin.',
  },
  {
    file: 'src/claudesources.js',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    reason: 'Desktop Safe Storage fallback; gated on allowKeychainPrompt or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/kiro.js',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Explicit `kiro capture`/`switch`/`import` and opt-in `status --read-keychain`; default `kiro status` uses attribute-only check.',
  },
  {
    file: 'src/kiro.js',
    kind: 'secitem-data',
    anchor: 'kSecReturnData',
    count: 2,
    reason: 'kfkc C helper get/stat/cmp; preceded by attribute-only check_owned() refusing non-owned items (exit 6).',
  },
  {
    file: 'src/kiroapikey.js',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Explicit `keyflip kiro apikey test` fallback for foreign Keychain service references.',
  },
  {
    file: 'src/kiroapikey.js',
    kind: 'kfkc-read',
    anchor: "'stat'",
    count: 1,
    reason: 'Opt-in (`--length` / `length: true`) byte length via kfkc stat; skipped by default.',
  },
  {
    file: 'src/kiroapikey.js',
    kind: 'kfkc-read',
    anchor: "'get'",
    count: 1,
    reason: 'Explicit `keyflip kiro apikey test` for keyflip-owned items via kfkc get.',
  },
  {
    file: 'src/login.js',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Explicit `keyflip login` command reading the isolated temp-dir Keychain item it just created.',
  },
  {
    file: 'src/loginhealth.js',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    reason: 'Daemon recaptureApp; skipped on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1 or test seam.',
  },
  {
    file: 'src/refresh.js',
    kind: 'security-w',
    anchor: 'cred.keychainService',
    count: 1,
    reason: 'Daemon checkKiroHash; skipped on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/refresh.js',
    kind: 'security-w',
    anchor: 'CLAUDE_KEYCHAIN_SERVICE',
    count: 1,
    reason: 'Daemon extractClaudeSession; skipped on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/stores/keychain.js',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Core Claude CLI credential store (`Claude Code-credentials` and `keyflip:*` profile entries).',
  },
  {
    file: 'src/toolusage.js',
    kind: 'security-w',
    anchor: 'COPILOT_SERVICE',
    count: 1,
    reason: 'Copilot CLI token read; gated behind KEYFLIP_COPILOT_KEYCHAIN=1 after attribute-only probe.',
  },
];

function walkJs(dir, out) {
  out = out || [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (ent) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJs(p, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(p);
  });
  return out.sort();
}

function scanFile(absPath) {
  const rel = path.relative(ROOT, absPath).replace(/\\/g, '/');
  const text = fs.readFileSync(absPath, 'utf8');
  const lines = text.split('\n');
  const hits = [];
  const usesKfkc = /\b(kfkc|ensureHelper|ownedHelper)\b/.test(text);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*\/\//.test(line)) continue;

    // 1. security find-generic-password with -w or -g in the same call window.
    if (/['"]find-generic-password['"]/.test(line)) {
      const end = Math.min(lines.length, i + 10);
      let stop = end;
      for (let j = i; j < end; j++) {
        if (/\]/.test(lines[j])) {
          stop = j + 1;
          break;
        }
      }
      const window = lines.slice(i, stop).join('\n');
      if (/['"]-[wg]['"]/.test(window)) {
        hits.push({ file: rel, line: i + 1, kind: 'security-w', snippet: window });
      }
    }

    // 2. kfkc helper data-read modes (stat, cmp, get).
    if (usesKfkc && /\[\s*['"](stat|cmp|get)['"]/.test(line)) {
      const window = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join('\n');
      hits.push({ file: rel, line: i + 1, kind: 'kfkc-read', snippet: window });
    }

    // 3. SecItemCopyMatching with kSecReturnData.
    if (/SecItemCopyMatching\s*\(/.test(line)) {
      const prev = lines.slice(Math.max(0, i - 6), i + 1).join('\n');
      if (/kSecReturnData/.test(prev)) {
        hits.push({ file: rel, line: i + 1, kind: 'secitem-data', snippet: prev });
      }
    }
  }
  return hits;
}

test('all prompt-capable Keychain call sites in src/ are allowlisted and documented in docs/KEYCHAIN.md', function () {
  assert.ok(fs.existsSync(DOC_PATH), 'docs/KEYCHAIN.md must exist');
  const docText = fs.readFileSync(DOC_PATH, 'utf8');
  const files = walkJs(SRC_DIR);
  const hits = files.flatMap(scanFile);

  const counts = new Map();
  for (const h of hits) {
    const matches = ALLOWLIST.filter(
      (a) => a.file === h.file && a.kind === h.kind && h.snippet.includes(a.anchor),
    );
    assert.ok(
      matches.length >= 1,
      'Unallowlisted prompt-capable Keychain call at ' + h.file + ':' + h.line + ' (' + h.kind + '):\n' + h.snippet,
    );
    for (const m of matches) {
      counts.set(m, (counts.get(m) || 0) + 1);
    }
  }

  for (const entry of ALLOWLIST) {
    assert.ok(
      typeof entry.reason === 'string' && entry.reason.trim().length > 0,
      'Allowlist entry missing reason: ' + entry.file,
    );
    assert.equal(
      counts.get(entry) || 0,
      entry.count,
      'Allowlist count mismatch for ' + entry.file + ' (' + entry.kind + ' / ' + entry.anchor + ')',
    );
    assert.ok(docText.includes(entry.file), 'docs/KEYCHAIN.md must document ' + entry.file);
  }
});
