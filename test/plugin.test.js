// The Claude Code plugin in plugin/: manifests parse and point at each other, the MCP server entry runs
// keyflip's own server, the skill is an exact copy of skills/keyflip (scripts/sync-plugin-skill.js), and
// no file carries an owner-specific path or an email address.
import './setup.js';
import { test } from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ROOT = path.join(ROOT, 'plugin');
const PLUGIN = path.join(PLUGIN_ROOT, 'keyflip');
const SYNC_HINT = ' (run: node scripts/sync-plugin-skill.js)';

function files(dir, base) {
  base = base || '';
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .flatMap(function (e) {
      const rel = path.join(base, e.name);
      return e.isDirectory() ? files(path.join(dir, e.name), rel) : [rel];
    })
    .sort();
}
function json(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}

test('plugin manifests: the marketplace lists the plugin, whose version follows package.json', function () {
  const market = json(path.join(PLUGIN_ROOT, '.claude-plugin', 'marketplace.json'));
  const entry = market.plugins.find((p) => p.name === 'keyflip');
  assert.ok(entry, 'the marketplace lists keyflip');
  assert.ok(
    fs.existsSync(path.join(PLUGIN_ROOT, entry.source, '.claude-plugin', 'plugin.json')),
    'the source is the plugin dir',
  );
  const manifest = json(path.join(PLUGIN, '.claude-plugin', 'plugin.json'));
  assert.strictEqual(manifest.name, 'keyflip');
  assert.strictEqual(manifest.version, json(path.join(ROOT, 'package.json')).version, 'version' + SYNC_HINT);
  const mcp = json(path.join(PLUGIN, '.mcp.json'));
  assert.deepStrictEqual(mcp.mcpServers.keyflip, { command: 'keyflip', args: ['mcp'] });
});

test('the plugin skill is an exact copy of skills/keyflip and names the runner, the ledger and keyflip state', function () {
  const src = path.join(ROOT, 'skills', 'keyflip');
  const dest = path.join(PLUGIN, 'skills', 'keyflip');
  assert.deepStrictEqual(files(dest), files(src), 'same files' + SYNC_HINT);
  files(src).forEach(function (rel) {
    assert.ok(
      fs.readFileSync(path.join(src, rel)).equals(fs.readFileSync(path.join(dest, rel))),
      rel + ' differs' + SYNC_HINT,
    );
  });
  const body = fs.readFileSync(path.join(dest, 'SKILL.md'), 'utf8');
  ['keyflip run --owner', 'keyflip state', 'keyflip ledger', 'dev.keyflip.runner'].forEach(function (s) {
    assert.ok(body.indexOf(s) !== -1, 'SKILL.md names ' + s);
  });
});

test('no plugin file carries an owner-specific path or an email address', function () {
  files(PLUGIN_ROOT).forEach(function (rel) {
    const text = fs.readFileSync(path.join(PLUGIN_ROOT, rel), 'utf8');
    assert.ok(
      !/\/Users\/[A-Za-z0-9._-]+|\/home\/[A-Za-z0-9._-]+|[A-Za-z]:\\Users\\/.test(text),
      rel + ' has a home path',
    );
    assert.ok(!/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/.test(text), rel + ' has an email address');
  });
});
