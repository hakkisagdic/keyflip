#!/usr/bin/env node
// Copy skills/keyflip (SKILL.md + references/) into the Claude Code plugin at plugin/keyflip/skills/keyflip
// and stamp the plugin version from package.json. A plugin is installed by copying its directory, so the
// skill travels as a copy, not a symlink; test/plugin.test.js fails when the two drift apart.
//   node scripts/sync-plugin-skill.js
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const src = path.join(root, 'skills', 'keyflip');
const dest = path.join(root, 'plugin', 'keyflip', 'skills', 'keyflip');

function files(dir, base) {
  base = base || '';
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(function (e) {
    const rel = path.join(base, e.name);
    return e.isDirectory() ? files(path.join(dir, e.name), rel) : [rel];
  });
}

fs.rmSync(dest, { recursive: true, force: true });
files(src).forEach(function (rel) {
  const to = path.join(dest, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(src, rel), to);
});
const manifest = path.join(root, 'plugin', 'keyflip', '.claude-plugin', 'plugin.json');
const m = JSON.parse(fs.readFileSync(manifest, 'utf8'));
m.version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
fs.writeFileSync(manifest, JSON.stringify(m, null, 2) + '\n');
process.stdout.write('synced ' + files(src).length + ' skill files into ' + path.relative(root, dest) + '\n');
