import test from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { makeCtx } from './helpers.js';
import * as _mcp from '../src/mcp.js';

function toolByName(name) {
  return _mcp.TOOLS.find((t) => t.name === name);
}

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withEnv(overrides, fn) {
  const prev = {};
  const keys = Object.keys(overrides);
  for (const k of keys) {
    prev[k] = process.env[k];
    process.env[k] = overrides[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  }
}

function listTree(root) {
  const out = [];
  function walk(dir, rel) {
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const nextRel = rel ? path.join(rel, entry.name) : entry.name;
      out.push(nextRel);
      if (entry.isDirectory()) walk(path.join(dir, entry.name), nextRel);
    }
  }
  walk(root, '');
  return out;
}

test('MCP read-only: keyflip_config_get returns default for known key and rejects unknown key', async function () {
  const root = mkTempDir('keyflip-mcp-ro-config-');
  try {
    await withEnv(
      {
        HOME: root,
        USERPROFILE: root,
        XDG_CONFIG_HOME: path.join(root, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(root, '.config', 'keyflip'),
      },
      async function () {
        const ctx = makeCtx({ home: root });
        const tool = toolByName('keyflip_config_get');
        assert.ok(tool, 'keyflip_config_get must be registered');
        assert.strictEqual(tool.annotations.readOnlyHint, true);

        const res = await tool.run(ctx, { key: 'autoswitch.threshold' });
        assert.deepStrictEqual(res, { key: 'autoswitch.threshold', value: 95 });

        await assert.rejects(() => tool.run(ctx, { key: 'nonexistent.setting.key' }), /unknown config key/i);
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP read-only: keyflip_skill_agents returns targets with dir and boolean detected', async function () {
  const root = mkTempDir('keyflip-mcp-ro-skills-');
  const emptyHome = path.join(root, 'home');
  const configDir = path.join(root, 'config');
  fs.mkdirSync(emptyHome, { recursive: true });
  try {
    await withEnv(
      {
        HOME: emptyHome,
        USERPROFILE: emptyHome,
        XDG_CONFIG_HOME: path.join(root, 'xdg'),
        KEYFLIP_CONFIG_DIR: configDir,
      },
      async function () {
        const ctx = makeCtx({ home: emptyHome, configDir });
        const tool = toolByName('keyflip_skill_agents');
        assert.ok(tool, 'keyflip_skill_agents must be registered');
        assert.strictEqual(tool.annotations.readOnlyHint, true);

        const res = await tool.run(ctx, {});
        assert.ok(Array.isArray(res.targets) && res.targets.length > 0, 'targets must be a non-empty array');
        for (const t of res.targets) {
          assert.strictEqual(typeof t.dir, 'string');
          assert.ok(t.dir.length > 0, 'target dir must be non-empty');
          assert.strictEqual(typeof t.detected, 'boolean');
          assert.strictEqual(t.detected, false, 'empty temp HOME must detect no targets: ' + t.dir);
        }
        assert.deepStrictEqual(fs.readdirSync(emptyHome), []);

        fs.mkdirSync(path.join(emptyHome, '.claude'), { recursive: true });
        const resAfter = await tool.run(ctx, {});
        const claudeTarget = resAfter.targets.find((t) => t.dir === '.claude/skills');
        assert.ok(claudeTarget, '.claude/skills target must exist');
        assert.strictEqual(claudeTarget.detected, true);
        for (const t of resAfter.targets) {
          if (t.dir !== '.claude/skills') {
            assert.strictEqual(t.detected, false, 'unexpected detected target: ' + t.dir);
          }
        }
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('MCP read-only: keyflip_ctxsync_status returns privacy mode string without creating files', async function () {
  const root = mkTempDir('keyflip-mcp-ro-ctxsync-');
  const homeDir = path.join(root, 'home');
  const projectDir = path.join(root, 'project');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(projectDir, { recursive: true });
  try {
    await withEnv(
      {
        HOME: homeDir,
        USERPROFILE: homeDir,
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        KEYFLIP_CONFIG_DIR: path.join(homeDir, '.config', 'keyflip'),
      },
      async function () {
        const ctx = makeCtx({ home: homeDir });
        const tool = toolByName('keyflip_ctxsync_status');
        assert.ok(tool, 'keyflip_ctxsync_status must be registered');
        assert.strictEqual(tool.annotations.readOnlyHint, true);

        const beforeTree = listTree(root);
        const res = await tool.run(ctx, { projectPath: projectDir });

        assert.ok(res && typeof res === 'object');
        assert.strictEqual(typeof res.mode, 'string');
        assert.ok(['local', 'git', 'encrypted', 'company'].includes(res.mode));
        assert.strictEqual(res.mode, 'local');
        assert.strictEqual(res.wouldSync, false);
        assert.ok(res.policy && typeof res.policy === 'object');
        assert.deepStrictEqual(listTree(root), beforeTree);
      },
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
