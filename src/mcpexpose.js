// Which MCP tools a server exposes (`keyflip mcp [--http] --tools …`).
//
// The stdio server keeps exposing every tool by default (an agent on the same machine already has the
// user's rights). The REMOTE (HTTP) server defaults to `readonly`: tools whose annotations say
// readOnlyHint:true and that are on the REVIEWED list below. The DENYLIST holds the read-only tools that still
// reveal secrets or credential metadata, read a caller-named file, send a stored credential to the network, or
// spend a paid key.
// A mutating or denylisted tool is reachable only when its exact name is listed with --tools.
//
// Spec grammar (comma separated, no spaces needed):
//   readonly            the safe read-only set (default for --http)
//   all                 every tool EXCEPT the denylist and read-only tools nobody has reviewed (mutating ones included)
//   <tool name>         that exact tool, whatever its annotations (the only way to reach a denylisted tool)
// Tokens combine: `readonly,keyflip_refresh` = the safe set plus one mutating tool. A tool that changes the account is
// refused over HTTP even when it is named (agentswitch.js).

// name -> one-line reason. Kept in sync with docs/REMOTE-MCP.md (a test checks every entry names a
// real read-only tool, so a renamed tool cannot silently fall out of the list).
const DENYLIST = Object.freeze({
  keyflip_kiro_apikey_list: 'enumerates API-key references (Keychain service names, presence, length)',
  keyflip_kiro_apikey_test: 'uses a stored API key and spawns kiro-cli with it',
  keyflip_verify: 'reads every stored token, cookie and refresh token back (credential surface)',
  keyflip_health: 'login state of every credential surface (OAuth, cookies, API keys, SSO)',
  keyflip_chatgpt: 'reads the Codex/ChatGPT auth.json token claims (credential surface)',
  keyflip_chatgpt_backups: 'lists credential-file snapshots and the names to restore them',
  keyflip_commandcode: 'reads the Command Code auth.json (credential surface)',
  keyflip_cli_surface: 'reads seven CLIs credential files (credential surface)',
  keyflip_launch_cmd: 'reveals the isolated credential directories of each profile',
  keyflip_provider_models: 'sends a stored provider API key to the network',
  keyflip_test_provider: 'sends a stored provider API key to the network and spends a request',
  keyflip_speedtest: 'probes provider endpoints from this machine on behalf of the caller',
  keyflip_sessions: 'returns transcript previews and search snippets without secret masking',
  keyflip_sessions_export: 'returns a full transcript without secret masking (keyflip_conv_show masks)',
  keyflip_foreign_export: 'reads an arbitrary file path named by the caller',
  keyflip_chat: 'reads claude.ai with the stored browser session cookie',
  keyflip_browser_status: 'reads browser login cookies',
  keyflip_fleet_status: 'reads a caller-named passphrase file',
  keyflip_fleet_keys: 'fleet signing-key trust state; reads a caller-named passphrase file',
  keyflip_fleet_discover: 'listens on the local network (LAN reconnaissance from outside)',
  keyflip_swarm_results: 'reads a caller-named passphrase file',
  keyflip_team_members: 'credential pool; reads a caller-named passphrase file',
  keyflip_share: 'builds an import link that can carry a provider API key',
  keyflip_sync_test: 'reads a caller-named password file and sends it to a caller-named URL',
  keyflip_notify_status: 'webhook URLs are bearer secrets',
  keyflip_llm: 'with probe, sends an env-var key to a caller-supplied base_url',
  keyflip_brain_propose: 'spends a paid LLM key on behalf of the caller',
  keyflip_history_audit: 'maps where secrets sit in the state history',
  keyflip_memory_audit: 'maps which keepsakes hold secrets',
  keyflip_memory_check_dir: 'reads an arbitrary directory named by the caller',
  keyflip_secrets_policy: 'the secret-finding policy (where secrets are expected)',
  keyflip_vault_status: 'external secret vault backend',
  keyflip_surfaces: 'detects every credential surface on the machine',
  keyflip_chains: 'maps every stored credential per account and how they depend',
  keyflip_context_read: 'reads the .keyflip/ project memory of any directory named by the caller',
  keyflip_rules_show: 'reads the AI rule files (CLAUDE.md, AGENTS.md, ...) of any directory named by the caller',
  keyflip_checkpoint_list: 'reads the git state and checkpoints of any directory named by the caller',
  keyflip_checkpoint_latest: 'reads the git state and latest checkpoint of any directory named by the caller',
  keyflip_ctxsync_status: 'reads the context-sync policy of any directory named by the caller',
  keyflip_conv_image: 'returns a picture from a conversation, and no masker can read what it shows',
  keyflip_conv_why: 'reads the git history of any directory named by the caller',
  keyflip_handoff: 'reads .keyflip/ of any directory named by the caller and returns it as one prompt',
  keyflip_policy_check: 'runs git in any directory named by the caller',
});

// Tools whose answer holds what a tool was given or what it printed: files that agents wrote, transcripts as they are,
// pictures. Over HTTP they are closed, also by their exact name, unless the server was started with --tool-content.
const TOOL_CONTENT = new Set([
  'keyflip_conv_writes',
  'keyflip_conv_image',
  'keyflip_sessions',
  'keyflip_sessions_export',
  'keyflip_foreign_export',
  'keyflip_handoff',
  'keyflip_chat',
  'keyflip_rules_show',
  'keyflip_rules_emit',
  'keyflip_context_read',
  'keyflip_job_run',
  'keyflip_fanout',
  'keyflip_swarm_run',
  'keyflip_swarm_results',
]);

