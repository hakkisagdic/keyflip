import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import crypto from 'crypto';
import * as license from '../src/license.js';
import * as mcp from '../src/mcp.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

// A throwaway Ed25519 keypair + its SPKI-DER base64 public key (same encoding
// the release build embeds). Tests pin it with setPublicKey so the whole
// mint -> verify path runs offline against a key we control.
function freshKeys() {
  const kp = crypto.generateKeyPairSync('ed25519');
  return {
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
    pubB64: kp.publicKey.export({ type: 'spki', format: 'der' }).toString('base64'),
  };
}

// Fixed clocks so nothing depends on the wall clock.
const NOW = function () {
  return '2026-06-01T00:00:00.000Z';
};
const FUTURE = function () {
  return '2031-01-01T00:00:00.000Z';
};

function tmpFile(contents) {
  const p = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'kf-lic-')), 'license.txt');
  fs.writeFileSync(p, contents);
  return p;
}

// ---- verify: happy paths -----------------------------------------------------

test('mint + verify a genuine license (round-trip)', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, {
    tier: 'pro',
    email: 'a@b.co',
    expiry: '2030-01-01T00:00:00.000Z',
    issued: '2026-01-01T00:00:00.000Z',
  });
  const v = license.verify(token, { now: NOW });
  assert.strictEqual(v.valid, true);
  assert.strictEqual(v.tier, 'pro');
  assert.strictEqual(v.email, 'a@b.co');
  assert.strictEqual(v.expiry, '2030-01-01T00:00:00.000Z');
  assert.strictEqual(v.reason, 'ok');
});

test('a null expiry never expires', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, { tier: 'team', email: 'x@y.z', expiry: null }, { now: NOW });
  const v = license.verify(token, { now: FUTURE });
  assert.strictEqual(v.valid, true);
  assert.strictEqual(v.tier, 'team');
  assert.strictEqual(v.expiry, null);
});

test('a free-tier license is valid but grants nothing paid', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, { tier: 'free', email: 'f@f.f', expiry: null }, { now: NOW });
  const v = license.verify(token, { now: NOW });
  assert.strictEqual(v.valid, true);
  assert.strictEqual(v.tier, 'free');
});

// ---- verify: hostile paths ---------------------------------------------------

test('an expired license is invalid but still reports its claimed tier', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(
    k.privateKey,
    { tier: 'pro', email: 'a@b.co', expiry: '2027-01-01T00:00:00.000Z' },
    { now: NOW },
  );
  const v = license.verify(token, { now: FUTURE });
  assert.strictEqual(v.valid, false);
  assert.strictEqual(v.reason, 'expired');
  assert.strictEqual(v.tier, 'pro'); // claimed tier surfaced for messaging
});

test('a license with an expiry is not valid while the current time cannot be read', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const mint = (expiry) => license.makeLicense(k.privateKey, { tier: 'pro', expiry: expiry }, { now: NOW });
  for (const now of [() => 'no time', () => '', () => undefined, () => Date.parse(NOW())]) {
    const v = license.verify(mint('2030-01-01T00:00:00.000Z'), { now: now });
    assert.deepStrictEqual([v.valid, v.reason, v.graceEndsAt], [false, 'bad-clock', null], String(now));
    assert.strictEqual(license.verify(mint(null), { now: now }).valid, true, 'no expiry, so no time is needed');
  }
});

test('a tampered payload fails the signature check', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, { tier: 'pro', email: 'a@b.co', expiry: null }, { now: NOW });
  // Forge an "enterprise" payload but keep the original signature.
  const forgedPayload = license.canonicalPayload({
    tier: 'enterprise',
    email: 'a@b.co',
    expiry: null,
    issued: '2026-01-01T00:00:00.000Z',
  });
  const forged = Buffer.from(forgedPayload, 'utf8').toString('base64url') + '.' + token.split('.')[1];
  const v = license.verify(forged, { now: NOW });
  assert.strictEqual(v.valid, false);
  assert.strictEqual(v.reason, 'bad-signature');
  assert.strictEqual(v.tier, 'free');
});

