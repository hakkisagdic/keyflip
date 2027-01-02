# Remote MCP (`keyflip mcp --http`)

keyflip's MCP server normally runs over stdio, started by an agent on the same machine. `keyflip mcp --http`
serves the same tools over the MCP **Streamable HTTP** transport so a remote client (for example a Claude
custom connector) can reach it through a tunnel or reverse proxy you put in front. Login is mandatory.

## What it is

- One endpoint, `/mcp`: `POST` JSON-RPC, answered as `application/json` (or a single `text/event-stream`
  event when the client accepts only a stream). `initialize` returns an `Mcp-Session-Id`; every later
  request must carry it. `DELETE /mcp` ends a session. There is no server-initiated stream (`GET` is 405).
- At most 200 sessions are kept, and one idle for 24 h ends. Past 200 the session used least recently is
  dropped, so a burst of `initialize` calls cannot push out a session that is in use. Sessions live in memory:
  after a restart of the server an old session id gets 404, which tells the client to `initialize` again. Logins
  (access and refresh tokens) are on disk and survive it.
- Protocol versions 2025-11-25, 2025-06-18, 2025-03-26 and 2024-11-05. `initialize` settles the version, whatever its
  `MCP-Protocol-Version` header says; a later request that names another version gets 400. A client of the
  2026-07-28 revision, which has no `initialize`, takes that 400 as the sign to fall back to it.
- Calls run one at a time, in order, across all sessions (as on stdio: tools change the same accounts and
  config). A call that has not finished after 5 minutes is answered with an error and may still finish on the
  server. Until it has, read-only tools keep working and a call that may change accounts or config is refused
  at once with the error `-32000` (`not run: ...`), so two changes never overlap. Restart the server when a
  call never ends.
