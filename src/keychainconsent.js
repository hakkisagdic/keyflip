// One answer to "may this call open a macOS Keychain permission window?" (FAB-3890). A background pass (the
// daemon, autoswitch, a runner job) has no person to answer the window, and unanswered ones fill the system's
// Keychain service until no program can read a login. Consent is explicit: allowKeychainPrompt on the context or
// the call, or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1. A config setting that names a tool is not consent.
function platformOf(ctx, opts) {
  return (opts && opts.platform) || (ctx && ctx.platform) || process.platform;
}

function hasKeychainConsent(ctx, opts) {
  if (platformOf(ctx, opts) !== 'darwin') return true;
  const env = (opts && opts.env) || (ctx && ctx.env) || process.env;
  return (
    !!(ctx && ctx.allowKeychainPrompt === true) ||
    !!(opts && opts.allowKeychainPrompt === true) ||
    !!(env && env.KEYFLIP_ALLOW_KEYCHAIN_PROMPT === '1')
  );
}

export { hasKeychainConsent };