test('a license signed by a DIFFERENT key is rejected', function () {
  const signer = freshKeys();
  const other = freshKeys();
  license.setPublicKey(other.pubB64); // trust a key that did NOT sign
  const token = license.makeLicense(signer.privateKey, { tier: 'team', email: 'a@b.co', expiry: null }, { now: NOW });
  const v = license.verify(token, { now: NOW });
  assert.strictEqual(v.valid, false);
  assert.strictEqual(v.reason, 'bad-signature');
});

test('malformed tokens are rejected without throwing', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  ['', 'not-a-token', 'only-one-part.', '.only-two', 'a.b.c', '@@@.@@@'].forEach(function (bad) {
    const v = license.verify(bad, { now: NOW });
    assert.strictEqual(v.valid, false, JSON.stringify(bad));
    assert.strictEqual(v.tier, 'free', JSON.stringify(bad));
  });
  assert.strictEqual(license.verify(null, { now: NOW }).valid, false);
  assert.strictEqual(license.verify(42, { now: NOW }).valid, false);
  assert.strictEqual(license.verify({}, { now: NOW }).valid, false);
});

test('an unknown tier is refused even with a genuine signature', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, { tier: 'ultra', email: 'a@b.co', expiry: null }, { now: NOW });
  const v = license.verify(token, { now: NOW });
  assert.strictEqual(v.valid, false);
  assert.strictEqual(v.reason, 'unknown-tier');
});

test('an UNPARSEABLE verifying key verifies nothing (fail-closed)', function () {
  const k = freshKeys();
  const token = license.makeLicense(k.privateKey, { tier: 'pro', email: 'a@b.co', expiry: null }, { now: NOW });
  license.setPublicKey('not-a-real-key');
  const v = license.verify(token, { now: NOW });
  assert.strictEqual(v.valid, false);
  assert.strictEqual(v.reason, 'no-pubkey');
  assert.strictEqual(v.tier, 'free');
  license.setPublicKey(license.PUBKEY_B64); // leave the module on the shipped key
});

test('the SHIPPED release key is a real Ed25519 public key', function () {
  // The release build embeds the issuer's PUBLIC key so a license signed by the
  // issuer verifies out of the box. This test fails if someone re-introduces a
  // placeholder: an unparseable key makes every license verify nothing, which
  // would silently turn every paid customer back into a free one.
  // PUBKEY_B64 is the immutable constant that ships in the build (getPublicKeyB64()
  // returns whatever key the current test injected, so it is not what we assert on).
  const b64 = license.PUBKEY_B64;
  assert.strictEqual(typeof b64, 'string');
  assert.ok(b64.length > 0, 'the release key must not be empty');
  assert.ok(!/REPLACE|TODO|CHANGEME/i.test(b64), 'the release key must not be a placeholder');
  const key = crypto.createPublicKey({ key: Buffer.from(b64, 'base64'), format: 'der', type: 'spki' });
  assert.strictEqual(key.asymmetricKeyType, 'ed25519');
  // An Ed25519 SPKI DER is a fixed 44-byte structure (12-byte header + 32-byte key).
  assert.strictEqual(Buffer.from(b64, 'base64').length, 44);
});

// ---- state: activate / status / tier ----------------------------------------

test('activate stores a verified license 0600 and status/tier read it back', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const ctx = makeCtx({ now: NOW });
  const token = license.makeLicense(
    k.privateKey,
    { tier: 'pro', email: 'a@b.co', expiry: '2030-01-01T00:00:00.000Z' },
    { now: NOW },
  );

  const r = license.activate(ctx, { token: token });
  assert.strictEqual(r.tier, 'pro');
  assert.strictEqual(r.valid, true);

  const p = license.licensePath(ctx);
  assert.ok(fs.existsSync(p));
  assertPrivateMode(p, 'license.json');

  const s = license.status(ctx);
  assert.strictEqual(s.tier, 'pro');
  assert.strictEqual(s.email, 'a@b.co');
  assert.strictEqual(s.valid, true);
  assert.strictEqual(license.tier(ctx), 'pro');
});

