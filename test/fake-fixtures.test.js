// Group A guard: every secret-shaped fixture in the Slice 1 test files and test/fake-secret.js
// must carry FAKE or EXAMPLE in the matched value itself (house rule, FAB-4764, FAB-4791),
// Group B files must not import test/fake-secret.js, and no Slice 1 test or fake-secret.js
// may assemble secrets from character ranges, .repeat(), split pieces, or fixed base64.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { fileURLToPath } from 'url';
import { SECRET_PATTERNS } from '../src/secretscan.js';
import {
  randomAlnum,
  randomBase64Url,
  randomUpperDigits,
  randomToken,
  randomAwsKey,
  randomJwt,
  randomOpaque,
} from './fake-secret.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const MARKER_RE = /FAKE|EXAMPLE/;

const FILES = [
  'test/ledger.test.js',
  'test/pace.test.js',
  'test/agents.test.js',
  'test/convexport.test.js',
  'test/handoff.test.js',
  'test/projctx.test.js',
  'test/redact.test.js',
  'test/transfer.test.js',
];

const GROUP_B_FILES = ['test/pace.test.js', 'test/transfer.test.js'];

const FORBIDDEN_ASSEMBLY_RULES = [
  { label: 'char-range-alphabet', re: /\b(?:fromCharCode|charCodeAt)\b/g },
  { label: 'repeat-secret-assembly', re: /(?:sk-|sk_|gh[pousr]_|AKIA|ASIA|AIza|eyJ)[^\n]*\.repeat\s*\(/g },
  {
    label: 'split-secret-literal',
    re: /['"`](?:sk-|sk_|gh[pousr]_|AKIA|ASIA|AIza|eyJ)[A-Za-z0-9_-]*['"`]\s*\+\s*(?:[A-Za-z_$][\w$]*\s*\+\s*)?['"`][A-Za-z0-9_=-]{4,}['"`]/g,
  },
];

const BUFFER_FROM_RULE = { label: 'fixed-base64-assembly', re: /\bBuffer\.from\s*\(/g };

function lineAtIndex(src, index) {
  return src.slice(0, index).split(/\r?\n/).length;
}

function scanTextForUnmarked(text, fileLabel, patterns) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  if (!Array.isArray(patterns)) {
    throw new Error('patterns must be an array');
  }
  let totalMatches = 0;
  const unmarked = [];
  for (const p of patterns) {
    if (!p || p.label === 'long-hex-secret') continue;
    if (typeof p.spans === 'function') {
      const spans = p.spans(text);
      for (const sp of spans) {
        const hit = text.slice(sp.start, sp.end);
        if (!hit) continue;
        if (p.validate && !p.validate(hit)) continue;
        totalMatches++;
        if (!MARKER_RE.test(hit)) {
          unmarked.push({
            file: fileLabel,
            line: lineAtIndex(text, sp.start),
            label: p.label || 'unnamed-secret',
          });
        }
      }
      continue;
    }
    if (!p.re) continue;
    let flags = String(p.re.flags || '').replace(/y/g, '');
    if (flags.indexOf('g') === -1) flags += 'g';
    if (flags.indexOf('m') === -1) flags += 'm';
    const re = new RegExp(p.re.source, flags);
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      if (p.validate && !p.validate(m[0])) continue;
      totalMatches++;
      if (!MARKER_RE.test(m[0])) {
        unmarked.push({
          file: fileLabel,
          line: lineAtIndex(text, m.index),
          label: p.label || 'unnamed-secret',
        });
      }
    }
  }
  return { totalMatches, unmarked };
}

function assertUnmarkedLabel(val, label) {
  const res = scanTextForUnmarked(val, 'group-a', SECRET_PATTERNS);
  assert.ok(
    res.unmarked.some(function (u) {
      return u.label === label;
    }),
    'runtime fixture (' + label + ', len ' + val.length + ') must match ' + label,
  );
}

function scanFilesForUnmarked(relFiles, patterns, rootDir = REPO_ROOT) {
  if (!Array.isArray(relFiles) || relFiles.length === 0) {
    throw new Error('no files provided to scan');
  }
  if (!Array.isArray(patterns)) {
    throw new Error('patterns must be an array');
  }
  let totalMatches = 0;
  const unmarked = [];
  for (const rel of relFiles) {
    const fullPath = path.resolve(rootDir, rel);
    if (!fs.existsSync(fullPath)) {
      throw new Error('missing fixture file: ' + rel);
    }
    const res = scanTextForUnmarked(fs.readFileSync(fullPath, 'utf8'), rel, patterns);
    totalMatches += res.totalMatches;
    for (const u of res.unmarked) unmarked.push(u);
  }
  if (totalMatches === 0) {
    throw new Error('zero matches across ' + relFiles.length + ' files');
  }
  return { totalMatches, unmarked };
}

