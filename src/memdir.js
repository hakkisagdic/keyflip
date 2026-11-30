// Read-only audit of a Claude auto-memory directory (MEMORY.md + topic *.md files).
// Strictly non-mutating: never writes, creates, or touches any file on disk and
// never emits file prose or unshortened home paths in its report.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';

function usageError(msg) {
  const err = new Error(msg);
  err.code = 'USAGE';
  return err;
}

function normalizeSep(p) {
  return String(p).replace(/\\/g, '/');
}

// Replace any matching home prefix with `~` so user home paths never leak into output.
function shortenPath(p, homes) {
  if (typeof p !== 'string' || !p) return p;
  const list = Array.isArray(homes) ? homes.slice() : homes ? [homes] : [];
  list.push(os.homedir());
  const unique = [];
  const seen = new Set();
  for (const h of list) {
    if (typeof h !== 'string' || !h) continue;
    const clean = normalizeSep(h).replace(/\/+$/, '');
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    unique.push(clean);
  }
  unique.sort(function (a, b) {
    return b.length - a.length;
  });

  const norm = normalizeSep(p);
  for (const h of unique) {
    if (norm === h) return '~';
    if (norm.startsWith(h + '/')) return '~/' + norm.slice(h.length + 1);
  }
  return p;
}

function expandHome(p, home) {
  if (p === '~') return home;
  if (p.startsWith('~/')) return path.join(home, p.slice(2));
  return p;
}

function splitFrontmatter(text) {
  const match = String(text).match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n(?:---|\.\.\.)(?:\r?\n|$)/);
  if (!match) return { frontmatter: null, body: String(text) };
  return { frontmatter: match[1], body: String(text).slice(match[0].length) };
}

function parseFrontmatter(text) {
  const { frontmatter } = splitFrontmatter(text);
  if (frontmatter === null) return null;
  const out = Object.create(null);
  const lines = frontmatter.split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const idx = line.indexOf(':');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    if (!/^[A-Za-z0-9_-]+$/.test(key)) continue;
    let val = line.slice(idx + 1).trim();
    if (val.length >= 2 && ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'")))) {
      val = val.slice(1, -1);
    }
    out[key] = val.trim();
  }
  return out;
}

function stripCodeFences(text) {
  return String(text).replace(/^```[^\r\n]*\r?\n[\s\S]*?^```[ \t]*$/gm, '');
}

function wordTrigrams(text) {
  const { body } = splitFrontmatter(text);
  const words = body.toLowerCase().match(/[\p{L}\p{N}]+/gu) || [];
  const set = new Set();
  for (let i = 0; i + 2 < words.length; i++) {
    set.add(words[i] + ' ' + words[i + 1] + ' ' + words[i + 2]);
  }
  return set;
}

function collectMarkdownFiles(rootDir) {
  const out = [];
  function walk(curDir, relBase) {
    const entries = fs.readdirSync(curDir, { withFileTypes: true }).sort(function (a, b) {
      return a.name.localeCompare(b.name);
    });
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      if (ent.isSymbolicLink()) continue;
      const full = path.join(curDir, ent.name);
      const rel = relBase ? relBase + '/' + ent.name : ent.name;
      if (ent.isDirectory()) {
        walk(full, rel);
      } else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        const buf = fs.readFileSync(full);
        const text = buf.toString('utf8');
        const lines = text ? text.replace(/\r?\n$/, '').split(/\r?\n/).length : 0;
        const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
        out.push({ rel, bytes: buf.length, lines, text, sha256 });
      }
    }
  }
  walk(rootDir, '');
  out.sort(function (a, b) {
    return a.rel.localeCompare(b.rel);
  });
  return out;
}

