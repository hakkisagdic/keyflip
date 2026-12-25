// Skill shape & distribution contract (K1-K5):
// - K1: skills/keyflip/SKILL.md <= 200 lines and <= 8192 bytes
// - K2: multiset parity of fenced code lines + prose coverage against frozen pre-split fixture
// - K3: relative reference links resolve, no cross-reference links, ToC on >100-line references
// - K4: frontmatter byte-for-byte identical to pre-split fixture
// - K5: skill.install (symlink & copy fallback) and skillsync fan-out carry references/*.md
import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import * as skill from '../src/skill.js';
import * as skillsync from '../src/skillsync.js';
import { makeCtx } from './helpers.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SKILL_DIR = path.join(REPO_ROOT, 'skills', 'keyflip');
const SKILL_PATH = path.join(SKILL_DIR, 'SKILL.md');
const REFS_DIR = path.join(SKILL_DIR, 'references');
const FIXTURE_PATH = path.join(REPO_ROOT, 'test', 'fixtures', 'skill-presplit.md');

// Lines from the frozen pre-split file whose cross-section prose pointers ("below"/"above")
// had to be reworded because the target section moved to another reference file.
// Note: L61 (`see \`keyflip browser\``) and L512 (`invite/join pairing above`) remain verbatim
// because their targets live inside the same reference file.
const ALLOWED_REWRITTEN_OLD_PROSE = new Set([
  '`keyflip_secrets_tolerate` writes the "this finding is expected" policy — see the toleration rule below),',
  'need `confirm` — see the threads section), `keyflip_list`/`_status`, providers, backups;',
  'bulk, Obsidian vault, or a `target` handoff bundle) need `confirm` (see the conversations',
  'section below); cross-machine: `keyflip_migrate_export`/',
  'switch, it will fail the same way (see "A saved capture is not a live login" above).',
  '  (Claude Code/Desktop, Cursor, Kiro, Gemini CLI, Devin/Windsurf, opencode); `mcpreg surfaces` names',
  '  each target, its path and why one is skipped. Codex (TOML), Continue (array shape) and Copilot',
  '- `keyflip gateway use <provider>` — route the Claude **desktop app** through a',
  '  provider gateway (restart the app to apply).',
  '  0.1x / 5m write 1.25x / 1h write 2x, the 200K long-context premium 2x in / 1.5x out on the whole',
  '  request, fast mode 6x), `keyflip cost prices [--refresh|--clear|--pin <sha256>]` (which price table',
  '**estimated list-price** cost per account, priced per request (cache read 0.1x,',
  '5m write 1.25x, 1h write 2x, 200K prompt 2x in / 1.5x out on the whole request,',
  'fast 6x); `keyflip cost rates [model]` prints the card. The price table itself can',
]);

const ALLOWED_REPLACEMENT_PROSE = new Set([
  '`keyflip_secrets_tolerate` writes the "this finding is expected" policy — see the toleration rule in references/conversations.md),',
  'need `confirm` — see references/threads.md), `keyflip_list`/`_status`, providers, backups;',
  'bulk, Obsidian vault, or a `target` handoff bundle) need `confirm` (see',
  'references/conversations.md); cross-machine: `keyflip_migrate_export`/',
  'switch, it will fail the same way (see "A saved capture is not a live login" in references/status.md).',
  // Codex takes part and a set starts one agent with a few servers (FAB-1904)
  '  (Claude Code/Desktop, Cursor, Kiro, Gemini CLI, Devin/Windsurf, opencode, Codex); `mcpreg surfaces` names',
  '  each target, its path and why one is skipped. Continue (array shape) and Copilot',
  '  `mcpreg set <set> <server...>` names a set; `run --mcp <set>`, a runner job or `run-job --mcp <set>` starts',
  '  one agent with only those servers.',
  // The command that does it (FAB-5260): `gateway use` answers that it is disabled
  '- `keyflip desktop gateway-experimental <provider>` — experimental: route the Claude',
  '  **desktop app** through a provider gateway (restart the app to apply); `keyflip gateway off` undoes it.',
  // Each model has rates of its own (FAB-5817)
  '  0.025x to 0.1x by model / 5m write 1.25x / 1h write 2x, a long-context tier only where the model has',
  '  one, fast mode 2x on 5.x and 6x on 4.x), `keyflip cost prices [--refresh|--clear|--pin <sha256>]` (which price table',
  '**estimated list-price** cost per account, priced per request (cache read 0.025x to 0.1x,',
  '5m write 1.25x, 1h write 2x, the long-context tier and the fast mode of the model',
  'that answered); `keyflip cost rates [model]` prints the card. The price table itself can',
]);