- The JSON-RPC dispatch is the same function the stdio server uses. What a tool answers is then masked and has a largest
  size (see [Which tools are exposed](#which-tools-are-exposed)).
- It listens on `127.0.0.1` only. A request whose `Host` is not an allowed host, or whose `Origin` (when
  sent) is not an allowed origin, is refused with 403 (DNS-rebinding guard).
- Every `/mcp` request needs `Authorization: Bearer <token>`. Without one: 401 and
  `WWW-Authenticate: Bearer resource_metadata="<base>/.well-known/oauth-protected-resource"`.

## Login

keyflip is its own single-user OAuth 2.1 authorization server:

| Endpoint | Standard |
| --- | --- |
| `/.well-known/oauth-protected-resource` | RFC 9728 (also with `/mcp` at the end) |
| `/.well-known/oauth-authorization-server` | RFC 8414 |
| `/register` | RFC 7591 dynamic client registration (public clients only) |
| `/authorize` | password page; PKCE `S256` required; `redirect_uri` must match the registered one |
| `/token` | `authorization_code` and `refresh_token`; access tokens live 1 hour, refresh tokens rotate |
| `/revoke` | RFC 7009 |

- Redirect URIs must be `https`, or `http` to a loopback host. The one in the sign-in request must be a registered one,
  character for character; only for `http` to a loopback host may the port differ (RFC 8252 7.3), because Claude Code
  listens on another port at every sign-in.
- Registration is open to anyone who can reach the server, so nothing is redirected before the right password: a bad
  sign-in request is answered with an error page. The page names the host you go back to after sign-in. Type the password
  only when you started the sign-in yourself and that host is your client's (`claude.ai` for a Claude connector).
- At most 50 clients are kept. Past that a client with no live login is dropped, the oldest one of the source that
  registered the most, so one stranger's registrations push out their own and not the one you are signing in with. Many
  sources at once (50 different addresses, or IPv6 /64s) can still push it out; then start the sign-in again.
- Authorization codes are one-use and live 60 seconds.
- A refresh token is spent on use. Presenting a spent one again revokes every token of that login.
- Changing the password (`keyflip mcp passwd`) ends every OAuth login made with the old one.
- Wrong passwords back off per source: 5 free tries, then a wait of 30 s that doubles with every further
  failure, up to 1 h. A source that waits is refused with 429 even when it types the right password;
  every other source is not affected, and a correct password clears the source's count. The 20th
  wrong password from any sources within 15 minutes, and every attempt after it, is also slowed (1 s, then
  1 s more per further failure, at most 5 s) but not locked out: a lock that wrong passwords can set would
  let an attacker keep the owner out.
  Every attempt is counted before the password is checked, and at most 2 password checks run at once; the
  others wait. At most 50 attempts wait at the same time (delayed or queued); one more is refused with 429
  and `Retry-After`, and is not counted as a failure, because its password was never checked.
- An IPv6 client counts as its /64, because one subscriber gets a whole /64: by address one stranger would have endless
  tries and could fill the waiting places.
- The source is the socket address, and that is the proxy itself when a tunnel or proxy sits in front, so
  all remote clients would share one source and one lock. Start the server with `--trust-proxy` to charge
  each client separately: for a connection from loopback (the only peer the server accepts from a proxy
  on this machine), the source is the LAST `X-Forwarded-For` entry, the one the local proxy adds, and only
  when that entry is an IP address; otherwise it is the socket address. Entries sent by the client come
  earlier in the header and are ignored, a header on a connection that is not from loopback is ignored,
  and without `--trust-proxy` the header is never read. Use it only behind a proxy that sets or appends
  `X-Forwarded-For` itself. Tailscale Serve and Funnel set it to the address of the client and drop what the client sent
  (`addProxyForwardedHeaders` in Tailscale's `ipn/ipnlocal/serve.go`), so use `--trust-proxy` behind them: without it
  five wrong passwords from any stranger make you wait too. To see it on your own machine, type a wrong password once
  from a phone on mobile data: the `mcp-http login failed ip=` line in keyflip's action log must show the phone's public
  address, not `127.0.0.1`.
- The login password is hashed with scrypt N=2^17 (128 MiB, about 0.2 s). A password set by an older
  build keeps its own cost and still works.

For command-line clients there are static bearer tokens: `keyflip mcp token new [--name <label>]` prints a
token once; `keyflip mcp token list` shows ids and labels; `keyflip mcp token revoke <id>` ends it at once.

State lives in `<keyflip config dir>/mcp-remote/` (`auth.json` written by the CLI, `oauth.json` written by
the server), both mode 0600. Only the scrypt hash of the password and SHA-256 hashes of tokens are stored.
The directory is in keyflip's secret set: never versioned, backed up or synced.

## Setup

1. Set the login password (read from the terminal, nothing is echoed; at least 12 characters):

   ```bash
   keyflip mcp passwd
   ```

   Until a password exists, `keyflip mcp --http` refuses to start.

   With `security.touchId` on, this step, `mcp token new` and every start of the server ask for Touch ID or the Mac
   password. A server that launchd starts cannot ask, so it does not start then.

2. Start the server, naming the public URL your tunnel or proxy will serve:

   ```bash
   keyflip mcp --http --port 8797 --public-url https://<your-host> --trust-proxy
   ```

   (`--trust-proxy` when the proxy in front sets `X-Forwarded-For`, as Tailscale Funnel does; see Login above.)

   `--public-url` sets the issuer and resource URLs in the metadata and allows its host. Add more hosts with
   `--allow-host <host>` and browser origins with `--allow-origin <origin>` (both repeatable). Without
   `--public-url` the server only answers as `http://127.0.0.1:<port>`.

3. Put an HTTPS tunnel or reverse proxy in front that forwards `https://<your-host>/` to
   `http://127.0.0.1:8797/` and keeps the `Host` header. keyflip does not configure it. Name the port in
   `--public-url` when it is not 443.

4. In the client, add the connector URL `https://<your-host>/mcp`. The client registers itself, opens the
   sign-in page, and you type the password.

For a CLI client: `keyflip mcp token new --name laptop`, then send `Authorization: Bearer <token>`.

The server stops on Ctrl-C (SIGINT) or SIGTERM. Run it under your own service manager if it should stay up.

## Which tools are exposed

`--tools` takes a comma list:

- `readonly` (default): the tools whose annotations say `readOnlyHint: true` and that were reviewed for remote use
  (`REVIEWED` in `src/mcpexpose.js`), so not the denylist below. A read-only tool added later is on neither list and
  stays closed until it is put on one.
- `all`: every tool, mutating ones included, still minus the denylist and minus read-only tools nobody has reviewed. Those
  are never opened by `all`; they are reachable only by their exact name.
- an exact tool name: that tool, whatever its annotations. This is the only way to expose a mutating tool
  next to `readonly`, or a denylisted tool: `--tools readonly,keyflip_refresh`.

The tools that change the Claude account (`keyflip_switch`, `keyflip_next`, `keyflip_autoswitch_tick`,
`keyflip_fleet_switch`, and `keyflip_fleet_push` with `apply`) are refused over HTTP even when they are named and
whatever `mcp.accountSwitch` says. So are installing the autoswitch service and changing the settings that decide when it
moves. One way stays: a tool that starts commands, such as `keyflip_run_start`, can start `keyflip <account>` too, and
keyflip cannot tell which command does that. Expose such a tool (`--tools all`, or its name) only to a client that may do
anything your user may do here.

A tool outside the set is missing from `tools/list` and a call to it answers `unknown tool`. Over HTTP,
`redact: false` is refused, and so is `answer: true` of `keyflip_recall` (it spends a model call).

**What tools were given and what they printed is not sent.** A remote client reads what people and models wrote. Of a tool
it gets the name and how long the text was: `[tool content, 1234 characters, not sent to a remote client]`. This holds for

- the output of a tool, also of a command typed at the prompt (`! ls`), in `keyflip_conv_show`, `keyflip_conv_search`,
  `keyflip_conv_context` and the timeline of `keyflip_threads`; a chat that begins with one gets its title from what
  the person wrote, or none, and `keyflip_conv_export` names its file so;
- what an app puts around the words of a person: a selected text or an open file of the editor (`<ide_selection>`), reminders,
  the output that a command file or a hook brings in. The words of the person stay;
- what a sub-agent was told to do, for a tool started it, and what a hook or a notice of the app put in. Its answers stay;
- pictures: only their label is sent, and of one that a tool made nothing is told. `keyflip_conv_search` with `images: true`
  is refused, because it finds a picture by what it shows;
- the result and the error of a job (`keyflip_jobs`), and every field named like an output (`stdout`, `stderr`, `output`,
  `tool_input`, `diff`, ...);
- errors: the client gets what keyflip says of a failure, one line of at most 300 characters, not what a program printed;
- a field that holds a command line (`command`, `cmd`, `args`, `argv`, `entrypoint`, also as a list), and a permission
  rule of Claude Code: the client gets the program and what is known to be harmless: one-letter options, a short list of
  long ones, a method after `-X`, a number after `--port`. Commands of keyflip itself are shown whole. Of `env` and
  `headers` only the names are shown;
- the tools that answer with nothing else (`TOOL_CONTENT` in `src/mcpexpose.js`: `keyflip_conv_writes`, `keyflip_conv_image`,
  `keyflip_sessions`, `keyflip_sessions_export`, `keyflip_foreign_export`, `keyflip_handoff`, `keyflip_chat`,
  `keyflip_rules_show`, `keyflip_rules_emit`, `keyflip_context_read`, `keyflip_job_run`, `keyflip_fanout`,
  `keyflip_swarm_run`, `keyflip_swarm_results`), and `raw: true` of the conversation
  tools. They are refused, also when `--tools` names them.

`keyflip mcp --http --tool-content` sends all of this after all, masked like any other text. It is a word on the command line
of the server, off by default, so nobody can switch it on from outside. No mask knows every secret that a command can hold or
print: use it only when everyone who can sign in may see what your tools saw. The same holds for a tool that acts
(`--tools all`, or its name): who can start a command with `keyflip_run_start` can read what it reads.

A conversation index of an older keyflip does not say which text a tool wrote. Until `keyflip conv index` has read such a
chat again (the next run does it by itself), a remote client finds no text of it in a search and sees no title; a chat whose
file is gone stays closed for remote clients.

Every string that is sent is masked before it leaves: known secret shapes everywhere, values of fields named like a
credential, and in free text (conversations, prompts, notes, log lines) also what follows a password's or token's name and
what looks like a key. That includes the value of an option or a variable named like a secret (`--access-token V`, `X_KEY=V`,
`$env:X_KEY="V"`), also in JSON and YAML; `--key-file path`, `--max-tokens 4096` and `sort_key=name` stay. E-mail
addresses are cut to `o…@example.com`; use the account's name to refer to it. A text is masked before it is cut
(`max_chars`, `budget`, titles, previews, snippets, the pieces of a long turn) and before a format is made of it, and `grep`
of `keyflip_audit_log`, `search` of `keyflip_conv_list` and `keyflip_cowork`, `query` and `path` of `keyflip_conv_writes`,
`cwd` of the conversation tools, and a title given to `keyflip_conv_show` or `keyflip_threads` look at the masked text only.
Where a text was stored cut, the beginning of a key is masked by its prefix (`ghp_`, `sk-`, `AKIA`, ...), however short it is.
Nothing tells whether a title was cut, so the end of every title is read this way: a last word that only begins like a key
(`ACL`), or the port at the end of a URL, is masked too, and a search in titles does not find it.

**What masking promises.** In what people and models wrote, keys and tokens of a known shape, e-mail addresses, and values
that a name gives away are masked. It is no full guarantee: a password that nothing names, like the last word of
`vault login …` in a message, stays readable. Do not open the server to anyone who may not read your chats. Phone numbers, names, postal addresses
and ID numbers are not. The slug of a thread is shown as it is, because you address the thread with it. Without `slug` it is
made from the title, so do not name a thread after a private value.

Masking keeps a remote reader from reading a masked value. It does not keep someone who
already knows or guesses a whole value from confirming it. A guess can be confirmed in these ways:

- The word search of `keyflip_conv_search` and `keyflip_conv_context` (`lexical`, and its part of `hybrid`). It shows a hit
  only for words that stand in the masked text, but it looks them up in an index of the unmasked text. A guess that is right
  can change the order of the other hits, set `partial`, or make the answer slower. The index holds single words, split at
  every character that is no letter or digit, so a value of several words (`red-apple-tree`) can be confirmed word by word. A
  part of a word finds nothing, and near spellings are not searched for a remote client.
- A search by meaning: `semantic` and `hybrid`, `rerank`, `images`, and `semantic` of `keyflip_recall`. It compares the
  query with the unmasked text (`images`: with the picture), so the order of the hits can depend on what is masked.
- The `account` filter of the conversation tools: it takes the whole name of an account, also when that is an e-mail address.

No search gives a remote client a numeric `score`, because it would tell how near a guess is.

**`partial: true`** in the answer of a search means that a reading limit was reached: there can be more, also when the
answer is empty. Ask again with a filter (`since`, `cwd`, `app`, `path`) or a rarer word. The limits: the word search reads
at most 200 matching pieces beyond the page (a hybrid or reranked search reads a wider page), and with `mine` at most 5,000
conversations; a search by meaning in conversations reads the nearest pieces, 20 for each hit of the page and at least 50,
five times as many with `mine`, but no more than its prefilter hands on (`conv.bitsCandidates`, by default at least 3,000),
and says `partial` when they did not fill the page; `keyflip_conv_writes` looks at some 5,000,000 characters, in the order of
the paths, whatever the query is; `grep` of `keyflip_audit_log` reads the newest 256 KB of the log and says `truncated` as well. `keyflip_conv_list`,
`keyflip_cowork`, `keyflip_threads` and `keyflip_recall` have no such limit.

An answer holds at most 500,000 characters, a batch in all about as much. A longer one is cut and says so in
`answerTruncated`, or at the end of its text: ask for less with a lower limit, a filter or one item.

`keyflip mcp --tools <spec>` narrows the stdio server the same way; without the flag stdio still exposes every
tool, but the flag with an empty value (`--tools ''`, `--tools=`, or `--tools` as the last word) means `readonly`
on both transports (never "everything").
Naming a denylisted or unreviewed tool exactly prints a `warning:` line on stderr and exposes it.

Every flag that takes a value (`--tools`, `--port`, `--public-url`, `--allow-host`, `--allow-origin`,
`--name`) also accepts the `--flag=value` form, with the same meaning: `--tools=all` is `--tools all`, and an
empty `--tools=` is `readonly`. Only `--allow-host` and `--allow-origin` may be repeated.

Everything after `keyflip mcp` is read strictly. These are refused with a usage error (exit 2), never ignored:
an unknown flag or extra word, a flag the chosen form does not use (`--port` without `--http`), two forms at
once (`--http --register`), a repeated flag, a missing or empty value (other than for `--tools`), a value that
starts with `--`, and a switch with a value (`--http=1`, `--trust-proxy=yes`,
`--tool-content=yes`).

Each remote call writes one line to keyflip's action log (`<config dir>/logs/keyflip.log`): time, client id
and tool name. Arguments are never logged. Control characters in a logged value (CR, LF, ...) are written
as `\uXXXX`, so a tool name cannot add a line of its own. Logins, failed logins, lockouts, registrations and revocations
are logged too. What needs no login (registrations, failed and refused logins) writes at most 20 lines of each kind an hour;
the rest is one line with their number (`mcp-http login failed: 312 more since ...`), so a stranger cannot fill the disk.

### Denylist: read-only tools that `readonly` does not expose

| Tool | Why |
| --- | --- |
| `keyflip_kiro_apikey_list` | enumerates API-key references (Keychain service names, presence, length) |
| `keyflip_kiro_apikey_test` | uses a stored API key and spawns kiro-cli with it |
| `keyflip_verify` | reads every stored token, cookie and refresh token back (credential surface) |
| `keyflip_health` | login state of every credential surface (OAuth, cookies, API keys, SSO) |
| `keyflip_chatgpt` | reads the Codex/ChatGPT auth.json token claims (credential surface) |
| `keyflip_chatgpt_backups` | lists credential-file snapshots and the names to restore them |
| `keyflip_commandcode` | reads the Command Code auth.json (credential surface) |
| `keyflip_cli_surface` | reads seven CLIs credential files (credential surface) |
| `keyflip_launch_cmd` | reveals the isolated credential directories of each profile |
| `keyflip_provider_models` | sends a stored provider API key to the network |
| `keyflip_test_provider` | sends a stored provider API key to the network and spends a request |
| `keyflip_speedtest` | probes provider endpoints from this machine on behalf of the caller |
| `keyflip_sessions` | returns transcript previews and search snippets without secret masking |
| `keyflip_sessions_export` | returns a full transcript without secret masking (keyflip_conv_show masks) |
| `keyflip_foreign_export` | reads an arbitrary file path named by the caller |
| `keyflip_chat` | reads claude.ai with the stored browser session cookie |
| `keyflip_browser_status` | reads browser login cookies |
| `keyflip_fleet_status` | reads a caller-named passphrase file |
| `keyflip_fleet_keys` | fleet signing-key trust state; reads a caller-named passphrase file |
| `keyflip_fleet_discover` | listens on the local network (LAN reconnaissance from outside) |
| `keyflip_swarm_results` | reads a caller-named passphrase file |
| `keyflip_team_members` | credential pool; reads a caller-named passphrase file |
| `keyflip_share` | builds an import link that can carry a provider API key |
| `keyflip_sync_test` | reads a caller-named password file and sends it to a caller-named URL |
| `keyflip_notify_status` | webhook URLs are bearer secrets |
| `keyflip_llm` | with probe, sends an env-var key to a caller-supplied base_url |
| `keyflip_brain_propose` | spends a paid LLM key on behalf of the caller |
| `keyflip_history_audit` | maps where secrets sit in the state history |
| `keyflip_memory_audit` | maps which keepsakes hold secrets |
| `keyflip_memory_check_dir` | reads an arbitrary directory named by the caller |
| `keyflip_secrets_policy` | the secret-finding policy (where secrets are expected) |
| `keyflip_vault_status` | external secret vault backend |
| `keyflip_surfaces` | detects every credential surface on the machine |
| `keyflip_chains` | maps every stored credential per account and how they depend |
| `keyflip_context_read` | reads the .keyflip/ project memory of any directory named by the caller |
| `keyflip_rules_show` | reads the AI rule files (CLAUDE.md, AGENTS.md, ...) of any directory named by the caller |
| `keyflip_checkpoint_list` | reads the git state and checkpoints of any directory named by the caller |
| `keyflip_checkpoint_latest` | reads the git state and latest checkpoint of any directory named by the caller |
| `keyflip_ctxsync_status` | reads the context-sync policy of any directory named by the caller |
| `keyflip_conv_image` | returns a picture from a conversation, and no masker can read what it shows |
| `keyflip_conv_why` | reads the git history of any directory named by the caller |
| `keyflip_handoff` | reads .keyflip/ of any directory named by the caller and returns it as one prompt |
| `keyflip_policy_check` | runs git in any directory named by the caller |
