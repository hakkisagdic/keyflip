// The MLX embedding worker must be usable on a machine without MLX: every check here runs
// against the Python script with no model and no GPU, and only the self-test starts servers.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const SERVER = path.resolve('scripts/mlx-embed/server.py');

function run(args, env) {
  return spawnSync('python3', [SERVER].concat(args), {
    encoding: 'utf8',
    timeout: 120000,
    env: Object.assign({}, process.env, env || {}),
  });
}

function python(code, env) {
  return spawnSync('python3', ['-c', code], {
    encoding: 'utf8',
    timeout: 120000,
    env: Object.assign({}, process.env, env || {}),
  });
}

test('self-test passes without MLX even when importing mlx is a hard failure', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-embed-poison-'));
  try {
    fs.mkdirSync(path.join(dir, 'mlx'));
    fs.writeFileSync(path.join(dir, 'mlx', '__init__.py'), 'raise RuntimeError("mlx must not be imported")\n');
    const out = run(['--self-test'], { PYTHONPATH: dir });
    assert.strictEqual(out.status, 0, out.stderr);
    assert.match(out.stdout, /self-test passed/);
    assert.doesNotMatch(out.stderr, /mlx must not be imported/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('importing the server module does not import MLX or the tokenizer', function () {
  const code = [
    'import importlib.util, sys',
    'spec = importlib.util.spec_from_file_location("mlxserver", ' + JSON.stringify(SERVER) + ')',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'assert "mlx" not in sys.modules, "mlx imported at module load"',
    'assert "tokenizers" not in sys.modules, "tokenizers imported at module load"',
    'print("clean")',
  ].join('\n');
  const out = python(code);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /clean/);
});

test('--help advertises the supported flags and no --host option', function () {
  const out = run(['--help']);
  assert.strictEqual(out.status, 0, out.stderr);
  for (const flag of [
    '--model',
    '--port',
    '--model-name',
    '--hold-file',
    '--batch-tokens',
    '--precision',
    '--double-check',
    '--idle-unload-s',
    '--verify-url',
    '--verify-texts',
    '--self-test',
  ]) {
    assert.ok(out.stdout.includes(flag), 'help must list ' + flag);
  }
  assert.ok(!out.stdout.includes('--host'), 'there must be no --host option');
});

test('--host is refused as an unknown argument', function () {
  const out = run(['--self-test', '--host', '0.0.0.0']);
  assert.notStrictEqual(out.status, 0);
  assert.match(out.stderr, /unrecognized|invalid/i);
});

test('--verify-url refuses a non-loopback address before loading MLX', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-embed-verify-'));
  try {
    for (const name of ['config.json', 'model.safetensors', 'tokenizer.json']) {
      fs.writeFileSync(path.join(dir, name), name === 'config.json' ? '{}\n' : '');
    }
    const out = run(['--model', dir, '--verify-url', 'http://192.0.2.1/api/embed']);
    assert.strictEqual(out.status, 1);
    assert.match(out.stderr, /loopback/);
    assert.doesNotMatch(out.stderr, /Traceback/);
    assert.doesNotMatch(out.stderr, /mlx must not be imported/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('a missing model folder is an error that names the path', function () {
  const missing = path.join(os.tmpdir(), 'mlx-embed-no-such-folder-' + process.pid);
  const out = run(['--model', missing]);
  assert.strictEqual(out.status, 1);
  assert.match(out.stderr, /model folder not found/);
  assert.ok(out.stderr.includes(missing), out.stderr);
});

test('a model folder missing config.json, model.safetensors or tokenizer.json names the file', function () {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mlx-embed-folder-'));
  try {
    let out = run(['--model', dir]);
    assert.strictEqual(out.status, 1);
    assert.match(out.stderr, /config\.json/);

    fs.writeFileSync(path.join(dir, 'config.json'), '{}\n');
    out = run(['--model', dir]);
    assert.strictEqual(out.status, 1);
    assert.match(out.stderr, /model\.safetensors/);

    fs.writeFileSync(path.join(dir, 'model.safetensors'), '');
    out = run(['--model', dir]);
    assert.strictEqual(out.status, 1);
    assert.match(out.stderr, /tokenizer\.json/);
    assert.doesNotMatch(out.stderr, /Traceback/, 'a missing file is an error, not a crash');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the built-in verify texts are 64 invented samples between 20 and 900 tokens', function () {
  const code = [
    'import importlib.util',
    'spec = importlib.util.spec_from_file_location("mlxserver", ' + JSON.stringify(SERVER) + ')',
    'module = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(module)',
    'texts = module.default_verify_texts()',
    'counts = [len(t.split()) + 2 for t in texts]',
    'assert len(texts) == 64, len(texts)',
    'assert min(counts) >= 20, min(counts)',
    'assert max(counts) <= 900, max(counts)',
    'print("ok", min(counts), max(counts))',
  ].join('\n');
  const out = python(code);
  assert.strictEqual(out.status, 0, out.stderr);
  assert.match(out.stdout, /^ok /);
});
