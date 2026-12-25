// Static audit of src/ for prompt-capable macOS Keychain calls AND wrapper call sites (FAB-3890).
// Every low-level Keychain read (`find-generic-password` with -w/-g, kfkc stat/cmp/get,
// or SecItemCopyMatching with kSecReturnData) AND every caller of a wrapper function that can
// reach a Keychain read must be explicitly allowlisted here with its reason, verified against its
// darwin/opt-in guard when gated, and documented in docs/KEYCHAIN.md.
import './setup.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC_DIR = path.join(ROOT, 'src');
const DOC_PATH = path.join(ROOT, 'docs', 'KEYCHAIN.md');

const PRIMITIVE_ALLOWLIST = [
  {
    file: 'src/accountdir.js',
    fn: 'dirCopies',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    guardPattern: /kcAllowed/,
    reason:
      'Isolated account directory copy; on darwin gated behind allowKeychainPrompt / KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/antigravity.js',
    fn: 'readKeychainToken',
    kind: 'security-w',
    anchor: 'KEYCHAIN_SERVICE',
    count: 1,
    reason: 'Explicit capture/switch/opt-in status; default status and liveIdentity skip on darwin.',
  },
  {
    file: 'src/appauth.js',
    fn: 'getSafeStoragePassword',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    guardPattern: /KEYFLIP_ALLOW_KEYCHAIN_PROMPT/,
    reason: 'Desktop Safe Storage key; gated on ctx.allowKeychainPrompt or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/browser.js',
    fn: 'safeKey',
    kind: 'security-w',
    anchor: 'b.service',
    count: 1,
    reason: 'Explicit browser capture/sync/status; callers on default paths are gated on darwin.',
  },
  {
    file: 'src/chat.js',
    fn: 'safeStoragePassword',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    reason: 'Explicit `keyflip chat` command; background resetread.webUsage skips on darwin.',
  },
  {
    file: 'src/claudesources.js',
    fn: 'resolveDesktopPassword',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    guardPattern: /if\s*\(\s*!allowPrompt\s*\)/,
    reason: 'Desktop Safe Storage fallback; gated on allowKeychainPrompt or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/kiro.js',
    fn: 'keychainRead',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason:
      'Explicit `kiro capture`/`switch`/`import` and opt-in `status --read-keychain`; default `kiro status` uses attribute-only check.',
  },
  {
    file: 'src/kiro.js',
    fn: '<module>',
    kind: 'secitem-data',
    anchor: 'kSecReturnData',
    count: 2,
    guardPattern: /check_owned\s*\(/,
    reason: 'kfkc C helper get/stat/cmp; preceded by attribute-only check_owned() refusing non-owned items (exit 6).',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'readValue',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Explicit `keyflip kiro apikey test` fallback for foreign Keychain service references.',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'itemLength',
    kind: 'kfkc-read',
    anchor: "'stat'",
    count: 1,
    reason: 'Opt-in (`--length` / `length: true`) byte length via kfkc stat; skipped by default.',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'readValue',
    kind: 'kfkc-read',
    anchor: "'get'",
    count: 1,
    reason: 'Explicit `keyflip kiro apikey test` for keyflip-owned items via kfkc get.',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'readOwnedKey',
    kind: 'kfkc-read',
    anchor: "'get'",
    count: 1,
    guardPattern: /KIRO_APIKEY_HELD/,
    reason: '`keyflip kiro apikey exec`: a keyflip-owned item only, through kfkc get, one timed read at a time.',
  },
  {
    file: 'src/login.js',
    fn: 'readIsolatedCredential',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Explicit `keyflip login` command reading the isolated temp-dir Keychain item it just created.',
  },
  {
    file: 'src/loginhealth.js',
    fn: 'recaptureApp',
    kind: 'security-w',
    anchor: 'Claude Safe Storage',
    count: 1,
    guardPattern: /if\s*\(\s*!canReadKeychain\s*\)/,
    reason: 'Daemon recaptureApp; skipped on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1 or test seam.',
  },
  {
    file: 'src/refresh.js',
    fn: 'checkKiroHash',
    kind: 'security-w',
    anchor: 'cred.keychainService',
    count: 1,
    guardPattern: /KEYFLIP_ALLOW_KEYCHAIN_PROMPT/,
    reason: 'Daemon checkKiroHash; skipped on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/refresh.js',
    fn: 'extractClaudeSession',
    kind: 'security-w',
    anchor: 'CLAUDE_KEYCHAIN_SERVICE',
    count: 1,
    guardPattern: /KEYFLIP_ALLOW_KEYCHAIN_PROMPT/,
    reason: 'Daemon extractClaudeSession; skipped on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/stores/keychain.js',
    fn: '_read',
    kind: 'security-w',
    anchor: 'find-generic-password',
    count: 1,
    reason: 'Core Claude CLI credential store (`Claude Code-credentials` and `keyflip:*` profile entries).',
  },
  {
    file: 'src/toolusage.js',
    fn: 'copilotKeychainToken',
    kind: 'security-w',
    anchor: 'COPILOT_SERVICE',
    count: 1,
    reason: 'Copilot CLI token read; gated behind KEYFLIP_COPILOT_KEYCHAIN=1 after attribute-only probe.',
  },
];

// Every call site in src/ to a wrapper function capable of reaching Keychain data.
// `disposition`:
//   - 'gated': default/background path; `guardPattern` MUST match the local window around the call.
//   - 'explicit': user-initiated command or internal sub-step of an already-explicit action.
//   - 'write-only': constructs KeychainStore solely for setProfile/delProfile/delLive (no data read).
//   - 'core-store': core Claude CLI store (`Claude Code-credentials` / `keyflip:*`).
const WRAPPER_ALLOWLIST = [
  // src/accountdir.js
  {
    file: 'src/accountdir.js',
    fn: 'dirCredential',
    callee: 'dirCopies',
    count: 1,
    disposition: 'gated',
    guardPattern: /dirCopies\(ctx,\s*dir,\s*opts\)/,
    reason: 'dirCopies skips macOS Keychain -w read unless allowKeychainPrompt / KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/accountdir.js',
    fn: 'keepReplaced',
    callee: 'dirCopies',
    count: 1,
    disposition: 'gated',
    guardPattern: /dirCopies\(ctx,\s*dir,\s*opts\)/,
    reason: 'dirCopies skips macOS Keychain -w read unless allowKeychainPrompt / KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/accountdir.js',
    fn: 'prepare',
    callee: 'dirCopies',
    count: 1,
    disposition: 'gated',
    guardPattern: /dirCopies\(ctx,\s*dir,\s*opts\)/,
    reason: 'Same gate; keychainKnown says whether the copy was really read, and only then may it be deleted.',
  },
  // src/agyusage.js
  {
    file: 'src/agyusage.js',
    fn: 'readOnce',
    callee: 'liveAccount',
    count: 1,
    disposition: 'gated',
    guardPattern: /liveAccount\(ctx,\s*opts\)/,
    reason: 'Delegates to antigravity.liveAccount -> liveIdentity, which skips Keychain on darwin unless opted in.',
  },
  // src/antigravity.js
  {
    file: 'src/antigravity.js',
    fn: 'keychainOf',
    callee: 'readKeychainToken',
    count: 1,
    disposition: 'gated',
    guardPattern: /readKeychainToken/,
    reason: 'Adapter factory invoked only after liveIdentity opt-in check or inside explicit capture/switchTo.',
  },
  {
    file: 'src/antigravity.js',
    fn: 'liveSlug',
    callee: 'liveAccount',
    count: 1,
    disposition: 'gated',
    guardPattern: /liveAccount\(ctx,\s*opts\)/,
    reason: 'Delegates to liveAccount -> liveIdentity, which skips on darwin without explicit opt-in.',
  },
  {
    file: 'src/antigravity.js',
    fn: 'liveAccount',
    callee: 'liveIdentity',
    count: 1,
    disposition: 'gated',
    guardPattern: /liveIdentity\(opts\)/,
    reason: 'Delegates to liveIdentity, which skips on darwin without explicit opt-in.',
  },
  {
    file: 'src/antigravity.js',
    fn: 'status',
    callee: 'liveIdentity',
    count: 1,
    disposition: 'gated',
    guardPattern: /id\.skipped/,
    reason: 'Uses liveIdentity(effOpts) and falls back to attribute-only hasKeychainItem(effOpts) when skipped.',
  },
  // src/apicredits.js
  {
    file: 'src/apicredits.js',
    fn: 'defaultStore',
    callee: 'KeychainStore',
    count: 1,
    disposition: 'core-store',
    reason: 'Stores/reads keyflip-owned `keyflip:admin-key` (`api:<id>`) item.',
  },
  // src/appauth.js
  {
    file: 'src/appauth.js',
    fn: 'detectAppAccount',
    callee: 'getSafeStoragePassword',
    count: 1,
    disposition: 'gated',
    guardPattern: /getSafeStoragePassword\(ctx\)/,
    reason:
      'getSafeStoragePassword returns null on darwin unless ctx.allowKeychainPrompt or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/appauth.js',
    fn: 'readLiveTokenCache',
    callee: 'getSafeStoragePassword',
    count: 1,
    disposition: 'gated',
    guardPattern: /getSafeStoragePassword\(ctx\)/,
    reason:
      'getSafeStoragePassword returns null on darwin unless ctx.allowKeychainPrompt or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  // src/browser.js
  {
    file: 'src/browser.js',
    fn: 'readClaudeCookies',
    callee: 'safeKey',
    count: 1,
    disposition: 'explicit',
    reason: 'Core cookie-decryption primitive; callers on default paths must gate before calling readClaudeCookies.',
  },
  // src/browserplan.js
  {
    file: 'src/browserplan.js',
    fn: 'execute',
    callee: 'readClaudeCookies',
    count: 2,
    disposition: 'explicit',
    reason:
      'Explicit `keyflip browser sync` verification after restoring cookies, and before it the account whose login is kept.',
  },
  // src/browserswitch.js
  {
    file: 'src/browserswitch.js',
    fn: 'inspect',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'gated',
    guardPattern: /if \(mayReadCookies\(ctx, opts\)\)/,
    reason: 'Skips readClaudeCookies when noKeychainPrompt:true and no explicit consent (preview/default paths).',
  },
  {
    file: 'src/browserswitch.js',
    fn: 'align',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'gated',
    guardPattern: /if \(mayReadCookies\(ctx, opts\)\)/,
    reason:
      'Verification after an explicit switch / `--only browser`; a caller with noKeychainPrompt:true reads nothing without consent.',
  },
  {
    file: 'src/browserswitch.js',
    fn: 'status',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'gated',
    guardPattern: /canReadBrowserKeychain\(ctx,\s*opts\)/,
    reason: 'Default status skips on darwin unless readKeychain/allowKeychainPrompt/env opt-in is set.',
  },
  // src/chat.js
  {
    file: 'src/chat.js',
    fn: 'desktopCookieKey',
    callee: 'safeStoragePassword',
    count: 1,
    disposition: 'explicit',
    reason:
      'Wrapper called by cookieHeader for explicit `keyflip chat` (or darwin-gated MCP `keyflip_chat` / `resetread.webUsage`).',
  },
  {
    file: 'src/chat.js',
    fn: 'cookieHeader',
    callee: 'desktopCookieKey',
    count: 1,
    disposition: 'explicit',
    reason:
      'Resolves desktop-app Safe Storage / DPAPI key for explicit `keyflip chat` (or darwin-gated MCP `keyflip_chat` / `resetread.webUsage`).',
  },
  {
    file: 'src/chat.js',
    fn: 'list',
    callee: 'cookieHeader',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip chat` listing after session resolution.',
  },
  {
    file: 'src/chat.js',
    fn: 'get',
    callee: 'cookieHeader',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip chat` conversation fetch after session resolution.',
  },
  // src/chatsession.js
  {
    file: 'src/chatsession.js',
    fn: 'findSession',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'explicit',
    reason: 'Reads live browser session for explicit `keyflip chat` (or darwin-gated MCP `keyflip_chat`).',
  },
  {
    file: 'src/chatsession.js',
    fn: 'findSession',
    callee: 'safeKey',
    count: 1,
    disposition: 'explicit',
    reason:
      'Decrypts saved browser snapshot for explicit `keyflip chat --as`; gated before calling in `resetread.webUsage`.',
  },
  {
    file: 'src/chatsession.js',
    fn: 'findSession',
    callee: 'cookieHeader',
    count: 2,
    disposition: 'explicit',
    reason:
      'Reads desktop-app cookie snapshot/live jar for explicit `keyflip chat` (or gated MCP `keyflip_chat` / `resetread.webUsage`).',
  },
  {
    file: 'src/chatsession.js',
    fn: 'withSession',
    callee: 'findSession',
    count: 1,
    disposition: 'explicit',
    reason: 'Session resolver used only by explicit `keyflip chat` and darwin-gated MCP `keyflip_chat`.',
  },
  {
    file: 'src/chatsession.js',
    fn: 'list',
    callee: 'withSession',
    count: 1,
    disposition: 'explicit',
    reason: 'Convenience wrapper delegating to withSession for explicit chat callers.',
  },
  {
    file: 'src/chatsession.js',
    fn: 'get',
    callee: 'withSession',
    count: 1,
    disposition: 'explicit',
    reason: 'Convenience wrapper delegating to withSession for explicit chat callers.',
  },
  {
    file: 'src/chatsession.js',
    fn: 'search',
    callee: 'withSession',
    count: 1,
    disposition: 'explicit',
    reason: 'Convenience wrapper delegating to withSession for explicit chat callers.',
  },
  // src/claudesources.js
  {
    file: 'src/claudesources.js',
    fn: 'desktopLiveTokens',
    callee: 'resolveDesktopPassword',
    count: 1,
    disposition: 'gated',
    guardPattern: /resolveDesktopPassword\(ctx,\s*opts/,
    reason: 'resolveDesktopPassword skips macOS Security call unless allowKeychainPrompt or env opt-in.',
  },
  {
    file: 'src/claudesources.js',
    fn: 'desktopTokens',
    callee: 'resolveDesktopPassword',
    count: 1,
    disposition: 'gated',
    guardPattern: /resolveDesktopPassword\(ctx,\s*opts/,
    reason: 'resolveDesktopPassword skips macOS Security call unless allowKeychainPrompt or env opt-in.',
  },
  // src/cli.js
  {
    file: 'src/cli.js',
    fn: 'browserLeg',
    callee: 'browserswitch.align',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit account switch / `--only browser` leg.',
  },
  {
    file: 'src/cli.js',
    fn: 'emitSwitched',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'gated',
    guardPattern: /ctx\.platform\s*!==\s*'darwin'\s*\|\|\s*process\.env\.KEYFLIP_ALLOW_KEYCHAIN_PROMPT\s*===\s*'1'/,
    reason: 'Mismatch warning during `--only cli` switch skips browser Keychain read on darwin by default.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdFailover',
    callee: 'browserswitch.status',
    count: 1,
    disposition: 'gated',
    guardPattern: /noKeychainPrompt:\s*!readKeychain/,
    reason: '`keyflip failover status` passes `noKeychainPrompt: !readKeychain` (default skipped on darwin).',
  },
  {
    file: 'src/cli.js',
    fn: 'resolved',
    callee: 'withSession',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip chat` CLI command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdStatus',
    callee: 'browserswitch.status',
    count: 1,
    disposition: 'gated',
    guardPattern: /noKeychainPrompt:\s*!readKeychain/,
    reason: '`keyflip status` passes `noKeychainPrompt: !readKeychain` (default skipped on darwin).',
  },
  {
    file: 'src/cli.js',
    fn: 'browserCapture',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip browser capture` command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdBrowser',
    callee: 'browserswitch.status',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip browser status` command (passes `readKeychain: true`).',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdKiro',
    callee: 'kiro.status',
    count: 1,
    disposition: 'gated',
    guardPattern: /readKeychain:\s*has\('--read-keychain'\)/,
    reason: '`keyflip kiro status` only reads Keychain when `--read-keychain` is passed.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdKiro',
    callee: 'kiro.captureAccount',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro capture` command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdKiro',
    callee: 'kiro.switchAccount',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro switch` command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdKiro',
    callee: 'kiro.importLegacy',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro import` command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdAntigravity',
    callee: 'antigravity.status',
    count: 1,
    disposition: 'gated',
    guardPattern: /readKeychain:\s*has\('--read-keychain'\)/,
    reason: '`keyflip antigravity status` only reads Keychain when `--read-keychain` is passed.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdAntigravity',
    callee: 'antigravity.capture',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip antigravity capture` command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdAntigravity',
    callee: 'antigravity.switchTo',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip antigravity switch` command.',
  },
  {
    file: 'src/cli.js',
    fn: 'cmdList',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'gated',
    guardPattern: /ctx\.platform\s*!==\s*'darwin'\s*\|\|\s*process\.env\.KEYFLIP_ALLOW_KEYCHAIN_PROMPT\s*===\s*'1'/,
    reason: '`keyflip list` skips browser Safe Storage reads on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  // src/kiro.js
  {
    file: 'src/kiro.js',
    fn: 'rollbackAll',
    callee: 'readCliRaw',
    count: 1,
    disposition: 'explicit',
    reason: 'Sub-step of an explicit `kiro switch`: the restored login is read back once, under the one-read claim.',
  },
  {
    file: 'src/kiro.js',
    fn: 'rollbackAll',
    callee: 'keychainRead',
    count: 1,
    disposition: 'explicit',
    reason:
      'Sub-step of an explicit `kiro switch`: with no CLI token before the switch, readCliRaw stops at the token, so the registration is read back once here, under the one-read claim.',
  },
  {
    file: 'src/kiro.js',
    fn: 'checkLogin',
    callee: 'keychainRead',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro check`: one timed read asked for by a person at the Mac, value thrown away.',
  },
  {
    file: 'src/kiro.js',
    fn: 'readCliRaw',
    callee: 'keychainRead',
    count: 2,
    disposition: 'explicit',
    reason: 'Reads kirocli token + registration; all callers are explicit actions or opt-in gated.',
  },
  {
    file: 'src/kiro.js',
    fn: 'leftRegistration',
    callee: 'keychainRead',
    count: 1,
    disposition: 'explicit',
    reason:
      'Sub-step of an explicit `kiro switch` with no login in place: a registration that is still there is read before ' +
      'it is replaced, so that a rollback can put it back.',
  },
  {
    file: 'src/kiro.js',
    fn: 'captureAccount',
    callee: 'readCliRaw',
    count: 2,
    disposition: 'explicit',
    reason:
      'Explicit `kiro capture`, before and after kiro-cli is asked (it may renew the login). A switch and renewCopy ' +
      'hand over the login they read.',
  },
  {
    file: 'src/kiro.js',
    fn: 'renewCopy',
    callee: 'captureAccount',
    count: 1,
    disposition: 'explicit',
    reason: 'Saves the login its caller (toolusage.readKiro, gated) read already.',
  },
  {
    file: 'src/kiro.js',
    fn: 'renewCopy',
    callee: 'readCliRaw',
    count: 1,
    disposition: 'explicit',
    reason: 'Is that login still in place? Same item, same consent: its one caller, toolusage.readKiro, is gated.',
  },
  {
    file: 'src/kiro.js',
    fn: 'kiroInUse',
    callee: 'readCliRaw',
    count: 1,
    disposition: 'explicit',
    reason: 'Read in place of asking a second kiro-cli; both callers (status, toolusage.readKiro) are gated on darwin.',
  },
  {
    file: 'src/kiro.js',
    fn: 'switchAccount',
    callee: 'readCliRaw',
    count: 5,
    disposition: 'explicit',
    reason:
      'Explicit `kiro switch` reads/verifies live CLI item: before and after kiro-cli is asked (it may delete a refused ' +
      'login), after the write, and after an answer that names nobody.',
  },
  {
    file: 'src/kiro.js',
    fn: 'switchAccount',
    callee: 'captureAccount',
    count: 2,
    disposition: 'explicit',
    reason: 'Explicit `kiro switch` preserves outgoing login before writing target.',
  },
  {
    file: 'src/kiro.js',
    fn: 'status',
    callee: 'readCliRaw',
    count: 1,
    disposition: 'gated',
    guardPattern: /if\s*\(\s*mayRead\s*\)/,
    reason: 'Default `kiro.status` skips `readCliRaw` on darwin unless readKeychain/allowKeychainPrompt/env opt-in.',
  },
  {
    file: 'src/kiro.js',
    fn: 'status',
    callee: 'kiroInUse',
    count: 1,
    disposition: 'gated',
    guardPattern: /mayRead\s*\?\s*kiroInUse\(/,
    reason: 'The same gate as the read it stands for.',
  },
  {
    file: 'src/kiro.js',
    fn: 'status',
    callee: 'readWhoami',
    count: 1,
    disposition: 'gated',
    guardPattern: /mayRead\s*&&\s*!used\s*\?\s*readWhoami\(/,
    reason: '`kiro-cli user whoami` reads the login itself: default `kiro.status` on darwin never starts it.',
  },
  {
    file: 'src/kiro.js',
    fn: 'captureAccount',
    callee: 'readWhoami',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `kiro capture` without an e-mail asks kiro-cli who is signed in.',
  },
  {
    file: 'src/kiro.js',
    fn: 'switchAccount',
    callee: 'askWhoami',
    count: 2,
    disposition: 'explicit',
    reason: 'Explicit `kiro switch` asks who is signed in before and after the write.',
  },
  {
    file: 'src/kiro.js',
    fn: 'readWhoami',
    callee: 'askWhoami',
    count: 1,
    disposition: 'explicit',
    reason: 'The e-mail of the same answer; every caller of readWhoami is listed here.',
  },
  {
    file: 'src/kiro.js',
    fn: 'importLegacy',
    callee: 'keychainRead',
    count: 4,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro import` reading legacy `keyflip:surface:kiro*` items.',
  },
  // src/kiroapikey.js
  {
    file: 'src/kiroapikey.js',
    fn: 'addByService',
    callee: 'itemLength',
    count: 1,
    disposition: 'gated',
    guardPattern: /itemLength\(ctx,\s*service,\s*deps\)/,
    reason: 'itemLength returns null unless explicit `--length` (`deps.length === true`).',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'addByValue',
    callee: 'KeychainStore',
    count: 1,
    disposition: 'write-only',
    reason: 'Fallback store creation for `setProfile` on `keyflip:kiro-apikey:*` when kfkc unavailable.',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'addByValue',
    callee: 'itemLength',
    count: 1,
    disposition: 'gated',
    guardPattern: /itemLength\(ctx,\s*service,\s*deps\)/,
    reason: 'itemLength returns null unless explicit `--length` (`deps.length === true`).',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'listKeys',
    callee: 'itemLength',
    count: 1,
    disposition: 'gated',
    guardPattern: /itemLength\(ctx,\s*m\.service,\s*deps\)/,
    reason: 'itemLength returns null by default; only runs with `--length` / `length: true`.',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'removeKey',
    callee: 'KeychainStore',
    count: 1,
    disposition: 'write-only',
    reason: 'Fallback store creation for `delProfile` on owned `keyflip:kiro-apikey:*` when kfkc unavailable.',
  },
  {
    file: 'src/kiroapikey.js',
    fn: 'testKey',
    callee: 'readValue',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro apikey test` / `keyflip_kiro_apikey_test`.',
  },
  // src/kiroexec.js
  {
    file: 'src/kiroexec.js',
    fn: 'execWithKey',
    callee: 'readOwnedKey',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip kiro apikey exec`; reads keyflip-owned items through kfkc only, so no window can open.',
  },
  // src/login.js
  {
    file: 'src/login.js',
    fn: 'captureFromIso',
    callee: 'readIsolatedCredential',
    count: 1,
    disposition: 'explicit',
    reason: 'Explicit `keyflip login` command reading the isolated temp-dir Keychain item it just created.',
  },
  // src/loginhealth.js
  {
    file: 'src/loginhealth.js',
    fn: 'renewTick',
    callee: 'recaptureApp',
    count: 1,
    disposition: 'gated',
    guardPattern: /recaptureApp\(ctx,\s*opts\)/,
    reason: 'recaptureApp skips Safe Storage read on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  // src/mcp.js
  {
    file: 'src/mcp.js',
    fn: 'keyflip_chat',
    callee: 'withSession',
    count: 1,
    disposition: 'gated',
    guardPattern: /plat\s*===\s*'darwin'\s*&&\s*!allowKeychain/,
    reason:
      'MCP `keyflip_chat` skips Safe Storage Keychain reads on darwin unless read_keychain=true or KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/mcp.js',
    fn: 'keyflip_browser_status',
    callee: 'readClaudeCookies',
    count: 1,
    disposition: 'gated',
    guardPattern: /ctx\.platform\s*===\s*'darwin'\s*&&\s*process\.env\.KEYFLIP_ALLOW_KEYCHAIN_PROMPT\s*!==\s*'1'/,
    reason: 'MCP `keyflip_browser_status` skips browser Safe Storage read on darwin by default.',
  },
  // src/quotatable.js
  {
    file: 'src/quotatable.js',
    fn: 'readClaudeSources',
    callee: 'refreshAll',
    count: 1,
    disposition: 'gated',
    guardPattern: /_toolusage\.refreshAll\(ctx/,
    reason: 'toolusage.refreshAll skips Kiro/Antigravity/Copilot Keychain reads on darwin unless opted in.',
  },
  // src/refresh.js
  {
    file: 'src/refresh.js',
    fn: '<module>',
    callee: 'checkKiroHash',
    count: 1,
    disposition: 'gated',
    guardPattern: /checkFn:\s*checkKiroHash/,
    reason: 'Registers checkKiroHash; checkKiroHash itself skips on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  {
    file: 'src/refresh.js',
    fn: 'checkClaudeSession',
    callee: 'extractClaudeSession',
    count: 1,
    disposition: 'gated',
    guardPattern: /extractClaudeSession\(\)/,
    reason: 'extractClaudeSession skips on darwin unless KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1.',
  },
  // src/resetread.js
  {
    file: 'src/resetread.js',
    fn: 'webUsage',
    callee: 'findSession',
    count: 1,
    disposition: 'gated',
    guardPattern: /plat\s*===\s*'darwin'\s*&&\s*!opts\.findSession\s*&&\s*opts\.allowKeychainPrompt\s*!==\s*true/,
    reason: 'Skips browser/chat Safe Storage Keychain read on darwin unless allowKeychainPrompt or env opt-in.',
  },
  // src/stores/index.js
  {
    file: 'src/stores/index.js',
    fn: 'createStore',
    callee: 'KeychainStore',
    count: 1,
    disposition: 'core-store',
    reason: 'Creates core Claude CLI HybridStore (`Claude Code-credentials` and `keyflip:*`).',
  },
  {
    file: 'src/stores/index.js',
    fn: 'reconcileStaleKeychain',
    callee: 'KeychainStore',
    count: 1,
    disposition: 'write-only',
    reason: 'Deletes stale `Claude Code-credentials` via `.delLive()` when file backend is active.',
  },
  {
    file: 'src/stores/index.js',
    fn: 'keychainBeside',
    callee: 'KeychainStore',
    count: 1,
    disposition: 'core-store',
    reason: 'Removing an account under the file backend: reads and deletes keyflip-owned `keyflip:<name>` items only.',
  },
  // src/stores/keychain.js
  {
    file: 'src/stores/keychain.js',
    fn: 'getLive',
    callee: '_read',
    count: 1,
    disposition: 'core-store',
    reason: 'Core Claude CLI live credential read (`Claude Code-credentials`).',
  },
  {
    file: 'src/stores/keychain.js',
    fn: 'getProfile',
    callee: '_read',
    count: 1,
    disposition: 'core-store',
    reason: 'Core Claude CLI profile credential read (`keyflip:<name>`).',
  },
  // src/surfacesteps.js
  {
    file: 'src/surfacesteps.js',
    fn: 'moveAndCheck',
    callee: 'antigravity.switchTo',
    count: 2,
    disposition: 'explicit',
    reason: 'Reached only through tickSwitch -> executeSwitch; tickSwitch asks hasKeychainConsent first.',
  },
  {
    file: 'src/surfacesteps.js',
    fn: 'executeSwitch',
    callee: 'liveAccount',
    count: 1,
    disposition: 'explicit',
    reason: 'Reached only through tickSwitch, which asks hasKeychainConsent first (onTick and afterSwitch).',
  },
  {
    file: 'src/surfacesteps.js',
    fn: 'onTick',
    callee: 'liveAccount',
    count: 1,
    disposition: 'gated',
    guardPattern: /antigravity\.liveAccount\(ctx,\s*\{\s*keychain:\s*opts\.keychain\s*\}\)/,
    reason: 'Delegates to liveAccount -> liveIdentity, which skips Keychain on darwin unless opted in.',
  },
  {
    file: 'src/surfacesteps.js',
    fn: 'onTick',
    callee: 'antigravity.renewCopy',
    count: 1,
    disposition: 'gated',
    guardPattern: /antigravity\.renewCopy\(ctx,\s*active,\s*\{\s*keychain:\s*opts\.keychain\s*\}\)/,
    reason: 'renewCopy reads only where liveIdentity may (kcAllowed): skipped on darwin unless opted in.',
  },
  // src/switchfacts.js
  {
    file: 'src/switchfacts.js',
    fn: 'collect',
    callee: 'browserswitch.preview',
    count: 1,
    disposition: 'gated',
    guardPattern: /noKeychainPrompt:\s*true/,
    reason: 'Switch dry-run/plan passes `noKeychainPrompt: true` to browserswitch.preview.',
  },
  // src/toolswitch.js
  {
    file: 'src/toolswitch.js',
    fn: 'realAdapter',
    callee: 'kiro.status',
    count: 1,
    disposition: 'gated',
    guardPattern: /hasKeychainConsent\(ctx,\s*opts\)\s*\?\s*\{\s*readKeychain:\s*true\s*\}/,
    reason: 'kiroDeps carries readKeychain only with consent; without it kiro.status reads no login on darwin.',
  },
  {
    file: 'src/toolswitch.js',
    fn: 'realAdapter',
    callee: 'kiro.switchAccount',
    count: 1,
    disposition: 'gated',
    guardPattern: /if\s*\(\s*!hasKeychainConsent\(ctx,\s*opts\)\s*\)/,
    reason: 'Daemon toolswitch only calls kiro.switchAccount on darwin when explicit Keychain consent is present.',
  },
  {
    file: 'src/toolswitch.js',
    fn: 'realAdapter',
    callee: 'liveSlug',
    count: 1,
    disposition: 'gated',
    guardPattern: /agy\.liveSlug\(ctx,\s*kc\)/,
    reason: 'Delegates to liveSlug -> liveIdentity, which skips Keychain on darwin unless opted in.',
  },
  {
    file: 'src/toolswitch.js',
    fn: 'realAdapter',
    callee: 'antigravity.switchTo',
    count: 2,
    disposition: 'gated',
    guardPattern: /hasKeychainConsent\(ctx,\s*opts\)/,
    reason: 'Daemon toolswitch only calls antigravity.switchTo on darwin when explicit Keychain consent is present.',
  },
  // src/toolusage.js
  {
    file: 'src/toolusage.js',
    fn: 'readKiro',
    callee: 'readCliRaw',
    count: 2,
    disposition: 'gated',
    guardPattern: /if\s*\(\s*!kcAllowed\s*&&\s*plat\s*===\s*'darwin'\s*\)/,
    reason:
      'Skips on darwin unless explicit readKeychain/allowKeychainPrompt/env opt-in (injected run is not consent).',
  },
  {
    file: 'src/toolusage.js',
    fn: 'readKiro',
    callee: 'kiroInUse',
    count: 1,
    disposition: 'gated',
    guardPattern: /if\s*\(\s*!kcAllowed\s*&&\s*plat\s*===\s*'darwin'\s*\)/,
    reason: 'After the same gate as the read it stands for.',
  },
  {
    file: 'src/toolusage.js',
    fn: 'readAgy',
    callee: 'antigravity.renewCopy',
    count: 1,
    disposition: 'gated',
    guardPattern: /antigravity\.renewCopy\(ctx,\s*slug,\s*\{\s*keychain:\s*deps\.keychain\s*\}\)/,
    reason: 'renewCopy reads only where liveIdentity may (kcAllowed): skipped on darwin unless opted in.',
  },
  {
    file: 'src/toolusage.js',
    fn: 'copilotToken',
    callee: 'copilotKeychainToken',
    count: 1,
    disposition: 'gated',
    guardPattern: /kcAllowed\s*\?\s*await\s+copilotKeychainToken/,
    reason: 'Skips copilot-cli `-w` read unless KEYFLIP_COPILOT_KEYCHAIN=1 or injected keychain test seam.',
  },
  {
    file: 'src/toolusage.js',
    fn: 'readAgy',
    callee: 'liveIdentity',
    count: 1,
    disposition: 'gated',
    guardPattern: /if\s*\(\s*id\.skipped\s*\)/,
    reason: 'Falls back to activeSlug(ctx) when liveIdentity skips Keychain on darwin.',
  },
  {
    file: 'src/toolusage.js',
    fn: 'readAgy',
    callee: 'liveAccount',
    count: 1,
    disposition: 'gated',
    guardPattern: /if\s*\(\s*id\.skipped\s*\)/,
    reason: 'Only reached after `id.skipped` was false (explicitly opted in or non-darwin).',
  },
  {
    file: 'src/toolusage.js',
    fn: 'refreshAll',
    callee: 'readKiro',
    count: 1,
    disposition: 'gated',
    guardPattern: /await\s+readKiro\(ctx,\s*deps\)/,
    reason: 'readKiro skips on darwin unless opted in.',
  },
  {
    file: 'src/toolusage.js',
    fn: 'refreshAll',
    callee: 'readAgy',
    count: 1,
    disposition: 'gated',
    guardPattern: /await\s+readAgy\(ctx,\s*deps\)/,
    reason: 'readAgy falls back to activeSlug on darwin unless opted in.',
  },
];

function walkJs(dir, out) {
  out = out || [];
  fs.readdirSync(dir, { withFileTypes: true }).forEach(function (ent) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walkJs(p, out);
    else if (ent.isFile() && ent.name.endsWith('.js')) out.push(p);
  });
  return out.sort();
}

function buildLineIndex(text) {
  const starts = [0];
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts, idx) {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid] <= idx) lo = mid + 1;
    else hi = mid - 1;
  }
  return hi + 1;
}

// Extract balanced `[ ... ]` array literals (skipping strings, regex literals, and comments) so multi-line
// security / kfkc argument lists of any length are scanned accurately.
function extractArrayLiterals(text) {
  const arrays = [];
  const lineStarts = buildLineIndex(text);
  const n = text.length;
  let i = 0;
  let canRegex = true;

  function skipString(q) {
    i++;
    while (i < n) {
      if (text[i] === '\\') i += 2;
      else if (text[i] === q) {
        i++;
        break;
      } else i++;
    }
  }

  function skipRegex() {
    i++; // skip opening '/'
    let inClass = false;
    while (i < n) {
      const c = text[i];
      if (c === '\\') {
        i += 2;
      } else if (c === '[') {
        inClass = true;
        i++;
      } else if (c === ']' && inClass) {
        inClass = false;
        i++;
      } else if (c === '/' && !inClass) {
        i++;
        while (i < n && /[a-z]/i.test(text[i])) i++;
        break;
      } else if (c === '\n') {
        break;
      } else {
        i++;
      }
    }
  }

  function advanceToken(ch) {
    if (ch === '/' && text[i + 1] === '/') {
      const nl = text.indexOf('\n', i);
      i = nl === -1 ? n : nl + 1;
      return;
    }
    if (ch === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end === -1 ? n : end + 2;
      return;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      skipString(ch);
      canRegex = false;
      return;
    }
    if (ch === '/' && canRegex) {
      skipRegex();
      canRegex = false;
      return;
    }
    if (/\s/.test(ch)) {
      i++;
      return;
    }
    if (/[A-Za-z0-9_$]/.test(ch)) {
      const start = i;
      while (i < n && /[A-Za-z0-9_$]/.test(text[i])) i++;
      const word = text.slice(start, i);
      canRegex = /^(return|throw|case|typeof|void|delete|await|yield|in|of|else|do)$/.test(word);
      return;
    }
    canRegex = /[([{,;:?!=&|^~+\-*%<>]/.test(ch);
    i++;
  }

  while (i < n) {
    const ch = text[i];
    if (ch === '[') {
      const start = i;
      let depth = 1;
      i++;
      canRegex = true;
      while (i < n && depth > 0) {
        const c = text[i];
        if (c === '[') {
          depth++;
          canRegex = true;
          i++;
        } else if (c === ']') {
          depth--;
          canRegex = false;
          i++;
        } else {
          advanceToken(c);
        }
      }
      if (depth === 0) {
        arrays.push({
          start: start,
          end: i,
          line: lineNumberAt(lineStarts, start),
          body: text.slice(start, i),
          pre: text.slice(Math.max(0, start - 150), start),
        });
      }
      continue;
    }
    advanceToken(ch);
  }
  return arrays;
}

function scanPrimitivesText(text, rel) {
  const hits = [];
  const arrays = extractArrayLiterals(text);
  const hitLines = new Set();
  const lines = text.split('\n');

  function makePrimitiveHit(lineNo, kind, snippet) {
    const enc = findEnclosingFn(lines, lineNo - 1, rel);
    const preStart = Math.max(enc.startLine, lineNo - 1 - LOCAL_PRE);
    return {
      file: rel,
      line: lineNo,
      fn: enc.name,
      kind: kind,
      snippet: snippet,
      localPre: lines.slice(preStart, lineNo).join('\n'),
    };
  }

  // 1. security find-generic-password with -w or -g anywhere inside the balanced arg array,
  //    including when the subcommand is held in a variable (`[op, '-s', svc, '-w']`).
  for (const arr of arrays) {
    if (!/['"]-[wg]['"]/.test(arr.body)) continue;
    const isFindGeneric = /['"]find-generic-password['"]/.test(arr.body);
    const isSecurityVarCall =
      /\b(security|SECURITY)\b/.test(arr.pre) &&
      !/add-generic-password|delete-generic-password/.test(arr.body) &&
      !/\badd-generic-password\b/.test(arr.pre);
    if (isFindGeneric || isSecurityVarCall) {
      hitLines.add(arr.line);
      hits.push(makePrimitiveHit(arr.line, 'security-w', arr.body));
    }
  }

  // Also catch dynamic `args.push('-w')` / `args.push('-g')` near a `security` call.
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*\/\//.test(lines[i])) continue;
    if (/\.push\s*\(\s*['"]-[wg]['"]\s*\)/.test(lines[i])) {
      const ctxWin = lines.slice(Math.max(0, i - 15), Math.min(lines.length, i + 15)).join('\n');
      if (/\b(security|SECURITY|find-generic-password)\b/.test(ctxWin) && !hitLines.has(i + 1)) {
        hits.push(makePrimitiveHit(i + 1, 'security-w', ctxWin));
      }
    }

    // 2. Helper data-read modes (`stat`, `cmp`, `get`) invoked via any runner without requiring
    //    a same-file `kfkc` marker (exclude known non-helper binaries like git/gh/bw/npm/node/launchctl).
    const preCmd = lines.slice(Math.max(0, i - 2), i + 1).join(' ');
    if (/\[\s*['"](stat|cmp|get)['"]/.test(lines[i]) && !/['"](git|gh|bw|npm|node|launchctl)['"]/.test(preCmd)) {
      if (/\b(run|execRun|defaultRun|runner|spawnSync|spawn|execFileSync|execFile)\s*\(/.test(preCmd)) {
        const snippet = lines.slice(Math.max(0, i - 2), Math.min(lines.length, i + 3)).join('\n');
        hits.push(makePrimitiveHit(i + 1, 'kfkc-read', snippet));
      }
    }

    // 3. SecItemCopyMatching with kSecReturnData in the preceding non-comment block (since q_service).
    if (/SecItemCopyMatching\s*\(/.test(lines[i])) {
      const prevLines = lines
        .slice(Math.max(0, i - 15), i + 1)
        .filter((l) => !/^\s*\/\*/.test(l) && !/^\s*\*/.test(l))
        .join('\n')
        .replace(/\/\*[\s\S]*?\*\//g, '');
      const sinceQuery = prevLines.slice(Math.max(0, prevLines.lastIndexOf('q_service(')));
      if (/kSecReturnData/.test(sinceQuery)) {
        hits.push(makePrimitiveHit(i + 1, 'secitem-data', sinceQuery));
      }
    }
  }
  return hits;
}

function findEnclosingFn(lines, lineIdx, relPath) {
  let sawIndent2Close = false;
  for (let i = lineIdx; i >= 0; i--) {
    const l = lines[i];
    if (i < lineIdx && /^\}\s*$/.test(l)) {
      return { name: '<module>', startLine: i + 1 };
    }
    if (i < lineIdx && /^\s{2}\}/.test(l)) {
      sawIndent2Close = true;
    }
    if (relPath === 'src/mcp.js') {
      const mcpMatch = /^\s{4}name:\s*['"]([A-Za-z0-9_]+)['"]/.exec(l);
      if (mcpMatch) return { name: mcpMatch[1], startLine: i };
    }
    const topFnMatch = /^(?:export\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(l);
    if (topFnMatch) return { name: topFnMatch[1], startLine: i };
    if (!sawIndent2Close) {
      const nestedFnMatch = /^\s{2}(?:async\s+)?function\s+([A-Za-z0-9_$]+)\s*\(/.exec(l);
      if (nestedFnMatch) return { name: nestedFnMatch[1], startLine: i };
      const methodMatch = /^\s{2}(?:async\s+)?([A-Za-z0-9_$]+)\s*\([^;]*\)\s*\{/.exec(l);
      if (methodMatch && !/^(if|for|while|switch|catch|try|else)$/.test(methodMatch[1])) {
        return { name: methodMatch[1], startLine: i };
      }
    }
  }
  return { name: '<module>', startLine: 0 };
}

const LOCAL_PRE = 15;
const LOCAL_POST = 3;

function localWindow(lines, startLine, callLineIdx, pre, post) {
  const from = Math.max(startLine, callLineIdx - (pre == null ? LOCAL_PRE : pre));
  const to = Math.min(lines.length, callLineIdx + 1 + (post == null ? LOCAL_POST : post));
  return lines.slice(from, to).join('\n');
}

const WRAPPER_RULES = [
  { callee: 'readClaudeCookies', re: /\breadClaudeCookies\s*\(/ },
  {
    callee: 'safeKey',
    re: /(?:^|[^A-Za-z0-9_.$])(?:[A-Za-z0-9_$]+\.)?safeKey\s*\(/,
    skipFile: (rel) => rel === 'src/memory.js',
  },
  { callee: 'browserswitch.status', re: /_(?:browserswitch|bs)\.status\s*\(|\bbrowserswitch\.status\s*\(/ },
  { callee: 'browserswitch.preview', re: /_(?:browserswitch|bs)\.preview\s*\(|\bbrowserswitch\.preview\s*\(/ },
  { callee: 'browserswitch.align', re: /_(?:browserswitch|bs)\.align\s*\(|\bbrowserswitch\.align\s*\(/ },
  { callee: 'findSession', re: /(?<!(?:opts|deps|o)\.)\bfindSession\s*\(|_?chatsession\.findSession\b/ },
  { callee: 'withSession', re: /(?<!(?:opts|deps|o)\.)\bwithSession\s*\(/ },
  { callee: 'cookieHeader', re: /\bcookieHeader\s*\(/ },
  { callee: 'desktopCookieKey', re: /\bdesktopCookieKey\s*\(/ },
  { callee: 'safeStoragePassword', re: /(?<!(?:opts|ctx|deps)\.)\bsafeStoragePassword\s*\(/ },
  { callee: 'getSafeStoragePassword', re: /\bgetSafeStoragePassword\s*\(/ },
  { callee: 'resolveDesktopPassword', re: /\bresolveDesktopPassword\s*\(/ },
  { callee: 'recaptureApp', re: /(?<!(?:opts|deps)\.)\brecaptureApp\s*\(/ },
  { callee: 'checkKiroHash', re: /\bcheckKiroHash\b/ },
  { callee: 'extractClaudeSession', re: /\bextractClaudeSession\s*\(/ },
  { callee: 'liveIdentity', re: /(?<!(?:opts|deps|o)\.)\bliveIdentity\s*\(/ },
  { callee: 'liveSlug', re: /\bliveSlug\s*\(/ },
  { callee: 'liveAccount', re: /\bliveAccount\s*\(/ },
  { callee: 'readKeychainToken', re: /\breadKeychainToken\s*\(/ },
  { callee: 'antigravity.status', re: /_?antigravity\.status\s*\(|\bagy\.status\s*\(/ },
  { callee: 'antigravity.capture', re: /_?antigravity\.capture\s*\(|\bagy\.capture\s*\(/ },
  { callee: 'antigravity.switchTo', re: /_?antigravity\.switchTo\s*\(|\bagy\.switchTo\s*\(/ },
  { callee: 'readCliRaw', re: /\breadCliRaw\s*\(/ },
  { callee: 'keychainRead', re: /\bkeychainRead\s*\(/ },
  { callee: 'kiroInUse', re: /\bkiroInUse\s*\(/ },
  { callee: 'antigravity.renewCopy', re: /_?antigravity\.renewCopy\s*\(|\bagy\.renewCopy\s*\(/ },
  { callee: 'readWhoami', re: /\breadWhoami\s*\(/ },
  { callee: 'askWhoami', re: /\baskWhoami\s*\(/ },
  { callee: 'captureAccount', re: /(?<!\.)\bcaptureAccount\s*\(/, onlyFile: (rel) => rel === 'src/kiro.js' },
  { callee: 'kiro.status', re: /_?kiro\.status\s*\(/ },
  { callee: 'kiro.captureAccount', re: /_?kiro\.captureAccount\s*\(/ },
  { callee: 'kiro.switchAccount', re: /_?kiro\.switchAccount\s*\(/ },
  { callee: 'kiro.importLegacy', re: /_?kiro\.importLegacy\s*\(/ },
  { callee: 'itemLength', re: /\bitemLength\s*\(/ },
  { callee: 'readOwnedKey', re: /\breadOwnedKey\s*\(/ },
  { callee: 'readValue', re: /\breadValue\s*\(/, onlyFile: (rel) => rel === 'src/kiroapikey.js' },
  { callee: 'readKiro', re: /(?<!(?:opts|deps)\.)\breadKiro\s*\(/ },
  { callee: 'copilotKeychainToken', re: /\bcopilotKeychainToken\s*\(/ },
  { callee: 'readAgy', re: /(?<!(?:opts|deps)\.)\breadAgy\s*\(/ },
  { callee: 'refreshAll', re: /\brefreshAll\s*\(/ },
  { callee: 'KeychainStore', re: /\bnew\s+KeychainStore\s*\(/ },
  { callee: '_read', re: /\bthis\._read\s*\(/, onlyFile: (rel) => rel === 'src/stores/keychain.js' },
  { callee: 'readIsolatedCredential', re: /\breadIsolatedCredential\s*\(/ },
  { callee: 'dirCopies', re: /\bdirCopies\s*\(/ },
];

function scanWrappersText(text, rel) {
  const lines = text.split('\n');
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*(\/\/|\*|import\b|export\s*\{)/.test(line)) continue;
    // Strip function declaration header (`function foo(...) {`) so its own name is not treated
    // as a call, while still scanning any body on the same line after `{`.
    const scanLine = line.replace(/^\s*(?:export\s+)?(?:async\s+)?function\s+[A-Za-z0-9_$]+\s*\([^)]*\)\s*\{?/, '');
    // Skip alias re-exports (`itemLength as _itemLength`).
    if (/^\s*[A-Za-z0-9_$]+\s+as\s+[A-Za-z0-9_$]+/.test(scanLine)) continue;

    for (const rule of WRAPPER_RULES) {
      if (rule.skipFile && rule.skipFile(rel)) continue;
      if (rule.onlyFile && !rule.onlyFile(rel)) continue;
      if (!rule.re.test(scanLine)) continue;
      const enc = findEnclosingFn(lines, i, rel);
      hits.push({
        file: rel,
        line: i + 1,
        fn: enc.name,
        callee: rule.callee,
        snippet: line.trim(),
        localWindow: localWindow(lines, enc.startLine, i),
      });
    }
  }
  return hits;
}

// The code of a window without its comments: a guard that only a comment names guards nothing.
function codeOnly(text) {
  return text
    .split('\n')
    .filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l))
    .map((l) => l.replace(/\/\*.*?\*\//g, '').replace(/\s\/\/\s.*$/, ''))
    .join('\n');
}

function auditPrimitives(hits, allowlist, opts) {
  opts = opts || {};
  const counts = new Map();
  for (const h of hits) {
    const matches = allowlist.filter(
      (a) => a.file === h.file && a.fn === h.fn && a.kind === h.kind && h.snippet.includes(a.anchor),
    );
    assert.ok(
      matches.length >= 1,
      'Unallowlisted prompt-capable Keychain call at ' +
        h.file +
        ':' +
        h.line +
        ' in ' +
        h.fn +
        '() (' +
        h.kind +
        '):\n' +
        h.snippet,
    );
    for (const m of matches) {
      if (m.guardPattern instanceof RegExp) {
        assert.ok(
          m.guardPattern.test(codeOnly(h.localPre)),
          'Gated Keychain primitive missing local guard before ' +
            h.file +
            ':' +
            h.line +
            ' in ' +
            h.fn +
            '() (' +
            h.kind +
            ')',
        );
      }
      counts.set(m, (counts.get(m) || 0) + 1);
    }
  }
  if (opts.skipCountCheck) return;
  for (const entry of allowlist) {
    assert.ok(
      typeof entry.reason === 'string' && entry.reason.trim().length > 0,
      'Primitive allowlist entry missing reason: ' + entry.file,
    );
    assert.equal(
      counts.get(entry) || 0,
      entry.count,
      'Primitive allowlist count mismatch for ' + entry.file + ' (' + entry.kind + ' / ' + entry.anchor + ')',
    );
  }
}

function auditWrappers(hits, allowlist, opts) {
  opts = opts || {};
  const counts = new Map();
  for (const h of hits) {
    const matches = allowlist.filter((a) => a.file === h.file && a.fn === h.fn && a.callee === h.callee);
    assert.ok(
      matches.length === 1,
      'Unallowlisted Keychain wrapper call at ' +
        h.file +
        ':' +
        h.line +
        ' in ' +
        h.fn +
        '() -> ' +
        h.callee +
        ': ' +
        h.snippet,
    );
    const entry = matches[0];
    if (entry.disposition === 'gated') {
      assert.ok(
        entry.guardPattern instanceof RegExp,
        'Gated wrapper entry missing guardPattern: ' + entry.file + ':' + entry.fn,
      );
      assert.ok(
        entry.guardPattern.test(codeOnly(h.localWindow)),
        'Gated Keychain wrapper call missing expected darwin/opt-in guard at ' +
          h.file +
          ':' +
          h.line +
          ' (' +
          h.fn +
          ' -> ' +
          h.callee +
          ')',
      );
    }
    counts.set(entry, (counts.get(entry) || 0) + 1);
  }
  if (opts.skipCountCheck) return;
  for (const entry of allowlist) {
    assert.ok(
      typeof entry.reason === 'string' && entry.reason.trim().length > 0,
      'Wrapper allowlist entry missing reason: ' + entry.file + ':' + entry.fn,
    );
    assert.equal(
      counts.get(entry) || 0,
      entry.count,
      'Wrapper allowlist count mismatch for ' + entry.file + ' (' + entry.fn + ' -> ' + entry.callee + ')',
    );
  }
}

test('all prompt-capable Keychain call sites and wrapper callers in src/ are allowlisted, guarded, and documented in docs/KEYCHAIN.md', function () {
  assert.ok(fs.existsSync(DOC_PATH), 'docs/KEYCHAIN.md must exist');
  const docText = fs.readFileSync(DOC_PATH, 'utf8');
  const files = walkJs(SRC_DIR);

  const primitiveHits = files.flatMap((abs) => {
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    return scanPrimitivesText(fs.readFileSync(abs, 'utf8'), rel);
  });
  auditPrimitives(primitiveHits, PRIMITIVE_ALLOWLIST);

  const wrapperHits = files.flatMap((abs) => {
    const rel = path.relative(ROOT, abs).replace(/\\/g, '/');
    return scanWrappersText(fs.readFileSync(abs, 'utf8'), rel);
  });
  auditWrappers(wrapperHits, WRAPPER_ALLOWLIST);

  for (const entry of PRIMITIVE_ALLOWLIST.concat(WRAPPER_ALLOWLIST)) {
    assert.ok(docText.includes(entry.file), 'docs/KEYCHAIN.md must document ' + entry.file);
  }
});

test('audit scanner catches unguarded Round-1 status/failover callers, unallowlisted wrappers, multi-line security vars, and unmarked kfkc reads', function () {
  const round1CmdStatus = [
    'async function cmdStatus(ctx, rest) {',
    '  let browserSt = null;',
    '  try {',
    '    browserSt = _browserswitch.status(ctx, { run: ctx.run });',
    '  } catch {',
    '    browserSt = null;',
    '  }',
    '}',
  ].join('\n');
  assert.throws(
    () => auditWrappers(scanWrappersText(round1CmdStatus, 'src/cli.js'), WRAPPER_ALLOWLIST, { skipCountCheck: true }),
    /missing expected darwin\/opt-in guard/,
  );

  const round1CmdFailover = [
    'async function cmdFailover(ctx, rest) {',
    "  if (sub === 'status') {",
    '    const bsSt = _browserswitch.status(ctx, { run: ctx.run });',
    '  }',
    '}',
  ].join('\n');
  assert.throws(
    () => auditWrappers(scanWrappersText(round1CmdFailover, 'src/cli.js'), WRAPPER_ALLOWLIST, { skipCountCheck: true }),
    /missing expected darwin\/opt-in guard/,
  );

  const unguardedMcpChat = [
    '  {',
    "    name: 'keyflip_chat',",
    '    run: async function (ctx, args) {',
    '      const o = _chatsession.withSession(ctx, {});',
    '      return _chat.list(ctx, o);',
    '    },',
    '  },',
  ].join('\n');
  assert.throws(
    () => auditWrappers(scanWrappersText(unguardedMcpChat, 'src/mcp.js'), WRAPPER_ALLOWLIST, { skipCountCheck: true }),
    /missing expected darwin\/opt-in guard/,
  );

  const unallowlistedWrappers = [
    'function sneak(ctx, b) { return browser.readClaudeCookies(b, {}); }',
    'function sneak2(ctx) { return chatsession.findSession(ctx, {}); }',
    'function sneak3() { return antigravity.liveIdentity({}); }',
    'function sneak4() { return new KeychainStore({ account: "x" }); }',
  ];
  for (const snippet of unallowlistedWrappers) {
    assert.throws(
      () => auditWrappers(scanWrappersText(snippet, 'src/sneak.js'), WRAPPER_ALLOWLIST, { skipCountCheck: true }),
      /Unallowlisted Keychain wrapper call/,
    );
  }

  // Multi-line (>12 lines) security call using a command-name variable
  const multilineVarSecurity = [
    'function sneakedSecurity(run, svc) {',
    "  const op = 'find-generic-password';",
    '  return run(SECURITY, [',
    '    op,',
    "    '-s',",
    '    svc,',
    "    '-a',",
    "    'acct',",
    "    '-p1',",
    "    '-p2',",
    "    '-p3',",
    "    '-p4',",
    "    '-p5',",
    "    '-p6',",
    "    '-w',",
    '  ]);',
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditPrimitives(scanPrimitivesText(multilineVarSecurity, 'src/sneak.js'), PRIMITIVE_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /Unallowlisted prompt-capable Keychain call/,
  );

  // Helper `stat` call in a file that never mentions kfkc / ensureHelper / ownedHelper
  const unmarkedHelper = [
    'function sneakedStat(run, helperBin, svc) {',
    "  return run(helperBin, ['stat', svc]);",
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditPrimitives(scanPrimitivesText(unmarkedHelper, 'src/sneak.js'), PRIMITIVE_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /Unallowlisted prompt-capable Keychain call/,
  );

  // Round-4: unguarded toolswitch.js calling kiro.switchAccount or agy.switchTo without hasKeychainConsent
  const round4ToolswitchKiro = [
    'async function realAdapter(ctx, tool, opts) {',
    '  return {',
    '    switchTo: (slug) => kiro.switchAccount(ctx, slug, {}),',
    '  };',
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditWrappers(scanWrappersText(round4ToolswitchKiro, 'src/toolswitch.js'), WRAPPER_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /missing expected darwin\/opt-in guard/,
  );

  const round4ToolswitchAgy = [
    'async function realAdapter(ctx, tool, opts) {',
    '  return {',
    '    switchTo: async (slug) => { await agy.switchTo(ctx, slug, {}); },',
    '  };',
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditWrappers(scanWrappersText(round4ToolswitchAgy, 'src/toolswitch.js'), WRAPPER_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /missing expected darwin\/opt-in guard/,
  );

  // Round-4: accountdir.dirCopies reading -w without kcAllowed local guard
  const round4Accountdir = [
    'function dirCopies(ctx, dir, opts) {',
    "  if (platformOf(ctx, opts) === 'darwin' && run) {",
    "    const r = run('/usr/bin/security', ['find-generic-password', '-s', svc, '-w']);",
    '    return r;',
    '  }',
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditPrimitives(scanPrimitivesText(round4Accountdir, 'src/accountdir.js'), PRIMITIVE_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /missing local guard before src\/accountdir\.js/,
  );

  // Local-window check: a second unguarded call 25 lines after a guarded call in the same function fails
  const filler = Array.from({ length: 22 }, (_, i) => '  const pad' + i + ' = ' + i + ';').join('\n');
  const secondUnguardedInSameFn = [
    'async function cmdStatus(ctx, rest) {',
    "  const readKeychain = rest.indexOf('--read-keychain') !== -1;",
    '  const first = _browserswitch.status(ctx, { run: ctx.run, readKeychain: readKeychain, noKeychainPrompt: !readKeychain });',
    filler,
    '  const sneakySecond = _browserswitch.status(ctx, { run: ctx.run });',
    '  return [first, sneakySecond];',
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditWrappers(scanWrappersText(secondUnguardedInSameFn, 'src/cli.js'), WRAPPER_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /missing expected darwin\/opt-in guard/,
  );
});

test('audit scanner: a guard named only in a comment does not count', function () {
  const wrapper = (note) =>
    [
      'async function cmdStatus(ctx, rest) {',
      '  ' + note[0],
      '  const st = _browserswitch.status(ctx, { run: ctx.run });' + note[1],
      '}',
    ].join('\n');
  for (const note of [
    ['// noKeychainPrompt: !readKeychain', ''],
    ['/* noKeychainPrompt: !readKeychain */', ''],
    ['', ' // noKeychainPrompt: !readKeychain'],
  ])
    assert.throws(
      () => auditWrappers(scanWrappersText(wrapper(note), 'src/cli.js'), WRAPPER_ALLOWLIST, { skipCountCheck: true }),
      /missing expected darwin\/opt-in guard/,
      note.join('|'),
    );
  const primitive = [
    'function dirCopies(ctx, dir, opts) {',
    '  // kcAllowed was checked by the caller',
    "  return run('/usr/bin/security', ['find-generic-password', '-s', svc, '-w']);",
    '}',
  ].join('\n');
  assert.throws(
    () =>
      auditPrimitives(scanPrimitivesText(primitive, 'src/accountdir.js'), PRIMITIVE_ALLOWLIST, {
        skipCountCheck: true,
      }),
    /missing local guard/,
  );
});