const ALLOWED_REF_HEADERS = new Set(['# Read state details', '# Switching details']);

function readLines(filePath) {
  return fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
}

// References written after the split (new features): they have no pre-split counterpart, so the
// parity checks (K2) skip them; links, size and install coverage (K3, K5) still apply.
const POST_SPLIT_REFS = new Set(['runner-ledger.md', 'pacing.md', 'conv-writes.md', 'retention.md', 'autoswitch.md']);
function listSplitRefFiles() {
  return listRefFiles().filter(function (f) {
    return !POST_SPLIT_REFS.has(path.basename(f));
  });
}

function listRefFiles() {
  if (!fs.existsSync(REFS_DIR)) return [];
  return fs
    .readdirSync(REFS_DIR)
    .filter(function (name) {
      return name.endsWith('.md');
    })
    .sort()
    .map(function (name) {
      return path.join(REFS_DIR, name);
    });
}

function extractFrontmatterBytes(buf) {
  const first = buf.indexOf('---\n');
  assert.strictEqual(first, 0, 'expected frontmatter opening --- at byte 0');
  const endMarker = '\n---\n';
  const second = buf.indexOf(endMarker, 4);
  assert.ok(second !== -1, 'expected frontmatter closing ---');
  return buf.subarray(0, second + endMarker.length);
}

function extractFrontmatterEndLine(lines) {
  if (lines[0] !== '---') return 0;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === '---') return i + 1;
  }
  return 0;
}

