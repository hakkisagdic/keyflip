// Is an automatic switch of the desktop app still wanted? It can wait for hours until no session works, and the quota that
// it was asked for is another one by then. So an old request is measured again right before Claude is closed (FAB-4800).
// A switch that a person asked for is never measured.
import * as _config from './config.js';
import * as _usage from './usage.js';

// Younger than this, a request is as good as the reading that made it.
const FRESH_MS = 5 * 60000;

/**
 * o: target, current (the app's account, or null: cannot tell), since (when it was asked for, epoch ms), nowMs,
 *    trigger ('app quota' | 'autoswitch' | 'soonest reset': desktoprestart.triggerOf), blind (it was made on purpose for an
 *    account whose quota cannot be read), live (the account the CLI is on), usageFor (test seam), readOpts.
 * -> null (go on) | { wait: why } (the quota cannot be read now) | { stop: why } (not wanted any more)
 */
async function askAgain(ctx, o) {
  const waited = o.nowMs - o.since;
  // A negative time: the clock was set back since, so it is not known how long it waited.
  if ((waited >= 0 && waited < FRESH_MS) || !o.target || o.target === o.current) return null;
  const names = [o.target].concat(o.current || []);
  let infos = null;
  try {
    const live = names.includes(o.live) ? { liveFor: o.live } : null;
    infos = await (o.usageFor || _usage.usageForProfiles)(ctx, names, Object.assign({}, o.readOpts, live));
  } catch {
    infos = null;
  }
  const staleMs = _config.get(ctx, 'autoswitch.maxStaleSeconds') * 1000;
  const used = function (name) {
    const h = _usage.effectiveHeadroom(infos && infos[name], o.nowMs, staleMs).headroom;
    return typeof h === 'number' ? 100 - h : null;
  };
  const say = (name, pct) => name + ' ' + pct + ' (' + Math.round(used(name)) + '% used)';
  const limit = _config.get(ctx, 'autoswitch.appThreshold');
  const to = used(o.target);
  const from = o.current ? used(o.current) : null;
  if (to !== null && to >= limit) return { stop: o.target + ' is ' + Math.round(to) + '% used now' };
  // That one goes to the account that resets first, fuller or not (desktophold.refuseAuto).
  const early = o.trigger === 'soonest reset';
  if (from !== null && !early) {
    if (o.trigger === 'app quota' && from < limit) return { stop: say(o.current, 'has room again') };
    if (to !== null && to > from) return { stop: say(o.target, 'is fuller now') + ' than ' + o.current };
  }
  if ((to === null && !o.blind) || (from === null && o.current && !early))
    return { wait: 'waiting until the quota can be read again, because this switch was asked for a while ago' };
  return null;
}

export { askAgain, FRESH_MS };
