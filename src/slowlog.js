// Command timing only: callers supply fixed command/subcommand and step names, never argv or job data.
// step(name) starts the next step; calling it again with the same name checkpoints synchronous work.
import fs from 'fs';
import path from 'path';
import { performance } from 'node:perf_hooks';
import * as config from './config.js';
import { atomicWrite } from './fsutil.js';

export function start(ctx, command, subcommand, deps = {}) {
  const limit = config.get(ctx, 'log.slowCommandMs');
  if (limit === 0) return { step() {}, finish() {} };
  const now = deps.nowMs || (() => performance.now());
  const began = now();
  let last = began;
  let current = null;
  let written = false;
  let finished = false;
  const steps = Object.create(null);

  function checkpoint() {
    const at = now();
    if (current) steps[current] = (steps[current] || 0) + Math.max(0, at - last);
    last = at;
    if (written || at - began < limit) return;
    written = true;
    clearTimeout(timer);
    try {
      const dir = path.join(ctx.configDir, 'logs');
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const file = path.join(dir, 'slow-commands.jsonl');
      const row = { time: new Date().toISOString(), command, subcommand, steps };
      fs.appendFileSync(file, JSON.stringify(row) + '\n', { mode: 0o600 });
      const lines = fs.readFileSync(file, 'utf8').trimEnd().split('\n');
      if (lines.length > 1000) atomicWrite(file, lines.slice(-1000).join('\n') + '\n', 0o600);
    } catch {
      // Diagnostics must not turn a successful command into a failure.
    }
  }
  function tick() {
    checkpoint();
    if (!written && !finished) {
      timer = setTimeout(tick, Math.max(1, limit - (now() - began)));
      timer.unref();
    }
  }
  let timer = setTimeout(tick, limit);
  timer.unref();
  return {
    step(name) {
      if (finished) return;
      checkpoint();
      current = name;
    },
    finish() {
      if (finished) return;
      checkpoint();
      finished = true;
      clearTimeout(timer);
    },
  };
}