function scanForForbiddenAssembly(text, fileLabel, opts) {
  if (typeof text !== 'string') {
    throw new TypeError('text must be a string');
  }
  const rules =
    opts && opts.forbidBufferFrom ? FORBIDDEN_ASSEMBLY_RULES.concat([BUFFER_FROM_RULE]) : FORBIDDEN_ASSEMBLY_RULES;
  const hits = [];
  for (const r of rules) {
    const re = new RegExp(r.re.source, 'g');
    let m;
    while ((m = re.exec(text)) !== null) {
      if (m[0] === '') {
        re.lastIndex++;
        continue;
      }
      hits.push({ file: fileLabel, line: lineAtIndex(text, m.index), label: r.label });
    }
  }
  return hits;
}

test('every secret-shaped fixture carries FAKE or EXAMPLE', function () {
  const targets = FILES.concat(['test/fake-secret.js']);
  const res = scanFilesForUnmarked(targets, SECRET_PATTERNS);
  assert.ok(res.totalMatches > 0, 'expected at least one secret-shaped fixture match');
  const details = res.unmarked
    .map(function (u) {
      return u.file + ':' + u.line + ' [' + u.label + ']';
    })
    .join('\n');
  assert.strictEqual(res.unmarked.length, 0, 'unmarked secret-shaped fixtures found:\n' + details);
});

test('Group B files do not import fake-secret.js', function () {
  for (const rel of GROUP_B_FILES) {
    const content = fs.readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
    assert.strictEqual(/fake-secret\.js/.test(content), false, rel + ' (Group B) must not import fake-secret.js');
  }
});

test('no Slice 1 test or fake-secret.js builds secrets from character ranges, .repeat, split pieces, or fixed base64', function () {
  const hits = [];
  for (const rel of FILES) {
    const text = fs.readFileSync(path.resolve(REPO_ROOT, rel), 'utf8');
    hits.push(...scanForForbiddenAssembly(text, rel, { forbidBufferFrom: false }));
  }
  const helperText = fs.readFileSync(path.resolve(REPO_ROOT, 'test/fake-secret.js'), 'utf8');
  hits.push(...scanForForbiddenAssembly(helperText, 'test/fake-secret.js', { forbidBufferFrom: true }));

  const details = hits
    .map(function (h) {
      return h.file + ':' + h.line + ' [' + h.label + ']';
    })
    .join('\n');
  assert.strictEqual(hits.length, 0, 'forbidden secret assembly found:\n' + details);
});

