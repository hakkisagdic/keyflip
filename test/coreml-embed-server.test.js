// The Core ML embedding server without Core ML: its self-test, and the busy time it writes for keyflip (FAB-5082).
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import * as compute from '../src/compute.js';
import { makeCtx, assertPrivateMode } from './helpers.js';

const SERVER = path.resolve('scripts/coreml-embed/server.py');
const MIN = 60 * 1000;
const NOW = Date.parse('2026-12-12T10:00:30Z');

function python(args, env) {
  const opts = { encoding: 'utf8', timeout: 120000, env: Object.assign({}, process.env, env) };
  const out = spawnSync('python3', args, opts);
  assert.strictEqual(out.status, 0, out.stderr);
  return out;
}
/** Runs code with the server's module as `m`. */
function withModule(code, env) {
  const load = [
    'import importlib.util, sys, threading',
    'sys.dont_write_bytecode = True',
    'spec = importlib.util.spec_from_file_location("server", ' + JSON.stringify(SERVER) + ')',
    'm = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(m)',
  ];
  return python(['-c', load.concat(code).join('\n')], env);
}
const at = (iso) => Date.parse(iso) / 1000;

test('the server passes its self-test without Core ML', function () {
  assert.match(python([SERVER, '--self-test']).stdout, /self-test passed/);
});

test('keyflip reads the busy time the server writes, and sees the Neural Engine become idle', async function (t) {
  const ctx = makeCtx({ platform: 'darwin' });
  t.after(() => fs.rmSync(ctx.home, { recursive: true, force: true }));
  const env = { KEYFLIP_CONFIG_DIR: ctx.configDir };
  const file = path.join(ctx.configDir, 'compute', 'mac-ane.jsonl');
  withModule(
    [
      'now = [' + at('2026-12-12T09:30:50Z') + ']',
      'log = m.BusyLog(m.default_busy_file(), clock=lambda: now[0])',
      'log.add(' + at('2026-12-12T09:30:10Z') + ', ' + at('2026-12-12T09:30:40Z') + ')',
      'log.flush()', // the minute is not over
      'assert not m.os.path.exists(log.path)',
      'log.add(' + at('2026-12-12T09:30:45Z') + ', ' + at('2026-12-12T09:32:15Z') + ')', // over two full minutes
      'now[0] = ' + at('2026-12-12T09:32:20Z'),
      'log.flush()',
      'log.flush()', // nothing twice
      'log.flush(everything=True)', // the server stops
    ],
    env,
  );
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n').map(JSON.parse);
  assert.deepStrictEqual(lines, [
    { ts: '2026-12-12T09:30:00Z', source: 'coreml-embed', busySec: 45 },
    { ts: '2026-12-12T09:31:00Z', source: 'coreml-embed', busySec: 60 },
    { ts: '2026-12-12T09:32:00Z', source: 'coreml-embed', busySec: 15 },
  ]);
  assertPrivateMode(file);
  const [row] = compute.aneRows(ctx, NOW, {});
  assert.strictEqual(row.used, 3.3, '120 of the last 3600 seconds');

  // Awake for 15 minutes (the GPU sampler ran), the GPU busy, and no busy line in that time: idle.
  const stdout = '+-o AGXAccelerator\n  "PerformanceStatistics" = {"Device Utilization %"=99}\n';
  for (let i = 14; i >= 0; i--) {
    await compute.sample(ctx, { nowMs: NOW - i * MIN, run: () => ({ code: 0, stdout: stdout }) });
  }
  const ane = compute.idleNow(ctx, NOW, {}).find((v) => v.source === 'mac-ane');
  assert.match(compute.idleLine(ane, String), /^mac-ane is idle: 0% busy on average over the last 15 min/);
});

test('a busy file that cannot be written is said once and does not stop the server', function () {
  const out = withModule([
    'said = []',
    'log = m.BusyLog(m.os.path.join(' + JSON.stringify(SERVER) + ', "x", "f.jsonl"), log_fn=said.append)',
    'for i in range(2):',
    '    log.add(60 * i, 60 * i + 5)',
    '    log.flush()',
    'print(said)',
  ]);
  assert.strictEqual(out.stdout.trim(), "['[coreml-embed] busy time not written: Not a directory']");
});

test('the time inside the model is what counts, one request after the other', function () {
  withModule([
    'class Model:',
    '    def predict(self, x):',
    '        m.time.sleep(0.05)',
    '        return {"v": [[1.0]]}',
    'class Np:',
    '    int32 = 0',
    '    def full(self, shape, value, dtype): return {}',
    '    zeros = lambda self, shape, dtype: {}',
    'class Rows(dict):',
    '    def __setitem__(self, k, v): pass',
    'Np.full = lambda self, *a, **k: Rows()',
    'Np.zeros = lambda self, *a, **k: Rows()',
    'b = m.CoreMLBackend.__new__(m.CoreMLBackend)',
    'b._np, b.pad_token_id, b._lock, b.mlmodel = Np(), 0, threading.Lock(), Model()',
    'b.busy_log = m.BusyLog("/nowhere")',
    'ts = [threading.Thread(target=b.predict_batch, args=([[1]], 4, 1)) for _ in range(4)]',
    't0 = m.time.monotonic()',
    '[t.start() for t in ts]; [t.join() for t in ts]',
    'took = m.time.monotonic() - t0',
    'busy = sum(b.busy_log._minutes.values())',
    'assert 0.19 <= busy <= took + 0.01, (busy, took)', // the wait for the lock is not counted
  ]);
});
