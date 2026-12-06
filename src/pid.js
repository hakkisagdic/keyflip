// One liveness probe for every pid in the code base.

/** True when `pid` (a number or a decimal-integer string) is a running process. Always a boolean. */
export function pidAlive(pid) {
  const n = typeof pid === 'string' && /^[0-9]+$/.test(pid) ? Number(pid) : pid;
  if (typeof n !== 'number' || !Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return !!(e && e.code === 'EPERM'); // EPERM = alive but not ours
  }
}