test('activate reads a token from a FILE (raw and JSON-wrapped)', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, { tier: 'team', email: 'a@b.co', expiry: null }, { now: NOW });

  const ctx1 = makeCtx({ now: NOW });
  license.activate(ctx1, { file: tmpFile(token + '\n') }); // raw + trailing newline
  assert.strictEqual(license.tier(ctx1), 'team');

  const ctx2 = makeCtx({ now: NOW });
  license.activate(ctx2, { file: tmpFile(JSON.stringify({ token: token }, null, 2)) }); // JSON wrapper
  assert.strictEqual(license.tier(ctx2), 'team');
});

test('activate refuses an invalid/expired license and writes nothing', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const ctx = makeCtx({ now: FUTURE });
  const token = license.makeLicense(
    k.privateKey,
    { tier: 'pro', email: 'a@b.co', expiry: '2027-01-01T00:00:00.000Z' },
    { now: NOW },
  );
  assert.throws(function () {
    license.activate(ctx, { token: token });
  }, /not valid/);
  assert.strictEqual(fs.existsSync(license.licensePath(ctx)), false);
  assert.strictEqual(license.tier(ctx), 'free');
});

test('an expired stored license collapses to free (checked at read time)', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'kf-exp-'));
  const ctxNow = makeCtx({ home: home, now: NOW });
  const token = license.makeLicense(
    k.privateKey,
    { tier: 'pro', email: 'a@b.co', expiry: '2030-01-01T00:00:00.000Z' },
    { now: NOW },
  );
  license.activate(ctxNow, { token: token });
  assert.strictEqual(license.tier(ctxNow), 'pro');

  // Same stored file, but the clock has moved past expiry.
  const ctxLater = makeCtx({ home: home, now: FUTURE });
  assert.strictEqual(license.tier(ctxLater), 'free');
  const s = license.status(ctxLater);
  assert.strictEqual(s.valid, false);
  assert.strictEqual(s.reason, 'expired');
  assert.strictEqual(s.tier, 'pro'); // still shows what they had
});

test('no license, corrupt file, and deactivate all resolve to free', function () {
  const ctx = makeCtx({ now: NOW });
  assert.strictEqual(license.tier(ctx), 'free');
  assert.strictEqual(license.status(ctx).reason, 'no-license');

  fs.writeFileSync(license.licensePath(ctx), '{ this is not json');
  assert.strictEqual(license.tier(ctx), 'free'); // corrupt -> free, no throw

  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const token = license.makeLicense(k.privateKey, { tier: 'pro', email: 'a@b.co', expiry: null }, { now: NOW });
  license.activate(ctx, { token: token });
  assert.strictEqual(license.tier(ctx), 'pro');
  assert.strictEqual(license.deactivate(ctx), true);
  assert.strictEqual(license.tier(ctx), 'free');
  assert.strictEqual(license.deactivate(ctx), false); // nothing left
});

// ---- gating ------------------------------------------------------------------