// The read-only tools someone has looked at for remote use: nothing they return is a credential, an unmasked
// conversation or a place of secrets, and they read no path, URL or key the caller names. A read-only tool in neither
// list is NOT exposed by `readonly` or `all`, so a tool added to mcp.js stays closed until it is put in one of them
// (a test names every tool that is in neither).
const REVIEWED = new Set([
  'keyflip_status',
  'keyflip_list',
  'keyflip_instances',
  'keyflip_switch_plan',
  'keyflip_providers',
  'keyflip_provider_catalog',
  'keyflip_resume_command',
  'keyflip_conv_list',
  'keyflip_conv_show',
  'keyflip_conv_search',
  'keyflip_conv_context',
  'keyflip_conv_status',
  'keyflip_conv_writes',
  'keyflip_cowork',
  'keyflip_doctor',
  'keyflip_usage_history',
  'keyflip_backups',
  'keyflip_skills',
  'keyflip_skill_agents',
  'keyflip_proxy_status',
  'keyflip_cooldowns',
  'keyflip_proxy_routes',
  'keyflip_proxy_explain',
  'keyflip_tiers',
  'keyflip_consolidate_plan',
  'keyflip_gateway_status',
  'keyflip_mcpreg_list',
  'keyflip_links',
  'keyflip_autoswitch_plan',
  'keyflip_groups',
  'keyflip_budget_status',
  'keyflip_budget_keys',
  'keyflip_shell_init',
  'keyflip_audit_log',
  'keyflip_cost_status',
  'keyflip_cost_predict',
  'keyflip_cost_by_project',
  'keyflip_cost_rates',
  'keyflip_cost_prices',
  'keyflip_route_list',
  'keyflip_route_explain',
  'keyflip_cache_status',
  'keyflip_config_list',
  'keyflip_config_get',
  'keyflip_codexbar',
  'keyflip_provider_usage',
  'keyflip_agents',
  'keyflip_pii_scrub_text',
  'keyflip_threads',
  'keyflip_sessions_archived',
  'keyflip_recall',
  'keyflip_memory',
  'keyflip_history',
  'keyflip_quota',
  'keyflip_usage_panel',
  'keyflip_exceptions',
  'keyflip_retention',
  'keyflip_jobs',
  'keyflip_policy_list',
  'keyflip_license_status',
  'keyflip_pools',
  'keyflip_pools_pick',
  'keyflip_state',
  'keyflip_pace',
  'keyflip_run_list',
  'keyflip_run_status',
  'keyflip_ledger_query',
]);

// Own keys only: a plain-object lookup would call 'toString' or 'constructor' denylisted.
function isDenied(name) {
  return Object.hasOwn(DENYLIST, name);
}

// A read-only tool nobody has put in one of the two lists yet.
function isUnreviewed(t) {
  return isReadOnly(t) && !isDenied(t.name) && !REVIEWED.has(t.name);
}

function isReadOnly(t) {
  return !!(t && t.annotations && t.annotations.readOnlyHint === true);
}

// -> { names: Set<string>, spec: string, warnings: string[] } or throws on an unknown token. `tools` is mcp.TOOLS.
// `opts.noToolContent`: for the remote server without --tool-content.
function resolve(tools, spec, opts) {
  const closed = (/** @type {string} */ name) => !!(opts && opts.noToolContent) && TOOL_CONTENT.has(name);
  const raw = spec == null || spec === '' ? 'readonly' : String(spec);
  const byName = new Map();
  tools.forEach(function (t) {
    byName.set(t.name, t);
  });
  const names = new Set();
  const warnings = [];
  const tokens = raw
    .split(',')
    .map(function (s) {
      return s.trim();
    })
    .filter(Boolean);
  if (!tokens.length) throw new Error('--tools: empty list');
  tokens.forEach(function (tok) {
    if (tok === 'readonly') {
      tools.forEach(function (t) {
        if (isReadOnly(t) && REVIEWED.has(t.name) && !isDenied(t.name) && !closed(t.name)) names.add(t.name);
      });
    } else if (tok === 'all') {
      tools.forEach(function (t) {
        if (!isDenied(t.name) && !isUnreviewed(t) && !closed(t.name)) names.add(t.name);
      });
    } else if (byName.has(tok) && closed(tok)) {
      throw new Error("--tools: '" + tok + "' returns the content of tool calls; add --tool-content to send that out");
    } else if (byName.has(tok)) {
      names.add(tok);
      // The documented escape hatch stays, but nobody opens a credential-surface tool by accident.
      if (isDenied(tok))
        warnings.push(
          "--tools: '" +
            tok +
            "' is on the remote denylist (" +
            DENYLIST[tok] +
            '); exposed because it is named exactly',
        );
      else if (isUnreviewed(byName.get(tok)))
        warnings.push(
          "--tools: '" + tok + "' has not been reviewed for remote use; exposed because it is named exactly",
        );
    } else {
      throw new Error("--tools: unknown tool or set '" + tok + "' (use readonly, all or exact tool names)");
    }
  });
  return { names: names, spec: raw, warnings: warnings };
}

export { DENYLIST, REVIEWED, TOOL_CONTENT, resolve, isReadOnly, isDenied, isUnreviewed };
