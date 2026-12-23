// Names and removal of the test runs' own temp folders. A folder carries the pid of the process that made it, so what a
// killed run left behind can be told from the folder of a run that is still going.
import fs from 'fs';
import path from 'path';

const OWNED = /^keyflip-(?:testrun|spawnguard)-p(\d+)-/;

export function ownedPrefix(name) {
  return name + 'p' + process.pid + '-';
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code !== 'ESRCH'; // EPERM: it runs, but is not ours to signal
  }
}

// Removes the folders in dir whose process is gone; returns how many. Anything else is left alone.
export function sweepDeadRuns(dir) {
  let removed = 0;
  for (const name of fs.readdirSync(dir)) {
    const m = OWNED.exec(name);
    if (!m || alive(Number(m[1]))) continue;
    try {
      fs.rmSync(path.join(dir, name), { recursive: true, force: true });
      removed++;
    } catch {
      /* best effort */
    }
  }
  return removed;
}