test('gate/requireTier enforce the tier ladder', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  // requireTier ENFORCES only when the paywall is on; enable it for this ladder test (gate() is env-independent).
  const prevEnv = process.env.KEYFLIP_LICENSING;
  process.env.KEYFLIP_LICENSING = '1';
  try {
    // free: no license
    const free = makeCtx({ now: NOW });
    assert.strictEqual(license.gate(free, 'fleet'), false);
    assert.strictEqual(license.gate(free, 'nonexistent-free-feature'), true); // unlisted = free
    assert.throws(
      function () {
        license.requireTier(free, 'fleet');
      },
      function (e) {
        return e.code === 'LICENSE_REQUIRED' && /pro plan/.test(e.message) && e.requiredTier === 'pro';
      },
    );

    // pro: unlocks pro features, not team
    const pro = makeCtx({ now: NOW });
    license.activate(pro, {
      token: license.makeLicense(k.privateKey, { tier: 'pro', email: 'a@b.co', expiry: null }, { now: NOW }),
    });
    ['fleet', 'cost', 'budget', 'notify', 'autoswitch', 'router', 'cache', 'jobs', 'orchestrator'].forEach(
      function (f) {
        assert.strictEqual(license.gate(pro, f), true, 'pro should unlock ' + f);
      },
    );
    ['teampool', 'policy', 'vault', 'swarm'].forEach(function (f) {
      assert.strictEqual(license.gate(pro, f), false, 'pro must NOT unlock ' + f);
    });
    assert.doesNotThrow(function () {
      license.requireTier(pro, 'fleet');
    });
    assert.throws(
      function () {
        license.requireTier(pro, 'vault');
      },
      function (e) {
        return e.code === 'LICENSE_REQUIRED' && /team plan/.test(e.message);
      },
    );

    // enterprise: unlocks everything (above team)
    const ent = makeCtx({ now: NOW });
    license.activate(ent, {
      token: license.makeLicense(k.privateKey, { tier: 'enterprise', email: 'a@b.co', expiry: null }, { now: NOW }),
    });
    ['fleet', 'vault', 'policy', 'teampool', 'swarm'].forEach(function (f) {
      assert.strictEqual(license.gate(ent, f), true, 'enterprise should unlock ' + f);
    });
  } finally {
    if (prevEnv === undefined) delete process.env.KEYFLIP_LICENSING;
    else process.env.KEYFLIP_LICENSING = prevEnv;
  }
});

test('unlockedFeatures reflects the effective tier', function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const team = makeCtx({ now: NOW });
  license.activate(team, {
    token: license.makeLicense(k.privateKey, { tier: 'team', email: 'a@b.co', expiry: null }, { now: NOW }),
  });
  const feats = license.unlockedFeatures(team);
  assert.ok(feats.indexOf('vault') !== -1 && feats.indexOf('fleet') !== -1);
  assert.strictEqual(license.unlockedFeatures(makeCtx({ now: NOW })).length, 0); // free unlocks nothing
});

// ---- MCP tools ---------------------------------------------------------------

function toolNamed(n) {
  return license.mcpTools.filter(function (t) {
    return t.name === n;
  })[0];
}

test('MCP license_status is read-only and reports the plan', async function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const ctx = makeCtx({ now: NOW });
  license.activate(ctx, {
    token: license.makeLicense(k.privateKey, { tier: 'pro', email: 'a@b.co', expiry: null }, { now: NOW }),
  });
  const tool = toolNamed('keyflip_license_status');
  assert.strictEqual(tool.annotations.readOnlyHint, true);
  const out = await tool.run(ctx, {});
  assert.strictEqual(out.plan, 'pro');
  assert.strictEqual(out.valid, true);
  assert.ok(out.features.indexOf('fleet') !== -1);
  // The status must say whether the paywall is actually gating anything — a
  // valid license with enforcement off means "nothing is locked yet".
  assert.strictEqual(typeof out.enforcement, 'boolean');
});

test('MCP license_status reports enforcement on/off from the environment', async function () {
  const ctx = makeCtx({ now: NOW });
  const tool = toolNamed('keyflip_license_status');
  const prev = process.env.KEYFLIP_LICENSING;
  try {
    delete process.env.KEYFLIP_LICENSING;
    assert.strictEqual((await tool.run(ctx, {})).enforcement, false);
    process.env.KEYFLIP_LICENSING = '1';
    assert.strictEqual((await tool.run(ctx, {})).enforcement, true);
  } finally {
    if (prev === undefined) delete process.env.KEYFLIP_LICENSING;
    else process.env.KEYFLIP_LICENSING = prev;
  }
});

test('MCP license_activate requires confirm and then activates from a file', async function () {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const ctx = makeCtx({ now: NOW });
  const token = license.makeLicense(k.privateKey, { tier: 'team', email: 'a@b.co', expiry: null }, { now: NOW });
  const file = tmpFile(token);
  const tool = toolNamed('keyflip_license_activate');
  assert.strictEqual(tool.annotations.readOnlyHint, false);
  assert.ok(tool.inputSchema.required.indexOf('confirm') !== -1);

  await assert.rejects(function () {
    return tool.run(ctx, { file: file, confirm: false });
  }, /confirmation required/);
  assert.strictEqual(license.tier(ctx), 'free'); // nothing happened without confirm

  const out = await tool.run(ctx, { file: file, confirm: true });
  assert.strictEqual(out.activated, true);
  assert.strictEqual(out.tier, 'team');
  assert.strictEqual(license.tier(ctx), 'team');
});