function parseFileSections(filePath) {
  const lines = readLines(filePath);
  const start = extractFrontmatterEndLine(lines);
  const codeLines = [];
  const proseLines = [];
  let inFence = false;
  for (let i = start; i < lines.length; i++) {
    const line = lines[i];
    if (/^```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      codeLines.push(line);
    } else if (line.trim().length > 0) {
      proseLines.push({ line: line, lineNo: i + 1 });
    }
  }
  return { codeLines: codeLines, proseLines: proseLines, totalLines: lines.length - 1 };
}

function countLines(lines) {
  const counts = new Map();
  lines.forEach(function (line) {
    counts.set(line, (counts.get(line) || 0) + 1);
  });
  return counts;
}

function formatMultisetDiff(missing, surplus) {
  const parts = [];
  if (missing.length) {
    parts.push(
      'Missing lines (' +
        missing.length +
        '):\n' +
        missing
          .map(function (item) {
            return '  - [' + item.diff + 'x] ' + JSON.stringify(item.line);
          })
          .join('\n'),
    );
  }
  if (surplus.length) {
    parts.push(
      'Surplus lines (' +
        surplus.length +
        '):\n' +
        surplus
          .map(function (item) {
            return '  + [' + item.diff + 'x] ' + JSON.stringify(item.line);
          })
          .join('\n'),
    );
  }
  return parts.join('\n');
}

function extractMarkdownLinks(text) {
  const links = [];
  const re = /\[([^\]]+)\]\(([^)]+)\)/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    links.push({ label: m[1], target: m[2] });
  }
  return links;
}

test('K1: SKILL.md is at most 200 lines and 8,192 bytes', function () {
  const buf = fs.readFileSync(SKILL_PATH);
  const text = buf.toString('utf8');
  const lines = text.split('\n').length - 1;
  assert.ok(lines <= 200, 'SKILL.md has ' + lines + ' lines (limit: 200)');
  assert.ok(buf.length <= 8192, 'SKILL.md is ' + buf.length + ' bytes (limit: 8192)');
});

test('K2a: fenced code block lines match pre-split fixture as a multiset (prints diff on mismatch)', function () {
  const refFiles = listSplitRefFiles();
  assert.ok(refFiles.length > 0, 'expected reference files under skills/keyflip/references/');

  const oldCounts = countLines(parseFileSections(FIXTURE_PATH).codeLines);
  const unionFiles = [SKILL_PATH].concat(refFiles);
  const newCodeLines = [];
  unionFiles.forEach(function (f) {
    parseFileSections(f).codeLines.forEach(function (l) {
      newCodeLines.push(l);
    });
  });
  const newCounts = countLines(newCodeLines);

  const missing = [];
  oldCounts.forEach(function (oldN, line) {
    const newN = newCounts.get(line) || 0;
    if (oldN > newN) missing.push({ line: line, diff: oldN - newN });
  });
  const surplus = [];
  newCounts.forEach(function (newN, line) {
    const oldN = oldCounts.get(line) || 0;
    if (newN > oldN) surplus.push({ line: line, diff: newN - oldN });
  });

  assert.strictEqual(
    missing.length + surplus.length,
    0,
    'Fenced code line multiset mismatch:\n' + formatMultisetDiff(missing, surplus),
  );
});

test('K2b: every pre-split non-blank prose line is preserved (allowing listed cross-ref rewrites and body/ToC additions)', function () {
  const refFiles = listSplitRefFiles();
  assert.ok(refFiles.length > 0, 'expected reference files under skills/keyflip/references/');

  const oldProse = parseFileSections(FIXTURE_PATH).proseLines.map(function (x) {
    return x.line;
  });
  const oldCounts = countLines(oldProse);

  const unionProse = [];
  parseFileSections(SKILL_PATH).proseLines.forEach(function (x) {
    unionProse.push(x.line);
  });
  const refSurplus = [];
  const refCounts = new Map();
  refFiles.forEach(function (f) {
    const parsed = parseFileSections(f);
    parsed.proseLines.forEach(function (item) {
      unionProse.push(item.line);
      const isTocLine =
        item.lineNo <= 20 && (item.line === '## Contents' || (item.line.startsWith('- ') && !oldCounts.has(item.line)));
      if (
        !oldCounts.has(item.line) &&
        !ALLOWED_REPLACEMENT_PROSE.has(item.line) &&
        !ALLOWED_REF_HEADERS.has(item.line) &&
        !isTocLine
      ) {
        refSurplus.push({ line: path.basename(f) + ':' + item.lineNo + ': ' + item.line, diff: 1 });
      }
      refCounts.set(item.line, (refCounts.get(item.line) || 0) + 1);
    });
  });

  const newCounts = countLines(unionProse);
  const missing = [];
  oldCounts.forEach(function (oldN, line) {
    if (ALLOWED_REWRITTEN_OLD_PROSE.has(line)) return;
    const newN = newCounts.get(line) || 0;
    if (oldN > newN) missing.push({ line: line, diff: oldN - newN });
  });

  assert.strictEqual(
    missing.length + refSurplus.length,
    0,
    'Prose coverage mismatch:\n' + formatMultisetDiff(missing, refSurplus),
  );

  ALLOWED_REPLACEMENT_PROSE.forEach(function (line) {
    assert.ok((newCounts.get(line) || 0) >= 1, 'Expected rewritten cross-reference line missing: ' + line);
  });
});

test('K3: every reference is linked by relative path, has no cross-ref links, and >100-line refs start with Contents', function () {
  const refFiles = listRefFiles();
  assert.ok(refFiles.length >= 16, 'expected at least 16 reference files, found ' + refFiles.length);

  const skillText = fs.readFileSync(SKILL_PATH, 'utf8');
  const links = extractMarkdownLinks(skillText);
  const linkedTargets = new Set();

  links.forEach(function (lnk) {
    assert.ok(!path.isAbsolute(lnk.target), 'SKILL.md link must be relative: ' + lnk.target);
    assert.ok(!/^https?:\/\//.test(lnk.target), 'Unexpected external link in SKILL.md: ' + lnk.target);
    const resolved = path.resolve(SKILL_DIR, lnk.target);
    assert.ok(fs.existsSync(resolved), 'Broken relative link in SKILL.md: ' + lnk.target);
    linkedTargets.add(resolved);
  });

  refFiles.forEach(function (refFile) {
    const rel = 'references/' + path.basename(refFile);
    assert.ok(linkedTargets.has(refFile), 'Reference file not linked from SKILL.md: ' + rel);

    const text = fs.readFileSync(refFile, 'utf8');
    const refLinks = extractMarkdownLinks(text);
    assert.strictEqual(
      refLinks.length,
      0,
      rel + ' must not link to other references or SKILL.md (found: ' + JSON.stringify(refLinks) + ')',
    );

    const lines = text.split(/\r?\n/);
    const lineCount = lines.length - 1;
    if (lineCount > 100) {
      const head = lines.slice(0, 20);
      const tocIdx = head.indexOf('## Contents');
      assert.ok(tocIdx !== -1, rel + ' (' + lineCount + ' lines) must open with "## Contents" in its first 20 lines');
      const bullets = head.slice(tocIdx + 1).filter(function (l) {
        return l.startsWith('- ');
      });
      assert.ok(bullets.length >= 2, rel + ' Contents list must have at least 2 bullet items in lines 1-20');
    }
  });
});

test('K4: frontmatter bytes of SKILL.md match pre-split fixture byte for byte', function () {
  const oldFm = extractFrontmatterBytes(fs.readFileSync(FIXTURE_PATH));
  const newFm = extractFrontmatterBytes(fs.readFileSync(SKILL_PATH));
  assert.strictEqual(Buffer.compare(newFm, oldFm), 0, 'SKILL.md frontmatter differs from pre-split fixture');
});

test('K5: install-skill (symlink + copy fallback) and skillsync carry every references/*.md file', async function () {
  const srcDir = skill.sourceDir();
  const expectedRefs = listRefFiles().map(function (p) {
    return { name: path.basename(p), buf: fs.readFileSync(p) };
  });
  assert.ok(expectedRefs.length >= 16, 'expected references/*.md in skill.sourceDir()');
  assert.deepStrictEqual(skillsync.secretsIn(srcDir), []);
  assert.strictEqual(skillsync.linkProblem(srcDir), null);

  function assertRefsMatch(destSkillDir, label) {
    expectedRefs.forEach(function (ref) {
      const target = path.join(destSkillDir, 'references', ref.name);
      assert.ok(fs.existsSync(target), label + ' missing references/' + ref.name);
      assert.strictEqual(Buffer.compare(fs.readFileSync(target), ref.buf), 0, label + ' content mismatch: ' + ref.name);
    });
  }

  // 1. skill.install() in symlink mode
  const ctxLink = makeCtx();
  try {
    const rLink = skill.install(ctxLink);
    assert.strictEqual(rLink.mode, 'symlink');
    assert.strictEqual(skill.status(ctxLink), 'current');
    assertRefsMatch(rLink.dest, 'skill.install(symlink)');
  } finally {
    fs.rmSync(ctxLink.home, { recursive: true, force: true });
  }

  // 2. skill.install() in copy mode (forced by making fs.symlinkSync throw)
  const ctxCopy = makeCtx();
  const origSymlinkSync = fs.symlinkSync;
  fs.symlinkSync = function () {
    const err = new Error('simulated symlink EPERM');
    err.code = 'EPERM';
    throw err;
  };
  try {
    const rCopy = skill.install(ctxCopy);
    assert.strictEqual(rCopy.mode, 'copy');
    assert.strictEqual(fs.lstatSync(rCopy.dest).isSymbolicLink(), false);
    assert.strictEqual(skill.status(ctxCopy), 'current');
    assertRefsMatch(rCopy.dest, 'skill.install(copy)');
    // Drift check covers references/*.md too
    fs.appendFileSync(path.join(rCopy.dest, 'references', expectedRefs[0].name), '\ndrift\n');
    assert.strictEqual(skill.status(ctxCopy), 'stale');
  } finally {
    fs.symlinkSync = origSymlinkSync;
    fs.rmSync(ctxCopy.home, { recursive: true, force: true });
  }

  // 3. skillsync.add() to a second temp agent dir (.claude + .cursor)
  const ctxAdd = makeCtx();
  try {
    fs.mkdirSync(path.join(ctxAdd.home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ctxAdd.home, '.cursor'), { recursive: true });
    const resAdd = await skillsync.add(ctxAdd, srcDir, {});
    assert.strictEqual(resAdd.installed.length, 1);
    assertRefsMatch(path.join(ctxAdd.home, '.claude', 'skills', 'keyflip'), 'skillsync.add(.claude)');
    assertRefsMatch(path.join(ctxAdd.home, '.cursor', 'skills', 'keyflip'), 'skillsync.add(.cursor)');
  } finally {
    fs.rmSync(ctxAdd.home, { recursive: true, force: true });
  }

  // 4. skillsync.installBundled() in symlink mode and copy fallback
  const ctxBundleLink = makeCtx();
  try {
    fs.mkdirSync(path.join(ctxBundleLink.home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ctxBundleLink.home, '.kiro', 'skills'), { recursive: true });
    const resBundle = skillsync.installBundled(ctxBundleLink, {});
    assert.strictEqual(resBundle.installed[0].targets[0].mode, 'symlink');
    assertRefsMatch(path.join(ctxBundleLink.home, '.kiro', 'skills', 'keyflip'), 'installBundled(symlink)');
  } finally {
    fs.rmSync(ctxBundleLink.home, { recursive: true, force: true });
  }

  const ctxBundleCopy = makeCtx();
  fs.symlinkSync = function () {
    const err = new Error('simulated symlink EPERM');
    err.code = 'EPERM';
    throw err;
  };
  try {
    fs.mkdirSync(path.join(ctxBundleCopy.home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ctxBundleCopy.home, '.kiro'), { recursive: true });
    const resBundleCopy = skillsync.installBundled(ctxBundleCopy, {});
    assert.strictEqual(resBundleCopy.installed[0].targets[0].mode, 'copy');
    assertRefsMatch(path.join(ctxBundleCopy.home, '.kiro', 'skills', 'keyflip'), 'installBundled(copy)');
  } finally {
    fs.symlinkSync = origSymlinkSync;
    fs.rmSync(ctxBundleCopy.home, { recursive: true, force: true });
  }

  // 5. skillsync.sync() updates an older installed copy to include references/*.md
  const ctxSync = makeCtx();
  const stagingRoot = fs.mkdtempSync(path.join(path.dirname(ctxSync.home), 'kf-skill-stage-'));
  try {
    fs.mkdirSync(path.join(ctxSync.home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(ctxSync.home, '.cursor'), { recursive: true });
    const stagedSkill = path.join(stagingRoot, 'keyflip');
    fs.mkdirSync(stagedSkill, { recursive: true });
    fs.writeFileSync(path.join(stagedSkill, 'SKILL.md'), fs.readFileSync(FIXTURE_PATH));
    await skillsync.add(ctxSync, stagingRoot, {});
    assert.ok(!fs.existsSync(path.join(ctxSync.home, '.cursor', 'skills', 'keyflip', 'references')));

    fs.cpSync(srcDir, stagedSkill, { recursive: true });
    const syncRep = await skillsync.sync(ctxSync, {});
    assert.strictEqual(syncRep[0].status, 'updated');
    assertRefsMatch(path.join(ctxSync.home, '.cursor', 'skills', 'keyflip'), 'skillsync.sync(.cursor)');
  } finally {
    fs.rmSync(stagingRoot, { recursive: true, force: true });
    fs.rmSync(ctxSync.home, { recursive: true, force: true });
  }
});
