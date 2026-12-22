// Rival processes over one lock, many rounds: every process tries every round's lock at the same moment and
// never gives a lock back, so exactly one of them may hold it, however the machine schedules them.
import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { pathToFileURL } from 'url';

const SRC = path.resolve(import.meta.dirname, '..', 'src');

// A pid that surely belongs to no process: a child that has already exited.
function deadPid() {
  return spawnSync(process.execPath, ['-e', '']).pid;
}

/**
 * @param {string} dir a temp dir of its own
 * @param {{ module: string, take: string, rivals?: number, rounds?: number, plant?: (configDir: string) => void }} spec
 *   take: JS text of `async (m, ctx, rival) => what it holds, or a falsy value`, m being the module under src/
 * @returns {Promise<Array<Array<any>>>} per round, what each holder returned
 */
async function raceForLock(dir, spec) {
  const rivals = spec.rivals || 6;
  const rounds = spec.rounds || 40;
  for (let r = 0; r < rounds; r++) {
    const configDir = path.join(dir, 'r' + r);
    fs.mkdirSync(configDir, { recursive: true });
    if (spec.plant) spec.plant(configDir);
  }
  const script = path.join(dir, 'rival.mjs');
  fs.writeFileSync(
    script,
    [
      'import path from "path";',
      'const m = await import(' + JSON.stringify(pathToFileURL(path.join(SRC, spec.module)).href) + ');',
      'const take = ' + spec.take + ';',
      'const rival = Number(process.argv[2]);',
      'const held = [];',
      'process.stdout.write("ready\\n");',
      'const start = await new Promise((go) => process.stdin.once("data", (d) => go(Number(d))));',
      'for (let r = 0; r < ' + rounds + '; r++) {',
      '  while (Date.now() < start + r * 10) {}',
      '  const got = await take(m, { configDir: path.join(' + JSON.stringify(dir) + ', "r" + r) }, rival);',
      '  if (got) held.push([r, got]);',
      '}',
      'process.stdout.write(JSON.stringify(held) + "\\n");',
      'process.stdin.once("end", () => process.exit(0));', // alive, so its locks stay live, until all are done
    ].join('\n'),
  );
  const children = [];
  for (let i = 0; i < rivals; i++) {
    const child = spawn(process.execPath, [script, String(i)], { stdio: ['pipe', 'pipe', 'inherit'] });
    const lines = [];
    const waiting = [];
    let rest = '';
    child.stdout.on('data', function (d) {
      rest += d;
      const parts = rest.split('\n');
      rest = parts.pop();
      for (const line of parts) waiting.length ? waiting.shift().resolve(line) : lines.push(line);
    });
    child.on('exit', function (code) {
      while (waiting.length) waiting.shift().reject(new Error('a rival process ended early, exit ' + code));
    });
    children.push({
      child: child,
      line: () =>
        lines.length
          ? Promise.resolve(lines.shift())
          : new Promise((resolve, reject) => waiting.push({ resolve: resolve, reject: reject })),
    });
  }
  const byRound = Array.from({ length: rounds }, () => []);
  try {
    await Promise.all(children.map((c) => c.line()));
    const start = String(Date.now() + 30);
    children.forEach((c) => c.child.stdin.write(start));
    const all = await Promise.all(children.map((c) => c.line()));
    for (const text of all) for (const [r, got] of JSON.parse(text)) byRound[r].push(got);
  } finally {
    children.forEach((c) => c.child.stdin.end());
  }
  return byRound;
}

// The rounds that did not end with exactly one holder, as [round, holders].
function wrongRounds(byRound) {
  return byRound.map((h, r) => [r, h.length]).filter((x) => x[1] !== 1);
}

export { raceForLock, wrongRounds, deadPid };