// Paywall enforcement is OFF unless KEYFLIP_LICENSING is enabled — shipping the machinery without
// gating anyone until launch. requireTier must be a pure no-op by default.
test('paywall is env-gated: requireTier is a no-op unless KEYFLIP_LICENSING is set', function () {
  const ctx = makeCtx();
  const prev = process.env.KEYFLIP_LICENSING;
  try {
    delete process.env.KEYFLIP_LICENSING;
    assert.strictEqual(license.enforcementEnabled(), false);
    assert.strictEqual(license.requireTier(ctx, 'fleet'), true, 'no-op when disabled (free tier, paid feature)');
    assert.strictEqual(license.requireForName(ctx, 'keyflip_fleet_status'), true);
    process.env.KEYFLIP_LICENSING = '1';
    assert.strictEqual(license.enforcementEnabled(), true);
    assert.throws(
      function () {
        license.requireTier(ctx, 'fleet');
      },
      function (e) {
        return e.code === 'LICENSE_REQUIRED' && e.requiredTier === 'pro';
      },
      'blocks a paid feature on the free tier when enabled',
    );
    assert.strictEqual(license.requireForName(ctx, 'list'), true, 'a free/core command is never gated');
  } finally {
    if (prev === undefined) delete process.env.KEYFLIP_LICENSING;
    else process.env.KEYFLIP_LICENSING = prev;
  }
  assert.strictEqual(license.featureFor('cost'), 'cost');
  assert.strictEqual(license.featureFor('list'), null);
});

// ---- MCP failover gating & CLI<->MCP parity (K1-K4) --------------------------

test('K1: featureFor maps keyflip_failover and keyflip_failover_verify to autoswitch', function () {
  assert.strictEqual(license.featureFor('failover'), 'autoswitch');
  assert.strictEqual(license.featureFor('keyflip_failover'), 'autoswitch');
  assert.strictEqual(license.featureFor('keyflip_failover_verify'), 'autoswitch');
});

test('K2: MCP keyflip_failover is rejected with LICENSE_REQUIRED when unlicensed and allowed on pro', async function (t) {
  const k = freshKeys();
  license.setPublicKey(k.pubB64);
  const prev = process.env.KEYFLIP_LICENSING;
  process.env.KEYFLIP_LICENSING = '1';
  const offlineFetch = async function () {
    throw new Error('offline');
  };
  const freeCtx = makeCtx({ now: NOW, fetch: offlineFetch });
  const proCtx = makeCtx({ now: NOW, fetch: offlineFetch });
  t.after(function () {
    fs.rmSync(freeCtx.home, { recursive: true, force: true });
    fs.rmSync(proCtx.home, { recursive: true, force: true });
  });
  try {
    assert.throws(
      function () {
        license.requireForName(freeCtx, 'keyflip_failover');
      },
      function (e) {
        return e.code === 'LICENSE_REQUIRED' && e.feature === 'autoswitch' && e.requiredTier === 'pro';
      },
    );
    assert.throws(
      function () {
        license.requireForName(freeCtx, 'keyflip_failover_verify');
      },
      function (e) {
        return e.code === 'LICENSE_REQUIRED' && e.feature === 'autoswitch' && e.requiredTier === 'pro';
      },
    );

    const freeFailoverRes = await mcp.handle(freeCtx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'keyflip_failover', arguments: { action: 'status' } },
    });
    assert.strictEqual(freeFailoverRes.result.isError, true);
    assert.strictEqual(freeFailoverRes.result.structuredContent, undefined);
    assert.match(freeFailoverRes.result.content[0].text, /pro plan/);

    const freeVerifyRes = await mcp.handle(freeCtx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'keyflip_failover_verify', arguments: { no_spend: true } },
    });
    assert.strictEqual(freeVerifyRes.result.isError, true);
    assert.strictEqual(freeVerifyRes.result.structuredContent, undefined);
    assert.match(freeVerifyRes.result.content[0].text, /pro plan/);

    license.activate(proCtx, {
      token: license.makeLicense(k.privateKey, { tier: 'pro', email: 'a@b.co', expiry: null }, { now: NOW }),
    });
    assert.strictEqual(license.requireForName(proCtx, 'keyflip_failover'), true);
    assert.strictEqual(license.requireForName(proCtx, 'keyflip_failover_verify'), true);

    const proFailoverRes = await mcp.handle(proCtx, {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'keyflip_failover', arguments: { action: 'status' } },
    });
    assert.strictEqual(proFailoverRes.result.isError, false);
    assert.strictEqual(typeof proFailoverRes.result.structuredContent.failover, 'object');
  } finally {
    if (prev === undefined) delete process.env.KEYFLIP_LICENSING;
    else process.env.KEYFLIP_LICENSING = prev;
    license.setPublicKey(license.PUBKEY_B64);
  }
});

