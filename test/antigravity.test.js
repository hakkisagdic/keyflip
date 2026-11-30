import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import * as antigravity from '../src/antigravity.js';
import { makeCtx } from './helpers.js';

function fakeKeychain(initialToken) {
  const state = { current: initialToken || null, writes: [], removes: 0 };
  return {
    state: state,
    adapter: {
      read: async function () {
        if (!state.current) return { found: false };
        return { found: true, token: state.current };
      },
      write: async function (tok) {
        state.writes.push(tok);
        state.current = tok;
        return true;
      },
      remove: async function () {
        state.removes += 1;
        state.current = null;
        return true;
      },
    },
  };
}

test('K6: capture and switchTo update active.json with slug and no secrets', async function () {
  const ctx = makeCtx();
  const tokA = JSON.stringify({ email: 'alpha@example.com', access_token: 'tok-' + 'alpha-secret' });
  const tokB = JSON.stringify({ email: 'beta@example.com', access_token: 'tok-' + 'beta-secret' });
  const kc = fakeKeychain(tokA);

  assert.strictEqual(antigravity.activeSlug(ctx), null);

  const capA = await antigravity.capture(ctx, 'alpha', { keychain: kc.adapter });
  assert.strictEqual(capA.slug, 'alpha');
  assert.strictEqual(antigravity.activeSlug(ctx), 'alpha');

  kc.state.current = tokB;
  const capB = await antigravity.capture(ctx, 'beta', { keychain: kc.adapter });
  assert.strictEqual(capB.slug, 'beta');
  assert.strictEqual(antigravity.activeSlug(ctx), 'beta');

  // Switch back to alpha via fake keychain
  const sw = await antigravity.switchTo(ctx, 'alpha', { keychain: kc.adapter });
  assert.strictEqual(sw.slug, 'alpha');
  assert.strictEqual(antigravity.activeSlug(ctx), 'alpha');
  assert.strictEqual(kc.state.current, tokA);

  const activeFile = path.join(ctx.configDir, 'surfaces', 'antigravity', 'active.json');
  const activeRaw = fs.readFileSync(activeFile, 'utf8');
  const activeObj = JSON.parse(activeRaw);
  assert.strictEqual(activeObj.activeSlug, 'alpha');
  assert.strictEqual(typeof activeObj.activeAt, 'string');
  assert.doesNotMatch(activeRaw, /alpha-secret|beta-secret/);
});

test('listCaptures ignores active.json/pending.json and returns lastUsage', async function () {
  const ctx = makeCtx();
  const tokA = JSON.stringify({ email: 'alpha@example.com', access_token: 'tok-' + 'a' });
  const kc = fakeKeychain(tokA);
  await antigravity.capture(ctx, 'alpha', { keychain: kc.adapter });

  // Write sibling files in surfaces/antigravity that are NOT capture directories
  fs.writeFileSync(path.join(ctx.configDir, 'surfaces', 'antigravity', 'pending.json'), '{"to":"beta"}');

  const usageSample = {
    readAt: '2026-01-01T00:00:00.000Z',
    credits: 42,
    groups: {
      gemini: { windows: { '5h': { used: 15, left: 85, resetsAt: '2026-01-01T05:00:00.000Z', disabled: false } } },
    },
  };
  assert.strictEqual(antigravity.writeLastUsage(ctx, 'alpha', usageSample), true);
  assert.strictEqual(antigravity.writeLastUsage(ctx, 'missing-slug', usageSample), false);

  const list = antigravity.listCaptures(ctx);
  assert.strictEqual(list.length, 1);
  assert.strictEqual(list[0].slug, 'alpha');
  assert.deepStrictEqual(list[0].lastUsage, usageSample);

  const st = await antigravity.status(ctx, { keychain: kc.adapter });
  assert.strictEqual(st.signedIn, true);
});
