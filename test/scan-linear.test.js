// FAB-4806: pii.scrub() needs linear time. E-mail addresses, JWTs and `curl -u` credentials are found by one-pass finders;
// these tests hold them equal to the regexes they replace, and bound the time on text that made those regexes quadratic.
import test from 'node:test';
import assert from 'node:assert';
import * as pii from '../src/pii.js';
import * as secretscan from '../src/secretscan.js';
import { slow } from './helpers.js';

// The e-mail rule as a regex: right, but quadratic on a long word.
const EMAIL =
  /[A-Za-z0-9._%+\-]+@[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]*[A-Za-z0-9])?)*\.[A-Za-z]{2,24}/g;
const PIECES = {
  email: 'a Z 9 . - @ _ % + co .com @ ab é a@b.co'.split(' ').concat([' ', '\n']),
  jwt: 'eyJ eyJ eyJabcdefgh .abcdefgh a bcdefgh abcdefghijk . . - _ / "'.split(' ').concat([' ']),
  'curl-auth-user': '--user= -u a bob pw 1 22 : : " \' ; | $ < [ « / https:// - changeme your- é & ('
    .split(' ')
    .concat([' ', '\n', '\t', '-u ', '--user ']),
};

// A small fixed generator, so a failure can be repeated.
function generator(seed) {
  let x = seed;
  return (n) => {
    x = (Math.imul(x, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor((x / 0x80000000) * n);
  };
}

function byRegex(re, validate, text) {
  const spans = [];
  for (const m of text.matchAll(new RegExp(re.source, 'g'))) {
    if (!validate || validate(m[0])) spans.push({ start: m.index, end: m.index + m[0].length });
  }
  return spans;
}

test('the one-pass finders return what the regexes return, on 60,000 generated texts', () => {
  const next = generator(4806);
  for (const [name, pieces] of Object.entries(PIECES)) {
    const rule = secretscan.SECRET_PATTERNS.find((p) => p.label === name);
    let found = 0;
    for (let i = 0; i < 20000; i++) {
      let t = '';
      for (let n = 1 + next(40); n > 0; n--) t += pieces[next(pieces.length)];
      const got = rule
        ? secretscan.patternSpans(rule, t)
        : pii.detect(t, { categories: [name] }).map((m) => ({ start: m.start, end: m.end }));
      const want = rule ? byRegex(rule.re, rule.validate, t) : byRegex(EMAIL, null, t);
      assert.deepStrictEqual(got, want, JSON.stringify(t));
      found += want.length;
    }
    assert.ok(found > 100, name + ': only ' + found + ' matches in the generated texts');
  }
});

test('pii.scrub: 100 KB of any repeated piece takes linear time', () => {
  const units =
    'a 1 A a. a- _ % . eyJ eyJa eyJaaaaaaaaa. a@ a@a a@a. a@a- x.y- ;--user= --user=a; ab12 key a1b2. http + -'.split(
      ' ',
    );
  for (const unit of units) {
    const t = unit.repeat(100000 / unit.length);
    let best = Infinity;
    for (let i = 0; i < 3; i++) {
      const t0 = process.cpuUsage(); // CPU time, so a loaded machine does not count against the bound
      pii.scrub(t);
      const d = process.cpuUsage(t0);
      best = Math.min(best, (d.user + d.system) / 1000);
    }
    assert.ok(best < 300 * slow(), JSON.stringify(unit) + ' took ' + best.toFixed(0) + ' ms');
  }
});