test('K3: every command in CMD_FEATURE maps every matching keyflip_<area> MCP tool to the same feature', function () {
  const cmdNames = Object.keys(license.CMD_FEATURE);
  assert.ok(cmdNames.length > 0, 'CMD_FEATURE must not be empty');
  let matchedCount = 0;

  cmdNames.forEach(function (cmd) {
    const expected = license.CMD_FEATURE[cmd];
    assert.ok(license.FEATURES[expected], 'CMD_FEATURE[' + cmd + '] must map to a known feature: ' + expected);

    const seen = Object.create(null);
    const areas = [cmd, cmd.replace(/-/g, '_'), cmd.replace(/-/g, '')];
    if (cmd.indexOf('run-') === 0) areas.push(cmd.slice(4));

    areas.forEach(function (area) {
      if (seen[area]) return;
      seen[area] = true;
      const exact = 'keyflip_' + area;
      const prefix = exact + '_';

      mcp.TOOLS.forEach(function (tool) {
        if (tool.name === exact || tool.name.indexOf(prefix) === 0) {
          matchedCount++;
          assert.strictEqual(
            license.featureFor(tool.name),
            expected,
            'MCP tool ' +
              tool.name +
              ' (area ' +
              area +
              ', CLI command ' +
              cmd +
              ') must map to ' +
              expected +
              ' via AREA_FEATURE',
          );
        }
      });
    });
  });

  assert.ok(matchedCount > 0, 'expected at least one MCP tool matching CMD_FEATURE areas');
});

test('K4: free MCP tools (keyflip_list, keyflip_status) are not locked when KEYFLIP_LICENSING=1', async function (t) {
  const prev = process.env.KEYFLIP_LICENSING;
  process.env.KEYFLIP_LICENSING = '1';
  const offlineFetch = async function () {
    throw new Error('offline');
  };
  const freeCtx = makeCtx({ now: NOW, fetch: offlineFetch });
  t.after(function () {
    fs.rmSync(freeCtx.home, { recursive: true, force: true });
  });
  try {
    assert.strictEqual(license.tier(freeCtx), 'free');
    ['keyflip_list', 'keyflip_status'].forEach(function (name) {
      assert.strictEqual(license.featureFor(name), null);
      assert.strictEqual(license.requireForName(freeCtx, name), true);
    });

    const listRes = await mcp.handle(freeCtx, {
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'keyflip_list', arguments: {} },
    });
    assert.strictEqual(listRes.result.isError, false);
    assert.ok(Array.isArray(listRes.result.structuredContent.accounts));

    const statusRes = await mcp.handle(freeCtx, {
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'keyflip_status', arguments: {} },
    });
    assert.strictEqual(statusRes.result.isError, false);
    assert.ok('cli' in statusRes.result.structuredContent);
  } finally {
    if (prev === undefined) delete process.env.KEYFLIP_LICENSING;
    else process.env.KEYFLIP_LICENSING = prev;
  }
});