function parseIndexRefs(indexText, topicBasenameMap) {
  const referenced = new Set();
  const body = stripCodeFences(indexText);

  // Standard markdown links: [label](target.md)
  const mdLinkRe = /\[[^\]]*\]\(([^)\r\n]+)\)/g;
  let m;
  while ((m = mdLinkRe.exec(body)) !== null) {
    if (m.index > 0 && body[m.index - 1] === '!') continue;
    let raw = m[1].trim();
    if (raw.startsWith('<') && raw.endsWith('>')) raw = raw.slice(1, -1).trim();
    const token = raw.split(/\s+/)[0];
    if (!token) continue;
    const noFrag = token.split('#')[0].split('?')[0];
    if (!noFrag || /^(?:https?:|mailto:|file:|#|\/|~\/)/i.test(noFrag)) continue;
    let decoded = noFrag;
    try {
      decoded = decodeURIComponent(noFrag);
    } catch {
      /* keep raw */
    }
    const norm = path.posix.normalize(normalizeSep(decoded)).replace(/^\.\//, '');
    if (!norm || norm === 'MEMORY.md') continue;
    if (norm.toLowerCase().endsWith('.md')) referenced.add(norm);
  }

  // Wikilinks in MEMORY.md (outside inline code): [[topic]] or [[topic.md|label]]
  const noInline = body.replace(/`[^`\r\n]*`/g, '');
  const wikiRe = /\[\[([^\]\r\n]+)\]\]/g;
  while ((m = wikiRe.exec(noInline)) !== null) {
    const raw = m[1].split('|')[0].split('#')[0].trim();
    if (!raw) continue;
    const norm = normalizeSep(raw).replace(/^\.\//, '');
    const withExt = norm.toLowerCase().endsWith('.md') ? norm : norm + '.md';
    if (withExt === 'MEMORY.md') continue;
    const mapped = topicBasenameMap.get(withExt);
    referenced.add(mapped || withExt);
  }

  return referenced;
}

function collectBrokenLinks(allFiles, allFileSet, basenameSet) {
  const broken = [];
  const wikiRe = /\[\[([^\]\r\n]+)\]\]/g;
  for (const f of allFiles) {
    const cleaned = stripCodeFences(f.text).replace(/`[^`\r\n]*`/g, '');
    const seen = new Set();
    let m;
    while ((m = wikiRe.exec(cleaned)) !== null) {
      const target = m[1].split('|')[0].split('#')[0].trim();
      if (!target) continue;
      const norm = normalizeSep(target).replace(/^\.\//, '');
      const exists =
        allFileSet.has(norm) || allFileSet.has(norm + '.md') || basenameSet.has(norm) || basenameSet.has(norm + '.md');
      if (!exists && !seen.has(target)) {
        seen.add(target);
        broken.push({ file: f.rel, target });
      }
    }
  }
  return broken;
}

function collectMissingPaths(allFiles, primaryHome, homes, pathExists) {
  const missing = [];
  const tickRe = /`([^`\r\n]+)`/g;
  for (const f of allFiles) {
    const cleaned = stripCodeFences(f.text);
    const seen = new Set();
    let m;
    while ((m = tickRe.exec(cleaned)) !== null) {
      const raw = m[1].trim();
      if (!(raw.startsWith('~/') || (raw.startsWith('/') && !raw.startsWith('//')))) continue;
      if (/[*?[\]{}<>$%]|\.\.\.|…/.test(raw)) continue;
      if (/[;|&"'()=]|\s--?[a-zA-Z]/.test(raw)) continue;
      const trimmed = raw.replace(/\/+$/, '');
      if (raw.startsWith('~/')) {
        if (trimmed.length <= 2) continue;
      } else if (trimmed.indexOf('/', 1) === -1) {
        continue;
      }

      const expanded = expandHome(raw, primaryHome);
      if (pathExists(expanded)) continue;

      let targetForReport = expanded;
      const lineSuffix = raw.match(/^(.*?):\d+(?:[:-]\d+)*$/);
      if (lineSuffix && lineSuffix[1]) {
        const baseExpanded = expandHome(lineSuffix[1], primaryHome);
        if (pathExists(baseExpanded)) continue;
        targetForReport = baseExpanded;
      }

      const shortened = shortenPath(targetForReport, homes);
      if (!seen.has(shortened)) {
        seen.add(shortened);
        missing.push({ file: f.rel, path: shortened });
      }
    }
  }
  return missing;
}

function collectDuplicates(topicFiles, nearThreshold) {
  const byHash = new Map();
  for (const f of topicFiles) {
    if (f.bytes <= 0) continue;
    let list = byHash.get(f.sha256);
    if (!list) {
      list = [];
      byHash.set(f.sha256, list);
    }
    list.push(f);
  }
  const exactDups = [];
  for (const [hash, group] of byHash.entries()) {
    if (group.length < 2) continue;
    exactDups.push({
      hash: hash.slice(0, 16),
      files: group
        .map(function (f) {
          return f.rel;
        })
        .sort(),
      bytes: group[0].bytes,
    });
  }
  exactDups.sort(function (a, b) {
    return a.files[0].localeCompare(b.files[0]);
  });

  const trigrams = topicFiles.map(function (f) {
    return wordTrigrams(f.text);
  });
  const nearDups = [];
  for (let i = 0; i < topicFiles.length; i++) {
    const setA = trigrams[i];
    if (!setA.size) continue;
    for (let j = i + 1; j < topicFiles.length; j++) {
      if (topicFiles[i].bytes > 0 && topicFiles[i].sha256 === topicFiles[j].sha256) continue;
      const setB = trigrams[j];
      if (!setB.size) continue;
      const small = setA.size <= setB.size ? setA : setB;
      const large = setA.size <= setB.size ? setB : setA;
      let inter = 0;
      for (const g of small) {
        if (large.has(g)) inter++;
      }
      const sim = inter / (setA.size + setB.size - inter);
      if (sim >= nearThreshold) {
        nearDups.push({
          a: topicFiles[i].rel,
          b: topicFiles[j].rel,
          similarity: Math.round(sim * 1000) / 1000,
        });
      }
    }
  }
  nearDups.sort(function (a, b) {
    return b.similarity - a.similarity || a.a.localeCompare(b.a) || a.b.localeCompare(b.b);
  });

  return { exactDups, nearDups };
}

function collectFrontmatterStats(topicFiles) {
  const counts = Object.create(null);
  const missingDescription = [];
  for (const f of topicFiles) {
    const fm = parseFrontmatter(f.text);
    const t = fm && fm.type ? fm.type.trim() : 'untyped';
    counts[t] = (counts[t] || 0) + 1;
    if (!fm || !fm.description || !fm.description.trim()) {
      missingDescription.push(f.rel);
    }
  }
  const types = {};
  for (const k of Object.keys(counts).sort()) {
    types[k] = counts[k];
  }
  return { types, missingDescription };
}

/**
 * Audit a Claude auto-memory directory in strict read-only mode.
 */
function checkDir(dir, opts) {
  opts = opts || {};
  if (typeof dir !== 'string' || !dir.trim()) {
    throw usageError('usage: keyflip memory check-dir <dir> [--near 0.5] [--json]');
  }
  let near = 0.5;
  if (opts.near !== undefined) {
    if (typeof opts.near !== 'number' || !Number.isFinite(opts.near) || opts.near < 0 || opts.near > 1) {
      throw usageError('--near must be a number between 0 and 1');
    }
    near = opts.near;
  }

  const primaryHome = opts.home || os.homedir();
  const homes = [primaryHome, os.homedir()];
  const pathExists = opts.pathExists || fs.existsSync;
  const absDir = path.resolve(expandHome(dir.trim(), primaryHome));

  let stat;
  try {
    stat = fs.statSync(absDir);
  } catch {
    throw usageError('not a directory: ' + shortenPath(absDir, homes));
  }
  if (!stat.isDirectory()) {
    throw usageError('not a directory: ' + shortenPath(absDir, homes));
  }

  const allFiles = collectMarkdownFiles(absDir);
  const indexFile =
    allFiles.find(function (f) {
      return f.rel === 'MEMORY.md';
    }) || null;
  const topicFiles = allFiles.filter(function (f) {
    return f.rel !== 'MEMORY.md';
  });

  const allFileSet = new Set(
    allFiles.map(function (f) {
      return f.rel;
    }),
  );
  const topicFileSet = new Set(
    topicFiles.map(function (f) {
      return f.rel;
    }),
  );
  const basenameSet = new Set();
  for (const f of allFiles) {
    const base = path.posix.basename(f.rel);
    basenameSet.add(base);
    if (base.toLowerCase().endsWith('.md')) basenameSet.add(base.slice(0, -3));
  }
  const topicBasenameMap = new Map();
  for (const f of topicFiles) {
    const base = path.posix.basename(f.rel);
    if (!topicBasenameMap.has(base)) topicBasenameMap.set(base, f.rel);
  }

  let missingFiles = [];
  let unindexed;
  if (indexFile) {
    const referenced = parseIndexRefs(indexFile.text, topicBasenameMap);
    missingFiles = Array.from(referenced)
      .filter(function (r) {
        return !topicFileSet.has(r);
      })
      .sort();
    unindexed = topicFiles
      .map(function (f) {
        return f.rel;
      })
      .filter(function (rel) {
        return !referenced.has(rel);
      })
      .sort();
  } else {
    unindexed = topicFiles
      .map(function (f) {
        return f.rel;
      })
      .sort();
  }

  const brokenLinks = collectBrokenLinks(allFiles, allFileSet, basenameSet);
  const missingPaths = collectMissingPaths(allFiles, primaryHome, homes, pathExists);
  const largest = allFiles
    .map(function (f) {
      return { file: f.rel, bytes: f.bytes, lines: f.lines };
    })
    .sort(function (a, b) {
      return b.bytes - a.bytes || b.lines - a.lines || a.file.localeCompare(b.file);
    })
    .slice(0, 10);
  const { exactDups, nearDups } = collectDuplicates(topicFiles, near);
  const { types, missingDescription } = collectFrontmatterStats(topicFiles);

  const totalBytes = allFiles.reduce(function (sum, f) {
    return sum + f.bytes;
  }, 0);

  return {
    dir: shortenPath(absDir, homes),
    files: allFiles.length,
    bytes: totalBytes,
    index: {
      bytes: indexFile ? indexFile.bytes : 0,
      lines: indexFile ? indexFile.lines : 0,
      missing_files: missingFiles,
      unindexed: unindexed,
    },
    broken_links: brokenLinks,
    missing_paths: missingPaths,
    largest: largest,
    exact_dups: exactDups,
    near_dups: nearDups,
    types: types,
    missing_description: missingDescription,
  };
}

function hasFindings(report) {
  if (!report) return false;
  return !!(
    (report.index && (report.index.missing_files.length || report.index.unindexed.length)) ||
    (report.broken_links && report.broken_links.length) ||
    (report.missing_paths && report.missing_paths.length) ||
    (report.exact_dups && report.exact_dups.length) ||
    (report.near_dups && report.near_dups.length) ||
    (report.missing_description && report.missing_description.length)
  );
}

function formatReport(report, style, fmtBytes) {
  const fmt =
    fmtBytes ||
    function (n) {
      return n + ' B';
    };
  const dim =
    style && style.dim
      ? style.dim
      : function (s) {
          return s;
        };
  const ok =
    style && style.ok
      ? style.ok
      : function (s) {
          return s;
        };
  const warn =
    style && style.warn
      ? style.warn
      : function (s) {
          return s;
        };

  const lines = [];
  const findings = hasFindings(report);
  const badge = findings ? warn('⚠') : ok('✅');
  lines.push(
    badge +
      ' ' +
      report.dir +
      ' — ' +
      report.files +
      ' file(s), ' +
      fmt(report.bytes) +
      ' (MEMORY.md: ' +
      fmt(report.index.bytes) +
      ', ' +
      report.index.lines +
      ' lines)',
  );

  const typeKeys = Object.keys(report.types || {});
  if (typeKeys.length) {
    lines.push(
      '  types: ' +
        typeKeys
          .map(function (k) {
            return k + '=' + report.types[k];
          })
          .join(', '),
    );
  }
  if (report.index.missing_files.length) {
    lines.push(
      '  index missing files (' + report.index.missing_files.length + '): ' + report.index.missing_files.join(', '),
    );
  }
  if (report.index.unindexed.length) {
    lines.push('  unindexed files (' + report.index.unindexed.length + '): ' + report.index.unindexed.join(', '));
  }
  if (report.broken_links.length) {
    lines.push('  broken links (' + report.broken_links.length + '):');
    for (const b of report.broken_links) lines.push('    • ' + b.file + ' -> [[' + b.target + ']]');
  }
  if (report.missing_paths.length) {
    lines.push('  missing paths (' + report.missing_paths.length + '):');
    for (const p of report.missing_paths) lines.push('    • ' + p.file + ': ' + p.path);
  }
  if (report.exact_dups.length) {
    lines.push('  exact duplicates (' + report.exact_dups.length + ' group(s)):');
    for (const d of report.exact_dups) lines.push('    • ' + d.files.join(' == ') + ' (' + fmt(d.bytes) + ')');
  }
  if (report.near_dups.length) {
    lines.push('  near duplicates (' + report.near_dups.length + ' pair(s)):');
    for (const d of report.near_dups) {
      lines.push('    • ' + d.a + ' ~ ' + d.b + ' (' + Math.round(d.similarity * 100) + '%)');
    }
  }
  if (report.missing_description.length) {
    lines.push(
      '  missing frontmatter description (' +
        report.missing_description.length +
        '): ' +
        report.missing_description.join(', '),
    );
  }
  if (report.largest.length) {
    lines.push(dim('  largest (' + report.largest.length + '):'));
    for (const l of report.largest) {
      lines.push(dim('    • ' + l.file + ' (' + fmt(l.bytes) + ', ' + l.lines + ' lines)'));
    }
  }
  return lines;
}

export { checkDir, hasFindings, shortenPath, parseFrontmatter, wordTrigrams, formatReport };