test('self-test: reports an unmarked runtime token, multi-line ssh-keygen PEM, and accepts the FAKE-marked version', function () {
  let suffix = '';
  do {
    suffix = crypto.randomBytes(24).toString('base64url');
  } while (/FAKE|EXAMPLE/i.test(suffix));
  const prefix = 'sk-ant-api03-';
  const unmarkedToken = prefix + suffix;
  const markedToken = prefix + 'FAKE' + suffix;

  const bad = scanTextForUnmarked(unmarkedToken, 'self-test', SECRET_PATTERNS);
  assert.ok(bad.totalMatches >= 1, 'unmarked runtime token must match SECRET_PATTERNS');
  assert.ok(
    bad.unmarked.some(function (u) {
      return u.label === 'anthropic-api-key';
    }),
    'unmarked runtime token must be reported as anthropic-api-key',
  );

  const good = scanTextForUnmarked(markedToken, 'self-test', SECRET_PATTERNS);
  assert.ok(good.totalMatches >= 1, 'marked runtime token must still match SECRET_PATTERNS');
  assert.strictEqual(good.unmarked.length, 0, 'FAKE-marked runtime token must pass');

  // Multi-line PEM block generated at run time via ssh-keygen must be caught as private-key-block.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-fixture-pem-'));
  try {
    let pem = '';
    for (let attempt = 0; attempt < 10; attempt++) {
      const keyPath = path.join(dir, 'id_ed25519_' + attempt);
      execFileSync('ssh-keygen', ['-t', 'ed25519', '-N', '', '-f', keyPath, '-q']);
      pem = fs.readFileSync(keyPath, 'utf8');
      if (!/FAKE|EXAMPLE/i.test(pem)) break;
    }
    assert.strictEqual(/FAKE|EXAMPLE/i.test(pem), false, 'ssh-keygen PEM must not contain FAKE/EXAMPLE by chance');
    const pemScan = scanTextForUnmarked(pem, 'self-test-pem', SECRET_PATTERNS);
    assert.ok(
      pemScan.unmarked.some(function (u) {
        return u.label === 'private-key-block';
      }),
      'multi-line ssh-keygen private key must be reported as private-key-block',
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('self-test: scanForForbiddenAssembly catches char-range, .repeat, split pieces, and Buffer.from', function () {
  assert.strictEqual(scanForForbiddenAssembly('String.fromCharCode(65)', 'self-test')[0].label, 'char-range-alphabet');
  assert.strictEqual(
    scanForForbiddenAssembly("const x = 'sk-ant-' + 'A'.repeat(48);", 'self-test')[0].label,
    'repeat-secret-assembly',
  );
  assert.strictEqual(
    scanForForbiddenAssembly("const x = 'sk-ant-' + tok + 'AbCdEf';", 'self-test')[0].label,
    'split-secret-literal',
  );
  assert.strictEqual(
    scanForForbiddenAssembly("Buffer.from('abc').toString('base64')", 'self-test', { forbidBufferFrom: true })[0].label,
    'fixed-base64-assembly',
  );
  assert.strictEqual(
    scanForForbiddenAssembly("const x = 'sk-FAKE-0000';", 'self-test', { forbidBufferFrom: true }).length,
    0,
  );
  assert.throws(function () {
    scanForForbiddenAssembly(null, 'self-test');
  }, TypeError);
});

test('Group A fake-secret.js generates random secret-shaped values per run and fails closed on bad args', function () {
  assert.notStrictEqual(randomAlnum(24), randomAlnum(24), 'randomAlnum must vary across calls');
  assert.notStrictEqual(randomBase64Url(24), randomBase64Url(24), 'randomBase64Url must vary across calls');
  assert.notStrictEqual(randomUpperDigits(16), randomUpperDigits(16), 'randomUpperDigits must vary across calls');
  assert.notStrictEqual(
    randomToken('sk-ant-api03-', 28),
    randomToken('sk-ant-api03-', 28),
    'randomToken must vary across calls',
  );
  assert.notStrictEqual(randomAwsKey(), randomAwsKey(), 'randomAwsKey must vary across calls');
  assert.notStrictEqual(randomJwt(), randomJwt(), 'randomJwt must vary across calls');
  assert.notStrictEqual(randomOpaque(44), randomOpaque(44), 'randomOpaque must vary across calls');

  const ant = randomToken('sk-ant-api03-', 28);
  const oai = randomToken('sk-proj-', 28);
  const gh = randomToken('ghp_', 36);
  const aws = randomAwsKey();
  const goog = randomToken('AIza', 35);
  const jwtTok = randomJwt();
  const opq = randomOpaque(44);

  const expected = [
    [ant, 'anthropic-api-key'],
    [oai, 'openai-style-key'],
    [gh, 'github-token'],
    [aws, 'aws-access-key-id'],
    [goog, 'google-api-key'],
    [jwtTok, 'jwt'],
  ];
  for (const [val, label] of expected) {
    assertUnmarkedLabel(val, label);
  }
  assert.strictEqual(opq.length, 44);
  assert.ok(/[0-9]/.test(opq) && /[A-Z]/.test(opq) && /[a-z]/.test(opq));

  for (const bad of [0, -1, 1.5, '10', null]) {
    assert.throws(() => randomAlnum(bad), RangeError);
    assert.throws(() => randomBase64Url(bad), RangeError);
    assert.throws(() => randomUpperDigits(bad), RangeError);
    assert.throws(() => randomOpaque(bad), RangeError);
  }
  assert.throws(() => randomOpaque(2), RangeError);
  assert.throws(() => randomToken('', 10), TypeError);
  assert.throws(() => randomToken(null, 10), TypeError);
});

test('fails closed on a missing file, empty file list, non-string text, or empty/invalid pattern list', function () {
  assert.throws(function () {
    scanFilesForUnmarked(['test/does-not-exist-fixture.test.js'], SECRET_PATTERNS);
  }, /does-not-exist-fixture\.test\.js/);
  assert.throws(function () {
    scanFilesForUnmarked(FILES, []);
  }, /zero matches/);
  assert.throws(function () {
    scanFilesForUnmarked([], SECRET_PATTERNS);
  }, /no files/);
  assert.throws(function () {
    scanFilesForUnmarked(FILES, null);
  }, /patterns must be an array/);
  assert.throws(function () {
    scanTextForUnmarked(null, 'x', SECRET_PATTERNS);
  }, TypeError);
});

test('FAB-4791 C1: scanTextForUnmarked preserves pattern flags (i, s, u) without y and supports spans', function () {
  const upperTok = 'XKEY-' + randomAlnum(16).toUpperCase();
  const ciRes = scanTextForUnmarked(upperTok, 'c1-ci', [{ label: 'ci-rule', re: /xkey-[a-z0-9]{16}/i }]);
  assert.ok(
    ciRes.unmarked.some(function (u) {
      return u.label === 'ci-rule';
    }),
    'case-insensitive rule must match uppercase runtime fixture',
  );

  const dotallText = 'xstart:\n' + randomAlnum(8) + '\nxend';
  const sRes = scanTextForUnmarked(dotallText, 'c1-s', [{ label: 'dotall-rule', re: /xstart:.*?xend/s }]);
  assert.ok(
    sRes.unmarked.some(function (u) {
      return u.label === 'dotall-rule';
    }),
    'dotall rule must match across newlines',
  );

  const stickyText = 'prefix YTOK_' + randomAlnum(12).toUpperCase();
  const yRes = scanTextForUnmarked(stickyText, 'c1-y', [{ label: 'sticky-ci', re: /ytok_[a-z0-9]{12}/iy }]);
  assert.ok(
    yRes.unmarked.some(function (u) {
      return u.label === 'sticky-ci';
    }),
    'sticky flag must be dropped while keeping i flag',
  );

  const uniTok = 'utok_' + randomAlnum(10);
  const uRes = scanTextForUnmarked(uniTok, 'c1-u', [{ label: 'uni-prop', re: /\p{Ll}tok_[A-Za-z0-9]{10}/u }]);
  assert.ok(
    uRes.unmarked.some(function (u) {
      return u.label === 'uni-prop';
    }),
    'unicode flag must be preserved for \\p{...} escapes',
  );
});

test('FAB-4791 C2: failure message reports rule label and length, never the secret-shaped value', function () {
  const selfSrc = fs.readFileSync(path.resolve(REPO_ROOT, 'test/fake-fixtures.test.js'), 'utf8');
  assert.strictEqual(
    /\bval\s*\+\s*' must match '/.test(selfSrc),
    false,
    'test/fake-fixtures.test.js must not interpolate matched secret-shaped value into failure message',
  );
  assert.strictEqual(typeof assertUnmarkedLabel, 'function', 'assertUnmarkedLabel helper must exist');
  const tok = randomToken('sk-ant-api03-', 28);
  let thrown = null;
  try {
    assertUnmarkedLabel(tok, 'nonexistent-rule');
  } catch (e) {
    thrown = e;
  }
  assert.ok(thrown, 'assertUnmarkedLabel must fail when rule does not match');
  assert.ok(thrown.message.includes('nonexistent-rule'), 'message must include rule label');
  assert.ok(thrown.message.includes(String(tok.length)), 'message must include value length');
  assert.strictEqual(thrown.message.includes(tok), false, 'message must never contain the secret-shaped value');
});

test('FAB-4791 C3: runtime generators re-draw when random bytes produce FAKE or EXAMPLE', function () {
  const awsMarked = 'FAKE000000000000';
  const origRandomInt = crypto.randomInt;
  let intCalls = 0;
  crypto.randomInt = function (min, max) {
    const idx = intCalls++;
    if (idx < awsMarked.length) {
      return parseInt(awsMarked[idx], 36);
    }
    return origRandomInt.call(crypto, min, max);
  };
  try {
    const key = randomAwsKey();
    assert.ok(intCalls > awsMarked.length, 'randomAwsKey must redraw after FAKE draw');
    assert.strictEqual(/FAKE|EXAMPLE/i.test(key), false, 'randomAwsKey must never contain FAKE/EXAMPLE');
  } finally {
    crypto.randomInt = origRandomInt;
  }

  // Feed a base64url-decoded buffer that encodes to a string containing 'FAKE' on the first draw.
  const badChunk = Buffer.from('FAKE00000000000000000000000000000000000000000000', 'base64url');
  const origRandomBytes = crypto.randomBytes;
  function withFirstDrawMarked(fn) {
    let byteCalls = 0;
    crypto.randomBytes = function (size) {
      byteCalls++;
      if (byteCalls === 1) {
        return badChunk.subarray(0, size);
      }
      return origRandomBytes.call(crypto, size);
    };
    try {
      const out = fn();
      assert.ok(byteCalls > 1, fn.name + ' must redraw after FAKE draw');
      assert.strictEqual(/FAKE|EXAMPLE/i.test(out), false, fn.name + ' must never contain FAKE/EXAMPLE');
    } finally {
      crypto.randomBytes = origRandomBytes;
    }
  }
  withFirstDrawMarked(function randomBase64UrlDraw() {
    return randomBase64Url(24);
  });
  withFirstDrawMarked(function randomAlnumDraw() {
    return randomAlnum(24);
  });
  withFirstDrawMarked(function randomTokenDraw() {
    return randomToken('sk-ant-api03-', 28);
  });
  withFirstDrawMarked(function randomJwtDraw() {
    return randomJwt();
  });
  withFirstDrawMarked(function randomOpaqueDraw() {
    return randomOpaque(24);
  });
});
