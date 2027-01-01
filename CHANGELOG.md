# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- **A backup of the conversation index that can be put back (FAB-3638, `src/convbackup.js`, `src/cli.js`, `src/config.js`, `src/doctor.js`).** The index is left out of `keyflip backup` on purpose, so it was one copy on one disk. With `conv.backupDir` set, index runs copy it once a day with its pictures, attached files, pulled chats and archived sessions; unchanged files are shared between backups. `keyflip conv backup` makes one now, `--list` names them, `--check` tries one out where it lies, and `keyflip conv restore [<name>] --confirm` puts one back and keeps the index it replaces. `keyflip doctor` and `conv status` say when the last one is late. A backup does not pass a loss on (`src/convloss.js`): a shared copy that went bad is found and copied again, a file that went bad in the index does not replace the good copy, and a backup that lacks what an older one holds says so and keeps that one until `--accept-loss`. A restore takes the newest that lost nothing, replaces damaged files from the other backups or the index in place, and adds what only newer ones hold. `test/convbackup-trial.test.js` plays twelve bad days and counts the lines that are missing afterwards: none.
- **A Claude Code session that stopped at a usage limit can go on after the switch (FAB-4800, `src/limitresume.js`, `src/pacecli.js`, `src/config.js`, `plugin/keyflip/hooks/hooks.json`).** An open terminal session uses the new account from its next request on. One that waits at a limit sends none: it sees the changed login, ends its own wait and stands until somebody writes. With `pace.resumeAfterSwitch` on (default off) the plugin's second `StopFailure` hook waits in the background for the switch and wakes the session, with one notice and a `limit.resume` line in the ledger. A session that works is never touched, a wait that you cancelled stays cancelled, and a session goes on at most twice in five hours and never on an account at whose limit it stopped. It goes on only while it still shows the conversation that stopped, not for a limit that only a subagent met, and not where `autoContinueAtUsageLimit` is off in any settings that hold for it, `--settings` included. A session that was started with a login of its own is left alone, two saved copies of one account count as one, and a limit of the new account that comes in right after the switch is waited out like any other.

### Fixed

- **A damaged saved Kiro login names the program to sign in to (FAB-3513, `src/kiro.js`, `src/savedlogin.js`).** A switch to an account whose saved IDE login is damaged was refused with a command that saved the CLI login alone and could not mend it. When the disk is full while the first of two logins is written, the message no longer names the second account.
- **The word filter no longer masks clean words of the family of sıklık and sıkılaşmak (FAB-3638, `src/profanity-tr.json`).** With an ending, or written without the Turkish letters (`sıklığı`, `sikligi`, `sikilastirma`, `sikistirma`, `sikayet`), they were taken for a swear word, and searches did not find them. The next `keyflip conv index` reads every conversation once under the new list; only pieces whose text changes are embedded again.
- **A chat that its app empties or cuts short stays in the index, and `keyflip conv verify` looks at chats whose source is gone (FAB-3638, `src/convindex.js`, `src/convverify.js`, `src/cli.js`).** A chat whose file was still there with less in it lost its row, its words and what its tools printed at the next `keyflip conv index`, while one whose file was deleted kept them. Both are kept now, with `conv.keepDeleted` on, also when the shorter chat goes on with new messages (`src/convkeep.js`): what its source no longer has stays between what it has. `keyflip conv verify` said nothing about the files of a chat that only the index has: a lost chunk file, picture or raw file of one is named now, and `--deep` names what is there but damaged.
- **What you attach in the other apps stays too (FAB-3638, `src/convimages.js` and the readers of the apps).** Pictures and files pasted into Droid, opencode, Cursor, Copilot CLI, VS Code chat, Grok CLI, Command Code and Kiro IDE are labelled in the text and kept in the image store, and so are the files of a Slack day when the export has them beside the days. A path in a message is followed only inside the app's own folder, never into your projects; a file that is only named there gets a label that says "not embedded". opencode's sub-agent sessions and the sessions Codex moved to `archived_sessions` are read as well. Run `keyflip conv index --force-images` once for the chats that are indexed already. The fields of opencode, Copilot CLI and VS Code are those of their published types; those of the other apps are what is known of them. None was checked on a real install yet.
- **The index keeps what was missing when the app's own files are gone (FAB-3638, `src/transcript.js`, `src/convimages.js`, `src/conversations.js`).** Words typed behind a slash command, and words sent to Claude Code while it was at work, were in no message: they are now. A PDF or another attached file of Claude Code, Cowork and Codex is stored beside the pictures and labelled in the text, and so are pictures that a tool gave to Codex. What a Codex message has beyond 200,000 characters goes into the raw layer. Run `keyflip conv index --force-images` once for the chats that are indexed already; only changed pieces are embedded again.
- **A damaged `meta.json` no longer loses conversations (FAB-3638, `src/convindex.js`, `src/convverify.js`).** With `raw/meta.json` cut, no run wrote the tool outputs again and `conv verify` stayed green; its rows are now made from the raw files. An index run keeps the `meta.json` it replaces as `meta.json.prev`, and a cut one is read from there, so chats whose files are deleted stay. The same holds when the file is gone or empty. When the end of a raw file is lost with it, or the list of what a raw file held, the next run writes these tool outputs again from the chat; they were taken for stored, and `conv verify` was green. `conv verify` also notices a missing file of the raw layer, and the next `conv index` writes it again.
- **The vector files of a model you no longer use can go (FAB-3638, `src/convindex.js`, `src/cli.js`).** With the second model complete and set, search, `conv status` and the index job went on without them, but as soon as no model was set, `conv index --embed` began to fill the index with the default bge-m3 again. It now embeds nothing then and says which settings to make; the text is still indexed, and a model that is set by name is built as before.
- **`conv search --rerank` orders by both opinions (FAB-3638, `src/convrerank.js`, `src/config.js`).** The reranker reads the best 15 hits (`conv.rerankCandidates`, was 50), and the order shown is the fusion of the search order and its own, as measured: 0.72 to 0.82 right at the first place, in about 4 seconds. Hits it did not read follow in the search order. Any server of this machine that scores each piece fits `conv.rerankUrl`, a classifier too.
- **A change history that stands still is said (FAB-4800, `src/vcs.js`, `src/cli.js`, `src/doctor.js`, `src/mcp.js`).** A git that was killed leaves its lock file (`.git/index.lock`) in keyflip's folder; every entry after it was skipped without a word, so `keyflip history`, `undo` and `restore` knew nothing of the changes since. A command whose change could not be recorded now says so on stderr and in keyflip.log, `keyflip history` and `keyflip versioning` show it, and `keyflip doctor` names the lock file and the age of the last entry. A lock that is older than the last start of the computer and more than a day old is moved aside inside `.git`; any other one is left for a person. After more than an hour without entries, `keyflip undo` does not take back the entry that holds everything since.
- **Three cases around a switch at a usage limit (FAB-4800, `src/pacecli.js`, `src/limitresume.js`, `src/appsignin.js`).** The limit of a session that was started with a login of its own was put on the live account, which then rested or was switched away from; now it is not counted. A session that waits looks at the mark of an account again when a second switch comes before its first look. And with `desktop.switchWithoutKeychain` on, the app's account is still told when the app has logged more than 2 MB about other things since its last line about it.
- **A semantic or hybrid conversation search uses the other vector store when its embedding server gives no query vector (FAB-3638, `src/convindex.js`, `src/cli.js`, `src/mcp.js`, `src/config.js`).** With vectors of two models in the index, a stopped server meant a search by words only, although the other model's vectors were there. With `conv.searchSpace` = `auto` the search now asks the server of the other store once and answers from that store, for the raw layer too. The other store needs vectors for at least half of the main layer's chunks. A query that was meant for a server on this machine never goes to another computer, and one that may not leave the machine is not tried again. When the second server fails too, the search ranks by words and gives the reason of the first one. With `build` or `legacy` there is no second try. The result has `semanticFallback` (`from`, `to`, `reason`), also in `--json` and in `keyflip_conv_search` and `keyflip_conv_context` (a remote client gets the `reason` only); `conv search` prints one line, and `conv status` names the store that would step in (`searchSpace.fallback`). One search asks each server for the query vector once, also with `--raw`, which asked twice before. A refused connection costs nothing noticeable; a server that hangs costs its whole time limit (30 seconds) in every search, as before, and the second one has the same limit.
- **A chat that a remote client asks for as JSON can be parsed (`src/remotemask.js`, `src/mcp.js`).** Over `keyflip mcp --http`, `keyflip_conv_show` with `format: json` gave a text in which the number of masked secrets was masked itself, and no JSON reader takes that. The chat is now masked value by value before it is written as JSON. A chat longer than `max_chars` is still cut, and says so in `truncated`.
- **A remote client no longer gets what tools were given and what they printed (FAB-5767, `src/remoteview.js`, `src/remotemask.js`, `src/commandmask.js`, `src/mcp.js`, `src/mcphttp.js`, `src/mcpexpose.js`, `src/convindex.js`, `src/conversations.js`, `src/threads.js`, `src/sessions.js`, `src/orchestrator.js`, `src/cli.js`).** Over `keyflip mcp --http` a tool's input and output is now a note with its length, in the conversation tools, the job list, the timeline of a thread and in errors. Of a field that holds a command line only the program and options that are known to be harmless are shown, and of `env` and `headers` only the names. Tools that answer with nothing else, and `raw: true`, are refused. `keyflip mcp --http --tool-content` sends it after all; it is off by default and cannot be switched on from outside. The rules that looked for programs in free text are gone; what people and models wrote is still masked for keys of a known shape, e-mail addresses and values that a name gives away, which is no full guarantee. The next `keyflip conv index` reads every chat once more, because an index of an older version does not say what a tool wrote; vectors of unchanged text are kept. Until then a remote client gets no text from an old row. A cut no longer goes through an emoji.
- **Indexing comes to an end on two kinds of text (`src/writeindex.js`, `src/profanity.js`).** With `conv.writes.enabled` on, a shell command with a single `&` (`server & npm test`, an unquoted URL with two parameters), or with `;`, `|` or `&` inside `(…)`, kept `keyflip conv index` busy forever. What stands behind the `&` is read as a command of its own now, and a `cd` in the background moves nothing else. A long run of single letters or digits (`x x x …`, a table of numbers) took minutes in the profanity filter; it takes well under a second now, and the same words are masked.
- **A switch keeps the newer login of the account it leaves, and no Claude login is written over unread (FAB-4800, `src/loginwrite.js`, `src/core.js`, `src/capturekeep.js`, `src/identity.js`, `src/session.js`, `src/login.js`, `src/oauth.js`, `src/transfer.js`, `src/migrate.js`, `src/longtoken.js`, `src/stores/`, `src/menu.js`, `src/tui.js`, `src/fleet.js`, `src/cli.js`, `src/mcp.js`).** The saved login can be newer than the live one, because a session or a job renewed it. It stays then, and the live one is kept in the dated backups. The same holds when you pick the account that is live already: a login that Claude has renewed since is saved and stays live, and a saved one that is newer, or that can be renewed when the live one cannot, is put back. The menu, `keyflip ui`, `keyflip <account>` and `keyflip_switch` no longer stop at "already active" before that. A full login that can be renewed is not replaced by a one-year token, also when it has run out. A saved login that cannot be read is not written over: the live one goes to the backups, marked as not confirmed, and the switch says so. When the live login cannot be read, it is read once more after a short wait; then the switch stops, replaces no login and says what to do. All writes of a Claude login, saved or live, now follow one rule in `src/loginwrite.js`: read what is there, copy it to the backups when it is saved nowhere else, then write. When it cannot be read or copied, nothing is written over it and the command says why; this holds for a switch, `add` (also `--token` and `--force`), `login` (also `--long-lived`), `import`, `restore-capture` and `migrate import`. `import` checks every login first and writes none when one of them is refused. A renewed login that cannot be saved goes to the backups, and keyflip says how to put it back. A credentials file that is there but cannot be read is an error now, not "no login". Which saved account is live is decided by the login itself, then the account id and the organization, then the e-mail in any letter case. When keyflip cannot ask the account server and does not know the login, `~/.claude.json` decides; when that file is wrong, so is the answer, and the saved login that gives way is in the backups. One account saved under two names is no doubt: the name that holds the live login gets it, else the first one. When the same e-mail is saved more than once and nothing tells which one it is, the likely one is shown as active, or none when an id says that it is another account; the live login goes to the backups only, also when you pick one of these accounts, and `keyflip add` saves nothing and names the accounts until you name one of them. A new sign-in (`login`, `login --long-lived`) follows the same rule: it is saved under its own organization, a third organization becomes a new account, and when it cannot be told apart keyflip asks for the name. An account that an older keyflip saved without its organization never takes a login that belongs to another saved account, and it counts as certain only when it cannot be one of the others. What the account server said about a login counts against an old `~/.claude.json`: `keyflip add` never saves it under the account that file still names. When such a stop comes after Claude was closed, `keyflip <account> --restart` opens it again.
- **A switch leaves the Claude in Chrome extension alone; the extension follows claude.ai by itself (FAB-648, `src/browser.js`, `src/browserswitch.js`, `src/browserplan.js`, `src/switchplan.js`, `src/cli.js`, `src/mcp.js`).** keyflip saved a copy of the extension's data for every account and put it back at a switch. The extension keeps its sign-in only in the memory of the running browser and signs in from the claude.ai session, so that copy brought no sign-in back and only undid the extension's own settings and permissions. Now a switch, `browser sync` and `browser capture` move the cookies only, and say in one line that the extension follows claude.ai and asks once for an account it has not seen before; `browser status` and `--dry-run` say the same for a profile that has it. keyflip cannot see whether the extension is signed in, and no text promises it any more. No release had the copying; it was only on `main`. In the JSON answers `extensions` (of a switch, `browser sync` and `browser capture`) and `extensionSnapshots` (of `browser status`) are gone, and `extension` of a browser in `keyflip_switch_plan` and `--dry-run --json` is now `true` or absent instead of `moves`, `no-snapshot` or `other-account`. Copies saved by such a version are not used any more; they hold sign-ins, and go with the account (`keyflip remove`) or with `reset --force`. keyflip does not touch the profile's own extension folders at all: a folder whose name ends in `.keyflip-bak` or `.keyflip-new`, left by a switch of such a version that was cut half-way, stays as it is. `browser sync` also quits a browser with several profiles once and opens it again once, after all of them are written; `keyflip_browser_sync` names the replaced logins it put aside (`asides`); and a saved browser session that cannot be read just now is not written over.
- **Four narrow cases after a switch that did not end well (FAB-3513, `src/lock.js`, `src/antigravity.js`, `src/surfacesteps.js`).** A guard file that keyflip could not remove (no free file handle) kept keyflip's lock until that process ended; the next try takes it away. When an agy login was written back and the keychain then gave no answer, the message said that it could not be put back; it says now that the keychain did not answer. While the keychain does not answer who is signed in to agy, a switch that was put off stays as it is, and no reading is stored under another account. A switch that was put off keeps the account it was meant for when that account's saved copy is removed, so it still ends when a person moves to a third account. A waiting agy switch also stays when the keychain falls silent only at the second look, under the lock. After a day it is dropped and the quota is read again before anything moves.
- **`keyflip reset` and `keyflip uninstall --purge` say so when something could not be deleted (`src/cli.js`).** A file in use, or a Keychain that refused, left saved logins behind while the command said that all keyflip data was deleted. Now it names what is left and ends with exit code 1; `--json` has `"wiped": false` or `"purged": false`, and `accountsDeleted` counts only the accounts that are gone.
- **A Kiro login takes the place of a saved one only when it is known whose it is (FAB-3513, `src/kiro.js`).** A saved account whose `meta.json` or login could not be read counted as not there, and the login in place went to another account or took the name of that folder. Now nothing is written then: the switch stops, `kiro capture` asks for a name, and the message names the file. What a saved login gives way to is copied to `<config dir>/kept-logins/` first, also with `kiro import --force`, and read back; when that fails, nothing is written. A capture whose login `kiro-cli` removes when it is asked about it saves nothing. A saved login that is there and may not be read is not written over either, also with a name or `--force`, and nothing else of that save is written; nor is a Kiro IDE login in place that cannot be read. A Kiro IDE login says nothing about its account, and the IDE can be on another one than the CLI. It used to go with the CLI account; now it is saved only to the account that has it, that is the only one, or that you name. `kiro capture` says so and `kiro switch` keeps the one it replaces aside; `keyflip kiro capture <name> --from <folder>` saves it. A login that `kiro-cli` renews is saved also when the usage service answers an error, when a switch goes back, and after `kiro status`. `kiro capture --ide-only` no longer asks `kiro-cli` whose login it is, since that speaks of the CLI login: without a name it asks for one. The first capture of both logins says that the IDE one names no account. A record that could be read only the second time no longer lets a login or an e-mail go to another account, and a switch to an account with a login that cannot be read changes nothing instead of moving the other one alone.
- **Saved agy logins follow the same rule (FAB-3513, `src/antigravity.js`, `src/savedlogin.js`).** `antigravity capture <name>` asked only `meta.json` whose login the name has. Where that was damaged or named no e-mail, another account was written over the only copy. The saved login is asked too now, what gives way is kept first, and one that cannot be read is not written over. `antigravity switch --force` keeps the login that it replaces when it is in no saved copy, also a newer one of the same account, and stops when the one in place cannot be read. Removing a Kiro or agy account names the older copies that stay.
- **No agy reading opens a sign-in page, and a removed account stays removed (FAB-3513, `src/agyusage.js`, `src/provusage.js`, `src/savedlogin.js`, `src/kiro.js`, `src/antigravity.js`).** `keyflip usage --providers`, the live quota and the MCP tool `keyflip_provider_usage` started agy without what keeps it from opening its sign-in page. A usage reading that was waiting for the Keychain could save the login of an account again that was removed meanwhile. `kiro remove` and `antigravity remove` left the unfinished copies of a run that was cut and a login that a switch had put aside for nobody; now they go when they are this account's, and all that stays is named with the reason. When the older copies cannot be listed, the account is not removed; it used to say so after the login was gone. After a removal that was cut, `kiro switch` uses the whole account or refuses with the reason, instead of moving the IDE alone. A switch that fails after it put the login in place aside says where that copy is, and no longer that nothing was changed. `kiro import --force` says where the login of before is. The Gemini CLI is asked for its usage in the same way: with no input, and with an `open` that refuses. The switches that keyflip makes by itself when an account is spent (Kiro, Codex, Qoder, Antigravity) hold keyflip's lock as yours do, and wait for the next check when another keyflip has it: an account removed meanwhile stays removed. A command line tool that gives no answer in time is ended together with what it started. A Keychain write for agy ends after a minute, a lock that a full disk kept from being let go is tried again, and an agy switch that was put off is dropped when you have moved agy to another account since.
- **`keyflip undo` and `keyflip restore` name a held git lock on a Mac in any language (`src/vcs.js`).** keyflip reads git's own words, and on a Mac set to Turkish git translated them: a held `index.lock` was told as "a file was changed since the last entry". Git is now always asked in English.
- **`keyflip conv forget` and `--undo` in special cases (FAB-5841, `src/convforget.js`, `src/cloudaside.js`, `src/cloudchats.js`).** A `conv pull` beside `--undo` could put the copy aside again, and then nothing brought it back. `--undo` is not disturbed by the `.DS_Store` that Finder leaves in `forgotten/`. A copy that an older keyflip saved under an id of 121 to 128 characters goes with its chat. A run whose conversation cannot be read keeps its last status when a later list gives none.
- **No scan opens Warp's file on macOS any more; `keyflip conv pull --app warp` copies its chats (FAB-5841, `src/warpcopy.js`, `src/warp.js`, `src/sqliteread.js`, `src/convindex.js`, `src/convforget.js`, `src/secretpaths.js`, `src/cli.js`).** The file lies in another app's container, so macOS showed a window ("node would like to access data from other apps") and held a scheduled `conv index` or `conv feed` until somebody answered it. Every scan now reads keyflip's own copy under `<config dir>/cloud-chats/warp-local/` (`0600`, folder `0700`), and only that command, asked for by name, makes it; it needs no API key. Only the conversations are copied, one small JSON-lines file per chat, from one consistent state of the file and its `-wal`: Warp's sign-in, terminal output, tool results and all its other data are never written to disk, not even to a temporary file. A chat read in part never replaces a whole one, the answers of a chat that was rewound in Warp stay in the copy, a copy that cannot be read is named and holds up no other chat, chats that Warp has deleted meanwhile stay readable, and a chat that cannot be read is left out and counted. When macOS refuses, the command says what to do. `conv status` has one line when Warp was never copied or has written since (`localCopies` in `--json` and `keyflip_conv_status`). On Linux and Windows the file is still read in place.
- **No way of a desktop switch overwrites the only copy of a login any more (FAB-4800, `src/appauth.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/cli.js`, `src/loginhealth.js`, `src/savedlogin.js`, `src/handover.js`, `src/kfagent/rehearse.js`).** When a failed switch was taken back, a login that the person had made meanwhile was replaced without a copy, and so was the login of a clone with `--instance`. Both are now copied to `kept-logins/.unknown/app/` first and the person is told, unless a saved account has the same sign-in. The background save no longer writes an older sign-in of the app over a newer saved one (`keyflip restore-capture`). A cookie file that another program held for a moment counted as "no login" on a machine without `sqlite3`; now it may hold one. When Claude was closed for an automatic switch and its login could not be saved, it is not closed again for six hours; `keyflip <name> --only app` still switches at once. Copies whose sign-in ran out more than 30 days ago, and all but the last three of one sign-in, are cleared away. `keyflip agent rehearse` and `keyflip agent abort` keep the login they replace as well and say where, also when the way back fails after it, and so does `keyflip handover` for a clone. Every answer that failed after the login was replaced names the copy: on the screen, in `--json` (`asides`), in the notification and in `keyflip agent status`. A copy whose sign-in ran out no longer counts among the last three, and the six hours end as soon as another login is in the app.
- **A saved desktop login is put in place whole, or not at all (FAB-4800, `src/appauth.js`, `src/fsutil.js`).** The token and the cookies of an account belong together. When the cookies could not be written the switch still said that it had worked, and the app was left with the token of one account and the cookies of another. Now both files are complete beside their targets before the first one is replaced, the app keeps the login it had when one cannot be, and the command says why; a Ctrl+C waits until both are written. A file that a failed write has damaged and that cannot be put back either (on Windows a program can hold it open) is named, with what to do.
- **The files of two accounts that a failed desktop switch left are not saved as a login (FAB-4800, `src/appauth.js`, `src/desktoprestart.js`, `src/cli.js`).** When the new token cannot be written and the old cookies cannot be put back, keyflip remembers it. Until a switch succeeds or you sign in in Claude again, the login the app leaves is not saved and the switch says so. A cookie file that is shorter than its own header says no longer counts as a login.
- **`keyflip undo` no longer removes this machine's fleet key (FAB-4800, `src/secretpaths.js`, `src/vcs.js`).** The first `fleet push` makes the key that signs its commands. `undo` right after it took the key back, the next push made a new one, and the other machines refuse a key that changed. The key is private: it stays out of the history and of backups now. `keyflip backup restore` says so when a machine has no key yet. So do the files that the background service and the job runner write as they work (`agent/`, `daemon/`, `runner/`, what they measured last); going back could open a finished desktop switch again. An entry made by an older keyflip may still hold the key: the history stays on this machine and its folder is readable for you only.
- **`keyflip undo` and `keyflip restore` keep the mode of each file, and `restore` first records what has no entry yet (FAB-4800, `src/vcs.js`).** The entry of a change is made before another waiting command may start (`src/cli.js`).
- **Claude is not closed for a saved login that cannot be used, and the menu saves the login it replaces (FAB-4800, `src/appauth.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/autoswitch.js`, `src/menu.js`).** An automatic switch to an account whose saved desktop login has no session cookie closed and opened Claude again and again. Such an account is not chosen now, and every other switch to it stops before Claude is closed. An account picked in the menu went into the app without the login there being saved first. A login that belongs to no saved account, or that nobody can identify, was replaced without a word in the menu and by `keyflip <account>`: a copy of it is kept now (in `kept-logins/.unknown/app/`), the switch says where, and it does not go on when that copy cannot be written. The copy stays, also when the switch fails, and a switch that stopped halfway names it too. The token and the cookies of a login are saved together or not at all (`src/savedlogin.js`): one whose cookie file could not be written counted as saved, and the switch replaced it. On a switch to the account the app is already on, what the app renewed of its sign-in, or a newer one, is saved first and stops the switch when it cannot be; an older one no longer replaces what `keyflip restore-capture` put back, on no switch. The change history goes on without a file that git cannot take, and `keyflip.log` names it; before, one such file kept every later entry from being made. `fleet push` and `fleet keys` print the whole `fleet trust` command.
- **`keyflip remove <account>` also removes the desktop login that a save cut short left behind (FAB-4800, `src/capturekeep.js`).** The unfinished copy in `kept-logins/<account>/app/` stayed on the disk, and the command did not name it.
- **A switch into a clone (`--instance`, `keyflip handover`) leaves the main desktop app alone (FAB-4800, `src/appauth.js`).** The token of the account went into the main app's `config.json`, beside the cookies of the account that is open there. Both files now go into the clone.
- **`keyflip undo` and `keyflip restore` in special cases (FAB-4800, `src/vcs.js`).** `undo` as the first command after an update writes no new text of a private file, such as a copied chat, into the history, and it takes back the change it looked at also when another command records one meanwhile. `restore` refuses a ref that begins with a dash, which git read as an option, and works in a repository with SHA-256 object names.
- **A dry run saves nothing (FAB-4800, `src/cli.js`, `src/vcs.js`).** `keyflip add <name> --token <file> --dry-run` imported the credential. Now it says what it would import and stops. A dry run of a switch, `add`, `import-env` or an import also makes no entry in the history, which it did when some file had changed since the last one. `undo` and `restore` name git's own lock file when it is what stops them, instead of a changed file or a wrong entry.
- **The history and backups hold a saved skill whole (FAB-4800, `src/vcs.js`, `src/backup.js`).** A folder of a skill named like one of keyflip's own (`agent/`, `runner/`, `archive/`) was left out of both; only the ones at the top of keyflip's folder are now. After the update those files go into an entry of their own, which `undo` does not take back: they lay there before. `undo` brings back a deleted script so that it can be run. `restore` names the file when it cannot record a change, and a change inside a cloned skill no longer stops it. A private file that an older keyflip versioned leaves the history also when the first try fails. A few more files that the background service writes (`needs-human.json`, `desktop-resume.json`, the switch warning) stay out of the history, and a backup can be read by you only: it carries the old history.
- **A desktop switch counts only what it saw (FAB-4800, `src/appsignin.js`, `src/desktoprestart.js`, `src/cli.js`).** A Claude that does not open again is told and does not clear an earlier refusal; the background restart reports `open-failed` instead of `restarted`. When you sign in to the account by hand after a refusal, a switch that is taken up later ends well, and the new sign-in is not marked as refused. A switch by hand made while the background one still watches the app is not reported as a refusal of the account before.
- **One answered Keychain window is enough for a switch (FAB-4800, `src/cli.js`).** The key was read again after the question whether Claude may be closed, and once more to keep the login the app leaves.
- **`keyflip undo`, `keyflip restore` and their MCP tools wait for another keyflip (FAB-4800, `src/cli.js`, `src/mcp.js`).** They ran beside a switch or a `fleet push` and could put an older file over what that had just written, such as the list of the fleet commands carried out here. `keyflip_backup_restore` and `keyflip_fleet_push` take the same lock now.
- **`keyflip undo` works when `keyflip.log` or the ledger got new lines since the last entry (FAB-4800, `src/vcs.js`).** Git refused then, and the command said only `cannot undo: unknown`. `undo` and `restore` leave the records of what happened as they are now (`logs/`, every `.log` and `.jsonl` file, the time of the last look for a new version), so no line is lost. When another file was changed since the last entry, `undo` takes nothing back and names it.
- **`keyflip undo` and `keyflip restore` no longer bring back an older list of private files (`src/vcs.js`).** Going back to an entry of an older keyflip put its `.gitignore` in place, and the entry made right after it versioned folders that are private today; an old copy of a login in that entry replaced the one in use. Both now leave the list, and all that it names, as they are.
- **`keyflip undo` after a `fleet push` that only showed a note no longer takes back the change before it (FAB-4800, `src/vcs.js`, `src/cmd/fleet.js`).** The push has its own entry in the history, and `undo` says that there is nothing in it to take back and how to go back further.
- **`keyflip backup restore` does not make a fleet command run a second time (FAB-4800, `src/backup.js`, `src/fleet.js`).** The commands known here and those in the backup are kept together, and the account you chose for the desktop app stays the chosen one.
- **`keyflip add --dry-run` opens no Keychain window (FAB-670, `src/cli.js`).** On a Mac it says that it did not read which account the desktop app is on, and names no guess; `--read-keychain` has it read.
- **`--force-after` cuts no agent after a question that nobody could see (FAB-5834, `src/forceafter.js`, `src/cli.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `docs/DESKTOP-SWITCH.md`).** A command line without a terminal (`>log 2>&1`, a script) counted its own output as the question, so with no notification channel the minute ran out unseen and the agent was cut. Now the notice counts only when a channel took it or the output is a terminal; otherwise it is tried once more after a minute, and then the command ends with an error and nothing is changed. A switch of the app started by hand that ended before it began (a clone of Claude was running) keeps the time given on its command line when the background service carries it out, instead of `desktop.forceAfterSeconds`. `--only app` says that sessions were cut also when the switch fails after Claude was closed.
- **Copies of cloud chats and of Warp's local chats stay out of keyflip's git history and backups (`src/secretpaths.js`).** `<config dir>/cloud-chats/` was missing from the list of private folders. A copy that was already committed there leaves the next commits, not the old ones.
- **A conversation that is still being written stays in the semantic search (FAB-3638, `src/convindex.js`, `src/convsummary.js`, `src/convbits.js`).** When its text changed, all of its vectors were left out until it was embedded again, and the longest conversations change many times a day. Now the vectors of its unchanged beginning, up to the first chunk that is another one, are searched and counted; the chunks after it wait for the next embedding and are never matched with an old vector. The coverage, the pending chunks in `conv status` and the weight of the semantic part in a hybrid search follow the same number. This holds for the store of the first model and for the store of every other model. A changed conversation costs a search one more read of its rows in `meta.json` and `vec.json`; the others cost nothing more. Search summaries of an older keyflip are still read: with one of them a changed conversation is left out as before, until keyflip writes that `meta.json` or `vec.json` again.
- **Ways of cutting long turns can be compared before the index is embedded again (FAB-3638, `contrib/chunk-race/`, `src/convindex.js`).** The tool samples your own conversations, cuts long turns in six ways (today's 1400 characters, at paragraph and sentence ends, and four with Chonkie 1.7.0), embeds them on this machine and scores your questions against each. `chunkConversation` takes an optional `split` and `header` for it; without them its output is byte for byte the same.
- **A title taken from the first message is masked before it is shortened (FAB-3638, `src/conversations.js`).** It is now treated like every other text of a transcript.
- **The automatic desktop switch no longer runs into another keyflip, and says that it waits at most every 10 minutes (FAB-4800, `src/desktoprestart.js`, `src/loginhealth.js`, `src/appsignin.js`, `src/kfagent/desktopflow.js`, `src/kfagent/journal.js`, `src/kfagent/rehearse.js`, `src/cli.js`, `src/menu.js`, `src/mcp.js`, `src/tui.js`, `src/autoswitch.js`, `src/desktophold.js`, `src/lock.js`, `src/resumerecord.js`).** The restart that follows the CLI, the swap while Claude is closed, and the desktop agent's quit, swap and reopen (its rollback and `keyflip agent abort` too) take the general lock; while another keyflip holds it the request stays for the next tick. Your own command that meets such a switch says so and waits until it is done, instead of failing after 10 seconds, and the agent does not undo the account you then choose. A changing number of seconds or CPU percent no longer counts as a new reason to wait. Sessions cut by a restart are recorded however the switch ended: account not switched, rolled back, stopped or aborted. The background save of the app's sign-in writes nothing when another sign-in was made while it was copied, and the desktop agent records the moment Claude was really opened. The menu, the commands and the MCP tools look only after that wait whether Claude is open and which account is live, and name only what was switched, with the reason for the rest. A desktop request that comes in while another one is carried out is kept, and `keyflip_switch` counts as your own choice, like `keyflip <account>`. A lock whose owner is still running is never taken over, however old it is. Right before Claude is closed or its login is written, every command and the agent ask once more, under the lock, whether you chose another account meanwhile, whether Claude runs and which sessions are in a turn, working or waiting for your answer (`src/desktopguard.js`, also used by `src/handover.js`). So `keyflip agent abort` leaves an account you chose since, and with a session in a turn it closes nothing unless you add `--yes`; `keyflip agent rehearse`, a way back that had to wait and a switch taken up after a crash do not cut a turn that began in between; and "already on this account" counts as your choice too when you say it at a terminal or in the menu, not when a script or an MCP agent asks (`keyflip_switch` says so). `keyflip logout --desktop`, `keyflip reset --logout` and `keyflip handover --close-old` ask the same question first and only then look which processes to end; when the answer is no, nothing is signed out and nothing is deleted, and `logout --close` without `--desktop` leaves the sessions of the desktop app alone. `keyflip instance launch` and `instance kill` look for the processes of a Claude copy only when they have the lock (`src/instances.js`), and `--force-after` asks the same question again after its wait. No lock is held while a question is open, a browser sign-in runs, or a switch waits for a job or a quiet moment: after your yes the command reads everything again, and asks again when what it showed has changed. `keyflip fleet push` takes each command it has decided out of the inbox before it asks about the next one, so a no holds and a note is always shown (`src/fleet.js`, `src/cmd/fleet.js`). `keyflip undo` and `restore` keep the account you chose for the desktop app (`src/vcs.js`), and a record of it that lies in the future is ignored.
- **`keyflip fleet push` asks about the account a list number means (FAB-4800, `src/fleet.js`, `src/cmd/fleet.js`).** A command to switch to `2` names the account in the question, and is asked again when the number means another one after your yes.
- **A fleet inbox that cannot be read is no longer taken for an empty one (FAB-4800, `src/fleet.js`, `src/swarm.js`, `src/mcp.js`).** The fleet files are written in one step, so a reader or a full disk leaves no half of one. When an inbox cannot be read, nothing is written over it, the command says so and ends with `1`, and one you said yes to waits for the next push. An inbox that cannot be deleted is told as well.
- **What `keyflip fleet push` has carried out is in the history before it asks the next question (FAB-4800, `src/cmd/fleet.js`, `src/cli.js`).** When you leave at that question, `keyflip undo` takes back this work and not the change before it. A machine paired with `--accept-join` is in the history too. `undo` and `restore` no longer forget which fleet commands were carried out here, so none of them runs a second time (`src/vcs.js`).
- **You can sign in to the remote MCP server from a browser (FAB-5767, `src/mcphttp.js`).** The login page told the browser to send no referrer. A browser then sends `Origin: null` with the password form, and the server refused that with 403. A Claude connector could never finish its sign-in.
- **What the remote MCP server returns is masked as text that leaves the machine (FAB-5767, `src/remotemask.js`, `src/mcphttp.js`, `src/mcpexpose.js`, `src/mcp.js`).** A token at the start of a line passed unmasked in the JSON text of an answer. GitHub tokens and `password:` lines passed in jobs, keepsakes and the action log, `--password` and `API_KEY=` passed in the command of a runner job, and a key that a proxy rule sets in a header passed too. E-mail addresses are now cut to `o…@example.com`. A text is masked before it is cut, and `keyflip_audit_log`, `keyflip_conv_list` and `keyflip_cowork` search the masked text. An answer holds at most 500,000 characters and says when it was cut; masking a long text with many passwords took minutes and now takes less than a second (`src/outboundmask.js`). `keyflip_conv_image` is on the denylist, because no masker can read a picture, and `keyflip_recall` with `answer: true` is refused, because it spends a model call.
- **Remote answers mask titles, previews and long turns before they are cut, and searches look at the masked text (FAB-5767, `src/remotemask.js`, `src/convindex.js`, `src/convmine.js`, `src/convwrites.js`, `src/conversations.js`, `src/transcript.js`, `src/foreign.js`, `src/traycerchat.js`, `src/vscodechat.js`, `src/sessions.js`, `src/threads.js`, `src/cowork.js`, `src/mcp.js`).** This holds for the conversation tools, `keyflip_threads` and `keyflip_cowork`, also with an index that was built before: the beginning of a key at the end of a title that was stored cut is masked by its prefix, however short the key or the title is. Nothing tells whether a title was cut, so the last word of a whole title is masked too when it only begins like a key (`ACL`). The pieces of a long turn are masked together, and `keyflip_conv_show` masks a message before it makes HTML of it. `keyflip_conv_writes` masks its excerpts like the other tools, and its `query` and `path` are compared with the masked text only. When the cut of a new title, label or note, or of an over-long message, goes through a secret or an e-mail address, or takes away what gives one away, that value is stored masked and the rest as it was written. So the stdio server and `keyflip threads show` show what they showed before, but for that one value. `keyflip conv context` says as well when not every match was read. The slug of a thread is not masked.
- **What masking promises a remote reader, and what it does not (FAB-5767, `docs/REMOTE-MCP.md`, `src/convindex.js`, `src/mcp.js`).** Masking keeps a remote reader from reading a private value. It does not keep someone who already knows or guesses a whole value from confirming it. A guess can be confirmed by the word search of `keyflip_conv_search` and `keyflip_conv_context` (the order of the other hits, `partial`, the time it takes; a value of several words word by word), by a search by meaning (`semantic`, `hybrid`, `rerank`, `images`), and by the `account` filter, which takes a whole account name. For a remote client the word search finds exact words only, no search gives a numeric `score`, and a search that reached its reading limit says `partial: true`, also when it found nothing.
- **A conversation search with a filter no longer says that there is nothing when it only stopped reading (FAB-5767, `src/convindex.js`, `src/convrerank.js`, `src/cli.js`, `src/mcp.js`).** `raw` with an account filled the page from all accounts and filtered it then, so the hits of that account could be missing; now it reads that account only. A search by meaning (`--semantic`, `--hybrid`) whose nearest chunks did not fill the page, as `--mine` can bring about, and `--has-image` say `partial: true` when more can be there. This holds for the command line and the stdio server too.
- **`keyflip_policy_check` is on the denylist of the remote MCP server (FAB-5767, `src/mcpexpose.js`, `docs/REMOTE-MCP.md`).** It runs git in a directory that the caller names, like the other tools on that list.
- **One stranger can no longer keep you out of the remote MCP server's sign-in (FAB-5767, `src/mcphttp.js`, `src/mcpauth.js`).** 50 registrations from anywhere pushed out the client you were signing in with ("Unknown client"); now the source with the most registrations loses its own. Registrations from many sources at once can still do it. An IPv6 client counts as its /64, so changing the address inside it brings no new tries and cannot fill the waiting places. Registrations and failed logins write at most 20 lines of each kind an hour to the action log, and then their number.
- **The remote MCP server masks command lines and settings more strictly, and a cut answer is always valid JSON (FAB-5767, `src/commandmask.js`, `src/remotemask.js`).** In command lines, environment settings, headers and configuration the name decides what is masked, also when the text is quoted or kept as a list. `--key-file path`, `--max-tokens 4096`, `-p 8080:80`, `sort_key=name` and the name of a session stay readable. These rules only add to the ones before them. A title, label or note that is stored cut follows them too where the cut goes through a value, as it followed the earlier ones. An answer that was cut inside an emoji could not be read by some clients.
- **A new read-only tool stays closed to remote clients until it has been reviewed (FAB-5767, `src/mcpexpose.js`).** `--tools readonly` and `--tools all` used to open it by itself.
- **The remote MCP server follows Claude's connector rules more closely (FAB-5767, `src/mcphttp.js`, `src/mcpauth.js`, `src/mcp.js`, `docs/REMOTE-MCP.md`).** Claude Code can sign in again from another loopback port. `initialize` is answered when its header names a newer protocol version, 2025-11-25 is spoken, and the metadata announces the `iss` parameter. Before the password a bad sign-in request gets an error page and no redirect. Scrypt numbers in a damaged `auth.json` that are too large count as no password, and `HTTPS://` with no host is refused as empty. The guide says to use `--trust-proxy` behind Tailscale Funnel.
- **A fleet inbox that cannot be written no longer hides the results of the commands that ran (FAB-4800, `src/fleet.js`, `src/cmd/fleet.js`, `src/mcp.js`).** They are listed as usual, with the reason in `inboxError` (`--json` and `keyflip_fleet_push`) and exit code `1`.
- **The MLX embedding server can run in float32, and `--verify-url` shows when a vector depends on its batch (FAB-4935, `scripts/mlx-embed/server.py`).** On one Mac a few texts came out slightly different when they were sent together with others. The check now also prints `batch_min`, the lowest cosine between a text sent alone and in its batch, and fails under 0.9995. `--precision float32` is the slower arithmetic to try there; the default stays float16.
- **A text pass that embeds nothing no longer makes the next one embed a grown conversation from the start (FAB-4935, `src/convindex.js`).** `keyflip conv index` with embedding paused, without `--embed`, or stopped before the embedding step lost the link to the vectors of the unchanged text. It is now kept in `meta.json` (`oldVec`), so the next pass embeds only what is new.
- **Claude's quit confirmation is answered by the signed `Keyflip.app`, not by node (FAB-4823, `src/platform.js`, `src/claudequit.js`, `src/native/keyflip-app/claude-quit.swift`, `scripts/build-keyflip-app.sh`).** The Accessibility permission is given once, to "Keyflip" only; your terminal and node no longer need it. The app presses nothing but a quit or cancel button of Claude's own confirmation, and each press is in `keyflip log` and the ledger. It is signed with a certificate made once on the Mac, so macOS keeps its permissions after a rebuild. Build it again after this update: `bash scripts/build-keyflip-app.sh`. Without it keyflip asks Claude to quit and leaves the question to you.
- **The agent's own decisions run on the account you choose (FAB-3189, `src/agentmodel.js`, `src/kfagent/rules.js`, `src/kfagent/judge.js`, `src/kfagent/desktopflow.js`, `src/kfsupervisor.js`, `src/config.js`, `src/cli.js`).** With `agent.decisionModel` set they were asked without a key, so a gateway refused each one and the fixed rule decided, also with `agent.shadow` off. They now use the key of `agent.provider` at `agent.endpoint`, or the address and key of the provider profile in the new `agent.decisionProvider`; `keyflip agent ab` does the same. A key goes to no other address than its profile's. `agent/shadow.jsonl` says which profile was used and why there was no answer, and the `agent.tick` line of `keyflip ledger` names the profile and model that gave the advice. The hint for a missing profile named an option that does not exist, so following it saved no key; it now says `--key-file -`.
- **A transcript above 2 GB is indexed again (FAB-2914, `src/conversations.js`, `src/convindex.js`, `src/convverify.js`, `src/config.js`, `src/cli.js`, `src/archive.js`).** A session that passed 2 GB stopped being indexed without a word. A `.jsonl` file is read line by line up to `conv.maxSourceMb` (16384 MB, 0 = no limit). `conv index`, `conv status` and `conv verify` name one above it with the time it is indexed up to, and `conv verify` ends with exit 1 when it was written after that. Archiving such a session stops and leaves its files in place.
- **`keyflip conv verify` counts a transcript that holds only tool calls as empty, as `conv index` does (FAB-2914, `src/convverify.js`).** It was reported as not indexed on every run. Archiving a session with such a sub-agent still stops: its tool output is in no index layer.
- **A background job whose last run failed is named (FAB-4829, `src/schedule.js`, `src/doctor.js`, `src/keyflipd.js`, `src/daemoncli.js`).** `keyflip doctor` called a scheduled job healthy while it wrote to its log, and a job that dies at start writes its error there. It now gives the exit code launchd keeps, and `lastExit` in `--json`. The parts keyflipd runs on a cadence are judged the same way in `doctor` and `keyflip daemon status`: they showed `waiting` whether the last run worked or not.
- **`keyflip conv verify` no longer fails because of a session that is being written (FAB-2914, `src/convverify.js`, `src/conversations.js`, `src/cli.js`).** It is listed with the reason (`leftOut` in `--json`). Anything else that is missing still ends with exit 1, and archiving a session still asks for a complete check of it.
- **A desktop switch whose saved sign-in claude.ai refuses is no longer called a success (FAB-4800, `src/appsignin.js`, `src/cli.js`, `src/kfagent/desktopflow.js`, `src/desktoprestart.js`, `src/loginhealth.js`, `src/switchplan.js`, `src/desktophold.js`, `src/autoswitch.js`).** Before Claude is closed, `keyflip <account>` and its dry run say how old the saved desktop sign-in is when it may be refused: from 7 days on, near its end, or when the app was signed in to that account again after it was saved. After Claude opens, keyflip watches for up to 35 seconds whether the sign-in is kept; if not, it says `Sign-in needed`, exits 1 (`signInNeeded` in `--json`), and saves the sign-in you then make in the app, with no further Keychain window and without holding keyflip's lock while it waits. A sign-in made by hand is saved only to the account the app's own log names after it, when that account and its organization fit a saved one; a sign-in made at another time is saved by the background pass the same way, and otherwise one notification says how to save it. An account whose saved sign-in was refused is left alone by the automatic switch until a new one is saved. The restart that follows a CLI switch checks it the same way. Ctrl+C no longer leaves half of a desktop login saved. `--rollback-on-fail` no longer replaces a sign-in made by hand meanwhile. `keyflip add --app` updates what `status`, `list` and the menu say about the app's account.
- **A switch, its dry run and `list` say what really happened or was read (FAB-5204, `src/cli.js`, `src/appauth.js`, `src/switchplan.js`, `src/switchfacts.js`, `src/browser.js`, `src/browserswitch.js`).** `--only app` no longer reports the CLI it left alone as a switch that did not land (and `--rollback-on-fail` no longer undoes it), and the dry run names the account the CLI stays on. A desktop app whose login could not be read is never "already on" an account: keyflip reads it or exits 1 with the reason. An account with no saved login is not "switched" (exit 1, `switched: null`). Without Keychain access `list`, `status` and the menu mark the app's account as not confirmed, and `list` shows a browser as not checked instead of signed out.
- **A saved Kiro login that is refused after a switch goes back, and is left alone for a day (FAB-3513, `src/kiro.js`, `src/loginhold.js`, `src/toolswitch.js`, `src/loginhealth.js`).** The previous login is put back and the command says so. A dead login in place, which `kiro-cli` deletes when it is asked about it, no longer stops a switch to a good one. Nor does one that was deleted before the switch, once any account was saved by this version, or a saved one that lost only its device registration. Automatic switching does not use the refused login for 24 hours or until it is captured again, and `keyflip health` lists it. No answer (offline, timeout) is no refusal: the switch stays, marked as not verified.
- **agy and Kiro no longer ask for a sign-in because of keyflip (FAB-3513, `src/agyusage.js`, `src/antigravity.js`, `src/kiro.js`, `src/toolusage.js`, `src/toolswitch.js`, `src/surfacesteps.js`, `src/cli.js`).** A usage reading of agy whose silent login failed opened a sign-in page; it opens none now, and after a switch one refusal is asked about again before the login is held back. `keyflip antigravity switch` never puts an older saved copy over a newer login of the same account, and stops when the login in place is not saved or cannot be read (`--force` replaces it); `antigravity capture` does not write one account over another. A saved copy is renewed after a usage reading that worked, so it does not fall behind the live login. For Kiro, `capture` saves the login as it is after `kiro-cli` was asked, a login goes back to the account that has it also when two accounts share an e-mail and `kiro-cli` renewed it meanwhile (when nothing tells which one, a switch or a capture without a name writes nothing and says so), one saved under two names is renewed in both, status, quota readings and switches ask no second `kiro-cli` while one works, and a refused login that was never saved does not stop a switch.
- **Installing or upgrading keyflip no longer deletes the notification app (FAB-5073, FAB-5367, `install.sh`, `uninstall.sh`, `scripts/build-keyflip-app.sh`, `src/uninstall.js`).** The menu launcher is now `~/Applications/Keyflip Menu.app`; `Keyflip.app` is only the signed notification app and `install.sh` leaves it as it is. An old launcher under that name is removed. Uninstall removes both.
- **keyflip says how to bring the notification app back (FAB-5073, `src/notify.js`, `src/doctor.js`, `src/cli.js`).** `keyflip notify send`, `keyflip notify` and `keyflip doctor` name the build command when the app is missing. A failed build keeps the installed app.
- **`keyflip remove <account>` removes every login keyflip saved for the account (`src/core.js`, `src/browser.js`, `src/capturekeep.js`, `src/sync.js`, `src/accountdir.js`, `src/session.js`, `src/identity.js`, `src/importbackup.js`, `src/menu.js`, `src/stores/`).** Only the CLI login went; the claude.ai cookies per browser, the desktop app's capture, the dated backups, the copies before a `keyflip sync pull` and a `keyflip migrate import` and the login in the folder of `keyflip run <account>` stayed on disk. They go too now, and no other account's. What stays is listed with the reason (`stays` in `--json` and in `keyflip_account_remove`): a backup that may be another account's login (also when one of the two has no saved address), a browser login that a switch replaced without knowing whose it was, desktop backups that name no account, the folder of a job or a parallel session where somebody signed in to another account, a Keychain copy that keyflip may not or could not remove. On a Mac the Keychain is asked too when keyflip keeps its logins in files. A removal that was cut is finished by running it again, and a login that a job of the removed account writes later goes on the next pass of the background service. A running parallel session or keyflip job of the account stops the command unless `--force` is given. Deleting in the menu follows the same rules: it asks first, refuses while the account is in use and shows what stays.
- **A notification keyflip refuses leaves a line in `notify.log` (FAB-5367, `src/notify.js`).** A `--group` with a space, a bad `--open` address or an empty text ended with exit code 2 and nothing else, so a script that ignores the code lost every banner unseen. The message for `--group` now says what it may hold.
- **A `/login` to another account inside `keyflip run <account>` no longer replaces that account's saved login (`src/session.js`, `src/accountdir.js`, `src/cli.js`, `src/mcp.js`).** When the session ends, its login is saved back only when the session is signed in to that account and the login is newer than the saved one, the rule that jobs follow already; `keyflip send`, `resume --as`, the MCP tool and headless jobs too. Any other login stays in the session's folder, a dated backup marked as not confirmed keeps it, and the output names the command that saves it; a session that does not say whose login it holds is treated the same way. An account saved without an identity keeps its renewals: the login of another saved account is never taken for its own, and the one that is replaced is kept. The next session looks at what is in the folder before it writes over it, so a login renewed in a session that was killed is saved now, once: a login that was put back since then (`keyflip restore-capture`) or signed in to again is not replaced by it; it does not start while the one signed in to the other account runs. A job no longer runs in the folder of such a session. `keyflip add <account> --token <file> --email <its e-mail> --force` keeps what is known of the account and a backup of the login it replaces.
- **The idle warning works for the Neural Engine too (FAB-5082, `scripts/coreml-embed/server.py`).** The Core ML embedding server writes how long the model worked to `compute/mac-ane.jsonl`, which nothing had written so far (`--busy-file` for another place, `''` for none).
- **A browser's claude.ai login is kept before another one takes its place (FAB-3890, `src/browserswitch.js`, `src/browserplan.js`, `src/capturekeep.js`).** `keyflip <account>` and `keyflip browser sync` save it under its account; a login of an account keyflip does not know, or one that could belong to several accounts of an organization, is copied to `capture-backups/.replaced/browser` and the output says so. When no copy can be made, the browser is not switched. A desktop login that cannot be saved after the app was closed is recorded as refused and told once.
- **A background desktop switch never takes away the only copy of a login (FAB-3890, `src/desktoprestart.js`).** With the app signed in to an account keyflip has not saved, an automatic switch does not start and one notification says how to save that login or to switch by hand. When the login the app leaves cannot be written to its account, the app is not switched, also in a switch by hand.
- **`keyflip conv verify` is red when a conversation store could not be read (`src/convverify.js`, `src/conversations.js`, `src/vscodechat.js`, `src/cli.js`).** A database that was refused, or read without its newest part, left no trace in the check, and it ended with "every discovered source is in the index". It now names the store with the reason (`stores` in `--json`) and ends with exit code 1. The same holds for the chat folder of Claude Code, Codex, Kiro, Qoder, Cowork, Traycer or Droid, a project folder of Claude Code and a chat folder of VS Code that is there but cannot be opened; `keyflip conv index` lists it too.
- **The rerank server's requirements list `scipy` (FAB-3635, `contrib/qwen3-vl/requirements.txt`).** The rerank model's own code needs it; without it a rerank request ended with an error and the search kept its first order.
- **`keyflip conv` reads a folder of Slack days (FAB-5354, `src/slackdays.js`, `src/conversations.js`, `src/config.js`).** Set `conv.slackDir` to a Slack export, or to an archive with one JSON line per message, and each channel and day is indexed as a conversation of the app `slack`. `conv.slackMe` names the messages that are yours. Links in the folder are not followed, `users.json` included. Lines of a day that cannot be read are named in a warning, and a day file without one readable message, whatever the reason, leaves the indexed day as it is and is counted as unreadable: only a day whose file is gone can leave the index, as `conv.keepDeleted` says. A day in both formats is read from the `.jsonl`, or from the `.json` when only that one gives messages. Off until the folder is set.
- **`keyflip mcpreg remove` with a name that is not registered says so (FAB-1904, `src/mcpreg.js`).** It used to report a removal.
- **One record that cannot be read does not hide the others, and is not taken for "no jobs" (FAB-5260, `src/runner.js`, `src/runnercli.js`, `src/runnermcp.js`, `src/clisurfaces.js`, `src/commandcode.js`, `src/cli.js`).** `keyflip run list` shows the readable jobs, names the rest and ends with `1`. Backup lists say when their folder cannot be read, and `keyflip state` says a fault once.
- **Saved logins stay whole after an interrupted switch (FAB-5204, `src/capturekeep.js`, `src/codex.js`, `src/kiro.js`).** Backup sets without a login are not offered. A saved API key is not taken for a renewed login. A Kiro login that does not say its e-mail is recognised by the login itself.
- **What cannot be read is said, not shown as empty (FAB-5260, `src/readfault.js`, `src/ledger.js`, `src/auditview.js`, `src/vcs.js`, `src/runner.js`, `src/kfstate.js`, `src/pools.js`).** `keyflip ledger`, `log`, `history`, `run list` and their MCP tools end with an error that names the file. `state` lists such parts under `unreadable` and exits 1. A keysmith spend row whose usage log cannot be read is `unknown` with the reason, no longer $0. `keyflip log` reads further back when the last 256 KB do not settle the question, and says `truncated` when older entries were not read.
- **Cost estimates know the 5.x Claude models up to 5.6 (FAB-5817, `src/cost.js`, `src/prices.js`, `src/cli.js`, `src/mcp.js`, `src/config.js`, `src/failover.js`, `src/fosurface.js`).** Opus and Sonnet 5.6, 5.5, Haiku 5.5, Opus 5 and Fable and Mythos 5.1 and 5.2 were priced on the fallback card: $5 in and $25 out, doubled for a prompt over 200K. They now have their own prices, cache read rates and fast mode, read from Anthropic's price page on 25 December 2026. That page has no long-context premium for 4.6 and later models, so theirs is gone; Haiku 5.5 pays 5x over 100K tokens. Sonnet 5 is $2 in and $10 out, its standard price. `keyflip cost prices --refresh` gives a new model a premium only when the list has a price for one. An id with `[1m]` or a Bedrock version (`-v1:0`) at its end was priced on the fallback card too; it now has the price of its model. `failover.modelIds` now asks for `claude-opus-5-6` and `claude-sonnet-5-6`: a gateway that does not serve them keeps the CLI on the launcher and says so.
- **`keyflip backup restore` works with the change history on (FAB-5260, `src/backup.js`).** Git's read-only files stopped it. The history that is there is kept; the one in the backup comes back only where there is none. keyflip's own commits are never signed, so a global `commit.gpgsign` no longer keeps the history from growing.
- **`keyflip switch <account>` is the spelled-out form of `keyflip <account>` (FAB-5260).** Documents name the desktop gateway by the command that does it, `keyflip desktop gateway-experimental`.
- **Saved logins are kept more carefully on the way (FAB-5204, `src/capturekeep.js`, `src/codex.js`, `src/browser.js`, `src/browserswitch.js`).** A dated backup is whole or not there. `keyflip chatgpt switch` keeps a renewed login also when neither file can take it.
- **A Kiro switch saves the CLI login and the IDE login each under its own account (FAB-5204, `src/kiro.js`).** An IDE login is recognised by itself, also after Kiro renewed it. One that no saved account has stops an IDE-only switch; save it with `keyflip kiro capture <name> --ide-only`. The Keychain helper is built again on its next use. `keyflip kiro import` takes whole captures only.
- **Accounts, locks and switch plans in more exact words (FAB-5204, `src/appauth.js`, `src/switchfacts.js`, `src/toolswitch.js`, `src/switchplan.js`, `src/lock.js`, `src/browserswitch.js`, `src/antigravity.js`).** An organization names an account only when one saved account has it. A lock left by a program that has ended is taken over at once. `keyflip status --read-keychain` covers the desktop app too. Backups made in the same second keep their order (`src/backupnames.js`).
- **`keyflip mcpreg enable --project` writes only what it knows to be public (FAB-1904, `src/mcpshare.js`, `src/mcpreg.js`, `src/mcpsecret.js`).** `.mcp.json` is committed, so an argument or URL part keyflip cannot judge stops the command, which names its place. Put a `${NAME}` reference there, or confirm with `--public-args`.
- **The MLX embedding server can check every vector (FAB-4935, `scripts/mlx-embed/server.py`).** On one Mac about 1 % of the vectors of a long run were wrong and came out right when the same request was sent again. With `--double-check` every batch is computed twice and a text again until two passes agree, at half the speed; `GET /health` counts the differences in `recomputed`.
- **A login that a job directory loses is kept (FAB-3890, `src/accountdir.js`, `src/capturekeep.js`).** Before a directory that does not say whose login it holds is set up again, that login goes into a dated backup marked as unconfirmed; `keyflip restore-capture <account> --surface cli --from <date>` restores it. An identity or login file that cannot be read stops the job and changes nothing.
- **The desktop app's account is told by its own login, also between two people of one organization (FAB-3890, FAB-5204, `src/appauth.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/cli.js`, `src/loginhealth.js`, `src/desktopsurface.js`).** The account id in the login decides, then its e-mail; the outgoing login is saved to that account, a switch between two colleagues is confirmed instead of being undone, and a login that fits several saved accounts is not replaced: the reason says what to do. `keyflip add <new name> --app` with a login that could not be read saves it without an organization or e-mail.
- **A job directory whose `.claude.json` is missing or damaged is set up again from the saved login (FAB-3890, `src/accountdir.js`).** It is treated like a directory of another account; on macOS this needs Keychain consent once, but only when the Keychain holds an item for the directory. With a one-year token no credential file is left in such a directory.
- **More ways to write a credential are recognised in an MCP definition (FAB-1904, `src/mcpsecret.js`).** Connection strings and other `name=value` lists, a user name with a password in an option such as `-u` or before a host, one-letter options of known programs (`sshpass`, `mysql`, `redis-cli`, `sqlcmd`, `ldapsearch` and others), SQL and `.netrc` text, and Turkish names. References such as `${NAME}` pass as before. JSON in an argument or in `oauth` is read as JSON too, also a list or an object under a secret's name, and escaped quotes are read as quotes. A mount such as `./token:/run/token`, an image such as `acme/auth:1.2`, a host such as `http://auth:3000`, `${NAME:-}` and lists of `${NAME}` references pass.
- **On macOS a desktop switch started by hand ends checked, and a background one that cannot be checked is not made (FAB-5204, `src/desktoprestart.js`, `src/autoswitch.js`, `src/appauth.js`, `src/mcp.js`).** Which account Claude Desktop is on can be told only with the Keychain. The one answer `keyflip <acct> --only app` asks for is now used for the check after the restart too, so the switch no longer always ends as `unverified`. The background service never asks: it does not quit Claude for a switch it could not check afterwards, also when a flow was left waiting by a closed terminal or the app is signed out. When the app's account cannot be read, `keyflip autoswitch` says once a day in a notification, and in every pass in its log, that the desktop app is not switched automatically and how to do it by hand; before, it went quiet, and `keyflip_switch` with `surface=app` tells the agent to ask the user. `KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1` still allows the background check.
- **A `conv forget` that happens during or after an external embedding export is respected (FAB-4805, `src/convindex.js`).** `conv index --export-embed-input` reads the forget list again after each scan and, under the raw lock, before it completes the package, so a conversation forgotten meanwhile is not in it. `--import-vectors` leaves out the conversations forgotten since the export and imports the rest; an empty directory name is an error instead of the current folder.
- **A long random key with few digits is masked too in text that leaves the machine (FAB-4805, `src/outboundmask.js`).** About one in six thousand 43-character keys without a known prefix or a name before it looked like a long name.
- **The desktop app's account is unknown when the app is signed out or uses an account keyflip has not saved (FAB-4805, `src/desktoprestart.js`, `src/pace.js`).** `keyflip pace` and the supervisor kept naming the account seen before. A read that proves nothing, such as one without the Keychain key, still changes nothing.
- **A quit button whose title is written with a Turkish `İ` is recognised (FAB-4805, `src/platform.js`).**
- **The text of an interrupted `conv forget` no longer goes into an external embedding package (FAB-4805, `src/convindex.js`, `src/cli.js`).** `conv index --export-embed-input` skips conversations on the forget list while their rows are still in the index, and `--import-vectors` writes no vectors for them; another transcript with the same session id is exported and imported as before.
- **A desktop app switch saves the login it replaces only under an account it has confirmed (`src/desktoprestart.js`).** `keyflip <account> --only app` asks for the Keychain key when it needs it, saves the current login and then switches. When the account still cannot be confirmed, and in every background switch without Keychain consent, the app stays open on its login and the reason is shown: at the terminal, or as a notification, and in the log and the ledger. A signed-out app is switched as before. Without consent autoswitch reports the app's account as unconfirmed instead of naming one.
- **A job directory that belonged to another account is used on macOS only after its Keychain copy is removed (FAB-3890, `src/accountdir.js`).** Without Keychain consent the job stops with an error that says what to do: run it once with `KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1`. Removing an account without consent marks its directory, so the next account of that name is asked for the same.
- **`keyflip login` with an expected e-mail saves only a login it could check (FAB-4861, `src/login.js`).** When Claude Code does not say which account signed in, `--email` and a saved name both end with `unverified` and nothing is saved. Without an expected e-mail nothing changes.
- **`backups/` is one of keyflip's secret folders (FAB-5647, `src/secretpaths.js`).** The managed `.gitignore`, `keyflip doctor`, the history scan and the check for secret files now take it from the same list as the others.
- **A license with an expiry is valid only when the current time is known (FAB-3368, `src/license.js`).** Otherwise it reads as not valid with the reason `bad-clock`; a license without an expiry is not affected.
- **The Keychain helper makes no query for a service name that is not valid UTF-8 (FAB-3890, `src/kiro.js`).** It ends with exit code `7`. The helper is built again on its next use.
- **What is not surely free of a secret is not written to `.mcp.json` or Codex's command line (FAB-1904, `src/mcpsecret.js`, `src/mcpreg.js`).** An env or header value is copied to `.mcp.json` only when it is nothing but `${NAME}` references, with an optional `Bearer`, `Basic` or `Token` before them; another env value becomes `${ITS_NAME}`, another header is refused. A file name is accepted as a secret's value only when it looks like one and stands alone, a command substitution anywhere in a definition is refused (use `${NAME}` or a script file), and over HTTP a user name in a URL must be a reference or a fixed one such as `git` or `oauth2`. `mcpreg list` and the MCP tools show only the usual endpoint names of a URL's path (`mcp`, `sse`, `v1`); the other parts read `[REDACTED]`.
- **The local embedding servers start without a host name lookup (FAB-4935, `scripts/mlx-embed/server.py`, `contrib/qwen3-vl/server.py`).** Python's HTTP server asked for the name of its own address before it listened, which held the start for many seconds on some Macs; the name was never used.
- **One payment issues one license, also when the provider reports it as several objects (FAB-3369, `issuer/server.js`, `issuer/adapters/stripe.js`).** A Stripe checkout session and the invoice of the same payment are joined by the invoice id or the payment intent, which the ledger file now keeps; the second event gets `200` with `idempotent`, or `503` while the first is being delivered. The next invoice of a subscription still gets its own license, and older ledger records work as before.
- **A virtual key reserves the price of the model that is really sent (FAB-3370, `src/virtualkeys.js`, `src/proxy.js`).** When a routing rule, a transform or the model chain changes the model or the output limit, the reservation is raised to the new price before the request goes out, counted together with the requests under way. A rule or transform whose model does not fit the cap is answered with `402`; a model chain step that does not fit is not taken, and the upstream's own answer is returned.
- **An unanswered Keychain dialog does not come back every 15 minutes (FAB-5184, `src/loginhealth.js`).** With `KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1` the desktop app's re-capture asked again on every pass; after a dialog nobody answered it now waits four hours, and an answer ends the pause.
- **A live ChatGPT login is backed up before a newer saved copy replaces it (FAB-5760, `src/codex.js`).** The daemon's refresh put the saved copy in place without keeping the old `auth.json`; it now goes to the same backups as before a switch (`keyflip chatgpt backups`), readable only by you, and without a backup the live login stays.
- **MCP server addresses are checked more closely before they are written to a config (FAB-1904, `src/mcpsecret.js`).** A long random-looking path segment or a UUID counts as a secret; package names, versions, dates and commit ids pass. A user name without a password in a database URL, and `Basic ${USER}:${PASS}` are accepted now.
- **The proxy accepts only well-formed request paths below the configured base URL (FAB-3370, `src/proxy.js`).** A target with malformed percent-encoding is answered with `400`.
- **A virtual key's reservation follows the kind and length of the input (FAB-3370, `src/virtualkeys.js`, `src/proxy.js`).** An image in a message, a tool result or a document counts 1,600 tokens, a PDF one token per base64 character, everything else by its length, text outside Latin script at one token a character. A document sent by link or id, `previous_response_id` and `conversation` reserve a full context window of 1,000,000 tokens, because their size is not in the request, and a prompt cache write reserves its higher price.
- **`npm run format:check` passes again (FAB-5423, FAB-185).** The 42 files that did not match Prettier are formatted; no behaviour changes.
- **Hanging up on the proxy before the answer starts is no longer free (FAB-3370, `src/proxy.js`, `src/proxystream.js`).** The upstream connection was left paused for ever and nothing was booked. With a virtual key the answer is now read on to the usage it reports (a stream only to its first event), for at most 10 minutes, after which the key pays what the request reserved; nothing more is sent for a client that is gone. Without a virtual key the upstream connection is closed at once.
- **`keyflip budget key create` says that a caller who leaves the key out skips the cap (FAB-3370, `src/budgetkeys.js`).** The hint names `proxy.requireVirtualKey`, which refuses such requests, and is not printed when that is already on.
- **Requests that run at the same time can no longer spend past a virtual key's cap, and calls whose price is unknown are refused (FAB-3370, `src/virtualkeys.js`, `src/proxy.js`).** A request now reserves its input plus its output limit (`max_tokens`, `max_completion_tokens` or `max_output_tokens`, times `n`; 32000 tokens when it sets none) until its answer is in, and a `402` says what is reserved. A key with a cap works only for messages, `count_tokens`, chat completions, responses without `background` and the model list; batches and the rest answer `403`.
- **A `config.json` that is damaged when the proxy starts no longer switches its protection off (FAB-3371, `src/proxy.js`).** The outbound guard and `proxy.requireVirtualKey` read as "off" when the file could not be read and no earlier value had been seen; requests are now answered with `503` until it is repaired. A missing file still means the defaults, and a running proxy keeps the last values it saw, now `proxy.guardCategories` too.
- **The proxy never sends the provider key to a host a request names (FAB-3370, `src/proxy.js`).** A raw request target such as `munity://v1/messages` was joined to the provider's base URL and turned `api.anthropic.com` into another host. A target that is not a plain path starting with one slash, or that has a `..` segment, is now answered with `400`, and an upstream URL must keep the origin of the configured base.
- **`mcpreg` keeps a symlinked agent config a link (FAB-1904, `src/mcpreg.js`).** A config that lives in a dotfiles folder is written where the link points, for every agent and for `~/.claude.json` and `.mcp.json`; before, the link was replaced by a plain file. A link to a file that does not exist is named in the error and nothing is written.
- **A secret in an MCP server's URL or arguments reaches neither Codex's command line nor `.mcp.json` (FAB-1904, `src/mcpsecret.js`, `src/mcprun.js`, `src/mcpreg.js`).** URL user info, query parameters such as `?token=`, and values after key, token, secret or password flags and headers are refused with the place named and the value not shown. An environment variable reference such as `${NAME}` is accepted.
- **A license is held when the money is not what the plan asks for (FAB-3369, `issuer/server.js`, `issuer/plans.js`, `issuer/adapters/lemonsqueezy.js`).** Another currency, a refund that came before its purchase, or less than the plan's price mints and mails nothing: the provider gets `200 {issued:false, held:true}` and the operator a `license.held` event. `billing.onPriceDiffers` (`hold-lower`, `hold` or `issue`) decides about the price before sales open, and a Lemon Squeezy `subscription_created` no longer mints next to its order.
- **The invoice ledger books no refund that did not happen (FAB-3369, `issuer/adapters/iyzico.js`, `issuer/invoices.js`).** An iyzico refund counts only with the status `SUCCESS`, its unsigned amount is flagged like a payment's, and a second equal refund without a reference is written with the flag `maybe-repeat` instead of being dropped, so a notice sent again keeps the month's report open. `node issuer/invoices.js ignore <key> <why>` closes a flagged refund that the statement does not have.
- **`conv forget` forgets the transcript you named and no other one with the same session id (FAB-5058, `src/convforget.js`, `src/convindex.js`, `src/writeindex.js`).** With one session in two project folders, forgetting one hid the other as soon as it grew, dropped its recorded file writes, and could bring the forgotten one back; `forgotten.json` now keeps a hash of the transcript's place and of the file beside the id, and a forget that is run twice no longer takes the other one. A renamed, moved or archived transcript stays forgotten, a copy counts as another conversation, and older entries still mean the only source that has their id.
- **`conv forget` leaves nothing behind and never half finishes (FAB-5058, `src/convforget.js`, `src/convindex.js`, `src/writeindex.js`, `src/conversations.js`, `src/secretscan.js`).** A build no longer stores the images and tool output of a forgotten conversation again while its source file exists, the file writes recorded for it (`conv writes`) go to the Trash with it and are counted in the plan, and a write that fails before the Trash takes every step back. The next `conv index` finishes an interrupted forget (until then text shared with other conversations was hidden) or says why it cannot, and a long run of dots after a word like `key` no longer takes seconds to mask.
- **A Keychain that did not answer no longer stops the desktop app's re-capture for a day (FAB-5184, `src/loginhealth.js`).** Only a refusal starts the one-day pause; a read that timed out or was skipped does not.
- **`keyflip pools usable` answers no at an empty balance (FAB-4850, `src/pools.js`).** An account whose fresh balances are all used up is blocked even when its weekly and five-hour windows are open; the answer names the next period for Command Code, and has no opening time when only new credit helps. An old reading blocks nothing, and Kiro, which may run past its limit, is judged as before.
- **A purchased Console balance that leaves the page is reported (FAB-5243, `src/pools.js`).** When a figure turns into none, `api-purchased-dropped` is raised once with the last figure and stays open until a figure is back; the row stays in `keyflip pools` with that reason.
- **An agy login is held back for a day only when agy refused it (FAB-3513, `src/agyusage.js`, `src/surfacesteps.js`, `src/toolswitch.js`).** A reading that timed out, did not start or failed on the network still takes the switch back, but the login stays a target.
- **A renewed ChatGPT login is not lost when a file cannot be written, and autoswitch leaves a refused one alone (FAB-5760, `src/codex.js`, `src/toolswitch.js`).** The saved copy is written before the live `auth.json`, a failed write has its own error that says where the new login is kept, and an older live file is never saved over it or sent to the server again. Autoswitch passes over a saved account the server refused until it is captured again.
- **`keyflip login <saved name>` accepts only that account (FAB-4861, `src/login.js`, `src/cli.js`, `src/mcp.js`).** With another account signed in to the browser it saved that one and said "refreshed"; now it writes nothing, fails with `mismatch` and says how to sign in through a private window. The success line names the account and its e-mail, and a new login clears the stored `refresh failed` and `login dead` marks of the old one.
- **A slow batch no longer ends the fast embedding path for the whole run (FAB-4924, `src/embed.js`, `src/embedlink.js`, `src/convindex.js`, `src/cli.js`, `scripts/mlx-embed/README.md`).** A request may now take one second per text (30 s to 5 min), and one that still times out is repeated with half as many texts. With `--embed-url-fallback` a run that left the fast path because it gave no answer (a timeout, a `503` from a server that restarts) tries it again after 5 minutes or more, with the same-space check in front, also in the middle of a long conversation; `conv status` counts the failures as `transport` or `check` and shows the last one.
- **A Mac that slept for hours no longer loses the conversation index locks of a run that is still going (FAB-5248, `src/lockowner.js`, `src/convindex.js`, `src/writeindex.js`).** `raw/build.lock`, the raw slice locks, `embed.lock`, `meta.lock`, `vec.lock` and `writes.lock` were taken over after two hours whatever their owner did, so two writers could append to one raw file. They are now taken only from an owner that no longer runs: its process is gone, or the process with that number started after the lock was written; locks written by older versions are judged the same way.
- **`conv search` reads what a search needs instead of the whole index lists, and takes words that start with a dash (FAB-4937, `src/convsummary.js`, `src/convquery.js`, `src/convindex.js`, `src/convbits.js`, `src/mcp.js`, `test/convsummary.test.js`).** Every write of `meta.json` and `vec.json` leaves a `search-summary.json` beside it (space counts, source signatures, filters), used only while it names exactly that file, so a search no longer reads 120 MB of lists or looks at every vector file; the word search skips records that cannot match, and rows already in memory are read without the thread pool. The hits are the same; `--exact` still reads everything, a dash word inside a query is text, and everything after a bare `--` is the query.
- **A key body behind masked file names or YAML settings is no longer clean, and `pii.scrub()` takes linear time (FAB-4806, `src/secretscan.js`, `src/pii.js`).** For a remote endpoint, three header-less key lines are refused also when an API key in the file name before each line, or the value of one of three YAML settings, was masked first. E-mail addresses, JWTs and `curl -u` credentials are now found in one pass with the same matches as before, so 100 KB without a space takes milliseconds instead of 5 to 12 seconds; what is masked did not change, so `PATTERN_VERSION` stays 7.
- **`conv show` prints a chat whose file is gone as it was said, and `retention fix` changes one value only (FAB-1236, `src/convmine.js`, `src/convindex.js`, `src/retention.js`).** A long turn is indexed in overlapping pieces that each repeat its question, and those pieces were shown as messages of their own, answers under "You"; they are joined again now, and the note above the text says that the file is gone. `retention fix --confirm` re-wrote the whole `settings.json` in its own layout; it now replaces (or adds) `cleanupPeriodDays` and leaves every other byte.
- **`keyflip pools` no longer shows a dead keysmith cap as live money, and says why an account has no reading (FAB-4848, `src/pools.js`, `src/config.js`, `test/pools.test.js`, `test/config.test.js`, `README.md`).** A cap whose window is over, whose source is disabled in keysmith or listed in keysmith's `closed-sources.json` is `ended` with the reason, has no `left`, and never counts as expiring unused; a windowed cap under `limits.spend.adapters` is read with its window. The new config key `pools.allocations` (`{"<source>[:<account>]": "text"}`) puts what an account is for on its rows, and an account named there that no reader knows gets a row with the reason.
- **A ChatGPT token refresh always ends at its time limit (FAB-5760, `src/codex.js`).** The limit's timer did not keep the process up, so on Node 22 a refresh whose request held no socket ended without an answer. The timer now stays until the answer is known. The lint configuration knows the CommonJS test fixtures, and the agy process test accepts a killed process that a container leaves as a zombie.
- **A license delivery that times out but finishes late is not delivered twice (FAB-5221, `issuer/server.js`, `issuer/server.test.js`).** After `deliveryTimeoutMs` the webhook still answers `502`, but the order stays held (`503` to a retry) until the delivery finishes: a late success is recorded and the retry gets `idempotent`, a late failure lets the retry deliver. `deliveryAbandonMs` (default 10 minutes) bounds the hold.
- **Desktop switch reads the live account from the token/status path, reports success only after reopening onto the target, and cancels Claude's own quit sheet when a quit times out (FAB-5204, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/pace.js`, `src/platform.js`, `test/desktop-detect-live.test.js`, `test/pace-desktop-current.test.js`, `test/desktop-foreign-dialog.test.js`).** `processPendingAgent` now passes `detectDesktopLive` (token/status path first, `dxt:allowlistLastUpdated` marked `fallback: true`) when `deps.detect` is absent; fallback-only pre-detection never closes as `already on` and never records `previous`/`previousOrg`, while fallback-only/empty/throwing verification closes as `unverified` and failed reopens close as `open-failed` (neither maps to `restarted`, while busy-session resume records are still written whenever the flow quit the app). Only live reads (`desktopAccountNow`, `detectDesktopLive`) or a `completed` flow cache `{ account, at }` in `.desktop-account-cache.json` (`0600`, no secrets or emails); unverified swaps (direct path, `unverified`, `open-failed`, post-swap `stopped`) record `{ account: null, unknown: true, since, at }` so `pace.js` `defaultDesktop` returns `null` over older `.usage-cache.json` `appLive: true` entries until the next live read replaces it, without calling the Keychain or reading the stale allowlist key. `platform.js` `quitClaude` presses Claude's own quit confirmation first (up to 3 times, Claude's pid only) even when another app's window is open; only when the wait ends with Claude still running and its own quit confirmation still on screen does it press Cancel once via a closed set of cancel button titles (Claude's pid only, never pressing buttons of another app), reporting `foreign-dialog` (`geçiş yapılmadı, sebep: <application> penceresi`) if another app's window is present or `timeout` otherwise; `desktopflow.js` skips UI dialog inspection after a `foreign-dialog` quit result and refuses to click/send keys when `ui.inspectDialog` reports a foreign window.
- **The conversation index locks no longer have two holders or none (FAB-5248, `src/lockfile.js`, `src/convindex.js`, `src/writeindex.js`, `src/convimagevec.js`).** `build.lock`, `meta.lock`, `vec.lock`, the embedding locks, the raw layer's locks and `writes.lock` were created empty and filled afterwards, and a dead one was moved aside by whoever had seen it; two runs could then hold one lock, or every run gave up as "busy". All of them now use one helper built on `src/lock.js`: a lock appears complete, and only the exact text a process judged dead is removed, by one process. A heartbeat no longer overwrites the lock of a run that took over.
- **A job record no longer loses a change when its lock looks old (FAB-5248, `src/runner.js`).** The record lock was a folder that anyone broke after ten seconds, even while its owner was still at work, and two processes that broke it together both went on. The lock now names its owner: it is never broken while that process runs, and exactly one process takes over a dead one.
- **Two autoswitch ticks no longer run together after a crashed one (FAB-5248, `src/autoswitch.js`).** A dead tick lock was compared and deleted in two steps, so a slower tick could delete the lock a faster one had just taken. Exactly one tick takes it over now.
- **Pasted API keys and positional argument values no longer reach the config-history commit message (FAB-5737, `src/cli.js`, `test/llm-keyfile-cli.test.js`).** `vcsLabel(cmd, rest)` now keeps only known dispatched subcommands per command (level 1, plus level 2 where a real second subcommand exists such as `kiro apikey …`, `autoswitch service …`, `mcp token …`, and `context decision|task|sync …`) and stops at the first flag or non-subcommand word, so pasted keys, user-chosen names, and config key paths are never written into `.config/keyflip/.git` commit messages.
- **Autoswitch launchd install now backs up an existing plist before overwriting it (FAB-5736, `src/autoswitchservice.js`, `test/autoswitchservice.test.js`).** `installLaunchd` now copies any existing `com.keyflip.autoswitch.plist` to `<plist>.bak.<timestamp>` (using `COPYFILE_EXCL` and advancing to `<plist>.bak.<timestamp>.<n>` on same-millisecond collisions) before writing the new plist, returning `backupPath` and creating no backup when no prior plist exists.
- **`kiro apikey test` classifies overage/quota 400 responses as `quota exhausted` and shows masked tail detail (FAB-5644, `src/kiroapikey.js`, `test/kiroapikey.test.js`).** `classify()` now returns `quota exhausted` for `OVERAGE_REQUEST_LIMIT_EXCEEDED`, `overage`, and `quota` failures before falling back to other error categories (preserving existing 4xx/5xx classifications). `testKey()` now builds `detail` from the last lines of the output (up to 400 characters) instead of the leading 300 characters so the error reason stays visible, and masks request IDs with `[REDACTED]`.
- **`keyflip chatgpt switch` proves the restored login with a real token refresh and rolls back on failure (FAB-5760, `src/codex.js`, `src/cli.js`, `src/mcp.js`, `src/toolswitch.js`, `test/codex.test.js`, `test/switch-e2e.test.js`).** `switchTo` is now async: after capturing the outgoing login into its own account and writing the pre-switch backup (`backupLiveAuth`), it writes the target `auth.json` and verifies it with one `refreshAuth` call (10 s timeout). On success, rotated tokens are written atomically (`0600`) to both the live file and the target capture (clearing any refusal mark) and `verified` is `'refresh'`; API-key logins skip refresh and report `verified: 'file-only'`. On server refusal (HTTP 400/401, revoked or reused), the previous live file is restored byte-for-byte (or removed if none existed), the saved copy is kept and marked `refused: true` in `meta.json`, and the command exits non-zero asking for a new sign-in while naming `keyflip chatgpt backups restore <file>`. Network errors, timeouts and 5xx responses likewise roll back with a retry message without marking the capture refused. CLI (`cmdChatGPT`), MCP (`keyflip_chatgpt_switch`, now `openWorldHint: true`) and `toolswitch` await `switchTo`, `--dry-run` writes and calls nothing, and no token, hash or length appears in output, logs or errors.
- **`keyflip chatgpt status` and `list` now report saved-copy age, warn on potentially stale refresh tokens, and flag a missing live `auth.json` (FAB-5760, `src/codex.js`, `src/cli.js`, `test/codex.test.js`).** `captureInfo`, `listCaptures`, and `status` now compute `ageDays` from `capturedAt` against an injected clock and set `maybeStale` + `staleReason` when the live same-account `auth.json` has a different refresh token or newer `last_refresh`, or when the copy is older than 8 days (comparing tokens strictly in-memory without exposing values, hashes, or lengths, and never marking API-key or refresh-token-less logins stale). `status` also reports `liveMissing` and `suggest` (newest saved slug) when `auth.json` is gone without auto-restoring, and `cmdChatGPT` prints each copy's age, the one-line recapture warning when `maybeStale`, and the restore command when the live file is missing.
- **`keyflip pools` and `keyflip quota` now report Command Code usage and Qoder pool readings (FAB-4850, `src/pools.js`, `src/quotatable.js`, `src/mcp.js`, `test/pools-commandcode.test.js`, `test/quotacoverage.test.js`, `README.md`).** Adds `readCommandCode` in `src/pools.js` (registered as `commandcode` in `READERS`, reading `~/.commandcode/auth.json` via `src/commandcode.js` against the fixed `https://api.commandcode.ai` host with a 10 s per-request timeout and no retry on 401/403) emitting `monthly` balance plus conditional `weekly` and `five-hour` USD windows (marking exceeded windows `state: "out"` until reset even with monthly credits left, omitting reset times when `resetAt === 0`, caching the last good reading in `<configDir>/pools/commandcode-usage.json` mode `0600` for 10 minutes with stale fallback on network/timeout errors, and redacting the API key, its length, and user e-mails). Updates `src/quotatable.js` so Command Code and Qoder rows take their numbers from the pools readings and replaces the stale Qoder missing-usage message.
- **Remaining unscaled wall-clock test upper bounds now scale with `slow()`, guarded statically in `test/guard-source.test.js` (FAB-5729, `test/exec-runasync.test.js`, `test/convrawembed.test.js`, `test/desktop-query.test.js`, `test/pools.test.js`, `test/limitswitch.test.js`, `test/mcp-http.test.js`, `test/guard-source.test.js`).** Scaled the fixed millisecond upper bounds across `test/exec-runasync.test.js`, `test/convrawembed.test.js`, `test/desktop-query.test.js`, `test/pools.test.js`, and `test/mcp-http.test.js` (and the paired child/grandchild hold and duty-sleep work durations in `test/exec-runasync.test.js` and `test/convrawembed.test.js` so scaled bounds still catch the defects they guard) with `slow()` so loaded runs no longer flake on tight deadlines, replaced the wall-clock bound in `test/limitswitch.test.js` with direct assertions on the `pace-pick` lock `timeoutMs` option via an injected `lock.acquire` wrapper (proving both the injected `150` ms budget and the default `2000` ms `limit-hook` budget across `switchInPlace`, `pacecli.paceCli`, and `ls.watch`), and added a static check in `test/guard-source.test.js` that rejects new unscaled wall-clock upper bounds while explicitly allow-listing files with in-flight branches for follow-up.
- **Half a character no longer reaches the embedding endpoint (FAB-5248, `src/embed.js`, `src/convimagevec.js`, `test/convembedinput.test.js`, `test/convimagevec.test.js`).** A lone surrogate (half an emoji, already in the source or left by a cut) made the server's tokenizer raise `TypeError`: HTTP 500 for the whole batch, and the conversation was skipped in every run. The text that is sent now carries U+FFFD in its place, for indexing, recall and image search; stored chunks and their ids do not change, so the skipped conversations are embedded in the next run.
- **Command Code backups are written to a temporary file and renamed, so a cut write never leaves a valid-looking backup (FAB-5735, `src/commandcode.js`, `test/commandcode.test.js`).** `backupLive` now writes the full login to a `0600` temporary file that does not match `-auth.json`, fsyncs it, and claims the final `<iso>-auth.json` name atomically (exclusive `link`, with a rename fallback where hard links are unavailable), moving to the next millisecond on `EEXIST` as before. A failed write removes the temporary file and never creates a final backup name; `listBackups` and retention ignore stray temporary files.
- **Image-vector runs that start together over a dead lock no longer all give up (FAB-5248, `src/convimagevec.js`, `test/convimagevec.test.js`).** The run lock was created empty and filled afterwards, so another process could read it as dead and delete it under its owner; every process then reported "busy". The lock now appears complete (private file plus hard link), and a dead lock is deleted only by the process that holds a marker for exactly that lock text, so a live lock is never moved.
- **`keyflip add --app` drops copied store e-mails in automatic mode and on repeated named runs (FAB-5218, `src/cli.js`, `test/switch-incidents.test.js`, `test/cli.test.js`).** `captureApp` now tracks when the candidate e-mail came from the store scan rather than the token or a matched profile's saved e-mail, and drops it whenever another saved slot already holds that address both for a new slot and when refreshing an emailless slot (including `--dry-run`, `uuidHit` automatic matches, and repeated `keyflip add <name> --app` runs). Also adds regression coverage verifying that the `keyflip add <new-name> --app` recovery command printed on refusal runs as printed.
- **Claude Desktop is not quit while a keyflip Claude instance runs, even when the instance starts after a switch flow is open (FAB-5036, `src/desktoprestart.js`, `test/desktoprestart.test.js`).** `processPendingAgent` now reuses one `runningInstances` check inside a switch-gate wrapper that runs after the gate clears and before `recordQuit` or `quit` (including when no gate is set), keeps flows whose `quit` step is already done and unreadable process lists unchanged, and rechecks the turn edge once the instance ends.
- **Same-millisecond timestamped backup files no longer overwrite each other (FAB-5647, `src/appauth.js`, `src/clisurfaces.js`, `src/leakscan.js`).** Desktop config/cookie backups in `applyFromProfile`/`signOutApp` and CLI surface backups in `writeBackup` now claim unique names exclusively with `wx` (`0600`), falling back to numeric `.1`, `.2`, ... suffixes before the extension on `EEXIST`, and `pruneConfigBackups`, `clisurfaces` retention pruning, and `listBackups` order suffixed names numerically by `(timestamp, suffix)`. `leakscan.applyScrub` now writes and verifies its git history bundle in a `0600` sibling temp file before claiming `keyflip-history-backup-<ts>[.<n>].bundle` atomically via `linkSync` and cleaning up the temp file.
- **Per-source partial vector checkpoints preserve progress when embedding stops mid-source (FAB-5360, `src/convindex.js`, `test/convindex.test.js`).** `embedSource` now checkpoints finished chunk vectors to `<space dir>/partial/<key>.f32` (appending only vectors computed since the previous checkpoint, mode `0600`) and `<space dir>/partial/<key>.json` (`{"dim", "hashes"}`, atomic `0600` write) every 25 batches, every 120 seconds, and in its `finally` path whenever a run stops or a batch fails three times. On re-entry across legacy and named spaces (such as `Qwen3-VL-Embedding-8B`), valid partial vectors are reused by chunk hash so only the remaining chunks are sent, corrupt, mismatched-dimension, or unreferenced partial files are safely ignored and removed, and completed, forgotten, or rescrubbed sources clean up their partial files.
- **A busy Desktop session without a session record is matched against `desktop.ignoreBusyTaskNames` again (FAB-5035, `src/desktoprestart.js`, `test/desktop-resume.test.js`).** When `<appData>/claude-code-sessions/` existed but held no readable copy of the session's `<hostSessionId>.json`, the busy check treated the missing record as "not a scheduled run" and never used the ignored-name list, so a `keyflip-desktop-resume` task held back a Desktop restart and was recorded for resume. A record copy that cannot be read, is not valid JSON or is not an object now counts as missing; a found record still decides over the name.
- **Text that carries a model control token no longer stops the Qwen3-VL embedding queue (FAB-5248, `contrib/qwen3-vl/server.py`, `src/convindex.js`, `src/cli.js`).** A chunk with a literal token such as `<|image_pad|>` made the local server answer 500; the server now puts a zero-width space inside the token in the model input only, so stored text, chunk hashes and existing vectors stay valid. An unexpected server error is logged as its class and `file:line`, never with input text. After three sources in a row fail at the endpoint, `conv index` sends one probe with a fixed sentence: if it embeds, the sources are skipped and listed in `report.embedding.skipped` (id and chunk count) and the run goes on; if not, the run stops as before. Three failures in a row with a local error among them (disk, vector size) stop it without a probe. A run that a pause, a time or load limit, or another build ends early lists no unproven source as skipped; those stay in `report.embedding.remainingSources`. The last line says how many conversations were embedded and how many skipped, instead of "Vectors failed", when there are both.
- **Autoswitch service ISO log timestamps, `quit-failed` diagnostics & owner notices, tick watchdog, fixed service copy, and unknown-target policy (FAB-5510, `src/autoswitch.js`, `src/autoswitchservice.js`, `src/cli.js`, `src/config.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/kfagent/replay.js`, `src/platform.js`, `docs/AUTOSWITCH-SERVICE.md`, `docs/DESKTOP-SWITCH.md`).**
  - Every `autoswitch` log line now starts with an ISO 8601 local timestamp with numeric offset (`[YYYY-MM-DDTHH:MM:SS±HH:MM]`); `kfagent/replay.js` accepts both ISO and legacy `[HH:MM:SS]` prefixes (the only reader-visible format change).
  - `quit-failed` now logs the quit method, exit code/result, dialog inspection + K4 decision, and busy session count, and sends a single owner notice per target per 60-minute episode (`<configDir>/.autoswitch-notify.json`).
  - Added `autoswitch.tickMaxSeconds` (int `0..3600`, default `240`; `0` disables) watchdog and exclusive tick lock (`.lock-autoswitch-tick`) in `autoswitch --once`: a stuck tick logs `tick timed out at step <name> after <N>s`, closes pre-swap journals without dropping `.desktop-restart.json`, and exits `124`; concurrent ticks log `tick skipped: previous tick pid <PID> running for <N>s`.
  - Added `keyflip autoswitch service install [--copy-dir <dir>] [--fetch]`, `refresh [--fetch]`, `status`, and `uninstall` (plus `--copy-dir` on `autoswitch install`) to run the service from a fixed copy (`~/.local/share/keyflip/service` by default, staging into `releases/<id>/` and atomically swapping the `current` symlink while retaining the previous release for in-flight ticks, recording `<copy-dir>/.commit` and `.service-meta.json`) instead of a live checkout; refuses dirty trees, non-`origin/main` refs, symlinks, paths inside or above `repoDir`, and non-empty unmanaged directories, and explicitly marks local remote-tracking `origin/main` comparisons unless `--fetch` is passed; undo by running `keyflip autoswitch install` or restoring the plist backup.
  - Added `autoswitch.unknownTarget` (`never` | `guarded`, default `never`; undo with `keyflip config set autoswitch.unknownTarget never`) governing escape to an unreadable (`?`) candidate at 100% usage with 5-hour usage-history check and anti-ping-pong stop.

- **Normal index runs index without waiting while a sharded embedding runs, and `--wait-lock MIN` lets a shard wait for the build lock (FAB-4803, `src/convindex.js`, `src/cli.js`, `test/conv-shard-wait.test.js`).** When any live shard lock (`embed-<k>of<n>.lock`) is active, `conv index --embed` drops embedding for that pass (`report.embedSkipped`), keeps lexical indexing current, and prints a one-line notice; `keyflip conv index --embed-only --shard k/n --wait-lock MIN` polls `build.lock` every 15 s up to `MIN` wait-only minutes (1–1440) before resuming or giving up (exit `75`, or `130`/`143` on `SIGINT`/`SIGTERM`).
- **A Desktop switch whose journaled flow is already waiting at the turn edge gets the exhausted grace when the app account reaches 100% (FAB-5034, `src/autoswitch.js`).** Autoswitch returned early for an open flow and never marked the pending request exhausted, so busy sessions kept the full turn wait instead of `desktop.exhaustedGraceMinutes`.
- **A spent (100 %) app account now leaves Claude Desktop inside the minimum switch interval (FAB-5033, `src/kfagent/desktopflow.js`, `src/autoswitch.js`).** The journaled desktop flow honoured autoswitch's interval override only on paper; `checkCooldown` now accepts `{ skipInterval: true }` so `runTick` skips the minimum switch interval for an exhausted request while still honouring a `stopped` or `quit-failed` flow hidden behind a newer `completed` one, and `autoswitch.tick` reports that real blocking guard instead of overriding it.
- **A pending Claude Desktop restart is dropped when the app is already on the target account (FAB-5063, `src/desktoprestart.js`, `test/desktoprestart.test.js`).** Before, a working session or auto-restart being off left the request pending and sent a restart notice that was not needed.
- **A license delivery that times out but finishes late is not delivered twice (FAB-5221, `issuer/server.js`, `issuer/server.test.js`).** After `deliveryTimeoutMs` the webhook still answers `502`, but the order stays held (`503` to a retry) until the delivery finishes: a late success is recorded and the retry gets `idempotent`, a late failure lets the retry deliver. `deliveryAbandonMs` (default 10 minutes) bounds the hold.
- **Conversation-index watch ticks wait briefly for a held build lock and always report their result (FAB-5265, `src/cli.js`, `test/conv-watch.test.js`).** `keyflip conv index --watch` retries a busy index build every 60 seconds for `KEYFLIP_WATCH_LOCK_WAIT_MIN` minutes (default `10`, `0` skips immediately), then reports either the normal build result or the lock holder's pid and start time. A quiet successful tick now writes `no change`, and JSON ticks retain `{ watched, at, report }` with `changed: 0` or `skipped` metadata, so an unattended watch log advances once per completed tick.

### Added

- **Desktop sessions that stand at a usage limit go on after a switch, off by default (FAB-4800, `src/limitstopped.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/config.js`).** A Code-tab session keeps the login it was started with, and after a restart it waits for a message. With `desktop.resumeAtLimit` on, the sessions that stopped at a limit are in the same record as the ones a restart cut, and the Desktop scheduled task of `docs/desktop-resume-task.md` lets them go on. keyflip cannot make that task; where it is missing, paused or not listed for the account, it says so when the setting is switched on and after a switch (`src/resumetask.js`). It also says that the setting does nothing while `desktop.resumeAfterSwitch` is off.
- **Background switches of the desktop app on a Mac without the Keychain key, off by default (FAB-4800, `src/appsignin.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/config.js`).** keyflip may not ask for the key `Claude Safe Storage` when nobody is there, so it never switched the app by itself. With `desktop.switchWithoutKeychain` on it goes by the time of the app's sign-in, the app's log and its list of organizations. Only when all of them name the same saved account is that login saved and the app switched; otherwise nothing is touched and the message says why. Such a switch never cuts a working session: it waits, however long, and says so once.
- **An automatic switch of the desktop app that waited is measured again before Claude is closed (FAB-4800, `src/desktopneed.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`).** For a request older than five minutes the quota of both accounts is read once more, also for the one of keyflip's own agent. The switch is dropped, with a message, when the target has no room any more or is the fuller one, or when the account that asked for it has room again. While a reading cannot be had it goes on waiting. A switch that a person asked for is not measured.
- **Two switches of the desktop app that overlap give one answer, and one that was cut off after the new login was in place is finished (FAB-4800, `src/kfagent/desktopflow.js`, `src/desktoprestart.js`, `src/appsignin.js`).**
- **`keyflip conv pull` copies the chats that ran in Warp's and Factory's cloud (FAB-5841, `src/cloudchats.js`, `src/conversations.js`, `src/cli.js`).** They are on no disk, so no reader could see them. The command asks the two vendors' documented APIs, with your own key (`WARP_API_KEY`, `FACTORY_API_KEY`, or a `0600` key file given with `--warp-key-file` / `--droid-key-file`), for the chats updated since `--since` (21 days) and keeps copies under `<config dir>/cloud-chats/` (`0600`); every other `conv` command then reads them as `warp` and `droid` conversations with `surface: "cloud"`. It runs only when you call it, only reads, does not store the key, and asks again only for chats that changed. A run whose transcript the vendor does not give keeps its prompt and closing status, and never takes the place of a whole copy from before. A pull stops at a refused key, after five failures in a row and after 30 minutes; the next one goes on. Chats that could not be read are asked for last the next time, so they never hold up the others. Of a chat that is both here and in the cloud only one is listed: the one on this machine, unless that has only the prompts and the copy holds them all. A new answer of the vendor never takes a message out of a copy (only the closing status of a run goes when its conversation comes), a copy that cannot be read is reported and left as it is, and one is removed only when another says all that it says. Two pulls of one app do not run at the same time. A chat forgotten with `conv forget` stays forgotten: its copies are put aside in `cloud-chats/forgotten/` (nothing but keyflip's own copies is ever moved, whatever id another app gives), no pull asks for it or copies it again, and it is known under every id it has (on this machine, in the cloud, and of the run it began as). `--undo` puts the copies back. `conv feed` leaves out the runs that a program started. Not yet tried with a real key; Factory opens its Sessions API for selected organizations only.
- **Chats of Factory's Droid CLI and of the Warp terminal are conversations like any other (FAB-5841, `src/droid.js`, `src/warp.js`, `src/conversations.js`).** `conv list`, `index`, `search`, `show` and `export` read `~/.factory/sessions/**/*.jsonl` (`--app droid`) and the local agent conversations in Warp's `warp.sqlite` (`--app warp`), sub-agents as `surface: "subagent"`. Both are read-only; Warp's file (on macOS only by `conv pull --app warp`, see above) is opened by page with its `-wal` laid over it, and only its `agent_conversations`, `agent_tasks` and `ai_queries` tables are read. The formats come from Warp's published source and from three open-source Droid readers, not yet from a real install.
- **`keyflip conv feed` prints the recent conversations as JSON lines for another program (FAB-5841, `src/convfeed.js`, `src/convmine.js`, `src/cli.js`).** One line per chat with what you typed and the last answer, masked like `conv show`. Runs a program started (`claude -p`, `codex exec`), sub-agents and forgotten chats stay out; `--min-turns 2` also drops one-shot runs of other tools. What was left out is counted on stderr.
- **A switch no longer waits for ever for an agent whose turn hangs: `keyflip <account> --force-after[=<seconds>]` (FAB-5834, `src/forceafter.js`, `src/cli.js`, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/kfagent/journal.js`, `src/desktopnotice.js`, `src/config.js`, `docs/DESKTOP-SWITCH.md`).** The switch waits this long (60 s by default) for the Claude Desktop sessions that are working, then asks whether to cut them. Yes, or no answer within a minute: each gets an interrupt, then an end, then a kill, and its id is recorded for the resume on the new account. No: the switch waits until they are done. The answer counts only for the turns that the question named; another session or a new turn starts the question over. A no holds for every switch to that account until the switch is done, has failed or is given up, or until `keyflip agent abort` takes it back; nothing that can end a session (menu, `consolidate`, `logout --close`, `reset --logout`, `instance kill`, a rollback) cuts a working session of the desktop app meanwhile. A session that asks its person something (`waiting`) counts as working, now also at the turn edge of every other desktop switch. Without a terminal a notification comes instead of the question, and `keyflip agent wait` says no. `desktop.forceAfterSeconds` (0 = off, the default) does the same for background switches, never for one started on a command line; a notification that no channel took cuts nothing. A `keyflip run` job in a critical section is never cut. Without the flag and the setting nobody is asked.
- **Conversation hits can be ordered by a local reranker (FAB-3635, `src/convrerank.js`, `src/config.js`, `src/cli.js`, `src/mcp.js`).** With `conv.rerankUrl` set, `conv context` and `keyflip_conv_context` let Qwen3-VL-Reranker-8B of `contrib/qwen3-vl/server.py` read the best `conv.rerankCandidates` hits (50) and put them in its order; `conv search --rerank` and `keyflip_conv_search` with `rerank` do the same when asked. The address must be this machine, and the text sent is masked like the context block. When the server is away, slow (`conv.rerankTimeoutMs`, 20 s) or answers oddly, the search order is kept and the output says why. Off by default.
- **`keyflip ledger calls [--days 30]`: how often each command and MCP tool is used (FAB-5260, `src/callcount.js`).** Only the name and the day are kept, on this machine, for 90 days; never an argument or an account.
- **A pull request has one required test check and one reading check (FAB-5107, `.github/workflows/ci.yml`, `.github/workflows/inis-okuma.yml`, `.github/landing/`).** `inis-test` passes when every job of the test workflow passed. `inis-okuma` waits until someone other than the writer has read that exact commit, unless the change touches only documents or adds lines to tests, and the label `inis-beklet` holds a change back. `.github/landing/README.md` has the rules.
- **`keyflip run` knows GitHub Copilot as a tool (FAB-3500, `src/runner.js`, `src/toolusage.js`).** `keyflip run --owner copilot:nightly -- copilot -p "…"` runs a Copilot job under the runner, with a limit of 6 hours like the other coding agents, and `keyflip run list --tool copilot` finds it. It uses the sign-in that is already there, in the order the Copilot CLI looks for it: `COPILOT_GITHUB_TOKEN`, `GH_TOKEN` or `GITHUB_TOKEN`, then `copilot login`, then the `gh` CLI. When there is none, the job is refused with that list instead of being queued and failing later; a provider of your own or `COPILOT_OFFLINE` needs none. No token is stored.
- **Kiro jobs can move to the next account when a pool is used up (FAB-3885, `src/poolspick.js`, `src/kiroexec.js`, `src/kiroapikey.js`, `src/pools.js`).** `keyflip pools pick <source>` (read-only MCP `keyflip_pools_pick`) names the first account that is not parked, exit `0`, or says why none is left, exit `1`, or exits `2` for an unknown source; for Kiro the login goes first (parked until its reset when its fresh reading has nothing left), then the API key accounts (`pools.kiroOrder`), each with its own row and park key, and a change of account writes one `pool.switch` event. `keyflip kiro apikey exec <name> -- <command>` runs a command with that account's key in its `KIRO_API_KEY` only: never in an argument, a log or a file, and never through a Keychain window.
- **The README documents the `job-lost` notification, the `command` notification channel and `keyflip run service --check` (FAB-3386, `README.md`, `README.tr.md`).**
- **The runner measures its own loop (FAB-3938, `src/runnerloopstats.js`, `src/runner.js`).** The time of every idle and flag pass and the delay of the event loop are kept for an hour and summarised once a minute in `loop-stats.json`; `keyflip state` (and `keyflip_state`) shows last, p95 and max as `runnerLoop`, `keyflip run status --runner` in one line, and a missing file or one older than 5 minutes reads as unknown. A pass over `runner.slowPassSec` (default 30) or a delay over `runner.slowLoopMs` (default 2000) writes one `runner.slow` ledger event in ten minutes at most.
- **`conv search --mine` and opencode databases outside the known folders (FAB-5087, `src/convmine.js`, `src/convindex.js`, `src/opencode.js`, `src/config.js`, `src/mcp.js`).** `--mine` (MCP: `mine: true`) finds and shows only what the owner typed, leaving out answers, tool output, reminders, agent messages and subagent sessions; it reads the speaker labels every chunk already has, so an existing index works as it is. `conv.extraOpencodeDbs` names more opencode databases by absolute path, and a named place without one is reported.
- **`keyflip quota --all` has every row: each Kiro account, DeepSeek's request count, spend caps, recorded credits and computing power (FAB-5087, `src/poolspanel.js`, `src/kirokeys.js`, `src/usagepanel.js`, `src/pools.js`).** Every `keyflip kiro apikey` entry is a Kiro row in `keyflip pools` too, with the figure recorded for it or the reason there is none (its key is not read), and the kiro-cli row takes the newer of the credit guard's figure and the usage endpoint's. DeepSeek reports no remaining quota, so its keysmith sources show how many requests they made; a machine without a keysmith log says so instead of showing 0.
- **Computing power is a quota group: `keyflip pools --compute [--line]` (FAB-4834, FAB-5082, `src/compute.js`, `src/pools.js`, `src/keyflipd.js`, `docs/POOL-PACE.md`).** Kaggle's hours, Colab units (`pools.colabCommand` or a hand record), this Mac's GPU load (sampled once a minute by keyflipd's new `compute` part, no sudo) and the Neural Engine's busy time (written by the programs that use it to `compute/mac-ane.jsonl`) are rows like every other pool. A GPU or Neural Engine below `pools.localIdlePct` (10) over `pools.localIdleMinutes` (15) gives one line in the report and one `compute.idle` ledger event per streak, never a system notification.
- **`keyflip pools` rows without a current figure say why (FAB-4848, `src/pools.js`, `src/poolnotes.js`).** A `keyflip api` account that no reading covers is named, and an account whose newest Console reading failed says so on its older figures.
- **Named MCP sets: one agent run sees only the servers you name (FAB-1904, `src/mcpset.js`, `src/mcprun.js`, `src/mcpreg.js`, `src/tomlmcp.js`, `src/jsoncedit.js`, `src/cmd/mcpreg.js`).** `keyflip mcpreg set <set> <server...>` defines a set and `--mcp <set>` on `keyflip run`, a runner job or `run-job` starts Claude, Codex or Gemini CLI with exactly those servers; for an agent without such an option the run is refused with the reason. The registry also takes URL servers (`add --url`), writes Codex's TOML and `opencode.jsonc` in place, writes Claude Code's `--local` and `--project` scopes, and an update keeps env and unknown fields; `failover run` no longer lets `--mcp-config` swallow a prompt that follows it.
- **The failover proxy can check requests for personal data and secrets before they leave (FAB-3371, `src/proxyguard.js`, `src/proxybody.js`, `src/proxy.js`).** `proxy.guard` = `report`, `mask` or `block` (default `off`) walks the request body with `pii.js` and the secret shapes, honours `secrets tolerate proxy/...` rules, and writes down labels and counts only. The proxy also sends the right `content-length` when a body was rewritten or uploaded in chunks.
- **Virtual keys with spend caps for the failover proxy (FAB-3370, `src/virtualkeys.js`, `src/budgetkeys.js`, `src/proxystream.js`, `src/proxy.js`).** `keyflip budget key create|list|revoke|boost` makes `vk_…` keys (shown once, stored as a hash) with a USD or TRY cap, a requests-per-minute limit and a boost with an end time, and the proxy enforces them on every request; the TRY rate is `proxy.usdTryRate`, never fetched. Virtual keys and OpenAI-style paths are refused (`403`) when the proxy would send them through a Claude subscription login.
- **The failover proxy translates between OpenAI and Anthropic requests (FAB-3374, `src/proxytranslate.js`, `src/proxy.js`).** With `proxy.translate` on, `chat/completions` and `responses` clients can use an Anthropic-style provider and Claude Code can use an OpenAI-style one (a preset, or `provider add … --compat openai`): text, images, tool calls and streaming, on the same request path as the guard, routing and virtual keys. What the other side cannot do is refused by name, and nothing translated goes through a Claude subscription login.
- **The failover proxy can answer a repeated request from disk (FAB-3372, `src/proxycache.js`, `src/router.js`, `src/proxy.js`).** With `proxy.cache` on, an exact match after normalisation (no similarity matching) is served from the existing `cache/` store, with age and size limits; answers that hold personal data or a secret are not stored, and a subscription login takes no part. `keyflip cache status` shows the savings in tokens, USD and, at your own rate, TRY; `cache/` is now kept out of git and backups.
- **Analysis: the Swift menu-bar app of an old branch is not worth porting (FAB-3378, `docs/arastirma/FAB-3378-control-center.md`).** Compares what it shows and does with today's keyflipd endpoints and commands, sizes two ways to keep it, and recommends dropping it.
- **The issuer keeps an invoice ledger and a price list (FAB-3369, `issuer/invoices.js`, `issuer/money.js`, `issuer/plans.js`, `issuer/server.js`, `issuer/adapters/`).** Every payment and refund a provider reports is written once, in kuruş or cents, to an append-only file, with a monthly VAT report and a check against the provider's statement (`node issuer/invoices.js report|reconcile|amount|accept`). The TRY and USD plans ship without prices and without a VAT rate, and a product whose plan lacks them is not sold.
- **Licenses know a 14-day trial, a 7-day grace, seats and a value ledger (FAB-3368, `src/license.js`, `issuer/sign.js`, `issuer/config.js`, `issuer/admin.js`).** `keyflip license trial` opens the pro tier once per machine, an expired license keeps working for 7 days with a notice, a license may state signed `seats` that bound a team pool, and `keyflip license usage` counts per month what the paid features did. All of it is inert unless `KEYFLIP_LICENSING=1`, makes no network call, and leaves the bytes of every existing license unchanged.
- **The web panel starts with a row of key figures, fits a phone, and shows no e-mail address (FAB-3376, `src/panel.js`, `DESIGN.md`).** Active account used, accounts with room, sessions of the week, indexed conversations and cached responses; a figure that cannot be read is a dash with the reason. The panel, its `/api/state`, the exported snapshot and the fleet page now name accounts by their keyflip name with a hint such as `a…@b…`, write the home folder as `~` and redact personal data in previews; the light theme's text colors reach a readable contrast.
- **`keyflip conv why <file|commit>` names the conversations that wrote it, and `keyflip conv score <id>` rates a session's efficiency (FAB-3375, `src/convwhy.js`, `src/sessionscore.js`, `src/pii.js`).** The answer comes from the recorded writes and git's times, never from words in a chat; files no session wrote are listed, home folders and e-mails are masked. The 0-100 score weighs failed tool calls, the prompt-cache share and lines per output token (formula in the README). MCP: read-only `keyflip_conv_why`, not exposed to remote callers by default.
- **A composite routing score, and an automatic switch that can wait for a running turn (FAB-3373, `src/router.js`, `src/switchplan.js`, `src/warmcache.js`, `src/autoswitch.js`).** `keyflip route explain <model> --strategy composite` (MCP `keyflip_route_explain`) weighs price, latency, error rate and quota left into one score; the default stays the cheapest provider, pins still win, and `keyflip speedtest` now stores the latency it measured. With `autoswitch.warmCacheWaitSeconds` (default `0` = off) an automatic CLI switch waits, for at most that long, while a turn runs on a warm prompt cache; an account at 100% never waits.
- **`keyflip pools usable <source>[:<account>] [--json]` answers from saved readings without running readers or network, and `keyflip pools` prints local opening time on blocked rows (FAB-4850, `src/pools.js`, `src/cli.js`, `test/pools-usable.test.js`, `README.md`).** Adds `checkUsable` and the `pools usable` subcommand reading only saved files (`pools/parked.json`, `pools/commandcode-usage.json`, `pools/last/<source>.json`, `pools/records.json`, `tool-usage.json`, `pools/qoder-usage.json`, `.usage-cache.json`) with no readers, Keychain, or network calls: validates `pools/last/<source>.json` with `readLast` and matches its `who` against the current login from `recordMark` (returning `unknown` when a saved reading belongs to another login), exits `0` when usable or when no reading exists (`reason: "unknown"`), exits `1` with `{ usable: false, reason, opensAt }` when an unexpired park or an exceeded `weekly`/`5h`/`five-hour` window has a future reset time (clearing automatically once expired/reset, requiring at least one usable account for bare `<source>` and returning the earliest `opensAt` when all are blocked), and exits `2` via `failUsage` on missing or invalid targets. Updates `renderText` to show local opening time (`<pool> cap full, opens <DD Mon HH:MM>`) on blocked rows while redacting secrets and e-mails (never opening credential files).

- **MLX (Metal GPU) `bge-m3` embedding worker (FAB-4935, `scripts/mlx-embed/server.py`, `scripts/mlx-embed/README.md`, `scripts/mlx-embed/requirements.txt`, `test/mlx-embed-server.test.js`).** Adds an Ollama-compatible `127.0.0.1` `POST /api/embed` server that reads a local `BAAI/bge-m3` folder (`config.json`, `model.safetensors`, `tokenizer.json`) with `HF_HUB_OFFLINE=1` and runs the encoder on the GPU: tokenize, sort by length, batches of at most `--batch-tokens` padded tokens (default `16384`) and `256` texts, pad to a multiple of `16`, float16 with `mx.fast.scaled_dot_product_attention`, first token of the last layer normalised in float32. Repeated texts are computed once, a text over `8,192` tokens is a `400` naming its position (never truncated), one request runs at a time, the model unloads after `--idle-unload-s` (default `300`, `0` = never) and `/health` reports `loaded`, `active_gb`, `requests`, `texts`, `tokens` and `busy_ms`. `--hold-file` pauses and resumes, `SIGTERM` finishes the running batch and exits `0`, and a client that left is one log line. The tanh form of GELU (`mlx.nn.gelu_approx`) keeps the vectors in Ollama's space; the server refuses to start when that method or `scaled_dot_product_attention` is gone. `--verify-url` compares 64 built-in invented texts against Ollama and prints `count`, `median`, `min`, `below_0.9999` as JSON. `--self-test` runs without MLX and without a model.

- **Hash-selected image embedding (`keyflip conv index --embed-images --only-hashes FILE`, FAB-5258, `src/convimagevec.js`, `src/cli.js`).** A hash list accepts one full SHA-256 per line, ignoring blank lines and `#` comments, then embeds only matching stored images; hashes absent from the store are reported without failing the run, while unreadable or malformed lists fail before any image is sent.
- **Runner jobs waiting on an external heavy slot no longer hold `runner.maxJobs` places (`keyflip run heavy-wait enter|leave`, FAB-5077, `src/runner.js`, `src/runnercli.js`, `test/runner-heavywait.test.js`).** Adds `heavyWait(ctx, id, enter, pid, deps)` under `updateJob` and the `keyflip run heavy-wait enter|leave [<id>] [--pid <pid>]` CLI subcommand (defaulting `<id>` to `$KEYFLIP_JOB_ID` and `--pid` to `process.ppid`, with `--pid` validated as an integer `> 1` and scoped to `heavy-wait` only). Entering a wait records `heavyWaits[pid]` and marks an ordinary counted running job `light: true, lightBy: 'heavy-wait'` (leaving `--light`, `runner.lightPatterns`, and nested `parentJob` jobs unchanged and protecting `idle`-demoted jobs from CPU promotion while waits remain); leaving removes the pid and restores counted status once the last wait ends (even above `runner.maxJobs`, writing one `job.class` ledger event per class change), while `run light` pins `lightBy: 'manual'` and `run unlight` counts immediately. `watchHeavyWaits()` in `serve` cleans up dead waiter PIDs on the slow tick (keeping `EPERM`/unknown PIDs and surviving concurrent job exits), `finish()`/`stop()` clear `heavyWaits`, and `withCritical` exposes `heavyWaitSince` (null unless running with active waits) in `status`/`list`.

- **An endpoint key read from its owner's 0600 file at every request, never stored (FAB-5439, `src/keyfile.js`, `src/llm.js`, `src/provider.js`, `src/agentmodel.js`, `src/config.js`, `src/cli.js`, `docs/KEY-FILE.md`).** `llm.key_file` (`keyflip llm set --key-file PATH`) and `keyflip provider add <name> --key-file-ref PATH` store only the path; the chores (`dream`, `distill`, `recall --answer`) and the keyflip agent read the key from that file for each request and keep no copy. Before every read the opened file is checked: a regular file (no symlink), owned by you, mode exactly 0600, 1..4096 bytes, one printable line; anything else is refused with the path and the reason only. A file ref wins over `llm.key_env` and over a stored profile key. `keyflip use` refuses a key-file-ref profile, because Claude Code's settings.json would need a plaintext copy. A value that is not an absolute or `~/` path is refused without being echoed. The config history (`~/.config/keyflip/.git`) no longer records an argument value: a commit message holds the command and at most two plain words before the first flag, and a refused command (non-zero exit) writes no history.
- **Signed macOS Keyflip notification app and `keyflip notify send` (FAB-5073, `src/native/keyflip-app/`, `scripts/build-keyflip-app.sh`, `src/notify.js`, `src/cli.js`, `docs/NOTIFY-APP.md`).** Replaces the `osascript` desktop banner path in `src/notify.js` with a small `LSUIElement` Swift app (`dev.keyflip.notify`, built and ad-hoc signed into `~/Applications/Keyflip.app` via `scripts/build-keyflip-app.sh [--dry-run]`, using `UNUserNotificationCenter` and `NSWorkspace.shared.open`). Adds `keyflip notify send --title T --body B [--open ADDR] [--group G]` (truncating title/body to 200/600 characters, grouping/replacing banners by `--group`, and restricting `--open` to `http://` / `https://` URLs with exit `2` on anything else), removes the `osascript` fallback completely, and logs missing-app (exit `3`) or permission-denied (exit `4`) outcomes to `~/.config/keyflip/notify.log` (`0600`, no secrets). Webhook and `command` channels are unchanged.

- **Console credit readings, promo and purchased warnings (FAB-5243, `src/pools.js`, `src/exceptions.js`).** `keyflip pools record --console <file|->` takes in one JSON line per account — the purchased balance and each promo with its exact cents and expiry, or the reading's own failure (kept as a `reader` row with `auth-error`/`unknown`, `unread since <time>` and the last good reading). The newest valid line per account applies, an older one is skipped, and unknown fields (a cookie, an e-mail) are never stored; a bad line names its number and reason and leaves `records.json` unchanged. `pools watch` raises `api-promo-expiring` (any amount left, ending within 72 h) and `api-purchased-dropped` (purchased fell between two readings), while the generic 48 h/30 % rule no longer fires for a Console promo.
- **Instance launch never closes a process by name; ownership by the copy's own directory, plus `--alongside` (FAB-5027, `src/instances.js`, `src/cli.js`, `src/mcp.js`).** `keyflip instance launch` and the MCP `keyflip_instance_launch` tool no longer call `pkill`/`killall` or `pgrep -f` on an app-name pattern, which could close the user's main app; they read `ps -axo pid=,command=` and treat a process as belonging to a copy only when its command line starts with a path inside that copy's directory (or names `--user-data-dir` with such a path), so the tool's real app is never matched and the newly recorded pid is the copy's own main program, not a helper or the first pattern hit. Launch refuses with a message (and records no start) while the tool's own app is running, offering `--alongside` to start the copy next to it; `--alongside` also skips closing the other copies. A failed process-list read aborts the operation with nothing closed or started. `kill` signals only the pids owned by the copy, re-checks ownership before SIGKILL, and clears a stale or foreign recorded pid without signalling it. Only the app's main executable (or the copy's main program) counts as running, so a helper under the app bundle or a leftover helper of the copy never blocks or gates a launch; the preflight also runs before the quit gate, which is asked only when another copy will actually be closed, and a refused launch prints exactly one JSON document with `error.code: "main-app-running"`.
- **`conv forget` reaches both index layers and remembers the conversation (FAB-5058, `src/convforget.js`, `src/convindex.js`, `src/cli.js`, `test/convforget.test.js`).** `keyflip conv forget <id> --confirm` now removes the conversation from the main layer _and_ `conv-index/raw/`: its chunk, token, vocabulary, reference and vector files move to the user's Trash (never deleted), derived vectors and bits are dropped, its rows leave both `meta.json` files, and its own fingerprints leave `raw/items.idx`. A raw item shared with another conversation is reassigned to that conversation (chunks, tokens, vocabulary, `o: 1` reference and counts), so the second owner keeps searching it even when its own transcript is gone; items owned only by the forgotten conversation have their fingerprints removed, so identical tool output can be stored again later. `conv-index/forgotten.json` (`0600`) records only `keyOf(id)` and the time; both builds and searches skip those keys, so a rebuild or a growing transcript cannot bring the conversation back, and `conv show/list` no longer resolve it. The file is written before any other change, so a run that stops at any write converges on the next `conv forget`; `--undo` removes the key and the next build indexes the untouched source again. Without `--confirm` nothing changes. A busy `build.lock`, `raw/build.lock`, `meta.lock` or `raw/meta.lock`, or an unusable Trash, makes the command change nothing and exit 1 naming the reason; any file it could not move is named. A raw-only conversation is forgettable by id, and an unreadable `forgotten.json` stops the build with a clear message instead of bringing everything back.

- **Semantic search prefilter is valid per source and extended, not rebuilt (FAB-4937, `src/convbits.js`, `src/convindex.js`, `test/convbits.test.js`).** Every entry in `spaces/<hash>/bits.bin` now carries `sig`, a short hash over the space hash, dimension, count and the source's `chunkHashes`, so a search trusts an unchanged source's records and reads only the sources whose `sig` no longer matches; a missing or cut file, or more than 1% unreadable candidates, falls back to the full scan, and `conv search --exact` always does. Only `conv index --embed` writes the file: it copies the records of valid sources from the old file and opens vectors only for changed or added ones, while a search never builds it. `resolveSearchSpace` skips the store comparison when there is a single space (no `spaces/<hash>/vec.json`), and semantic `ms` now has a `space` part; `conv.bitsCandidates > 0` is used as given, with the 0.5%/3,000 minimum applying to the default only. A bits file whose source table does not describe its records exactly counts as a cut file, a source whose vectors have another number of rows than promised is left out of it, and `conv forget` deletes a bits file it cannot clean (exit 1 and the file's name when even that fails); `conv search --semantic` with a filter that keeps no embedded conversation says so instead of "no embeddings yet".

- **Image vectors for stored conversation images (`keyflip conv index --embed-images`, `keyflip conv search --images`, MCP `keyflip_conv_search { images: true }`, FAB-3638, `src/convimagevec.js`, `src/convindex.js`, `src/config.js`, `src/cli.js`, `src/mcp.js`, `src/commands.js`).** Every image in the content-addressed store gets one unit-length vector from a local Qwen3-VL endpoint (`conv.imageEmbedUrl`, default `http://127.0.0.1:11435/api/embed`; `conv.imageEmbedModel`, default `Qwen/Qwen3-VL-Embedding-8B`), one image per request, pausing so work stays within `--duty` (default 25%) and stopping on repeatable `--hold-file`, `--max-images`, `--max-run-min`, a signal or the pause switch (the CLI run now passes the `conv-index/embed.pause` check, and a rest is slept in ≤500 ms pieces so a pause or SIGTERM ends it within two seconds). The endpoint must be a strict loopback host (`localhost`, `127.0.0.1`, `::1`); a non-loopback URL is refused before an image byte is read or a request is sent, in the run, the search and MCP, with no override. Requests carry an explicit `http`/`https` agent, so an env proxy (`HTTP_PROXY`, `NODE_USE_ENV_PROXY`) can never carry image bytes off the Mac. Vectors live in `<configDir>/conv-index/image-vectors/<hash of model and dims>/` (`space.json`, append-only `vectors.f32`, `rows.jsonl` with the row number first, `refused.jsonl`; dirs `0700`, files `0600`): a vector is written at its exact offset and fsynced before its line, a short write rolls the file back and ends the run, and the repair open cuts a half line, the vectors after it and any stray bytes past the last row without renumbering, so a crash is repaired and no image lands twice (a search opens read-only and repairs nothing). The run lock names its owner (`pid`, random token, time) and is reclaimed by rename-then-verify only when its owner is dead or it was written before the last boot (a process number reused after a reboot no longer blocks runs); a live run never loses it, however long it was silent. A vector file whose size does not match its rows ends the run before anything is written. A search takes no lock. Hash-mismatched and non-PNG/JPEG/GIF/WebP files are refused and not resent without `--retry-refused`. An image the server turns down (HTTP 400/413, an unusable vector) is refused only once the server has proved itself: by a later good answer, or at the end of a run that was not cut short and had one; otherwise it stays pending. Five 400/413 answers or three unusable vectors in a row say the endpoint is wrong: exit 1 without marking them. A non-number or an all-zero vector of the store's own length is a per-image fault; a missing embedding, a non-array, an empty array, a wrong length or an embedding-count mismatch is a server fault that stops without marking; an unreachable/timed-out (120 s)/5xx server is tried three times, then the run exits 1 naming the server start command; unreadable files count as skipped, stay pending and are never marked, and three transient read errors in a row stop the run. `refs.json` v2 maps an image only to conversation/chunk ids from the chunk files (rebuilt at run start and on a search when a source signature moved, atomic write), while titles, apps, dates and accounts are read live from `meta.json`, so a search scores every row by dot product and reports the short hash, file path, pixel size, score and up to five conversations (id, app, masked title, date, chunk) plus a count of the rest; it accepts the same app/since/account filters plus `cwd` and no-subagent narrowing through `activeSources`, and an image no indexed conversation names is only counted. `--images` refuses `--raw`/`--lexical`/`--semantic`/`--hybrid` before any request, and MCP refuses `raw` with `images`. `keyflip conv status` text/JSON adds stored/embedded/refused/waiting images, bytes on disk and the last run with seconds per image (kept with its date when a run measured none); an image refused and later embedded is no longer counted as refused. Text index files and locks are never touched.

- **Desktop session resume record and `keyflip desktop resume-pending` (FAB-4800, `src/desktoprestart.js`, `src/kfagent/desktopflow.js`, `src/kfagent/journal.js`, `src/cli.js`, `src/config.js`, `docs/desktop-resume-task.md`, `docs/DESKTOP-SWITCH.md`).** When a restart for a 100%-used Desktop account proceeds past the busy-session grace, `turn_edge` records the interrupted `hostSessionId`s (not the session file's `sessionId`) in `<configDir>/desktop-resume.json` (`0600`, atomic) unless `desktop.resumeAfterSwitch` is false; sessions without an id go into a `skipped` count. A second restart within 24 h keeps the first record's unacked ids (merge, dedup), and a record older than 24 h is dropped on read. `keyflip desktop resume-pending [--json] [--ack <id>...]` reports the pending ids, reports `switching: true` while a switch is open, removes acked ids atomically (removing the file when all are acked), and exits `1` on a damaged record or a failed ack write. Scheduled-task runs (`scheduledTaskId`, unless `scheduledRunContinued: true`) and `desktop.ignoreBusyTaskNames` (now matched against the session `name` only) do not count as busy. keyflip never sends a session message; a Claude Desktop `keyflip-desktop-resume` scheduled task does the sending (see `docs/desktop-resume-task.md`). A running keyflip clone of Claude now always holds the restart: the 3-minute grace of a 100%-used account no longer overrides it.

- **Pool pace (burn-risk) alarm and Kaggle GPU/TPU weekly rows in `keyflip pools` (FAB-4808, `src/pools.js`, `src/config.js`, `src/ledger.js`, `scripts/kaggle-quota.py`, `docs/POOL-PACE.md`).** Every weekly or monthly resetting pool gets `pace {elapsedPct, projectedUsePct, projectedUnusedPct, burnRisk}`; `burnRisk` is true once `pools.paceMinElapsed` (0.25) of the cycle has passed and at least `pools.paceAlarmUnusedPct` (20) percent would reset unused on a reading under 12 h old. `keyflip pools --burn-risk [--json]` lists those rows, the snapshot gets `burnRisk`, and a new risk writes one `pool.burn-risk` ledger event and one `quota` notification per pool per UTC day. New `pools.kaggleCommand` (argv, default empty) runs `scripts/kaggle-quota.py` for the rows `kaggle gpu weekly` and `kaggle tpu weekly`; keyflip never opens Kaggle credential files. Measures only: routing and pacing are unchanged.

### Changed

- **Changing the Claude account over MCP is off until the owner allows it, and keyflip's own agent can do it (FAB-4800, `src/agentswitch.js`, `src/mcp.js`, `src/kfsupervisor.js`, `src/pacecli.js`, `src/kfagent/toolloop.js`, `src/config.js`).** `keyflip_switch`, `keyflip_next`, `keyflip_autoswitch_tick`, `keyflip_fleet_switch`, and `keyflip_fleet_push` with `apply`, answered every program that was connected on this machine. The new setting `mcp.accountSwitch` decides that: `off` (default), `agent` (only keyflip's own agent) or `local` (every connected program, as before). Over HTTP these tools are always refused, also when `--tools` names them, and the setting cannot be changed over MCP. It is kept in a file of its own that no history and no backup holds, so `keyflip_undo`, `keyflip_restore`, `keyflip_backup_restore` and the same commands never bring an older value back. Installing the autoswitch service over MCP, and changing the settings that decide when it moves (`autoswitch.*`, `pace.switchOnLimit` and `desktop.*`, but for `desktop.resumeAfterSwitch` and `desktop.resumeAtLimit`), need `local` too. Under `local` the connected programs together make three changes in five hours; then `keyflip <account>` and `keyflip agent switch` go on, which are not counted. A tool that starts commands (`keyflip_run_start`) can still start `keyflip <account>`: this is a rule, not a wall. **If an assistant switches accounts for you through MCP today, run `keyflip config set mcp.accountSwitch local` once; an installed `keyflip agent` then changes the account by itself as well.** With `agent` or `local`, the loop of `keyflip agent` leaves an account that is over `autoswitch.threshold` (the desktop app: `autoswitch.appThreshold`) for the one with the most room. It calls `keyflip_switch` for that, so there is one way to switch. It waits while a session works, unless the account is spent; it changes nothing on an old reading (`autoswitch.maxStaleSeconds`) or when the live account cannot be told; it makes at most two changes in five hours and does not go back to an account it left within them. `keyflip agent switch [<account>] [--surface cli|app|all]` and `keyflip agent ask "<request>"` change it when you ask, and answer in one line. `keyflip_status` shows who may switch, the last switch, and a desktop switch that waits (`accountSwitch`). A tool that takes an `action` refuses one it does not have, instead of doing the last one on its list.
- **In the hybrid chat search the vectors lead when they come from Qwen3-VL-Embedding (FAB-3638, `src/convindex.js`, `src/cli.js`).** Words and vectors are weighted 1:2 for that model, once at least 99 % of the searched chunks have a vector; every other model keeps 1:0.25. Over 193 questions and about 8,000 chunks the right chat came first for 72.0 % of them instead of 49.7 %, and into the first five for 91.7 % instead of 71.0 %. `conv search --json` shows the `weights` used.
- A Keychain that does not answer no longer stalls `list`, `status`, `quota` and `pools`: every read has a limit, one wait (at most 8 s) stops further reads for a minute, and the answer names the items it could not read (`keychain.unread` in JSON and MCP, one line on stderr) (FAB-5184).
- **`keyflip pools` answers within a time budget and falls back to the last reading (FAB-4915, `src/pools.js`, `src/quotatable.js`, `src/usage.js`, `src/agyusage.js`, `src/config.js`, `src/runner.js`, `src/stores/`).** A source that does not answer within `pools.budgetSeconds` (integer `1..600`, default `10`) no longer holds the table: its previous reading is shown with `state: "stale"`, `stale: true` and `ageSeconds`, or an `unknown` row when there is none, and a slow command is ended inside the budget, by force when it ignores the request, rather than left running. A source that fails answers from its previous reading the same way, except when it asks for a new sign-in: that is always shown. Readings younger than `pools.reuseSeconds` (integer `0..86400`, default `300`) answer without starting any command and keep the state and the age they were read with, until their own window resets or their balance expires. Every source has its own record (`pools/last/<source>.json`), and a record counts only for the account it was read from: after a sign-in or an account switch that keyflip can see (the sign-in file's time, the saved account names, the account keyflip switched to), or with a token in the environment, the source is read again and no record is used or kept; `--fresh` and `watch` always re-read and wait for every source. One `buildRows` pass reads each Keychain item at most once and no read outlasts the budget, and `agy`/`gh`/`python3` calls share the same remaining budget. The folder-lock probe now uses the lock's creation time and treats a vanished lock as not held and an unreadable one, or one that is not a plain file, as `lock-unverified`, and archiving a finished record never overwrites an existing `jobs-done` file (an identical copy is deduplicated, a different one keeps both). `KEYFLIP_TEST_OFFLINE=1` makes the pool and `agy` readers report offline without spawning commands.
- **keyflipd re-reads periodic intervals on every round (FAB-5087, `src/keyflipd.js`, `test/keyflipd.test.js`).** A periodic part's interval is now read from `PARTS[name].every(ctx)` each time the part is planned, accepted only when it is a finite number above 0; a NaN, 0, negative or throwing reader keeps the last good number and falls back to 30. `scheduleNext` stores the number in `p.everyMinutes`, so `keyflip daemon status` and the state file show the interval in use. A single 60-second watcher (injected `setTimer`/`clearTimer`, started in `start()`, cleared in `stop()`) re-reads the interval of every periodic part that is waiting; on a change it re-plans from the moment the wait began, runs at once when that moment has passed, and writes state only when the number changed. Running parts, services and a part waiting out its failed-start back-off are left alone. So `keyflip config set daemon.convMinutes 30` takes effect in the running daemon without a restart; `daemon.usageMinutes` and `daemon.claudeUsageMinutes` follow the same path.

- **Fast runner listing and unknown runner state (FAB-4915).** CLI and MCP run lists launch no child processes and read each job record once, reusing those records for the slot summary. They report `runner.checked: "pid"`, use signal zero and boot time, preserve unknown liveness as `null`, and conservatively mark unverifiable critical locks. Decision-making callers retain full process checks; runner `ps` calls have a 10-second limit and failed checks cannot release a critical lock or mark a job lost. An unverifiable runner (`alive: null`) is never treated as down: `submit` queues the job and it is picked up normally (only a proven-dead runner is refused with `RUNNER_DOWN`), `keyflip run serve` reports the unknown state and exits non-zero instead of printing "already serving", and `keyflip state` prints `Runner unknown (process check unavailable)` instead of `not running`. Fast listing falls back to the recorded process group only when the leader is proven gone, so a job whose leader exited but whose group still runs stays alive and critical. When the process table is unreadable the switch gate blocks every critical job with `at-risk-unknown` and decides `wait`; an unreadable job list adds an explicit `jobs-unknown` blocker instead of `go`. Finished records stay in the default list for 12 hours, then move to `jobs-done`; after `runner.archiveDays` (default 7) they move to `jobs-archive`, without deletion. `--all` includes jobs-done, `--archive` includes both older tiers, and status/log lookups search all three. List commands exceeding `log.slowCommandMs` (default 5000, 0 disables) write one argument-free timing record to `logs/slow-commands.jsonl`, retaining at most 1000 lines.

- **Autoswitch moves a 100%-used Desktop account past the switch interval and gives busy sessions only a grace (FAB-4800, `src/autoswitch.js`, `src/kfagent/desktopflow.js`, `src/desktoprestart.js`, `src/config.js`, `docs/DESKTOP-SWITCH.md`).** When the app's account is at 100% used (no model call possible) and the picked account has room, `desktop.minSwitchIntervalHours` no longer blocks the request; the tick and the ledger record `exhausted: interval overridden`, and 99% behaviour is unchanged. A pending restart for an exhausted account now defers on busy Desktop session(s) for at most the new `desktop.exhaustedGraceMinutes` (integer, default `3`, range `0`–`60`) counted from the first deferral, then restarts anyway (the switch-gate critical section is still honoured); below 100% the busy deferral stays unbounded. The `desktop: deferred` service line is written once per reason change and then at most every 10 minutes instead of every tick, and the grace start/expiry is logged once each.

- **ANE same-space median/min rule, `--embed-url-fallback`, `embed-url-stats.json`, and fixed `(8, 512)` Core ML conversion (FAB-3870, `src/convindex.js`, `src/ledger.js`, `src/cli.js`, `src/mcp.js`, `scripts/coreml-embed/`).** Updates `verifySameSpace` to require median cosine `>= 0.9999` and minimum cosine `>= 0.995` (returning `n`, `median`, `min`, `mean`), while still refusing an unreachable space URL with zero writes. Adds `--embed-url-fallback` (and MCP `keyflip_conv_index` `embed_url_fallback`) to fall back to the configured space URL on low-cosine refusal or transport failure (pre-check or mid-run), writing one `ane.fallback` ledger event (`cause`, `n`, `median`, `min`, `shard`; no text or URLs). Records cumulative `--embed-url` check counts atomically in `<conv index dir>/embed-url-stats.json` (`0600`) and exposes them as `embedUrlStats` in `keyflip conv status --json` and `keyflip_conv_status`. Updates `scripts/coreml-embed/convert.py` to default to a fixed `(8, 512)` shape (`minimum_deployment_target=macOS15`, no `EnumeratedShapes` for a single shape, `median_cosine` in `--verify-url`) and extends `scripts/coreml-embed/server.py --self-test` for fixed `(8, 512)` batch padding and `> 512`-token fallback forwarding.

### Added

- **Conversation text for an external embedding run or a remote endpoint is masked with wider rules (FAB-4805, `src/outboundmask.js`, `src/convindex.js`, `src/convscrub.js`).** They apply only to text that leaves the machine; local embedding and reports keep their rules. The export reads neighbouring windows of a long text together. See `docs/CONV-EXTERNAL-EMBED.md`.
- **External embedding run, local halves only (`keyflip conv index --export-embed-input` and `--import-vectors`, FAB-4805, `src/convindex.js`, `src/cli.js`, `docs/CONV-EXTERNAL-EMBED.md`).** Export writes the masked, clean, not yet embedded raw chunks as numbered files plus a manifest (gitleaks pass, counts only for refusals); import takes same-model float16/float32 vectors (`.npy` or `.jsonl`) and writes them only after sha256, shape, id and NaN checks and a local re-embed parity gate (median cosine 0.9999, min `--min-cos`, default 0.999). Nothing is uploaded: both halves are local files. Round 2: the export streams one 50 000-line file at a time (flat memory, progress on stderr, kept files numbered without gaps, gitleaks over plain text); the import re-reads the raw state under the locks and refuses to write over vectors a concurrent `--embed-raw` committed, and the parity gate samples every chunk file.

- **Close the secret shapes gitleaks still found in masked raw-layer text, and classify findings without values (FAB-4806, `src/secretscan.js`, `src/pii.js`, `src/leakclass.js`, `src/convindex.js`, `src/cli.js`, `docs/EMBED-AUDIT.md`).** `secretscan.PATTERN_VERSION` is now 7, so stored raw rows re-scrub on the next `--embed-raw`. New patterns mask a PEM private key split by a chunk boundary (a `BEGIN` header with its base64 body but no `END`, and a base64 tail ending in an `END` line; the body may use real or escaped newlines (`\n`, `\r\n`, `\\n`), indentation, `> ` quoting, diff `+`/space prefixes, line numbers (`2\t`, `2:`, `2|`) or string concatenation; one linear walk with a 32 KB window, also used for complete blocks, so run time grows linearly with the text) and, for embedding input only (`EMBED_PATTERNS`, and `convscrub.residualCheck` with `embedInput: true`), the credential assignments gitleaks' generic rule covers beyond the existing one (bare `key`, `||`/`?=`/`>` separators, a newline before the value, 10 to 15 character values, entropy at least 3.5). For a remote endpoint `residualCheck` also reports a run of 3 or more base64 body lines (56 to 76 characters) as `base64-body`, the middle chunk of a key spanning three chunks; it is refused, not masked, and local behaviour is unchanged. The file and history scanners do not use that wider rule, so there a model id after a key name (`key: gpt-4o-mini-2024-07-18`) is no finding; in embedding input it is masked. `keyflip conv index --audit-embed-input --gitleaks-findings` lists per finding only the rule id, chunk id, key name, a shape class and whether a FAKE/EXAMPLE/placeholder marker is near; never the value, a substring, its length or a digest. `redactLines` parses a line in one pass instead of a regex that took quadratic time on long runs of blanks, tabs or carriage returns; its output is unchanged. The audit now runs gitleaks on batches of 8 MB over standard input and writes nothing to disk (bounded memory and disk over the whole layer, a progress line on stderr every five minutes, safe to rerun). Token rules (`sk-proj-…`, `ghp_…`, `AIza…` and the like) now mask a token to its end, also with `-` and `_` inside it; a short piece of key body right after a `BEGIN` line or before an `END` line is masked, also in JSON; and an escaped `\r` alone separates body lines. A token right after a JSON-escaped newline, return or tab is masked by every token rule, and so is the body of an encrypted key in diff, quoted, commented, numbered, `grep` or array form; fields and settings next to a split header, and headings above a few dashes, stay. In the audit a separator keeps gitleaks rules from matching across two chunks, and findings over several lines are classified from their own text. Two spans that overlap in part (a `Bearer` token that runs into a split private key) are redacted as one, so no part of the second stays readable.
- **Parent runner jobs with a running child count as light (`lightBy: 'child'`, `job.light`, `job.unlight`, FAB-3897, `src/runner.js`, `src/ledger.js`).** While a running job has at least one running child job (whose record names it as `parentJob`), `reconcileChildLight` classifies the parent as light (`light: true, lightBy: 'child'`), freeing its counted `runner.maxJobs` slot and immediately draining the waiting queue so queued children and waiters can start without deadlocking. When the last running child ends, a `child`-light parent returns to its previous class (counted again if heavy, while explicitly light or manually pinned parents stay light) without ever stopping or pausing an over-ceiling parent, so the next freed slot is accounted to it before queued jobs. A child bypasses `runner.maxJobs` only when taking over a counted or waiting/queued parent's slot (extra children of an already-light parent wait for a slot), and a heavy parent starting after its child is reconciled light on start. The check reads tracked runner IDs and job records only (no `ps`, no full `jobs/` scan), reconciles adopted jobs on startup, surfaces `lightBy=child` / `light: true (by child)` in `keyflip run list|status`, and records `job.light` (`reason: 'by=child child=<id>'`) and `job.unlight` ledger events.
- **No macOS Keychain prompt on any default or background path, and at most one Kiro login read at a time (FAB-3890, `src/kiroapikey.js`, `src/kiro.js`, `src/kirohold.js`, `src/keychainconsent.js`, `src/mcp.js`, `docs/KEYCHAIN.md`).** `keyflip kiro apikey list` and `add` read a byte length only with `--length`, the `kfkc` helper refuses every item it did not make (`not owned`, exit `6`) and prints no digest, and status, list, quota, the daemon and the MCP tools skip a read that could open a permission window unless it was asked for (`--read-keychain`, `KEYFLIP_ALLOW_KEYCHAIN_PROMPT=1`). A Kiro read without an answer stops every further one until `keyflip kiro check` or a restart of the Mac, and `kiro.holdFile` names a file that stops them while it exists. `keyflip kiro switch` replaces a login only when a saved copy holds it word for word and says "rolled back" only after reading it back, and a Claude login renewal first proves that the store can be written.

- **VS Code extension sessions tree view (`vscode-keyflip` v0.4.0, FAB-1147, `vscode-keyflip/lib.js`, `vscode-keyflip/extension.js`, `vscode-keyflip/package.json`, `test/vscode-lib.test.js`).** Adds a second Explorer tree view (`keyflipSessions`, "Claude Sessions (keyflip)") backed by `keyflip sessions --here --json` via `execFile`, pure `sessionTreeItems(data)` metadata shaping (sanitized title or short session id, relative time and byte size, status tooltip; never exposing conversation `preview`), 60 s and view-title refresh, an empty-state welcome message, and a "Rebind to this folder" context menu action reusing `keyflip.rebind`.

- **Alfred launcher integration (`keyflip launcher alfred`, FAB-1145, `src/launcher.js`, `src/cli.js`, `src/commands.js`, `docs/LAUNCHER.md`, `docs/LAUNCHER.tr.md`, `skills/keyflip/SKILL.md`).** Adds `renderAlfred(state, opts)` emitting Alfred Script Filter JSON (`Active` header, per-account items with validated account-name `arg` and cached 5h/7d quota subtitles, and `Rotate to next` with `__next__`), `keyflip launcher alfred [--query <text>]` filtering accounts case-insensitively without a background process, and `--run <name>` / `--next` performing in-place CLI switches (`--only=cli`, refusing `--restart`, respecting `keyflip policy` unless `--force` is passed). Raycast requires a separate TypeScript extension and stays out of scope.

- **Copilot monthly pool row and parked pool state (`keyflip pools park|unpark|parked`, `pools.copilotMonthlyLimit`, `pools.parkPatterns`, `keyflip_pools_park`, FAB-3871, `src/pools.js`, `src/config.js`, `src/ledger.js`, `src/cli.js`, `src/commands.js`).** Adds a failure-isolated `copilot` reader (`monthly premium requests`, resetting at the first day of next month 00:00 UTC) in `keyflip pools` that queries `gh api /user` and `gh api /users/<login>/settings/billing/premium_request/usage` via `exec.runAsync` with a 15 s timeout (never via a shell, never reading credentials/tokens/Keychain), sums current-month Copilot `grossQuantity`, computes `left` against `pools.copilotMonthlyLimit` (integer `0..100000`, default `0` = unknown), and yields `state: 'unknown'` when `gh` is missing, signed out, failing, or returns empty `usageItems`. Adds parked pool state in `pools/parked.json` (`0600`, atomic writes): `keyflip pools park <key> --until <iso> [--reason <text>] --by <who>` (defaulting `--until` to next monthly reset for `copilot`), `keyflip pools park <key> --detect --by <who>` (reading up to 1 MB from stdin, matching built-in Copilot patterns and literal case-insensitive `pools.parkPatterns.<source>` substrings, exiting `0` when parked/already parked or `1` on no match without storing or printing stdin text), `keyflip pools unpark <key> --by <who>`, `keyflip pools parked [--json]` (reads only `parked.json` with no readers or network), automatic lock-guarded expiry cleanup on read writing one `pool.reset` (`result: 'expired'`) event, `pool.parked` / `pool.reset` ledger kinds, `state: 'parked'` + `parked: { since, until, reason }` in `keyflip pools` / `keyflip_pools`, and confirm-gated MCP `keyflip_pools_park`.

- **Mask secrets and configurable personal data in embedding inputs (`convindex.embedInput`, `conv.embedMaskPii`, `conv.embedPiiCategories`, `conv.piiCustom`, `--audit-embed-input`, FAB-3646, `src/secretscan.js`, `src/pii.js`, `src/convscrub.js`, `src/config.js`, `src/convindex.js`, `src/cli.js`, `src/mcp.js`).** Replaces `safeForEmbedding` with `embedInput(text, space, opts) -> { text, masked, clean }` across main-layer, raw-layer (`--embed-raw`), and semantic query embeddings without altering stored main-layer chunk files: always masks secrets via `secretscan.maskSecrets` (skipping prose 40-hex SHAs) and `redactLines`, masks PII via `pii.scrub` with stable markers (`[EMAIL]`, `[PHONE]`, …) when `conv.embedMaskPii` (`auto` | `on` | `off`, default `auto` = on for non-loopback endpoints, off for loopback) is active across `conv.embedPiiCategories` (default `pii.DEFAULT_CATEGORIES` + `address`) plus whole-word case-insensitive `conv.piiCustom` terms, and runs `convscrub.residualCheck`. Non-loopback endpoints refuse dirty chunks (`clean === false`), counting them by category in `report.embedRefused` without sending them or writing vectors, while loopback endpoints embed as before. Raw-layer meta rows record `secretscan.PATTERN_VERSION`, and `--embed-raw` re-scrubs older rows in place before embedding. `keyflip conv index --audit-embed-input [--layer main|raw] [--remote] [--sample N] [--json]` (and MCP `keyflip_conv_index { audit_embed_input: true, ... }`) reports counts only (chunks checked, values masked per category, dirty count, and `gitleaks dir --redact --no-banner` counts per rule in a temporary `0700` directory when `gitleaks` is on `PATH`). Limits: person and company names are only masked when listed in `conv.piiCustom`; free-text secrets with no recognisable shape can still pass.

- **Stale `keyflip mcp` servers delegate tool calls to the current code on disk (`keyflip mcp call`, `mcp.staleCode=delegate`, `mcp.staleDelegateTimeoutSec`, FAB-3847, `src/mcpstale.js`, `src/mcp.js`, `src/config.js`, `src/ledger.js`, `src/cli.js`, `src/commands.js`).** `mcp.staleCode` gains `delegate` as its default (`delegate` | `refuse` | `warn` | `off`), and `mcp.staleDelegateTimeoutSec` (integer seconds, default `120`, range `5..900`) caps child execution. When stale under `delegate`, `tools/call` spawns `bin/keyflip.js mcp call` (resolved from the tracked package root) with `KEYFLIP_MCP_CHILD=1`, sends `{ tool, arguments }` exclusively on stdin (never in `argv`), returns the child's masked content and `isError` unchanged (replacing `mcpServer` on `keyflip_status` with the parent's `{ startedAt, stale, staleSince, delegated }`), kills the recorded child PID on timeout or server shutdown, never falls back to the old in-process code on child failure/timeout, and records `mcp.staleDelegate` (`tool`, `result`, `durationMs`) in the ledger without arguments or output text. `keyflip mcp call` reads one `{ tool, arguments }` JSON object from stdin, executes the tool with stale checking/delegation disabled, and writes one `{ ok, content, isError }` or `{ ok, error, isError }` JSON line to stdout.

- **Auto-stop idle `owner-gone` runner jobs (`runner.orphanIdleMin`, `runner.orphanGraceMin`, FAB-3844, `src/config.js`, `src/ledger.js`, `src/runner.js`, `src/runnercli.js`).** Adds config keys `runner.orphanIdleMin` (integer minutes, default `120`, `0` = off, range `0..10080`) and `runner.orphanGraceMin` (integer minutes, default `10`, range `1..240`). Inside `checkFlags`, any running `owner-gone` job outside a critical section whose log size and mtime have been unchanged for `runner.orphanIdleMin` minutes and whose process group used less than 5 s of CPU in that window (summed across one `ps -ax -o pid=,pgid=,time=` call per check) sends one `runner` notification, writes `job.orphan-idle` to the ledger, and records `orphanIdleSince` and `orphanStopAt`. Once `orphanStopAt` is reached without activity, the runner stops the job's process group through `stop()` with `stopReason: 'orphan-idle'`, writes `job.orphan-stop`, and sends a second notification; if log growth, CPU activity (`>= 5 s`), or a critical section returns first, `orphanIdleSince`/`orphanStopAt` are cleared and `job.orphan-active` is written. `owner-gone` jobs whose log keeps growing are never stopped and emit a single `job.orphan-busy` warning per job. `keyflip run list` displays `idle-stop-at=<HH:MM>` when scheduled, and `keyflip run status` / `--json` include `orphanIdleSince` and `orphanStopAt`.

- **Core ML (ANE) `bge-m3` worker and sharded/transport embedding (`--embed-url`, `--shard k/n`, repeatable `--hold-file`, FAB-3820, `scripts/coreml-embed/`, `src/convindex.js`, `src/cli.js`, `src/mcp.js`).** Adds offline `BAAI/bge-m3` -> Core ML ML Program (`fp16`, `CPU_AND_NE`, enumerated sequence lengths) conversion (`scripts/coreml-embed/convert.py`) and an Ollama-compatible `127.0.0.1` `POST /api/embed` server (`scripts/coreml-embed/server.py`) with single-instance PID/port locking, untruncated fallback forwarding for oversized texts, repeatable `--hold-file` pausing, and count/timing-only logs. On keyflip's side, `conv index --embed-only` and `--embed-raw` (plus MCP `keyflip_conv_index`) accept `--embed-url <url>` as a per-run transport without changing the space hash or `meta.embedding`, refusing with zero writes unless a sample of up to 16 pending chunks matches the space URL with minimum cosine `>= 0.9999` (and refusing when the space URL is unreachable). `--shard k/n` (`1 <= k <= n <= 16`) partitions sources by SHA-1 mod `n`, uses per-shard `embed-<k>of<n>.lock` files that block conflicting unsharded or mismatched-`n` runs while letting concurrent same-`n` shards merge `meta.json` / `vec.json` checkpoints without losing updates, preserves raw-layer yield to `conv index --rescrub` and `buildRaw`, pauses on any `--hold-file`, and surfaces live shards in `keyflip conv status` / `keyflip_conv_status`.

- **Stale-code detection and conversation-tool refusal for `keyflip mcp` (`mcp.staleCode`, FAB-3829, `src/mcpstale.js`, `src/mcp.js`, `src/config.js`, `src/cli.js`).** At MCP server start, `mcpstale.fingerprintTree` hashes `path + size + mtimeMs` (via `stat` only, no file reads) for every file under the package's `src/` and `bin/` directories resolved from the module location, and records the server start time. On `tools/call` (checked at most once every 30 s), if the fingerprint changes, the server becomes permanently stale for that process, prepends a one-line reconnect notice to every tool result, and refuses conversation-text tools (`keyflip_conv_search`, `keyflip_conv_show`, `keyflip_conv_context`, `keyflip_conv_export`, `keyflip_conv_writes`, `keyflip_sessions`, `keyflip_sessions_export`, `keyflip_foreign_export`, `keyflip_chat`, `keyflip_threads`, `keyflip_thread_mirror`, `keyflip_recall`, `keyflip_memory`) with `isError: true` unless config `mcp.staleCode` (`refuse` | `warn` | `off`, default `refuse`) is `warn` (`off` disables the check). `keyflip_status` adds `mcpServer: { startedAt, stale, staleSince }`.

- **Detached runner submit (`--detach`, `KEYFLIP_RUN_DETACH=1`, `--no-detach`), `keyflip run wait --poll-ms <n>`, and MCP `keyflip_run_start` `detach` (FAB-3830, `src/runner.js`, `src/runnercli.js`, `src/runnermcp.js`).** `keyflip run --detach` (or `KEYFLIP_RUN_DETACH=1`; the CLI flag wins over the environment variable, and `--no-detach` overrides the env) writes `jobs/<id>.json` and `queue/<id>.json` atomically and returns exit `0` immediately without waiting for the runner to pick up the job or keeping a client process alive. Detached human output keeps the wrapper-parsed line order (`<id>`, `waiting for a runner slot (...)` or `waiting for the runner to take it (detached)`, `log: <path>`, and the status/stop hint, plus the runner-not-running notice when no runner is serving so the job starts once one comes up), `--json` emits `{ job, detached: true, recordPath, queuePath }`, `keyflip run wait <id>` adds `--poll-ms <n>` (default `500`, bounds `100..60000`), and MCP `keyflip_run_start` accepts an optional `detach` boolean.

- **Mandatory reason for high-priority runner jobs (`--reason`, FAB-3819, `src/runner.js`, `src/runnercli.js`, `src/runnermcp.js`).** Adds `--reason <text>` to `keyflip run [start] --priority <p>` and `keyflip run prio <id> <p> [--by ...] [--reason <text>]`, and an optional `reason` string to MCP `keyflip_run_start` and `keyflip_run_prio`. Refuses `high` priority without a non-empty reason (leaving jobs and the ledger untouched), keeps reasons optional for `normal` and `low`, trims and collapses newlines to spaces, masks secrets via `ledger.scrub`, caps `priorityReason` at 200 characters on the job record, writes `from=<f> to=<t> by=<b> why=<reason>` in `run.priority` ledger events, and displays `priorityReason` in `keyflip run status` and `--json` outputs.

- **Rescrub clears every vector space (FAB-3634 with FAB-3557, `src/convindex.js`).** `conv index --rescrub` dropped only the legacy vector of a re-masked conversation; vectors of the same text in other space stores (`spaces/<hash>/`) stayed. It now drops them from every space store of the layer, files and `vec.json` rows, one `vec.json` write per space per batch.

- **Per-space conversation vector stores for side-by-side embedding models (`conv.embedUrl`, `conv.embedModel`, `conv.embedDims`, `conv.searchSpace`, `conv.queryInstruction`, FAB-3634, `src/config.js`, `src/embed.js`, `src/convindex.js`, `src/recall.js`, `src/cli.js`, `src/mcp.js`).** Resolves the embedding build space through one shared `buildSpaceOf(ctx, opts)` helper (`KEYFLIP_EMBED_URL` / `KEYFLIP_EMBED_MODEL` still win over config; `conv.embedDims` `0` or `32..4096` sends `dimensions` and differentiates spaces by hash). Non-legacy spaces write atomically under their own `vec.lock` into `conv-index/spaces/<hash16>/` (`vectors/*.f32` + `vec.json` + per-space `embed-rate.jsonl`, and `raw/spaces/<hash16>/` with `.f16` for `--embed-raw`) with `0600`/`0700` permissions while leaving legacy `vectors/` and `meta.sources[id].vec` untouched, preserving chunk-hash reuse per store, and clearing all stores on `forget()` / deleted sources. `conv.searchSpace` (`auto` | `build` | `legacy`, default `auto`) picks the space with more embedded main-layer chunks (ties to legacy) and embeds queries with that space's URL, model, dimensions, and query-only `instruction` (`conv.queryInstruction`, defaulting to the Qwen3-VL retrieval prompt when the model id contains `Qwen3-VL-Embedding`). `keyflip conv status` / `keyflip_conv_status` list every space per layer with disk size and build-only rate/ETA, `keyflip conv index --spaces` summarizes stores on disk, and `conv search --json`, `keyflip_conv_search`, and `keyflip_conv_context` include `space: { model, dims }`. README documentation follows in a later step.

- **Account switching for Factory Droid, Sourcegraph Amp, and Kilo Code plus pre-limit conversation account filtering and panel/MCP visibility (FAB-3377, `src/clisurfaces.js`, `src/surface.js`, `src/session.js`, `src/cli.js`, `src/commands.js`, `src/convindex.js`, `src/panel.js`, `src/mcp.js`).** Extends `clisurfaces` (0600 credential captures, backups, and secret-free `meta.json`), `surface.js` (`switchable`, `switchHint`, `captureDir`, `keyflip_surfaces` description), `session.launchCommand` (`FACTORY_HOME`, `AMP_HOME`, `KILOCODE_HOME`), CLI commands (`keyflip droid|amp|kilocode [status|list|capture|switch|backups|restore|remove]`), and MCP `keyflip_launch_cmd` / `keyflip_cli_surface*` / `keyflip_migrate_export` schemas to Factory Droid (`~/.factory/auth.json`), Sourcegraph Amp (`~/.local/share/amp/secrets.json`), and Kilo Code (`~/.kilocode/config.json`). `convindex.activeSources` filters by `opts.account` before applying search limits, `panel.js` surfaces detected AI tools and conversation index metrics in live state and share-safe snapshots, and `keyflip_conv_index` exposes `staleVectorSources`, `staleVectorChunks`, `staleModel`, and `backgroundEmbed`.

- **Job priority for the runner waiting queue (`high | normal | low`, FAB-3662, `src/runner.js`, `src/runnercli.js`, `src/runnermcp.js`, `src/ledger.js`).** Adds a `priority` field (`high` | `normal` | `low`, default `normal`; older records read as `normal`) to runner job records and queue requests (`queue/<id>.json`), set via `keyflip run --priority high|normal|low` (refusing invalid values with a usage error) and MCP `keyflip_run_start`. Waiting-queue ordering (`compareRequestOrder` used by `waitingAhead` and `serve`'s queue drain) orders by priority first (`high`, `normal`, `low`) then arrival (`requestedAt`, `id`), without bypassing `runner.maxJobs` or preempting running jobs. Adds `keyflip run prio <id> <high|normal|low> [--by <tool>:<name>]` and MCP `keyflip_run_prio` (updating under the per-job record lock, refusing non-waiting/non-queued jobs, and defaulting `--by` to `KEYFLIP_RUN_OWNER` then the job's owner), writes `run.priority` ledger events for `high` starts and priority changes, displays non-normal priorities (`prio=high` / `prio=low`) in `keyflip run list`, and includes `priority` in `run status` and `--json` outputs.

- **Secret masking in main-layer conversation chunks, expanded `secretscan` patterns, and `keyflip conv index --rescrub [--dry-run]` (FAB-3557, `src/secretscan.js`, `src/pii.js`, `src/convindex.js`, `src/cli.js`, `src/mcp.js`, `src/handoff.js`, `src/rulesmodel.js`, `src/router.js`, `src/ctxsync.js`, `src/projctx.js`, `src/checkpoint.js`, `src/brain.js`).** `secretscan` adds Hugging Face (`hf_…`), keysmith (`ks_…`), prefix-only Sourcegraph (`sgp_…`), Cloudflare Origin CA (`v1.0-…`), `curl -u`/`--user` and `-H` auth header rules, and entropy-gated `generic-api-key` assignments (`>= 3.5` bits/char, skipping env refs, placeholders, UUIDs, and bare 40-hex git SHAs in prose `maskSecrets`), and every `SECRET_PATTERNS` caller now routes through `redactShapes` so `validate` guards are honoured everywhere. `convindex.chunkBody` masks secrets with `[REDACTED:secret]` after profanity filtering (leaving PII searchable and reporting `secretsMasked` when non-zero), and `keyflip conv index --rescrub [--dry-run]` walks existing main and raw chunk files under `build.lock`, batching re-masked chunks, sidecars, vector drops, and `meta.json` updates under `meta.lock` (flushing every 200 changed files, 60 s, or 256 MB).

- **Embedding checkpoints no longer rewrite meta.json after every conversation (FAB-3657, `src/convindex.js`, `src/config.js`, `src/cli.js`).** An embedding run wrote its meta.json checkpoint when 10 conversations or 15 s had passed, but took the time before the write; on a large index (88 MB meta.json, ~15 s per write under load) every conversation was due again, so the file was rewritten per conversation (~14 GB/h of disk writes, embedding ~4-10x slower than the endpoint allows). The cadence is now `conv.embedCheckpointSources` (default 200) and `conv.embedCheckpointSec` (default 300), counted from the end of the write; embed.lock still refreshes every 15 s. New `conv.rawWaitsForMain` (default on) and `conv index --embed-raw --alongside-main` let the raw layer embed while the main layer still has pending chunks.

- **Configurable embedding resource gate (`conv.embedGateCmd`, `conv.embedGateEveryS`, `src/convindex.js`, `src/config.js`).** When `conv.embedGateCmd` is set (default `''` = off), `makeLoadPacer` checks it before the first embedding batch and at most once per `conv.embedGateEveryS` seconds (default `60`, `10..3600`): exit `1` waits and retries while keeping run guards and `--pause` active and logging `embedding waits: <reason>` / `embedding resumes after <n> s` on changes, while any other exit, timeout (`30 s`), or spawn error proceeds with one warning per run (`embedding gate command failed (<why>); not waiting`).

- **Pattern-based light-job detection for the runner (`runner.lightPatterns`, FAB-3570, `src/runner.js`, `src/config.js`).** Adds config key `runner.lightPatterns` (string, default `''`) for comma-separated patterns (`*`/`?` basename globs across unwrapped command words, and `first:<name>` for the leading program after `env`/shell `-c` and `cd` prefixes) plus pure helper `runner.lightPatternMatch(cmd, patterns)`. At `submit()` time, non-`--light` commands that match a configured pattern are marked `light: true` with `lightBy: 'pattern:<pattern>'` (explicit `--light` keeps `lightBy: null`; config read errors degrade to no patterns) so watcher jobs bypass and do not count against `runner.maxJobs`.

- **Full-coverage conversation discovery, `--embed-only`, single main index lock, and embedding ETA (FAB-3522, `src/conversations.js`, `src/convindex.js`, `src/config.js`, `src/cli.js`, `src/mcp.js`).** `conv.sourceBudget` (int, default `0` = no cap, `0..10000000`) replaces the fixed 50,000-source `SOURCE_BUDGET` default in `conversations.discover()` while keeping per-app fairness when a cap is configured. `conv.maxLoadFactor` now defaults to `0` (off, because the 1-minute load average counts all runnable processes rather than GPU embedding cost; `conv.maxRssMb` and the embedding pause stay). `keyflip conv index --embed-only` skips discovery and scan to embed pending rows already in `meta.json` oldest-first (rejecting `--no-embed`), a `build.lock` beside `meta.json` ensures one main `conv index` build runs at a time (exiting `0` with the holder pid or taking over dead locks), and `keyflip conv status` / `keyflip_conv_status` report rolling 60-minute `embedRate` (from a size-capped `embed-rate.jsonl`) and `embedEta`.

- **Copilot CLI account tracking, signed-out alarms, and premium/credits quota rows (FAB-3529, `src/toolusage.js`, `src/quotatable.js`, `src/loginhealth.js`).** `toolusage.copilotLogin` reads only `lastLoggedInUser` (`{ login, host }`) from comment-stripped `~/.copilot/config.json`, resolving the Copilot token in order from `GITHUB_COPILOT_TOKEN`, the `copilot-cli` macOS Keychain item matching that account (probed without `-w` before reading the secret), or `gh auth token` only when `gh api user` matches the same login. `quotatable` emits `copilot / <login> / premium` (with `used`, `left`, `resetsAt`, `plan`, `source`, `ageSeconds`) and a second `credits` row only when the usage response carries an AI credits snapshot. When `lastLoggedInUser` or its keychain token is missing, or the usage endpoint returns `401`/`403`, `toolusage` clears stale usage, raises one daily `copilot-login` needs-human notice (`fix: 'copilot login'`) cleared on the next `200`, `quotatable` emits `used: null` with `signed out: run \`copilot login\``, and `loginhealth`marks the Copilot login`logged-out`.

- **Concurrent top-level job ceiling for the runner (`runner.maxJobs`, FAB-3535, `src/runner.js`, `src/config.js`, `src/runnercli.js`, `src/runnermcp.js`, `src/ledger.js`).** Adds config key `runner.maxJobs` (int, default `0` = unlimited, `0..512`, takes effect on the next pass without restarting the runner). Top-level counted jobs beyond the ceiling enter a new live `waiting` state (`waitingSince`, ledger event `job.wait`, request file kept on disk until a slot opens) and start FIFO once a running or adopted job exits; stale-request expiration applies only to unpicked `queued` requests, `stop` on a `waiting` job removes its queue file without signalling, and `serve()` closes `waiting` records whose queue file is missing as `failed`. Nested jobs whose `KEYFLIP_JOB_ID` names a live job (recording `parentJob`) and light jobs (`--light`, `submit({ light: true })`, or MCP `keyflip_run_start` `light: true`) start immediately without counting against or waiting behind the ceiling. `keyflip run` prints `waiting for a runner slot (<used>/<max> busy, <n> ahead)` with exit `0`, `keyflip run list` shows `slots: <used>/<max> busy, <n> waiting` and waiting ages, and JSON outputs include `waitingSince`, `parentJob`, `light`, and `runner.slots`.

- **`job-lost` notification, `command` notify channel, and `keyflip run service --check` (FAB-2757, `src/runner.js`, `src/notify.js`, `src/cli.js`, `src/runnercli.js`, `src/mcp.js`).** When `runner.serve` re-adopts jobs on startup and closes any dead jobs as `lost`, it emits a single non-blocking `job-lost` notification (`{ message, count, jobs }` capped at 5 entries with `id`, `owner`, `label`, and `endedAt` only — no `cmd`, `cwd`, `log`, or account details). `notify` adds `job-lost` to default `KNOWN_EVENTS` (leaving explicit `events` lists untouched) and adds a third `command` channel configured via `notify set --command <abs-path> [--command-arg <val>]...` / `--no-command` / `notify off` and MCP `keyflip_notify_status` / `keyflip_notify_set` (`command`: 1–8 string argv array starting with an absolute path, no control characters, run asynchronously without a shell and killed after 5 s, with `{ event, payload, at }` JSON on stdin). `keyflip run service --check` exits `1` when no runner is alive (`0` without `--check`). README documentation follows in a later step.

- **Unattended account switching under one policy (FAB-2404): `keyflip autoswitch plan`, MCP `keyflip_autoswitch_plan`, `autoswitch.warnPoints`.** `plan [--assume name=pct[@ISO]] [--json]` shows, read-only, the policy, each account's usage, weekly reset and whether it can be a target, the decision the service would take now and the account the threshold move would take (`src/autoswitchplan.js`; tests run it next to the tick on the same readings). The tick sends one "switch coming" notification when the active account is within `autoswitch.warnPoints` (default 2) of the threshold, and a readable one when it moves back. Under `soonest-reset` it no longer returns to the account it left when that one's weekly window now resets later than the active one's by more than `autoswitch.soonestMarginHours`; the early move needs a target with at least the switch-back floor of room (no ping-pong with an account left at 99 %); a saved login that is dead (expired, refresh refused) is never a CLI or desktop target; and the desktop's "never a fuller account" guard lets an early (soonest-reset) move through (a manual hold still wins). `autoswitch install` (CLI and MCP) writes only the flags given into the job, so the service follows `keyflip config` on every check; the MCP service tool accepts `soonest-reset`.

- **`keyflip conv index --embed` slows down on a loaded machine and does not start in a boot storm (FAB-2490, `src/convindex.js`, config `conv.maxLoadFactor`, `conv.maxBackoffMs`, `conv.loadGiveUpMin`, `conv.minUptimeMin`).** Before each embedding batch it reads the 1-minute load average; above `conv.maxLoadFactor` x cores (default 1.5) it sleeps first, twice the fixed `--embed-pause-ms` (500 ms when none is set), doubling per batch up to `conv.maxBackoffMs` (60 s), and starts over after one calm reading. When the load stays above twice that limit for `conv.loadGiveUpMin` minutes (10) it saves its progress and exits 0 (`backing off: load N, uptime M; next interval resumes`); a run that starts less than `conv.minUptimeMin` minutes (5) after boot does the same without scanning or embedding. The 5-minute progress line now shows the load and the pause in use. The fixed pause, `--embed-pause-ms` and `--max-embed` behave as before.

- **Conversation search folds Turkish letters and tolerates typos (FAB-1912, `keyflip conv search`, MCP `keyflip_conv_search`).** `bm25.fold()` maps ı İ ş ğ ü ö ç to i s g u o c (one character each, so snippet positions stay valid) and the tokenizer uses it, so `darboğaz` and `darbogaz` are one word instead of `darbo` + `az`. When a long query term matches nothing, or fewer chunks match than a page, the index vocabulary (`tokens/<key>.voc`, cached in `vocab.cache`) supplies terms within edit distance 1 (4 to 6 letters) or 2 (7 and more; a swap of two neighbours counts 1); they are scanned as extra terms that score 0.5 or 0.3 of a real match, so exact hits always come first, and the result lists them in `fuzzy` (CLI: a dim `fuzzy: typo -> word` line). Token sidecars are tagged with `tokens/VERSION` (now 2); the first search or build after the upgrade rebuilds them from the chunk files, once and silently, with no transcript parse. Default mode stays hybrid.

- **`keyflip retention [--json]`, `keyflip retention fix [--confirm]`, MCP `keyflip_retention` (read-only) and a `chat retention` row in `keyflip doctor` (`src/retention.js`, `src/cmd/retention.js`).** Claude Code deletes transcripts older than `cleanupPeriodDays` (default 30 days) from `~/.claude/projects`, and `claude --resume` cannot reopen them. `retention` lists, per app keyflip reads chats from, the current value, the default, whether history older than N days will be deleted, a project-level override (reported only) and the vendor doc URL. Codex, Kiro, Cursor, opencode, Gemini CLI, Copilot, Qoder and Command Code report `no auto-delete known` (checked 2026-12-03; no documented setting, so no fix and no invented key). `fix` without `--confirm` prints the plan and writes nothing; with it, under the `claude-settings` lock, it backs the file up to `<config dir>/backups/`, sets `cleanupPeriodDays` to 36500, and keeps every other key, the indentation, the trailing newline and the file mode. Invalid JSON is refused; a value already at 365 or more is never lowered. No conversation file is ever written or deleted.

- **Search and recover what agents wrote to files: `keyflip conv writes search|paths|status`, `keyflip conv file <path> [--history] [--at <ISO>] [--out <file>] [--force]` and MCP `keyflip_conv_writes` (`src/convwrites.js`, `src/cmd/convwrites.js`).** Reads the masked write-input store that `conv index --writes` (or `conv.writes.enabled`, default off) builds. `search` matches the masked bodies and the one-line summaries and prints path, time, session, sub-agent mark, tool and an excerpt of at most 400 characters (`--path`, `--since`, `--limit`, `--json`). `conv file` rebuilds a file by replaying its events in order (Write sets, Edit applies old → new, `>>` appends; `sed -i`, `python` and `node` writes are listed as not replayable, an edit whose old text is missing is reported as a gap) with a `confidence` of `full` (the chain starts at a Write, or an Edit with an empty old text that creates the file, and every step applied unmasked; a shell heredoc body containing `$` or a backtick makes it `partial` because an unquoted heredoc would have been expanded) or `partial` with the reasons; `--at` rebuilds as of a moment, `--history` lists every recorded write, `--out` writes mode 0600 and refuses to overwrite without `--force`. Nothing builds the store on read, and every text is masked once more on the way out. The MCP tool is read-only and never returns more than 400 characters of body per hit.

- **The use-it-or-lose-it pick strategy and the weekly "burned unused" history (FAB-1801).** `keyflip run --account auto --strategy use-it-or-lose-it` (or config `pace.strategy`) picks, among the accounts with headroom, the one whose weekly window resets soonest; the 5 h window, the weekly reserve and the job's model pool (Opus, Sonnet, Fable: a `weekly:<scope>` pool now gates every model id that names that scope, for both strategies) still rest an account, and the desktop app's account is taken only when no other fits. `keyflip pace --strategy S --next N` previews the next N picks; every auto or named start writes a `pace.pick` ledger event with the strategy and reason. `keyflip run --account auto|<name> --attach -- cmd` runs the command here, on this process's stdio (for callers that talk to Claude over stdio, such as Archon through the Agent SDK), on the picked account's environment; its reservation holds the pid and counts as a running job until it exits, keyflip leaves that login alone meanwhile, and the exit code is the command's. `keyflip pools history [--weeks N] [--json]` lists, per account and weekly reset, the share still unused at the last reading before the reset.

- **The provider usage panel: `keyflip quota --all [--live] [--json|--xbar]`, keyflipd `GET /v1/usage` and `GET /v1/pace`, MCP `keyflip_usage_panel`, a SwiftBar / xbar menu-bar plugin (`src/usagepanel.js`, `menubar/keyflip.2m.sh`, `docs/panel.md`).** One row per provider × account × pool for every provider in use (Claude accounts, Codex, Gemini CLI, Antigravity, Kiro accounts and API keys, Qoder, Cursor, Copilot, opencode, TokenRouter, OpenRouter, Groq, Mistral, Cloudflare, Kilo, Console API credits) with used, left, unit, reset time, source, age and state (ok, near, out, unknown), or the exact reason there is no reading; every string passes secretscan. CodexBar's CLI (MIT) is a reader backend when installed: it runs only on a live read and its answer is cached in `codexbar-usage.json` (`0600`, identities dropped); `panel.codexbarProviders` picks the providers (Claude, Codex and Kiro are left out by default because keyflip manages their logins and CodexBar may refresh them) and `panel.codexbarPath` its location; without it those rows say `codexbar not installed`. keysmith's sources (id, disabled, whether a key is set; never the key) and its x-ratelimit headers give the keysmith rows. A live read keeps its rows in `usage-panel.json`, so a cached read still shows live-only readings for providers with no reading now. keyflipd's `usage` part now runs `quota --all --live`.
- **keyflipd: one launchd agent (`dev.keyflip.daemon`) for all background work, and keyflip's own agent model (`src/keyflipd.js`, `src/daemoncli.js`, `src/agentmodel.js`, `src/needshuman.js`, `src/kfagent/skills.js`, `src/kfagent/toolloop.js`, `skills/agent/`, `docs/agent-harness.md`).** `keyflip daemon start|stop|status|logs|ui|notices|clear|run`. The daemon supervises the refresh daemon, `refresh --all --due`, the runner, the agent loop and the usage readers (`quota --live` every `daemon.usageMinutes`; the Claude usage cache itself is kept current by the agent loop's pace read), plus the conversation index when it was scheduled; a part that exits is restarted with a back-off (5 s doubling to 10 min). `start` writes its record and plist, loads the daemon and only after launchd holds it folds the separate launchd jobs in (unload `-w`, recorded in `daemon-record.json`); `stop` loads exactly those again, and while they are folded `refresh --schedule`, `run install` and `agent install` refuse to install a second copy; the autoswitch service is left alone. The agent's model comes from a chain (`agent.models`: keysmith, a local Ollama `agent.ollamaModel`, a Claude API key `agent.apiProvider`/`agent.apiModel`), never a subscription token; with none reachable the deterministic steps still run. Task skills in `SKILL.md` folders (collect quotas, renew logins, desktop move, daily summary; the owner's own in `<configDir>/agent-skills/`) run in a tool loop (`toolloop.runSkill`) whose permission model denies tools outside a skill's `allowed-tools` and has no money tool; a desktop move is only recommended. The loop runs `daily-summary` today; the other three are loaded and callable but no tick calls them yet. The agent writes a daily summary (`agent-summaries/<day>.md`, after `agent.summaryHour`). A saved-browser-session reading that meets a sign-in page, CAPTCHA or OAuth consent stops and writes a "needs human" notice (`needs-human.json`, ledger kind `needs-human`). A read-only loopback page and `GET /api/state` (`daemon.port`, default 47821) show quota, pace and notices. `keyflip doctor` gets a `daemon` line, and jobs the daemon folded in are no longer reported as unloaded. The pacing, agent, reset-cache and desktop-hold state files (and the daemon's) are reserved, so they no longer show up as fake accounts in `keyflip list` and `keyflip quota`.

### Changed

- **Backup rotation with Trash support and lightweight `appsessions` undo journals (FAB-3548, `src/backuprotate.js`, `src/config.js`, `src/appsessions.js`, `src/backup.js`, `src/capturekeep.js`, `src/desktopnotice.js`, `src/codex.js`, `src/commandcode.js`, `src/migrate.js`).** Every backup kind keeps the newest `backups.keep` (default `3`) copies and moves extras older than `backups.trashAfterDays` (default `7`) to the Trash (`~/.Trash` on macOS, freedesktop `Trash/files` + `Trash/info/*.trashinfo` on Linux, cross-volume `EXDEV` verified copy fallback, `rmSync` retained on Windows), letting younger extras wait until they age out. `appsessions` now writes compact `.json` undo journals (`undoMerge` still reads legacy backup directories) instead of copying whole session stores.

- **`keyflip conv index --pause` / `--resume` now pauses all GPU embedding (main and raw layers) while keeping lexical indexing current (FAB-3428, `src/convindex.js`, `src/cli.js`).** `embedPause` writes/removes both `<index dir>/embed.pause` and `<raw index dir>/embed.pause` (with `rawEmbedPause`/`rawEmbedPaused` kept as thin wrappers); `convindex.build` and detached `--background` workers check `embedPaused` before the embed phase, before each source, and before each batch request, committing finished vectors and exiting `0` with `embedding.paused: true` and `scanState.lastRun.embedPaused: true` while chunks, tokens, and the raw layer still update normally. `conv index --pause`/`--resume --json` keeps `rawEmbed` and adds `embed: { paused, changed }`, text reports print `embedding paused (keyflip conv index --resume)`, and `conv status` shows `embedding: paused`. README text follows later.

- **Split the bundled `keyflip` skill into a short body plus one-level topic references and ship `skills/` in the npm package.** `skills/keyflip/SKILL.md` shrinks from 1,018 lines (83 KB) to under 200 lines / 8 KB (keeping frontmatter, ground rules, consent rules, core status/switch/rate-limit flows, and a routing table) while moving detailed sections verbatim into `skills/keyflip/references/*.md`. Added `"skills/"` to `package.json` `files` so npm installs include the bundled skill.

- `.nvmrc` pins Node 24: the website (Astro) needs at least 22.23.4 on the 22 line. CI still runs Node 22, and the package still supports Node 20 and later.

### Added

- **The switch gate: every keyflip switch that quits an app waits for that tool's critical jobs, records what it cuts and wakes the owners afterwards (`src/switchgate.js`, config `desktop.criticalWaitSeconds`, default 1800).** Gated: the Claude Desktop agent flow (journal step `gate`), `--restart` and instance-target switches, the follow-the-CLI desktop restart, the menu, and `keyflip instance launch|kill` (Kiro, ChatGPT, Cursor, Claude clones; the MCP tools refuse at once instead of waiting). Ledger: `switch.wait` (job and lock), `switch.quit` with the at-risk list (full list in `runner/cut/`), `switch.verify` per woken owner (resume path or `runner/notices/<owner>.json`); a timeout is `switch.fail` with nothing changed. `keyflip state` shows `gates.waiting` ("waiting for <job> (<lock>) since <t>, up to <limit>") and `gates.failed`; `keyflip <account> --only app --dry-run` prints the gate decision. CLI-only credential swaps are not gated.
- **`keyflip sessions share [--dry-run]`** (same as `keyflip consolidate`): the desktop session sharing now merges each session's title (newest rename wins) and archive state (sticky) across accounts before it copies anything, backs up every record it changes (`backups/session-fields-<stamp>/`) and prints how many titles and archive states it changed.
- **`keyflip add --app --as <slot>`**: the explicit override for saving the app login into a slot that holds another email.

- **Spread work over the Claude accounts by quota left and time to reset: `keyflip pace`, `keyflip run --account auto`, `keyflip agent run` (`src/pace.js`, `src/accountdir.js`, `src/kfsupervisor.js`, `src/pacecli.js`).** `keyflip pace [--json] [--cached] [--model M] [--watch]` (MCP `keyflip_pace`, read-only) shows per account the weekly % used and left, hours to reset, the burn rate from the usage history (null when unknown, never guessed), the safe rate, headroom at reset, an urgency boost near the reset, and a recommendation (take more, normal, slow down, rest), plus the account for the next job and a desktop-app recommendation. `keyflip run --account auto|<name> [--model M] [--force] [--fallback <provider>] -- claude -p …` starts a headless job under the runner on that account in its own official Claude Code config directory (`<configDir>/accounts/<acct>/claude`, `CLAUDE_CONFIG_DIR`), so jobs on different accounts run at the same time without a switch; the picker ranks by remaining quota over time to reset, spreads concurrent starts through a lock and reservations, never picks an account in rest, and moves new jobs off a 5 h, weekly or model pool at 98 % (`pace.hardStopPct`). A spent-quota 429 rests the account; a per-minute 429 paces starts on it (`keyflip pace note`, the plugin's `StopFailure` hook, the agent's scan of ended jobs; ledger kind `pace.limit`). A job runs where the account's login already lives (the live login shares `~/.claude`, a parallel session shares its directory), so one refresh token never has two holders; keyflip's own renewal skips an account while a job runs on it, and a renewed login (file or macOS Keychain copy) is written back only to the same account, after its identity is checked. `ANTHROPIC_BASE_URL` is removed from the job's environment and a gateway-routing `settings.json` refuses the job, so a subscription login never reaches a gateway. `keyflip agent run|install|uninstall|supervisor` (launchd `dev.keyflip.agent`) runs every 10 minutes: health, renewals, account-directory sync, 429 scan, pace and desktop advice, `agent.tick` in the ledger and its last tick in `keyflip state`; its one-line advice comes from a keysmith alias (`agent.model`, default `cheap`) or a Claude API key through `agent.provider`, never a subscription token, and a model that cannot be reached changes nothing else. No proxy, per-request token injection or request rewriting (ideas from TeamClaude, maxpool and claude-pool, all MIT; no code copied). The plugin adds the `SessionStart` and `StopFailure` hooks; a `UserPromptSubmit` rebalance is not added, because it would move every CLI session at once.
- **`keyflip quota` accounts for every provider.** Each of Claude, Codex, Kiro, Antigravity, Gemini, Copilot, Qoder, opencode, keysmith and API credits gets a row: a reading with its source and age, or the exact reason there is none. Codex's compressed rollout logs (`.jsonl.zst`) are read; a window that reset after the last reading shows no number; Kiro shows the usage its IDE logged; keysmith's x-ratelimit rows are in the default table; a Claude account whose saved login is a long-lived token says so. `keyflip quota --live` also asks the network and CLI readers (agy pools, Copilot with a token, the saved claude.ai browser session). Gemini CLI, Qoder, opencode, Kiro CLI (beyond the IDE log) and the balance endpoints of keysmith's HTTP sources have no reader yet: they get a row with the reason, not a reading.

- **Long jobs outside every agent app: `keyflip run --owner <tool>:<name> -- <cmd>`, the ledger and `keyflip state` (`src/runner.js`, `src/ledger.js`, `src/kfstate.js`).** One launchd agent (`dev.keyflip.runner`, `keyflip run install|service`) runs each job in its own process group with the runner as its parent, so the job survives the caller's app quitting for an account switch; any tool can own a job (claude, claude-desktop, kiro, agy, qoder, cursor, codex, chatgpt, script, other). `keyflip run list|status|logs|wait|stop|critical` manage jobs (`stop` signals only the recorded group and refuses a reused pid; nothing is matched by name); the job table (`runner/jobs/*.json`) survives a runner restart and live jobs are re-adopted. Critical sections come from `--critical`, a `--critical-lock` made by the job's process tree, or `run critical enter|leave`. `keyflip run orphans-at-risk [--tool T]` lists, read-only, what would die if an app quit. A monthly JSONL ledger (`ledger/YYYY-MM.jsonl`, 12 months) records job, switch-step, capture, renewal and autoswitch events with no token, cookie, password or prompt text and with emails masked to the account slug; `keyflip ledger query` filters it. `keyflip state` keeps its login-health fields and adds the active account per tool, running jobs, critical sections, a pending switch with its step and reason, and the last 20 ledger events. MCP: `keyflip_state`, `keyflip_run_list`, `keyflip_run_status`, `keyflip_ledger_query` (read-only), `keyflip_run_start`, `keyflip_run_stop` (`confirm: true`). `keyflip run <account>` still starts a parallel session.
- **Claude Code plugin (`plugin/keyflip`, local marketplace `plugin/.claude-plugin/marketplace.json`)** with keyflip's MCP server and skill; the skill gains `references/runner-ledger.md`. `keyflip mcpreg` now projects into Antigravity (`~/.gemini/antigravity/mcp_config.json`) and names Qoder as not projected, with the reason.

- **Frictionless sign-ins: `keyflip health`, `keyflip state`, `keyflip renew --long-lived`, `keyflip restore-capture` and MCP `keyflip_health` (`src/loginhealth.js`, `src/capturekeep.js`).** `keyflip health [--json]` shows one row per provider, account and surface (Claude CLI, desktop app and browser; Kiro CLI, IDE and API keys; Antigravity; Codex/ChatGPT; Gemini; Copilot; Qoder; keysmith sources) with kind, expiry, last renewal and its result, whether it renews without a human, and the next action; a login that needs a sign-in within 72 hours is `needs-human`, and anything keyflip cannot read is `unknown` with the reason. Every Claude CLI account without a one-year token is flagged with `keyflip renew --long-lived <acct>`. A capture that cannot authenticate (desktop: no `sessionKey`; OAuth: no refresh token and not a one-year token) never replaces one that can, every re-capture (`add`, a switch's outgoing-login save, `browser capture`, the daemon) first keeps the previous Claude capture in `<configDir>/capture-backups/<acct>/<surface>/<stamp>/` (last 5, `0600`, a secret dir: never versioned or backed up), and `keyflip restore-capture <acct> --surface app|cli|browser [--from <date>]` puts one back. The refresh daemon (`com.keyflip.refresh-daemon`) now runs a renewal pass every 15 minutes: guarded Claude CLI OAuth refresh, a re-save of the desktop app's own login while the app is closed, one `login-renewal` ledger event (`events.jsonl`) per renewal with its result (also for Antigravity and Codex), and once per day per login a `login-needs-human` notice in the ledger and in `login-health.json` (`keyflip state`). The notify path carries it only to sinks the user enabled for that event, so there is no desktop banner by default.

- **Desktop switches that finish by themselves (`keyflip <account> --only app`, `keyflip_switch surface=app`, `autoswitch.appThreshold`).** The desktop app's account is evaluated apart from the CLI's (`autoswitch.appThreshold`, default 95; `autoswitch.threshold` stays CLI-only) and a switch of the app alone, by hand, through MCP or from autoswitch, always runs through the journaled desktop agent (`desktoprestart.switchViaAgent`): notice, bounded turn-edge wait, quit, swap, open, verify, resume, close. A manual request ignores the minimum switch interval, is never retargeted to the CLI account, and leaves a visible pending record when it cannot finish. `keyflip_switch` takes `surface: all|cli|app` and decides `alreadyActive` per surface, so a CLI that is already on the account no longer hides a desktop app that is not.
- **`platform.quitClaude` answers Claude's own quit confirmation (macOS).** After sending the quit it reads dialogs through System Events and presses a localized quit button (Quit, Çık, Kapat, … an explicit list) only on a sheet or dialog of the Claude process (name and bundle id), never on a dialog with a text field or of any other process. The quit request is sent without waiting for the reply, so Claude's "still working" sheet (`Quit anyway` / `Wait for Claude` / `Cancel`) no longer blocks keyflip for the Apple-event timeout; `Quit anyway` is pressed, the other two never. A failed quit closes the agent's flow (an automatic request retries after 30 minutes with a fresh turn-edge check; a manual one is dropped), and a switch of both surfaces stops before the CLI moves when Claude did not close. It returns a structured result (`closed`, `needs-accessibility`, `foreign-dialog`, `timeout`, `unsupported`) and every caller prints it instead of assuming success; a missing Accessibility permission is reported with the exact System Settings path. See `docs/DESKTOP-SWITCH.md` for the limits.
- **`keyflip handover <account> [--close-old] [--wait <s>]`.** Opens the account's isolated Claude clone with `open -n` while the main app keeps running, reports what moves and what stays (running Code sessions and scheduled tasks live in the main app's data), and closes the old app only on request and only when it is idle.
- **`keyflip agent status` shows the wait reason, the last error and the pending request; every desktop-agent step writes a line to the keyflip log.**
- **`keyflip quota` / `keyflip status` show the Claude desktop app as its own surface** (account, headroom, threshold), and autoswitch records one pending desktop switch when that account is over its threshold while the CLI account is fine.

- **`evren` and `keysmith-limits` providers in `keyflip usage --providers`, the TUI usage view and `keyflip_provider_usage`.** Reads the `x-ratelimit-*` snapshot keysmith records in `~/.polyctl/keysmith/ratelimits.json` (no network call, no key read) and shows remaining requests and tokens as `requests` / `tokens` windows with reset times; entries older than 24 h are `unknown` (with `raw.ageSeconds`), a fresh remaining-0 state is `throttled`, and a missing or malformed file never throws.
- **`keyflip memory check-dir <dir> [--near <0..1>] [--json]` (`src/memdir.js`) and read-only MCP tool `keyflip_memory_check_dir`.** Audits a Claude auto-memory directory (`MEMORY.md` + topic `*.md` files) strictly read-only: checks index consistency (`missing_files`, `unindexed`), broken `[[wikilinks]]`, missing backticked local paths (skipping wildcards), per-file bytes/lines and top 10 largest files, exact content-hash duplicates, word-trigram Jaccard near duplicates (default threshold `0.5`), and frontmatter `type` counts plus files missing `description`. Shortens home paths with `~`, never includes file content in output, and exits `0` when clean, `3` when findings exist, or `2` on usage errors.
- **Per-entry `surfaces` allow-list in the MCP registry (`src/mcpreg.js`, `keyflip mcpreg add --surfaces`, `keyflip_mcpreg_set`) and redacted machine-readable listing (`keyflip mcpreg list --json`, `keyflip_mcpreg_list`).** `keyflip mcpreg add <name> --surfaces <id[,id...]|all> -- <cmd>` stores an optional `surfaces` allow-list (preserving existing restrictions on re-add without `--surfaces` and on `mcpreg import`, and leaving entries without `surfaces` unchanged). Explicit `enable` outside an entry's `surfaces` fails with exit `3` (`E_SURFACE_RESTRICTED`) without modifying any surface config, while all-surface `enable` (CLI no flags / MCP `surface="all"`) skips unlisted surfaces (`skipped (restricted)` / `skipped-restricted`); explicit `disable` and `remove` remain allowed on every surface. `mcpreg list --json` and `keyflip_mcpreg_list` share `mcpreg.listPublic()` to emit `{ name, command, surfaces, enabledOn, envNames }` using only the command basename and environment variable names (never values).
- **Unified quota table (`src/quotatable.js`, `keyflip quota [--json]`, `keyflip quota record`), agent exception log (`src/exceptions.js`, `keyflip exceptions [--open] [--json]`), and read-only MCP tools (`keyflip_quota`, `keyflip_exceptions`).** Aggregates Claude windows, Antigravity pools (`gemini`, `claude_gpt`), API credits (whole-number integers), local providers, and `0600` manual/UI recordings (`<configDir>/quota-records.json`, reserved in `profiles.RESERVED_FILES`) strictly read-only from caches/files, always printing used before left (no `empty`/`full`/`boş`/`dolu`), never emitting emails, and surfacing failed reads with `used: null` and a sanitized reason. Adds `<configDir>/agent/exceptions.jsonl` (`needs-relogin`, `desktop-pending-long`, `ui-only-quota`, `all-exhausted`, `lane-move`, `cli-writeback`) with deduplicated `exception` notifications in `src/notify.js` while open, 2-hour `desktopflow` sweep, and fault-isolated `autoswitch` producer wiring.
- **`keyflip conv export --all --scrub`**: export conversations to mode-`0600` JSONL (`conversations.jsonl`) with a counts-only `manifest.json` after scrubbing secrets (`secretscan.redactLines`) and PII (`pii.scrub` with `DEFAULT_CATEGORIES` + `pii-patterns.json`), running a residual scan that skips flagged conversations and exits `3` (`2` on usage errors such as `--scrub --no-redact`). Supports repeatable `--include-cwd` / `--exclude-cwd` globs, `--cwd-list` (`!` excludes), `--require-cwd`, `--dedupe-chunks <n>` (using indexed `chunkHashes`), and existing `--app` / `--since` filters (`src/convscrub.js`).
- **`keyflip test --all`**: run `doctor.testProvider` across every saved provider in parallel with bounded concurrency (4), printing results in sorted provider-list order followed by an `N ok, M failed` summary and exiting non-zero if any provider fails (including in `--json` mode, which emits `{ results: [{ provider, result }], ok, failed }`). Exports pure `doctor.runAll(names, testFn, limit)`.
- **`keyflip provider fork <src> <new> [--no-key]`**: duplicate an existing provider profile under a new name (mode `0600`), copying its metadata (`baseUrl`, `authScheme`, `compat`, `models`, `endpointCandidates`) and stored API key unless `--no-key` is passed. Refuses invalid names, missing sources, or existing destinations without writing anything, never modifies the source or active provider, and never prints the key.
- **Opt-in journaled Desktop agent orchestrator (`desktop.agent`, default `false`).** Adds `src/kfagent/` (`journal.js`, `desktopflow.js`, `rules.js`) to drive Claude Desktop account switches outside the app with bounded turn-edge waiting (`desktop.turnWaitSeconds`), post-open verification and rollback (`desktop.minSwitchIntervalHours`), per-step resumption journals under `<configDir>/agent/desktop/`, rule-based `K1`–`K4` decisions with an optional shadow decision-model seam (`agent.*`), and new schema keys for upcoming multi-surface/soonest-reset work (`autoswitch.soonestMarginHours`, `autoswitch.surfaces`, `autoswitch.antigravity.pool`).
- **Pre-restart Claude Code warning hook, post-restart Desktop session resume, and `keyflip agent` control/rehearsal commands (`docs/DESKTOP-SWITCH.md`).** Adds `src/desktopnotice.js` (`keyflip hook desktop-notice` and `keyflip hook install|uninstall --desktop-notice` with atomic backup-first `~/.claude/settings.json` edits, corrupt-JSON refusal, and once-per-session `additionalContext` warnings), `src/desktopresume.js` (4-key sanitized session snapshots via `journal.sanitizeSession`, closed-app consolidation, guarded fixed-text `resume_prompt` UI typing, busy polling / `unverified` reporting, `claude://` fallback off by default, and one consolidated notification for unopenable sessions), and `src/kfagent/rehearse.js` (`keyflip agent status [--json]`, `keyflip agent abort` reusing orchestrator rollback, and `keyflip agent rehearse [--to <acct>] [--dry-run]` measuring step durations and `+5`/`+30` min CLI identity checks into `<configDir>/agent/rehearsal-<date>.json`).
- **Shadow decision model (`src/kfagent/judge.js`) and `keyflip agent ab` replay harness (`src/kfagent/replay.js`).** Routes `K1`–`K4` decisions via `/v1/chat/completions` (strict JSON-schema enum) or `/v1/systemone` (`laya*` / `clef*`) with per-call timeouts, masked outbound state, deterministic rule fallback, and mode `0600` `<configDir>/agent/shadow.jsonl` logging when `agent.decisionModel` is set (zero calls and zero files when empty). Adds `keyflip agent ab` to replay autoswitch logs plus 20 synthetic `K3` anomalies across arms `A`–`D` (`rule`, `qwen2.5:0.5b`, `laya:multilingual`, `clef`), write `acct-N`-masked mismatches for owner labelling, and evaluate shadow-promotion criteria (`>= 95%` agreement, `p95 <= 2000ms`, owner labels required; no arm leaves shadow automatically).

### Fixed

- **agy: a saved login that failed its post-switch reading is not switched to again (FAB-3513, `src/antigravity.js`, `src/surfacesteps.js`, `src/toolswitch.js`, `src/loginhealth.js`).** The agent and autoswitch held no memory of a target whose `agy /usage` failed right after the move, so a dead saved login was written into the live Keychain slot on every check, and an agy started in that window asked for a sign-in. Now it is held back for 24 hours or until it is captured again (`login-failed.json` next to the token, 0600, only a sha256 of the token); `keyflip health` marks it needs-human; a pending move to it is dropped; and a rollback that fails is reported instead of "went back to".

- **add --app never fills a slot that only a copied store email points to, and never stamps that email on a new slot (FAB-670, `src/cli.js`, `test/switch-incidents.test.js`, `test/cli.test.js`).** An existing slot, with or without a desktop login of its own, takes the app's login only when it is confirmed as that account: the slot's account uuid is the token's, or its organization is the live one from a readable token, or the token's own email is the slot's. Otherwise `keyflip add --app` (and its `--dry-run`) refuses before any write and says to sign in in the Claude app as that account and run `keyflip add` again, or to save it under a new name. A store-scanned email that a saved slot already holds is no longer written into a new slot. `--as <slot>` still overwrites on purpose and now leaves an `identity-check-skipped` event in the history.
- Issuer: a failed write of the license store no longer looks like success. Issue, revoke and reissue roll the change back and the admin API answers 500 "store write failed" (FAB-944).
- **A failed license delivery is retried by the provider (FAB-943, `issuer/server.js`).** An order enters the dedupe ledger only after `deliverLicense` finished. When it throws, rejects or exceeds `deliveryTimeoutMs` (default 15000), the webhook records `license.delivery_failed` and answers `502 {error:'delivery failed'}`, so the retry mints and delivers again instead of getting `idempotent`. A second webhook while delivery runs answers `503`.
- **The wait for Claude to quit ends on time (FAB-4822, `src/platform.js`).** `quitClaude` counted only its own pauses, so slow `osascript` calls could stretch the 20 s wait to minutes. The limit is now the wall clock, every `osascript` call gets the time that is left, no button is pressed after the limit, and a press that timed out is not reported as pressed.

- **An empty process check is "unknown", never "closed" (FAB-4822, `src/platform.js`).** The desktop-app check is capped at 1–5 s and answers `running`, `stopped` or `unknown`: a timed-out call and stdout without a whole number are unknown (counted as running, so the quit wait ends as `timeout`), and only a numeric `0` means stopped. The first quit request is always limited (the time left, or 2 s when `waitMs` is 0), and the default clock is monotonic (`performance.now()`), so a system clock change can neither cut nor stretch the wait.

- **The Desktop restart warning waits up to 2 s for Claude Code's session id and never stores a marker without one (FAB-4800, `src/cli.js`, `src/desktopnotice.js`).** `readHookStdinPayload` gave up after 50 ms; under load the id arrived later, so the notice was stored under `default`, one session could be warned twice and a second session falling back to `default` was never warned. It now waits for stdin `end` with a 2,000 ms cap (a terminal still returns at once), and `emitNotice` prints the warning without writing any marker when no id came from `--session-id`, the payload or `CLAUDE_SESSION_ID`. It also drains stdin to its end while keeping only the first 65,536 characters, so a hook input carrying megabytes of tool output neither breaks the writer's pipe nor loses the session id: a trimmed input takes `session_id` and `hook_event_name` only from the part before the first `tool_input` or `tool_response` key, so an id inside tool data is never used.

- **Non-blocking async idle sampling, tracked-id scoping, explicit `parsePs` modes, and `queueDirty` fix for the runner (FAB-3895, `src/runner.js`).** `checkIdle` now accepts `opts.ids` (`trackedIds()` from `serve()`, never calling `allJobs` in the loop), filters eligible running jobs (`!parentJob` and not explicitly `light`) before calling `ps`, and runs `ps -ax -o pid=,pgid=,time=` asynchronously via `exec.runAsync` with a 20 s bounded timeout behind an `idleCheckBusy` guard (sharing the sample within the same minute with `checkFlags`'s `groupCpuTableAsync`), marking `queueDirty = true` and calling `drainQueue()` on completion only when `demoted > 0` (never for `counted`). `parsePs(text, hasCpu)` adds explicit column modes for `processTable` (`true`) and `procRow` (`false`) so empty commands, `'-'` times, and time-prefixed commands never shift columns, keeping strict `cpuTimeSec` auto-detection for raw `deps.ps` strings.

- **Secret masking at the output boundary for `conv search`, `conv show`, `conv context`, and MCP `keyflip_conv_search` / `keyflip_conv_show` / `keyflip_conv_context` (FAB-3804, `src/convmask.js`, `src/convindex.js`, `src/convexport.js`, `src/cli.js`, `src/mcp.js`).** `convmask.maskConvOutput` runs `secretscan.maskSecrets(..., { includeGenericHex: false })` plus a high-entropy long-token / pure-base64 rule (preserving UUIDs, 40/64-hex git SHAs, file/URL paths, and `j-…` keyflip IDs) across every returned title, snippet, message body, and RAG context block in both text and `--json` outputs without modifying the index, chunk files, or `meta.json` on disk, and reports `masked: N` counts.

- **`keyflip run start` no longer takes minutes under load (FAB-3801, `src/runner.js`, `src/runnercli.js`).** Measured at load ~500 on 11 Dec: submit read the whole process table (`ps -axww`, 5-234 s) to find the owning agent and every job record (1,700 files, 4-5 s) for a slot count it did not use; the runner read every record every 2 s for its flag check, which kept its event loop ~90% busy, and drained the queue on every 250 ms tick. Submit now asks ps about the caller's ancestors one pid at a time and checks only that the runner is up; the flag check reads only the jobs the runner tracks; the queue is drained when a request arrives or a job ends (plus every slow tick); the runner stores the slot count on a parked job, so the waiting line needs no scan, and `waitingAhead` reads only the queue. Submit at load 15: 0.39 s.

- **(tests) `pace hook stop-failure` lock-budget test measures the hook's own lock wait instead of Node start-up under load (FAB-3552, `src/pacecli.js`, `test/pace-spent.test.js`).** `deferred: lock busy` now appends `(waited <N> ms)` on stderr, and the test bounds that wait against `KEYFLIP_HOOK_LOCK_WAIT_MS` plus a `--version`-relative wall-clock ceiling instead of a fixed 5 s limit.
- **Adopted runner jobs keep their exit code across `keyflipd` / runner restarts (FAB-3562, `src/runner.js`).** `runner.serve` now launches each job through a small `/bin/sh` wrapper (`trap ':' TERM INT HUP` so children keep default signal handling) that atomically writes the command's exit status (`0600`) to `runner/exits/<id>.exit` (`0700`) and exits with that status. When a restarted runner adopts a running job (or closes one that exited while no runner was serving), `finish()` reads `exitFile` (including `128+n` signal exits, leaving `signal` `null`) instead of marking `exitUnknown: true`, falls back to `exitUnknown` when the file is missing or unreadable, and removes the exit file after finishing; jobs started by the current runner still take their exit code from the child `'exit'` event.

- **`runner.keepDoneHours` is now a declared config key (`src/config.js`, `src/runner.js`, FAB-3317).** Registers `runner.keepDoneHours` in the config schema (number, min `0`, default `48`, `0` = archive at once) so `keyflip config set runner.keepDoneHours <n>` works instead of failing as an unknown key, and simplifies `keepDoneMs()` in `src/runner.js` to read solely via `config.get(ctx, 'runner.keepDoneHours')` while keeping `opts.keepMs` for tests.

- **Usage readings are never attributed to the label's account, and the desktop app's account is read with its live token (FAB-3494, `src/usage.js`, `src/claudesources.js`, `src/pace.js`, `src/quotatable.js`, `src/appauth.js`).** `usage.usageForProfiles` now uses the live CLI token for an account only when `identity.liveSync` resolves that token to it (`source !== 'label'` and matching name), otherwise falling back to the account's own saved credential and returning `status: 'label-mismatch'` with `unreadable (label does not match the live login)` without caching if the token still belongs to another account. `claudesources.readFallback` refuses to run the headers probe with another account's live token, drops cached readings in `.usage-cache.json` / `usage-sources.json` whose token fingerprint (`fp`) belongs to another account instead of serving them or keeping them as `lastGood`, and prefers the desktop app's read-only live `oauth:tokenCacheV2` (`appauth.readLiveTokenCache`, tagged `appLive: true` / `desktop app (live)`) before falling back to the saved desktop capture. `pace` and `quotatable` report unreadable accounts with `used: null`, `left: null`, and the unreadable reason (`unreadable: <reason>` in `keyflip pace` text output) rather than showing numbers from another account.

- **The failover proxy caps long upstream `Retry-After` parks and releases `quota` / `throttled` parks when a newer cached usage reading shows room (FAB-2528, FAB-2529, `src/proxy.js`, `src/breaker.js`, `src/config.js`, `src/ledger.js`).** `proxy.maxParkSeconds` (default `1800`, `0` = uncapped up to 24 h) caps upstream `Retry-After` cooldowns for non-`auth`/non-`billing` errors while recording the original `retryAfterMs` and `cooldownAt` alongside `cooldownUntil` in `breakers.json`. When picking candidates, a `quota` or `throttled` park older than `proxy.parkProbeMinutes` (default `15`) is cleared via `markCooldown(ctx, name, 0)` if a newer cached reading (from `.usage-cache.json` or an injected reader, never a hot-path network call) shows every gating pool below the stop line. Capped and released parks each write one sanitized `proxy.park` ledger event with no token, header value, or response body.

- **`keyflipd` stops periodic snapshot refreshes when no client has queried `/v1/usage`, `/v1/pace`, or `/api/state` within the idle window (FAB-3359, `src/keyflipd.js`).** `serveUi` still warms the in-memory snapshot once at startup and refreshes every `daemon.snapshotTtlMs` while a client request arrived within `daemon.snapshotIdleMinutes` (default `5`; overridable via `opts.snapshotIdleMs` in tests). Once the idle window passes, periodic timer ticks skip compute work; the first request after an idle period serves the cached snapshot immediately (stale-while-revalidate), starts one refresh, and resumes periodic refreshes while clients keep asking.

- **Browser account switches now check the restored claude.ai session before reporting success (FAB-2284, `src/browserswitch.js`, `src/browser.js`, `src/chat.js`, `src/cli.js`).** After `browserswitch.align` restores a browser's cookie snapshot and reopens the browser, it reads the restored cookies back and calls `claude.ai/api/organizations` via `chat.api` (5 s timeout, injectable via `opts.verify` in tests). Only a `200` containing the target organization stays in `synced` and prints `Browser claude.ai is on:`; `401`/`403`, `/login` redirects, or another organization move the browser to `skipped` (`stale-session` / `wrong-org`), write `{ stale: true }` to `<name>__<browser>.meta.json` (`0600`, snapshot kept; cleared on `saveSession`), print a `FAIL` line naming the browser with the fresh-login command, and exit `1`; network/timeout errors move to `unverified` with a warning and leave the exit code unchanged. `browserswitch.status` and `keyflip browser status` add `verified: true|false|null` (`--check`, default on for human output and off for `--json` unless `--check` is passed) and require a non-empty `sessionKey` cookie before reporting `signedIn: true` (printing at most the email domain, never full emails, cookies, or org UUIDs).

- **The quota table no longer shows Claude's 5-hour pool (FAB-653, `src/quotatable.js`).** `keyflip quota`, `keyflip_quota`, and `keyflipd`'s quota table drop reading-derived (`usage` and `webUsage`), recorded, and `quota record` `'5h'` rows for `claude`, use pool `'weekly'` on Claude error and no-reading placeholders, and turn a five-hour `limit-message` into one `'weekly'` row with `used`/`left: null` and reason `5-hour limit reached until <reset>` only when no weekly row exists for that account. Other tools keep their `'5h'` pool, and pacing, `autoswitch`, and usage reading are unchanged.

- **Lock timeouts exit `75` (`EX_TEMPFAIL`) or degrade instead of failing with exit `1` (FAB-2643, `src/lock.js`, `src/pacecli.js`, `src/limitswitch.js`, `src/cli.js`).** `lock.js` adds shared helpers (`EXIT_TEMPFAIL`, `isBusy`, `busyMessage`) without changing `acquire` semantics. `keyflip pace note` and `keyflip pace clear` wait up to 60 s on `pace-pick` and exit `75` with one line when busy, leaving `pace-state.json` untouched. `keyflip pace hook stop-failure` and `limitswitch.switchInPlace` bound their `pace-pick` wait to the hook budget (`2 s`), write `deferred: lock busy` to stderr and exit `0` so Claude Code sessions are never interrupted, while `limitswitch.watch` returns `state: 'deferred'` without advancing `limit-watch.json` so the daemon's watcher picks up the missed mark on its next tick. `keyflip run <account>` waits up to 30 s on the general lock, exits `75` without preparing a session or launching Claude when busy, and warns on stderr without overriding the session exit code if post-session `syncBack` times out. `usage.usageForProfiles` continues to degrade to `'pending'` with `lastGood` preserved on usage-lock timeout.

- **Long-lived transcripts are indexed past 20,000 messages and up to their stable prefix instead of being deferred (FAB-3389, `src/conversations.js`, `src/convindex.js`, `src/convverify.js`, `src/config.js`, `src/cli.js`).** `conversations.js` raises `MAX_MESSAGES` from `20000` to `500000` (keeping `MAX_TEXT_BYTES` at 256 MB and leaving `transcript.js`'s own defaults untouched), marks any source still truncated by a cap (`capped: true` on the conversation and index row), and emits a per-source warning in `conv index`. `forEachLine` adds `opts.endByte` so uncompressed sources read only their discovered byte prefix and omit any trailing incomplete line when the file grew past `endByte`. `convindex.build` no longer defers live transcripts (`conv.liveSkipMb` / `conv.liveSkipMinutes` now mark `report.live` and `scanState.lastRun.live`, dropping any legacy `'live'` ledger entry once indexed), and `convverify` checks live sources against their indexed `row.size` prefix (`totals.live`, `counted.behindBytes`) and reports unindexed live sources as `not-indexed` without `deferred`. README text follows later.

- **`keyflip conv verify --deep` now catches same-size content edits when a transcript's mtime was restored (FAB-2978, `src/convverify.js`).** When `checkSource` re-reads a source, it compares `conv.hash` against the indexed `row.hash` and reports a `content` gap carrying only 12-character hash prefixes (never message text). The non-`--deep` fast path stays unchanged (only `--deep` re-reads sources to prove content), and legacy rows without a string `hash` skip the content comparison without raising a gap.

- **Duplicate credentials are named and never switched to (FAB-2435, `src/dupcred.js`, `src/core.js`, `src/pace.js`, `src/autoswitch.js`, `src/login.js`).** Two saved accounts whose CLI login is the same token (found on 4 Dec 2026: one account's saved login held another's one-year token) made every switch between them a label change: the same account kept paying while keyflip reported the other. keyflip now compares truncated SHA-256 fingerprints of the token a switch would write (never the value). A CLI switch to the copy is refused before anything is written (`EDUPCRED`, a `switch.fail` ledger event with `refused-duplicate`); `autoswitch` lists the copy as skipped with the reason and does not return to it; the job picker and the limit switch treat it as not runnable, because a job "on" it spends the owner. The owner is the account whose one-year slot holds the token, else the one the rate-limit headers or the live login point to. Preserving the outgoing login on a switch never copies the live token into an account that holds a different one (the mixed state a failed Keychain write leaves behind); `keyflip add` warns "duplicate credential"; and `keyflip login <name> --long-lived` now replaces a saved profile that is a copy, so one sign-in repairs it.

- **One Keychain fault no longer makes the daemon read every account as "no saved CLI login" (FAB-2435, `src/stores/index.js`, `src/stores/keychain.js`, `src/accountdir.js`, `src/pace.js`, `src/usage.js`, `src/loginhealth.js`, `src/autoswitch.js`).** Under launchd the jobs run in the GUI security session and read the login Keychain fine; the fault was a `security` read that timed out once on a loaded machine. The store then fell back to its file copies for the life of the process, so the daemon's long-running refresh and agent services (and the MCP server) reported `EKEYCHAIN` health rows and "no account can take a job now: …: no saved CLI login" until they were restarted. Now a timed-out read is asked once more; after a fault the file fallback lasts 60 seconds and the Keychain is asked again; and a Keychain error is its own state everywhere: health rows say `keychain-unreadable` with the error text, the job picker and the limit switch say "keychain unreadable", `autoswitch` lists the account as skipped with that reason, and a usage read reports `keychain-unreadable`, keeps the last good reading and no longer writes "no login" over the shared usage cache. `keyflip upgrade` restarts an installed daemon from the new install (`daemon start` rewrites its plist), and a checkout install is told to run `keyflip daemon start` after pulling.

- **Steps that only touch the Claude desktop app no longer wait for terminal Claude Code sessions.** `switchDesktopLogin`, `consolidate` (and its `--watch`), `waitForQuit`, the cookie-repair quit, `logout --desktop`, the menu and MCP consolidate paths and the full switch's quit-and-reopen decision now ask "is the desktop app running" (`isDesktopAppUp`: `isDesktopAppRunning` on macOS, the broad check on Windows and Linux) instead of "is any `claude` process running" (`isClaudeRunning`), so a CLI session no longer blocks the login swap or the chat merge, makes the quit wait run its full 20 s, or makes a switch quit and reopen an app that is not open. Steps that rewrite Claude Code transcripts or rotate a token a CLI holds (`sessions rebind`, `refresh`) still wait for the CLI. The decision table is a comment above `isClaudeRunning` in `src/platform.js`. New test value `KEYFLIP_TEST_CLAUDE=cli` (CLI up, app down).
- **`keyflip antigravity capture|switch|remove` now refuse account names that could leave their folder (`..`, `a/b`, empty), and `remove` takes a number and needs `--force`.** `keyflip antigravity remove ../..` used to delete the whole keyflip config directory; names must now match `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` and fail with `EBADSLUG` before any file is touched.

- **`keyflip run --account` and `keyflip pace` no longer reject an account whose only CLI login is a one-year `keyflip login --long-lived` token.** Such an account counts as runnable; its job gets the token in `CLAUDE_CODE_OAUTH_TOKEN` in the child's environment only (no credentials file, no log or ledger line), `pace` lists it as `unknown` ("long-lived token, usage unreadable") and picks it once no account with a reading has room, and an account with an OAuth profile still uses that profile.

- **A saved login is no longer truncated by a double write fault.** When the rename and the in-place fallback write of `atomicWrite` / `atomicWriteChunks` both fail, the temp file (the only complete copy) is kept and the call throws an `EATOMIC` error that names the temp path, never the data; the temp file used to be deleted either way.
- **A login saved to a file during a Keychain fault is no longer shadowed by the older Keychain copy.** `HybridStore` marks such a file copy as newer (`creds/<name>.newer`, no secret in it) and `getProfile` returns it in later processes; the next successful Keychain write removes the marker and the file copy, and `delProfile` removes both.
- **`keyflip failover off` (and every other failover release) no longer forgets a settings.json it could not clean.** When removing the gateway keys from Claude Code's `settings.json` failed, `release` still deleted `.failover-state.json`, `.failover-txn.json` and the other state, so nothing knew Claude Code kept calling a dead gateway. It now keeps that state, marks it `retryNeeded`, and the next release retries the cleanup; `keyflip failover status` (and `--json`, `cleanupPending`) shows "cleanup pending: settings.json still holds gateway keys" until it is done; the launcher env file is still removed, and the Desktop leak guard never turns a pending cleanup into a new launcher failover.
- **A pasted login URL with a malformed percent sign no longer hangs `keyflip login`.** `extractCode` falls back to the raw `code` value when `decodeURIComponent` throws; the throw used to be swallowed by the caller, so nothing was written and the login waited for a code that never arrived.
- **A failed credential or desktop-login swap no longer deletes a file it could not read.** `txn.withRollback` treated every read error in its snapshot as "file absent" and removed the path on rollback; now only `ENOENT`/`ENOTDIR` count as absent, and an unreadable path (`EACCES`, `EISDIR`, `EIO`) is neither restored nor removed.
- **Desktop-switch incidents of 1 Dec 2026.** A live app login without its `sessionKey` cookie never overwrites a saved capture (the previous one is kept, a warning is logged). Automatic desktop moves never undo a manual desktop switch inside `desktop.minSwitchIntervalHours` (`desktop-manual.json`, `src/desktophold.js`) and never move to an account fuller than the current one. Session sharing no longer brings archived or renamed sessions back from an older copy in another account. `keyflip add --app` identifies the app account by the live token's email or account uuid (a store-scanned email is only a hint) and refuses a slot whose stored email differs from the live one.
- **`profiles.isValidName` now matches reserved names and top-level state file names case-insensitively.** Names such as `Config`, `FLEET`, `Vault`, `Constructor`, and `__PROTO__` are rejected so they cannot collide with keyflip's lowercase `<configDir>/*.json` state files on case-insensitive macOS and Windows volumes; pre-existing saved accounts whose names differ from a reserved word only by case are neither renamed nor deleted, though callers validating via `isValidName` will treat them as invalid.
- **`keyflip autoswitch` no longer waits indefinitely when the active CLI account's access token has expired (`expired` / 401 with an aged `expiresAt`).** When the active account is unreadable with status `expired` and an aged token outside any shared `throttled` or `pending` quiet window, `autoswitch.tick` now triggers one cheap headless `claude -p` call (rate-limited to once per 10 minutes in `.autoswitch-state.json`) so Claude Code refreshes its own live token without rotating refresh tokens behind its back, then re-reads usage once. Consecutive unreadable ticks (excluding `throttled` and `pending`) are counted in `activeBlind` (reset on any numeric reading); after two consecutive blind ticks without recovery (including on the failover path), the active account is treated as exhausted (`basis: 'active-token-expired'`) so autoswitch rotates to the best eligible candidate with headroom and records `active-token-expired` in the event journal, or reports `active login expired, no candidate` when no alternative qualifies. CLI `unknown` output now reports `active login expired, refreshing` or `active login expired, no candidate` instead of `endpoint offline or unreadable`.
- **`keyflip conv index` can no longer grow without bound or stall silently.** A scheduled pass over a large corpus that had to re-parse most transcripts (for example after a profanity-filter change with the local model on) kept every changed conversation's chunks in memory until the end, wrote nothing until the whole pass finished, and logged progress only every 5% of sources, so one slow stretch looked like silence while the process grew to many gigabytes. Now changed conversations are written to disk as they are parsed and committed to `meta.json` in batches (at most every 1000 conversations or 2 minutes), and `meta.json` is now written one row at a time (same bytes as before) instead of as one giant string, so a stopped run loses at most one batch. A run guard stops the pass cleanly when the process passes a memory limit (`conv.maxRssMb`, default 2048 MB) or a wall-clock limit (`conv.maxRunMinutes`, default 120 min; `--max-rss-mb N` / `--max-run-min N` per run, `0` = off): it saves what it has, prints the reason, exits 0, and the next scheduled run resumes from the saved rows. The guard also speaks between classifier batches, so one very long conversation cannot hold the run past its limit. A timestamped progress line is written at least every 5 minutes (`conv index: progress scan 5055/33694 · rss … MB · … s elapsed`), also while one step is stuck. Per-source error and warning lists in the report are capped at 1000 entries, and stage files a killed run left behind are removed at the next start. The index format, the embedding output, and search results are unchanged.

## [1.7.3] - 2026-11-23

### Added

- **Optional local offensive-language model stage for profanity masking (`conv.profanityModel`, default `off`; `conv.profanityThreshold`, default 0.8).** After the word list, sentences a local Turkish classifier scores at or above the threshold are masked with the same token. `keyflip conv profanity-model install <id>|status|remove` downloads the model once, with consent, into keyflip's data folder (nothing is vendored, inference never touches the network). `conv status` shows the model and the extra masked count; with the model off, behaviour and the index signature are unchanged. `--rebuild-profanity` re-masks.

## [1.7.2] - 2026-11-23

### Added

- **The conversation index keeps a conversation after its source file is deleted (`conv.keepDeleted`, default `on`).** A full `conv index` no longer drops the row, chunk file and vectors of a source that vanished; search, list, context and show treat it like any other conversation, and `conv show`, `conv export`, `conv transfer`, the Obsidian export and `keyflip_conv_show` rebuild it from the stored chunks and say "shown from the index" (`fromIndex: true`). Superseded rows (id scheme bump, collision re-claim) are still replaced, and filtered or truncated builds still delete nothing. `keyflip config set conv.keepDeleted off` restores removal for sources that go missing afterwards.
- **`keyflip conv forget <id> --confirm`** removes one conversation's row, chunk, token and vector files from the index (CLI only, no MCP tool; without `--confirm` it only prints what it would remove; source files are never touched).

## [1.7.1] - 2026-11-23

### Added

- **Local profanity filter for conversation RAG chunks, titles, and embeddings (`src/profanity.js`, `conv.profanityFilter`).** Masks Turkish and English profanity (including inflected/suffixed forms and simple obfuscations while preserving innocent look-alike words via allow-lists) with `[…]` before chunk hashing, BM25 tokenization, and local embedding (`conv-index/chunks`, `conv-index/vectors`) without modifying original transcripts on disk. Configurable via `conv.profanityFilter` (default `on`), extendable/overridable via `~/.config/keyflip/profanity.json` (`{ "add": [...], "allow": [...] }`), tracked via `profanitySig` so list or toggle changes incrementally re-chunk and re-embed only changed chunks (with `--rebuild-profanity` / MCP `rebuild_profanity` as an explicit pass), and surfaced in `keyflip conv status` and `keyflip_conv_status` (`profanityFilter`, `profanityMasked`). Search queries are left unmasked.

## [1.7.0] - 2026-11-22

### Fixed

- **`keyflip_failover` and `keyflip_failover_verify` MCP tools now carry the same `autoswitch` (`pro`) license gate as `keyflip failover`.** Added `failover: 'autoswitch'` to `AREA_FEATURE` in `src/license.js`, exported `CMD_FEATURE` and `AREA_FEATURE`, and added a `CMD_FEATURE`-to-MCP `keyflip_<area>` parity test in `test/license.test.js` so paid CLI areas cannot omit matching MCP tools.
- **`keyflip add --app` no longer writes one teammate's desktop login over another's when they share an organization.** With no profile name, a confirmed e-mail matches only that e-mail (the comparison ignores case). The organization id is used only when the desktop e-mail is empty, the saved profile has no e-mail of its own, and exactly one profile has that org. Several matches are not guessed: a known e-mail is saved under a new name, otherwise the command asks for one. Before a switch, the keep-fresh snapshot does nothing when the desktop e-mail belongs to a different saved profile.
- **Switching Codex away refreshes a custom-named capture of the same login.** An outgoing capture with no explicit name now updates the existing capture whose normalized e-mail matches (and whose `accountId` matches when both sides have one), instead of saving a second slug and leaving the named capture on a stale refresh token. An explicit capture name still uses the previous slug rules, and two different e-mails that share a slug base still get a `-2` suffix. Captures that are already duplicated on disk are left as they are.

- **An unpaid Stripe Checkout session no longer mints a license.** `checkout.session.completed` is a purchase only when `payment_status` is `paid` or `no_payment_required`. A delayed payment is issued from `checkout.session.async_payment_succeeded` (subscribe the Stripe webhook endpoint to that event). The ledger still dedupes by session id, so a paid session that fires both events is issued once.
- **`keyflip sync push` no longer replaces the remote backup with a short or empty bundle.** When a saved account's credentials cannot be read (locked keychain, store error), push used to upload whatever remained — including zero accounts — and print `pushed 0 account(s)`. It now refuses before any network call and names the skipped profiles (names only, no secrets). `--allow-partial` (MCP `keyflip_sync_push` `allow_partial`) uploads the readable accounts and lists the skipped names; a push with nothing readable still refuses (`nothing to push`). Scheduled or automated pushes that relied on uploading a partial bundle now fail until that flag is set.
- **`keyflip conv` discovery no longer lets a large backlog starve other local agent tools, and multi-chat databases keep distinct sessions.** `conversations.discover()` now sorts newest-first _before_ applying `SOURCE_BUDGET` (raised from 5,000 to 50,000 with `PER_APP_BUDGET` 25,000 and fair per-app slot reservation when capped) and surfaces `truncated` counts in `conv index` and `conv status`. `convindex`, CLI, and MCP now key multi-session SQLite sources (`cursor`, `opencode`) by `path#subId` (`conversations.sourceKey()`) so incremental builds and `conv show` keep every conversation separate.
- **A test run can no longer reach the login Keychain, so macOS never asks for the owner's password during `npm test`.** The test guard now refuses `security` (name or absolute path) and the `kfkc` helper unless a call names a throwaway keychain file under the temp dir; the suite sends every item-level `security` call to such a file (`KEYFLIP_KEYCHAIN_FILE`), and a source test fails when a test file runs the real tool without creating its own keychain. `keyflip kiro apikey` creates and reads its own items with the `kfkc` helper (fixed path, fixed signing identifier, rebuilt only when its source changes) instead of `security -i`; `--no-length` skips reading an item, and for an item made by another program the command says before macOS asks. `scripts/cleanup-old-test-keychain-items.sh` removes the four leftovers of the old end-to-end test.
- **A test run can no longer notify, open, quit or sign out anything on the developer's machine.**
  New `src/spawnguard.js`: under the Node test runner (`NODE_TEST_CONTEXT`) or `KEYFLIP_TEST_OFFLINE=1`,
  `exec.run` refuses a real `osascript`, `open`, `say`, `terminal-notifier` and any `claude auth ...`,
  and a real webhook POST (loopback sinks excepted) is refused unless a fake fetch was injected. `npm test`
  arms it for the whole suite, puts stand-in `osascript`/`open`/`security` first on PATH and fails the run
  (`test/final-no-real-spawns.js`) if any of them, or the guard, recorded a real attempt.
- Desktop banners now always honour the notify setting: the failover "Back on Claude" notice no longer
  falls back to a raw banner when desktop is off, `forceDesktop` no longer overrides it, and a release
  notifies only when a failover was really engaged and its state is now gone.

### Added

- **Read-only `keyflip conv` readers for Claude Code sub-agents, Qoder sub-agents, and Traycer epic chats, plus Antigravity (`gemini`) regression coverage.** Added separate `surface: "subagent"` readers (`claude:subagent:<sid>:<agentId>` and `qoder:subagent:<sid>:<agentId>` with `parentId`) counted on dedicated `<app> (subagent)` lines in `conv status`, labelled `<app> (subagent)` in `conv search` (with `--no-subagents` opt-out), and excluded from timeline account guessing. Added `src/traycerchat.js` strictly allow-listing `~/.traycer/epic-chat-transcripts/<epic>/*.txt` (inner format NEEDS-VERIFICATION; auth/credentials/`*.enc`/`chat-search.db` never opened).
- **Read-only `keyflip conv` readers for five more local AI tools (K8/K9 compliant) and polite local embedding controls.** Added canonical session readers for Copilot CLI (`~/.copilot/session-state/<id>/events.jsonl` + `workspace.yaml`), Grok (`~/.grok/sessions/<cwd>/<session>/chat_history.jsonl` + `summary.json`, skipping `synthetic_reason`, `reasoning`, `tool_result`, and telemetry), opencode SQLite (`~/.local/share/opencode/opencode.db`, lockless/read-only page scan querying only `session`, `message`, and `part` text parts and never `credential`/`account`), VS Code Copilot Chat (`workspaceStorage/*/chatSessions/*.jsonl` and `emptyWindowChatSessions/*.jsonl` with JSONL patch replay), and Claude Desktop Cowork (`local-agent-mode-sessions/**/audit.jsonl`, reusing `transcript.parse` with `_audit_timestamp` fallback). Added `--embed-pause-ms N`, `--embed-batch N`, `--max-embed N`, and `--no-embed` to `conv index` (plus matching `embed_pause_ms`, `embed_batch`, `max_embed` arguments on `keyflip_conv_index`), config keys `conv.embedPauseMs` (`500`), `conv.embedBatch` (`8`), and `conv.maxEmbed` (`300`) wired into `conv index --schedule`, and `pendingSources` / `pendingChunks` / `pendingTokensEstimate` in `conv status` & `convindex.status()`.
- **`keyflip kiro apikey add|list|test|remove`**: keep references to the Kiro API key (the headless
  kiro-cli's `KIRO_API_KEY`) in the Keychain. `add <account> --keychain-service <name>` records only the
  service name of an existing item; `add <account> --key-file -` reads the key from stdin into a
  keyflip-owned item (`keyflip:kiro-apikey:<account>`), never via argv. `test` runs a one-shot headless
  chat with the key as the child's only `KIRO_*`/`AWS_*` variable and reports PASS/FAIL with a category.
  `remove --delete-item` deletes only keyflip-owned items. Items named `kiro-api-hold:*` are never
  touched. MCP: `keyflip_kiro_apikey_list|test|add|remove`.

### Changed

- **`keyflip browser sync` no longer restarts the browser silently (behaviour change).** It prints
  the plan first (which browser is quit and reopened, whether it restores its tabs, which account)
  and needs `--yes` (or an interactive yes); without a TTY it prints the plan and exits non-zero.
  Scripts that called it bare must add `--yes`. The MCP tool `keyflip_browser_sync` returns the plan
  unless `confirm=true`. After a confirmed run the browser's cookie is read back and the result says
  `verified` or not; the extension's own sign-in cannot be read, and the output says so.
  `browser status` shows the CLI and the desktop account side by side; `--for cli|desktop|<account>`
  picks the target, and `sync` refuses to guess when the two differ. `browser capture --account <name>`
  works, an account without a saved session gets the two steps to create one, and `keyflip list`
  `web ✓` now means a saved session exists.

### Added

- **API failover that survives its own failure modes (Desktop never touches the gateway).**
  `keyflip failover on` is now a probed transaction (write, probe with real `claude -p` calls,
  commit or roll back) on the `cli-launcher` surface by default: only `keyflip failover run` /
  `resume` children use the gateway; Claude Desktop is never pointed at it and never restarted for
  it. New `keyflip failover run|resume|verify` (`verify --no-spend` makes no inference calls), a
  Desktop-leak guard for the optional `cli-settings` surface, `doctor` checks for leftovers and for
  `keyflip` on PATH, and a `keyflip_failover_verify` MCP tool (no-spend by default; spending needs
  `confirm=true`). Review fixes in this release: the process scan lists every process (`ps -ax`, C
  locale) so the leak guard and `failover off` actually see Desktop sessions; crash recovery skips a
  live `probing` transaction (owner pid and age recorded) and a rollback never deletes a file whose
  backup is missing; a kept `cli-settings` rollback removes only the keys keyflip wrote and keeps the
  owner's later edits and file mode; failed engages back off (30 min or the quota reset) with one
  notification per episode instead of a probe and a notification every tick; `failover off` no
  longer strips another provider's settings; Desktop config restores are deferred while the app is
  running and a Desktop `3p` setup that keyflip did not write is left alone; `keyflip_gateway_use`
  needs `experimental=true`.

- **Local transcript rate-limit signal, sticky manual failover, and `keyflip_failover` MCP tool.**
  When the usage endpoint is throttled (`429`), `autoswitch` now also checks recent Claude Code
  session transcripts (`<claudeDir>/projects/*/*.jsonl`, window `failover.limitSignalMinutes`,
  default 15 min) for a subscription rate-limit rejection (`isApiErrorMessage: true`), ignores hits
  older than the `.live-since.json` marker written on CLI switches and failover releases, and
  rotates to an account with headroom or engages the API failover with `recoverAt` set to the
  window reset. `keyflip failover on` records `manual: true` so autoswitch never auto-releases a
  manual engage; `keyflip failover off` releases immediately and updates `.live-since.json`. Added
  the confirm-gated `keyflip_failover` MCP tool (`action="status"|"on"|"off"`).

- **Windows Chromium & Electron cookie decryption for `keyflip chat` and `keyflip browser` (#110).**
  Wires `src/wincrypt.js` (DPAPI `Local State` master-key unprotect + `v10`/`v11` AES-256-GCM cookie
  decryption, including Chromium 130+ 32-byte `SHA-256(host_key)` prefix stripping without
  truncating legacy tokens) into `chat.js`, `chatsession.js`, `browser.js`, `browserswitch.js`,
  `switchfacts.js`, the CLI, and the MCP `keyflip_browser_*` tools. Discovers Chrome, Edge, Brave,
  and Arc profiles under `%LOCALAPPDATA%` (`<Profile>\\Network\\Cookies`), replays `.sql` browser
  snapshots cross-platform without POSIX `sh`, and detects Chrome 127+ `v20` App-Bound Encryption
  with actionable guidance.

### Fixed

- **Lost failover gateway grace period (`failover.lostGraceSeconds`).** While on the API failover,
  a gateway check failure now retries 3 times within the tick (2 s, 5 s, 10 s) and holds the
  failover in `failover-degraded` state (recording `lostSince` and notifying once) for up to
  `failover.lostGraceSeconds` (default 300 s) before releasing with `{ lost: true }`, so a brief
  keysmith restart does not drop active sessions back onto an exhausted account.

- **The failover gateway check no longer reports a slow gateway as unreachable.** On a loaded machine
  (load average ~75) `keyflip failover status` and the autoswitch tick sometimes said `gateway
unreachable at http://127.0.0.1:8787` while keysmith answered in 23–203 ms, because the checks
  (`GET /v1/models`, the usage route) gave up after 3 s; a false "unreachable" could delay or block the
  API failover. Each try now gets 15 s (`GATEWAY_TIMEOUT_MS`), a try with no HTTP answer (timeout or
  failed connection) is retried once after 1 s, an HTTP status (401/403/404/5xx) is never retried, and
  one 31 s deadline covers the whole check, so `failover status` with the gateway down returns within
  31 s and an engaged tick waits at most ~64 s on the gateway. The reason says what happened, e.g.
  `gateway unreachable at <url> (timed out after 15 s, 2 tries)`.
- **Proactive 15-minute token refresh for every inactive Claude OAuth account (`src/tokenkeeper.js`, `src/oauth.js`, `src/schedule.js`).**
  Claude OAuth access tokens expire after ~8 hours, so the old once-a-day 04:30 schedule with a 5-minute
  buffer left inactive accounts (`usageStatus: expired`) unusable for autoswitch and failover. Added a
  shared guarded refresh core (`refreshDue` / `refreshAccount`) used across `keyflip refresh`, MCP
  `keyflip_refresh`, switch pre-refresh (`refreshIfNeeded`), and `usageForProfiles` (on-demand 401/403
  refresh-and-retry for non-live accounts). Refreshes any stored OAuth profile within the configurable
  60-minute lead window (`refresh.leadMinutes`, `5..240`), never touches the live credential
  (`setLive`) or any account held by `inUseAccounts` / sharing the live refresh-token fingerprint,
  serializes with switches via the cross-process lock, verifies atomic persistence with read-back
  retries, tracks per-account backoff and state in `refresh-state.json`, and alerts once per failure
  state via `notify` (`token-refresh`) and macOS desktop notifications. Updated `com.keyflip.refresh`
  to run `keyflip refresh --all --due` every 15 minutes (`StartInterval` 900s + `RunAtLoad`, cron
  `*/15 * * * *`) and surfaced per-account token expiry and last refresh status in `status`, `list`,
  `doctor`, and MCP tools.

- **P2 follow-up: an inference-only live token, the status line, and the keysmith-owned failover.**
  The profile endpoint needs the `user:profile` scope, so a one-year `login --long-lived` token got a
  403 every time and its wrong label could never be repaired. Such a token is no longer sent there;
  `keyflip status --fix --force` relabels on a fingerprint match to the account's login capture
  (`longlived__<name>`) only, with an audit line, and nothing runs it automatically. `keyflip
statusline` names the account by token, like `status`. `keyflip failover` now uses keysmith's own
  `claude-failover` alias and the cap keysmith enforces on its paid leg: it never creates an alias or
  writes a cap (`failover.legs` and `failover.capAccount` are gone).

- **Streaming JSONL conversation indexing (>160 MB) and multilingual `bge-m3` embeddings with opt-in background migration.**
  `src/conversations.js`, `src/transcript.js`, and `src/foreign.js` now stream uncompressed line-based
  transcripts (Claude Code, Codex rollouts, Kiro CLI/IDE, Gemini JSONL, Command Code, Aider) in 1 MB
  chunks via `forEachLine()` + `StringDecoder('utf8')` (up to 2 GB per source, 32 MB per line, with
  bounded per-conversation message and byte caps and streaming SHA-1 hashing) instead of rejecting
  transcripts over 160 MB with `source is larger than 160 MB`. `src/embed.js` switches the default
  local Ollama model from English-centric `nomic-embed-text` to multilingual `bge-m3` (1024d; TR
  Semantic MRR `0.578 -> 0.875` on 16 TR/EN verbatim+paraphrase queries and `0.786 -> 1.000` on core
  Turkish queries). Library `convindex.search()` continues to default to `lexical` (pure local BM25)
  when `opts.mode` is omitted while the CLI and MCP `keyflip_conv_search` tool default to `hybrid`.
  When `convindex.build(ctx, { embed: true })` runs after an embedding model change, vectors are
  regenerated newest-first with `meta.json` checkpoints every 10 sources (or 15s), and passing
  `--embed --background` spawns a detached worker (`embed.lock`) to migrate embeddings in the
  background.

- **Managed third-party surface accounts no longer trigger false `orphan-capture` warnings in `keyflip chains`.**
  Accounts captured under `surfaces/codex/<slug>/`, `surfaces/kiro/<slug>/`, and
  `surfaces/command-code/<slug>/` carry their own secret-free `meta.json` and are listed by their
  respective surface commands (`keyflip chatgpt list`, `keyflip kiro list`,
  `keyflip commandcode list`) even when no Claude `<configDir>/<slug>.json` profile exists.
  `chains.js` now classifies those `meta.json` files as `identity-metadata` (`secret: false`) and
  only flags `orphan-capture` when a capture lacks the profile metadata for its own surface.

## [1.6.1] - 2026-10-31

### Fixed

- **`keyflip refresh --daemon-start` actually boots instead of crash-looping under `launchd`.**
  `bin/keyflip-refresh.js` imported `createContext` from `../src/ctx.js` (the file is
  `src/context.js`), so `launchd` respawned a failing `ERR_MODULE_NOT_FOUND` process every 10
  seconds while `daemon-status` saw the loaded label and reported `running`. A spawn test now
  boots `bin/keyflip-refresh.js` end-to-end.

- **Schedule receipts, daemon metrics and Kiro's `.bin` helper directory no longer masquerade as
  phantom accounts.** `conv-index-schedule.json`, `refresh-daemon-schedule.json`,
  `refresh-metrics.json` and `expired-captures.json` live at the top of `<configDir>` and were
  missing from `profiles.RESERVED_FILES` (and `vcs.js` `.gitignore`), inflating account counts and
  raising bogus `uncaptured-account` warnings in `keyflip chains`; `chains` also treated
  `surfaces/kiro/.bin/` (the compiled Keychain helper cache) as an `orphan-capture` account named
  `.bin`. `test/profiles.test.js` now derives its reserved-receipt assertion directly from
  `schedule.JOBS`.

- **Cross-platform test runner (`test/run.js`).** `npm test` now discovers `test/*.test.js` and
  `issuer/{,adapters/}*.test.js` in Node instead of relying on shell/CLI globs, avoiding Gradle's
  generated HTML report (`jetbrains-keyflip/build/.../report.js`) while staying compatible with
  Node 20, Node 22, Node 24 and Windows `cmd.exe`.

## [1.6.0] - 2026-10-30

### Added

- **Command Code (`cmd`, npm `command-code`) is a managed surface.** Both the CLI and its shipped
  VS Code extension read one `~/.commandcode/auth.json` (0600), so a single switch flips both — and
  the file also carries that account's BYOK provider overrides, which a capture preserves. The new
  `keyflip commandcode status|list|capture|switch|backups|restore|remove` group names accounts from
  `userName`, stores `auth.json` + a **secret-free** `meta.json` under
  `~/.config/keyflip/surfaces/command-code/<slug>/`, and on switch backs up the live file, captures
  the outgoing login, writes the stored bytes and verifies by raw read-back plus user id/name
  (a mismatch names the backup to roll back to). `status` reports the two traps a switch cannot
  fix: an exported `COMMAND_CODE_API_KEY` overrides the file (the switch would look inert), and a
  `cmd` installed under fnm/nvm is only on PATH for that Node version (it prints the shim path and
  the `fnm use`/`nvm use` remedy). The web dashboard stays a separate human login, stated in the
  docs. Four MCP tools (`keyflip_commandcode` read-only; `_capture`/`_switch`/`_remove`
  confirm-gated) and the `surfaces` registry row (`switchable`, with a pointer to the CLI group)
  ship with it. Its sessions (`~/.commandcode/projects/<slug>/*.jsonl`) now appear in
  `keyflip conv --app command-code` and `keyflip foreign`: both live on-disk layouts are parsed —
  the flat `{role,content}` event log and the v3 `{type:'session'|'message'}` log (whose session
  header supplies the cwd) — with thinking/reasoning, tool-result payloads, images,
  `.checkpoints.jsonl` sidecars and `compaction` rows dropped, the tool name kept on the assistant
  turn, the title read from the `<sessionId>.meta.json` sidecar, and `cmd --resume <id>` as the
  resume command.

- **One MCP registry, projected into every agent keyflip can write.** `mcpreg` knew only Claude Code
  and Claude Desktop, so the same server had to be re-typed into every other agent's config. Now
  `keyflip mcpreg enable <name>` also lands the entry in Cursor (`~/.cursor/mcp.json`), Kiro
  (`~/.kiro/settings/mcp.json`), Gemini CLI (`~/.gemini/settings.json`), Devin Desktop/Windsurf (an
  existing `mcp_config.json`, wherever the rename left it) and opencode (`opencode.json`, under
  `mcp`, as `{type:'local',command:[argv],environment}`) — each path and shape taken from the
  agent's own docs or config schema, not from a guess (Kiro MCP docs, Gemini CLI docs, opencode's
  `config.json` `McpLocalConfig`, the Devin Desktop MCP docs). `keyflip mcpreg surfaces` prints every
  target, its path, the servers it carries and why a target is skipped; Codex (TOML
  `[mcp_servers]`), Continue (an array under `experimental.mcpServers`) and Copilot (a repo-scoped
  file) are named as **not projected**, with the reason, instead of being written blind. The Claude
  path's safety rules carry over: a config that exists but does not parse aborts (never replaced by
  `{}`), only the named entry is touched, a config is CREATED only when the agent is installed and
  its path is unambiguous, an `opencode.jsonc` with comments is reported (`skipped-jsonc`) rather
  than rewritten without them, and a write keeps the file's mode (0600 when new). `--code` /
  `--desktop` / `--surface <id>` narrows the write; no flag means every surface on this machine.
  Over MCP, `keyflip_mcpreg_list` now returns `surfaces` alongside `servers` and
  `keyflip_mcpreg_enable` accepts any surface id or `all`.

- **The release verifying key is embedded, so a real license works the moment it is bought.**
  `src/license.js` carried the placeholder `REPLACE_AT_RELEASE_WITH_ED25519_SPKI_DER_BASE64`, so
  every shipped client verified _nothing_ until a release patched the key in. The issuer keypair now
  exists (private key at `issuer/private/issuer.key`, mode `0600`, gitignored, never printed, logged
  or passed on `argv`) and its **public** half is embedded in `PUBKEY_B64` — a token the issuer signs
  verifies green in an installed keyflip with no code change and no release. The placeholder's
  fail-closed property did not disappear with it: an _unparseable_ key still makes `verify()` answer
  `no-pubkey` and collapses every tier to `free`, and a test now asserts the shipped key really is a
  parseable Ed25519 public key (so a placeholder can never slip back in unnoticed). The keypair's
  private half still needs an **encrypted off-machine backup** — lose it and no license can ever be
  signed again; the rotation rule (a new key invalidates every old license, so reissue) is in
  `issuer/README.md`.

- **The issuer says what it is not ready for, instead of silently minting nothing.** The product-id
  slots in `issuer/issuer.config.json` shipped as fake-but-plausible ids (`price_1QZexample…` looks
  exactly like a real Stripe price id); they are now explicit `REPLACE_…` **placeholders**. An
  unfilled slot is **refused, never guessed**: `tierForProduct()` returns `null` for it, the issuer
  prints `{"evt":"config","ready":false,"pendingProducts":[…]}` at startup, and an unmapped webhook
  records the **product id in the event log** so the operator knows precisely what to paste in. A
  test asserts the shipped config can never contain a real-looking id.

- **The activation runbook** — `issuer/README.md` now carries the whole owner path in order (keygen →
  back up the key → PSP signup → fill the product ids → fill the checkout URLs → `KEYFLIP_LICENSING=1`),
  in English and Turkish, with the rotation rule and the reason a revoked offline license cannot be
  un-activated.

- **The website can take money and explain how to use what you bought.** Two new pages
  (`/license` and `/tr/license`) walk a buyer from "I paid" to "the paid features are unlocked":
  save the emailed token to a file, `keyflip license activate <file>`, check it with
  `keyflip license status`. The pricing page now grows its checkout buttons from **one** source —
  `website/src/checkout.config.json` — instead of hardcoded markup, so the price a visitor reads
  and the button they click come from the same field and cannot drift apart. An empty checkout URL
  means "not configured" and the button is hidden rather than pointing at a 404, and a single
  `salesOpen` switch hides the "coming soon" badges until checkout really works. Region routing
  matches the issuer (`TR` -> iyzico/PayTR, everyone else -> Lemon Squeezy/Stripe), and the
  customer-portal links on the license page are the way back in when the purchase email is lost.
  The page is also honest about the limits of the model: because verification is local, an
  already-activated license **cannot be revoked from a server** — the enforcement path is a
  shorter reissued license, not a kill switch.

- **The issuer gets an admin panel: issue, reissue, revoke, look up — and the webhook event log.**
  `issuer/admin.js` serves both a JSON API under `/admin/api/*` and a tiny single-page panel at
  `/admin` (no build step, no framework, no CDN; the UI is a thin client over the same API, so
  there is no privileged path the API cannot do). `issuer/store.js` holds the issuer's own
  bookkeeping — the license records and the append-only event log — and it **cannot hold a token**:
  `create()` takes no token argument at all, so a leaked state file can never unlock a paid feature.
  The minted token is returned in the response **exactly once** (that response is the delivery
  channel to the customer) and is never written to disk, logged or event-logged. Every request needs
  `Authorization: Bearer <token>` compared in constant time; with **no token configured the panel
  answers 503 and does nothing** — it fails closed rather than falling open because someone forgot
  to set it — and a token in the query string is refused (query strings end up in logs). `revoke`
  records the revocation and marks the record; it cannot un-activate a license that is already
  activated on a customer machine, because a keyflip license is verified locally with no phone-home
  (there is nobody to ask at verify time) — so the honest enforcement path is **reissue** with a
  shorter expiry. The webhook router now appends what each call did (rejected, duplicate, unmapped,
  issued) to the same event log.

- **The price table updates itself: `keyflip cost prices --refresh`.** The cost estimates were pinned
  to a hand-maintained snapshot, so list-price drift (a new model, an intro price lapsing) silently
  skewed every number. New `src/prices.js` fetches the public LiteLLM price list, keeps the Claude
  rows, normalizes them to keyflip's per-MTok shape and caches them in
  `~/.config/keyflip/prices-cache.json`; `cost rates`, `cost by-project` and `proxy stats` then price
  against the fresh table, with the bundled snapshot kept as the floor so nothing becomes unpriced.
  The network is touched **only** by an explicit `--refresh` — every other command reads the cache —
  and the cache is treated as untrusted input: fixed schema, bounded size and row count, printable
  model ids, finite rates in range; a corrupt cache is ignored whole instead of half-applied.
  **Pinning is opt-in and never automatic**: `cost.pricesSha256` (or `--pin <sha256>`) refuses a
  refresh whose sha-256 does not match, and keyflip never pins what it just fetched. `keyflip cost
prices` reports the source, age, digest and pin state; `--clear` drops the cache. A live row may
  raise a rate or add a model the bundle never had, but it never lowers a rate below the bundled
  snapshot (an upstream drop is usually intro pricing or a stale row, and an estimate that
  understates spend is worse than one that overstates it). The new state file is a reserved name
  (never listed as a phantom account) and is removed by `uninstall`. MCP: `keyflip_cost_prices`
  (read-only) and `keyflip_cost_prices_refresh` (confirm-gated).

- **Cost accounting down to the request: cache tiers, the 200K long-context premium and fast mode.**
  Estimates were input/output only; every real invoice also bills prompt-cache reads (0.1x the input
  rate), 5-minute cache writes (1.25x) and 1-hour writes (2x), a **whole request** at 2x input /
  1.5x output once its prompt passes 200K tokens, and fast mode at a flat 6x. `src/cost.js` now
  exposes a `rateCard(model)` (cache multipliers + `longContext` tier + `fast` multiplier, with
  unknown models on a conservative fallback card) and `costBreakdown(tokens)` that itemizes
  input/output/cache-read/cache-5m/cache-1h dollars and says whether the premium and fast mode
  applied; `estimateCost` keeps its old signature on top of it and gains `cacheCreation1hTokens`,
  `fast` and `longContext`. The proxy prices **each request** as it records it — it now reads
  `cache_read_input_tokens`, the `cache_creation` 5m/1h split and `speed` from plain or SSE
  responses — so `keyflip proxy stats` reports cache tokens and list-price spend per account, and
  old `proxy-usage.jsonl` lines without a stored cost are priced on read. `keyflip cost by-project`
  costs each transcript line on its own (one line = one request), and `cost status` still never
  turns a percentage into dollars. New `keyflip cost rates [model]` prints the whole card (cache
  multipliers, threshold, fast) or one model's; MCP: `keyflip_cost_rates` (read-only).

- **The failover proxy now respects what each account's plan can actually serve.** The subscription
  tier is read from the captured OAuth blob (`subscriptionType` + `rateLimitTier`, e.g. `max` +
  `default_claude_max_5x`), normalized to free / pro / max / max5x / max20x / team / enterprise.
  Only an explicitly known lower plan ever blocks: Free is skipped for Opus-class models while
  Sonnet/Haiku still route; an unknown tier, a non-Claude model and provider-active mode are all
  permissive, so the filter can never invent a refusal. `keyflip tier` shows each account's plan
  and where it came from, and `keyflip tier <account> <tier|auto>` pins an override in that
  account's existing meta JSON (no new state file) for a vendor string that is missing or wrong.
  When a request's plan is refused by **every** account the proxy answers 503 with the reason and
  tier detail _before sending anything_ upstream; `proxy explain` lists the skipped accounts, and
  `proxy.tierFilter=false` (new config key) turns the filter off. MCP: `keyflip_tiers` (read-only)
  and `keyflip_tier_set` (confirm-gated).

- **Declarative proxy routing: `proxy-routes.json`, rules, sticky sessions and a model chain.**
  The failover proxy can now decide _per request_ instead of only reordering accounts.
  `~/.config/keyflip/proxy-routes.json` (optional; `keyflip proxy routes init` writes a valid
  starter) holds first-match `rules` whose `when` tests `model`, `path`, `header` (name → glob),
  `tokensGt` (a no-dependency ~chars/4 estimate, so "only huge requests" is expressible), `account`
  and `user` (globs `*`/`?`), and whose `use` picks an account and/or a model. A rule may only name
  an account that is usable right now — a cooldown or open breaker always wins and the reason says
  so. `sticky` keeps a conversation (`metadata.user_id`, or the opt-in `x-keyflip-session` header)
  on the account that last succeeded for `ttlSeconds` (in-process, bounded at 1000 conversations).
  `fallback` is `off` (commit the first response, never retry), `retry` (the existing failover) or
  `model-chain` (on 429/529/5xx degrade to the next model **on the same account** before spending
  another account's quota; a model problem is not an account failure, so no breaker is tripped).
  `transforms` set/remove request headers, override the body model and cap `max_tokens` (only ever
  lowered; a non-JSON body is forwarded untouched). `CUSTOM_ROUTER_PATH` (or `customRouter` in the
  file) is an async helper script fed `{model,path,user,tokens,accounts}` on stdin that answers
  `{account,model,reason}` — 1.5 s timeout, 64 KB cap, any failure falls back to the rules.
  The file hot-reloads on the next request (mtime+size), an invalid file is ignored with every
  problem named instead of breaking the proxy, and new debug headers `x-keyflip-model` /
  `x-keyflip-route` say what was sent and why. New: `keyflip proxy routes [init]` and
  `keyflip proxy explain [--model] [--tokens] [--path] [--user] [--run-hook]` (the decision for a
  hypothetical request, nothing sent); `proxy status`/`cooldown` show the routing policy. MCP:
  `keyflip_proxy_routes` and `keyflip_proxy_explain` (read-only; the explain tool never runs a
  custom hook).

- **The failover proxy now routes like a scheduler, not a first-failure switch.** Each account's
  failure is classified before anything moves: a 429 whose body says billing / credit / org-disabled
  is surfaced to the client instead of being masked by another account's quota; a rate-limit 429
  honors `Retry-After` (delta-seconds or HTTP-date) — if the wait fits `proxy.maxWaitSeconds`
  (default 10 s) the **same** account is retried once instead of spending another account's quota,
  otherwise traffic fails over immediately and the account is parked. Parking is per error kind
  (`proxy.cooldownQuotaSeconds` 300, `…ThrottledSeconds` 60, `…OverloadedSeconds` 30, `…AuthSeconds`
  900, `…ServerSeconds` 60, each `0` to disable) and lives in the existing `breakers.json` entry —
  no new state file. Ordering is deterministic: `proxy.priority` list first, then the active
  account, then least-recently-used (every real attempt records `lastUsedAt`); a cooling account is
  skipped, and when every account is parked the one that frees up first is offered with an explicit
  wait. Responses carry `x-keyflip-account`, `x-keyflip-attempts`, `x-keyflip-failover`,
  `x-keyflip-error-class` and `x-keyflip-cooldown` (`proxy.debugHeaders=false` turns them off).
  New: `keyflip cooldown` shows the live route order and each account's breaker/cooldown state,
  `keyflip cooldown clear <acct>|--all` releases them; `keyflip proxy status` prints the same
  readout. MCP: `keyflip_cooldowns` (read-only), `keyflip_cooldown_clear` (confirm-gated), and
  `keyflip_proxy_status` now includes the route. Seven new routing settings under `keyflip config`.

- **A provider preset catalog, so a third-party endpoint needs only a key.** `keyflip provider catalog`
  lists 19 built-in endpoints — Z.AI/GLM, Zhipu, Kimi, DeepSeek, MiniMax, Qwen/DashScope,
  Volcengine Ark, OpenRouter, OpenAI, Gemini, xAI, Mistral, Groq, Together, Fireworks, Anthropic
  and local Ollama / LM Studio / llama.cpp — each with the base URL from the vendor's own docs,
  model hints and a docs link. `keyflip provider add zai --key-file -` fills URL, auth scheme,
  models and compatibility from the preset (a bare `provider add` on a terminal opens a numbered,
  category-grouped picker; `--from <id>` saves a preset under your own name; `--base-url` still
  overrides). Each preset records `compat`: `anthropic` endpoints can be pointed at Claude Code
  directly, `openai` ones need an Anthropic-compatible gateway/shim — `provider use`/`provider list`
  now say so instead of silently breaking the CLI. `keyflip provider models <id|name>` asks the
  endpoint's `GET /v1/models` what it actually serves (8 s timeout, key never printed), because
  preset model names drift. Provider metadata is now `schemaVersion: 2` with a persisted `compat`.
  MCP: `keyflip_provider_catalog` (read-only), `keyflip_provider_models` (read-only network), and
  `keyflip_provider_add` accepts `catalog_id` (still confirm-gated; the key never crosses MCP).

- **One skill, every agent on the machine.** `keyflip skill add <src>` now installs into **every
  detected agent**, not just `~/.claude/skills`: `keyflip skill agents` lists the 72 HOME-level
  skill directories keyflip knows (with `●` for the tools actually present here), and
  `--agents claude,cursor` narrows it. Detection is by the tool's own home, so a tool you don't
  have is never given a directory, and a shared dir (`~/.agents/skills` serves Codex, Warp, Goose,
  Zed and more) is written once. New: `keyflip skill sync` re-applies each skill's recorded source
  (an archive with no re-fetchable origin says so), `keyflip skill list` shows `✓ ok / ✎ edited /
✗ missing` per target, and `keyflip install-skill` fans the bundled keyflip skill out to the
  other detected agents while Claude keeps its backup + drift check. A manifest
  (`~/.config/keyflip/installed-skills.json`) records a SHA-256 per target, so `sync` never
  overwrites a copy you edited and `remove` deletes nothing keyflip did not write; an existing
  skill keyflip did not install needs `--force`. Before any write the skill's text is scanned —
  **a skill carrying a credential is refused, not redacted**. `--link` symlinks, `--dry-run`
  reports the plan. The target table (and the shared-directory knowledge behind it) is adapted
  from RoleCraft's MIT agent registry — see CREDITS.md. MCP: `keyflip_skill_agents` (read-only),
  `keyflip_skill_sync` (confirm-gated), and `keyflip_skills` / `keyflip_skill_add` /
  `keyflip_skill_remove` now speak per-target state, target selection and `dry_run`.

- **Cursor is a first-class conversation source — one chat per composer, from three stores.**
  `keyflip conv` used to reach Cursor only through `keyflip foreign <file>`, where one
  `state.vscdb` became ONE giant conversation. `src/cursor.js` now reads the editor store chat by
  chat (`composerHeaders` on ≥3.12, `composerData:` KV rows before), treats
  `fullConversationHeadersOnly` as the render manifest (a bubble marked `isRenderable:false` is not
  in the transcript; a listed bubble whose text is gone is counted, not invented), keeps tool and
  thinking bubbles as tools (`toolFormerData` on new builds, `capabilities` on old) and derives the
  cwd from the project/workspace chain. It also reads the `cursor-agent` CLI store
  (`~/.cursor/chats/<md5>/<uuid>/store.db`, content-addressed `blobs` + a hex-JSON `meta` row) and
  its `agent-transcripts` mirror, recognising a session already read by its id so it is never
  indexed twice. Every store is opened through the zero-dependency `sqliteread.js` with the `-wal`
  overlay; a store past the read budget is a skipped source with a reason, and a store that yielded
  chats but whose `-wal` could not be replayed is a warning — separate fields in `conv index` and
  `keyflip_conv_index`, so an unreadable history never looks like an empty one. Cursor is not
  installed on the machine this was written on: 36 fixture tests pin the contract against the
  shipped format, not a captured live store.

- **`keyflip doctor` now inventories the background services, and tells installed apart from
  running.** keyflip can put four jobs on a timer — the nightly `dream`, the nightly token `refresh`,
  the expiry `daemon`, and the conversation index — and until now each one answered "is it
  scheduled?" from its own receipt. That question is not the useful one. A plist launchd stopped
  holding (a logout, a moved repo, an edited file) still reads as scheduled; a laptop asleep at
  04:30 never runs the nightly job and nothing notices; and every symptom arrives weeks later as a
  stale search answer or a dead token. `doctor` now asks three separate questions per job —
  **installed** (the file keyflip wrote is there), **loaded** (launchd or cron actually holds it) and
  **lastRun** (when its log last changed) — prints the whole inventory as one line
  (`2 of 4 scheduled — dream: off · refresh: nightly at 04:30 · spoke 9 h ago · daemon: off ·
conv: every 30 min · spoke 13 min ago`), and warns when a job is installed but not held, or
  silent past twice the cadence it was
  installed with. A job younger than two cadences is not blamed for silence: its first tick is not
  due. A `KeepAlive` daemon has no cadence, so it is never aged against one — and it is labelled
  `always-on`, not `nightly`; the inventory's `mode` and `atLabel` are normalized views, so no
  report can print a receipt's `{h, m}` object where a time should be. A warning still names every
  job after the complaint, because "which ones do I have at all?" is the question being asked.
  An index older than a day
  with nothing refreshing it is called out on its own. `keyflip_doctor` returns the same inventory as
  structured `services` rows so an agent can check a service instead of trusting a receipt, and each
  job's own status view (`conv index --schedule-status`, `refresh --schedule-status`, `dream status`,
  `refresh --daemon-status`) now shows the same facts.
  Live on this machine: the conversation index job was installed
  (`keyflip conv index --schedule`, every 30 min) and verified end to end — launchd holds it, its
  first real pass parsed 19 conversations, reused 1837, re-embedded 19, dropped 11 that left disk and
  wrote its log in 103 s. `src/schedule.js` gained `launchdLoaded`, `lastRunAt`, `cadenceMsOf`,
  `modeOf`, `hhmm` and `inventory()`; `status()` gained `loaded` (with `askSystem: false` leaving it
  null = "not asked", so
  a hermetic test never claims an answer it did not get) and `lastRun`. Asking the system is opt-in per
  caller — `keyflip doctor` and the MCP server pass a runner, the test suite does not, and no suite
  spawns `crontab`/`launchctl`.
  Tests: 5 new in `test/schedule.test.js` (installed ≠ loaded ≠ not-asked, a log is the only evidence a
  job spoke, the inventory covers every job with what it does and how to install it, the two cadence
  normalizations, an interval job is
  aged against the interval it was installed with) and 9 in `test/doctor.test.js` — including one that
  pins the ISO-string clock, because subtracting a parsed date from `ctx.now()` is NaN and "spoke NaN d
  ago" still prints green.

- **Every conversation now says which account worked on it — and how that is known.** The
  conversation layer knew the app, the surface and the timestamps, but on a machine with two
  accounts per surface the first question was unanswered: "which of my accounts wrote this?"
  `keyflip conv list` prints the account (`[yahoo]`), `--account <name>` narrows `conv list` and
  `conv search` to one account's chats, and `keyflip conv show <id>` states it with its reason.
  The answer comes from two sources in strict order: what the USER said
  (`keyflip sessions assign <session> <account>`) always wins, and only where nothing was stated
  does keyflip infer it from its own action log — `active -> <profile>` for Claude Code, and the
  newly logged `kiro -> <slug>` / `codex -> <slug>` boundaries for those surfaces. Each surface
  keeps its OWN timeline, so a Kiro switch can never relabel a Claude session. The label always
  travels with the answer (`accountSource` stated|inferred, `accountConfidence`
  high|medium|low|none) — in the CLI, in the index manifest, and in the MCP payloads, where a
  bare `account` with no source would let an agent act on a guess as if it were the user's word.
  A conversation older than every logged switch, an account you deleted, or a tool keyflip holds
  no accounts for (Qoder, Gemini) gets NO account rather than a plausible one, and a rebuild never
  relabels an inference as a stated fact. Live: 88 of 120 Claude Code conversations attributed
  (57 stated by hand + 31 inferred — 30 high, 1 low; `hakkisagdic` 65, `yahoo` 23); Kiro/Codex
  fill in from the next real switch, since no such boundary is in the log yet. A one-message
  chat — whose life is a single instant — now resolves to the account live at that instant instead
  of reporting no evidence.

- **`keyflip conv index --schedule` — the conversation index keeps itself current.** Until now the
  index only moved when someone ran `conv index`, kept a `--watch` loop alive in a terminal, or an
  agent called `keyflip_conv_index` — so "search my chats" quietly answered from yesterday. It is
  now a scheduled job like the nightly token refresh: a launchd agent on macOS, a crontab line on
  Linux. It runs on an **interval** (default every 30 minutes), not at a wall-clock hour, because a
  daily index would be a day behind. The pass is incremental — an unchanged transcript costs one
  `stat()`, and only new or changed chunks are embedded — so a tick costs seconds. It runs the
  **local** embedding model: no cloud model, no quota. `--schedule-status` shows the state,
  `--unschedule` removes it, and `--watch` stays as the foreground equivalent. MCP adds the
  confirm-gated `keyflip_conv_index_schedule` (`action:"status"|"install"|"remove"`, `interval` in
  minutes); the cadence is restricted to values that mean the same thing in launchd and cron.

- **`keyflip chatgpt backups` — undo a bad ChatGPT/Codex switch.** Every switch and token refresh
  already copied the live `~/.codex/auth.json` to `<configDir>/backups/`; now they are listable by
  account e-mail/plan/expiry (never a token) and restorable by number, file name or unique prefix.
  A restore backs up the login it replaces first, so it is itself reversible, refuses while
  ChatGPT/Codex runs unless `--force`, and reads the file back byte-for-byte. `--dry-run` plans;
  MCP adds read-only `keyflip_chatgpt_backups` and confirm-gated `keyflip_chatgpt_restore`.

- **Embedding passes survive a flaky local endpoint.** Each batch is retried up to three times
  with backoff before its source is given up, and a failing source is skipped instead of aborting
  the run — only three consecutive source failures (the endpoint is actually down) stop it. The
  report counts `embedding.errors` and stays `ok:false`, so an incomplete pass is never reported
  as complete, while the chunks remain searchable lexically.

- **`keyflip doctor` now reports expired ChatGPT/Codex captures, and so does the refresh daemon.**
  A stored login whose access token has expired AND has nothing left to rotate (no refresh token,
  or apikey mode) will not work at switch time — `doctor`'s **chatgpt/codex captures** check fails
  with the exact slugs, expiry times and the one human fix (`keyflip chatgpt capture <slug>` after
  signing in once). Captures that are merely due for refresh stay a warning: the daemon rotates
  those on its own while ChatGPT/Codex is not running. The daemon's tick logs the dead-capture set
  once per SET (a small marker file in the state dir), not once per tick, and clears the note when
  the set empties.

- **`keyflip consolidate --dry-run` + read-only `keyflip_consolidate_plan` (MCP).** The chat-index
  merge now computes its plan without writing: how many session pointers each account folder (base
  app + non-running instance clones) would gain, the first 50 destinations as store-relative paths,
  and which running clones would be skipped. A dry run only READS the stores, so it works while the
  desktop app is open — plan first, then close Claude for the actual merge. `--json` carries
  `wouldMerge`/`wouldCode`/`wouldCowork` + the plan; the MCP side keeps the repo's invariant that
  every mutating tool requires `confirm` by exposing planning as a separate read-only tool.

- **`keyflip conv index --watch` keeps the index current.** An incremental pass every N minutes
  (default 30, `--interval N`): new transcripts indexed, gone ones dropped, and with `--embed` only
  conversations that actually changed get their new chunks embedded — idle ticks cost one manifest
  read, not an embedding pass. The embed-less report also stopped claiming "no vectors" when an
  earlier `--embed` pass left them: it now states the real coverage left by the last pass.

- **`keyflip conv` — every local AI tool's chats in one searchable shape.** A canonical conversation
  layer reads Claude Code, Codex/ChatGPT rollouts (`.jsonl` and `.zst`), Kiro (CLI + IDE) and the
  foreign adapters (Qoder, Cursor, opencode, Gemini/Antigravity, Copilot, Aider) into one form
  (`id/app/surface/title/cwd` + `{role,text,ts,tools}` messages), stripping host harness noise
  (`<system-reminder>`, `<task-notification>`, command plumbing, malformed `<pasted_content>` tags).
  Sources are strictly read-only. `list` browses (id prefix/app/age/count/title, filters `--app`,
  `--since`, `--cwd`); `index` builds an incremental chunk index keyflip owns in the secret-dir
  `~/.config/keyflip/conv-index` (0600, never versioned/backed up; mtime+size+hash reuse, prefix
  vector reuse for appended chats, filtered builds keep the rest, full builds drop gone sources);
  `search` ranks with BM25, or embeddings (local Ollama `nomic-embed-text` by default, or
  `KEYFLIP_EMBED_URL` with remote text secret-redacted first) or reciprocal-rank-fusion hybrid — and
  labels the result honestly (`lexical` + note when no vectors exist, instead of a silent "hybrid";
  no query-vector round-trip is spent when nothing is embedded); `context` returns a char-budgeted
  RAG block with cited sources and neighbouring chunks (`--expand`, `--budget`); `show` reads one
  conversation; `export` writes MD/self-contained HTML/canonical JSON, or an **Obsidian vault**
  (`keyflip/Conversations` + index note + hidden hash manifest: keyflip's own notes update in place,
  a user edit becomes a `… (conflict <ts>).md` copy, a renamed note is removed only while still
  byte-identical, ownership never points at a conflict copy); `transfer` writes a 0600 handoff bundle
  (`conversation.json` + per-target `CONTINUE.md` + README) for claude/codex/kiro/cursor/opencode/windsurf/gemini/copilot/aider/generic and states plainly that no target has a documented import. Exports mask credential-shaped
  lines by default (`--no-redact` for fidelity), refuse overwrite without `--force`, and writes are 0600. `search`/`context` auto-build the index once on first use.

- **MCP: conversation tools.** Read-only `keyflip_conv_list`, `keyflip_conv_show`, `keyflip_conv_search`,
  `keyflip_conv_context` and `keyflip_conv_status` never build the index and mask snippets/context for
  credential shapes before anything reaches an agent transcript; `keyflip_conv_index` and
  `keyflip_conv_export` (single file, bulk with `limit`/`offset`, Obsidian, or a `target` bundle) are
  confirm-gated. The index path is reported relative to the state dir, never as a home path.

- **`recall`'s BM25 now lives in one shared module** (`src/bm25.js`) used by both the keepsake search
  and the conversation index, so stemming and scoring behave identically everywhere.

- **`keyflip chatgpt` (alias `codex`) — save, switch and refresh the ChatGPT.app + Codex CLI login.**
  Both surfaces authenticate with the same `~/.codex/auth.json` (or `$CODEX_HOME/auth.json`, 0600), so
  one adapter covers them. `status` reports the live e-mail/plan/expiry without printing a token;
  `capture` saves the live bytes plus a secret-free `meta.json` under
  `~/.config/keyflip/surfaces/codex/<slug>/`; `switch` backs up the live file, captures the outgoing
  login, writes the stored bytes and reads them back (raw content + e-mail identity), refusing while
  ChatGPT/Codex runs unless `--force`; `refresh` rotates one-shot; `list`/`remove` round it out.
  Captures without `meta.json` (from the earlier account work) still resolve from their stored JWT.
  MCP: `keyflip_chatgpt` (read-only status), `keyflip_chatgpt_capture`, `keyflip_chatgpt_switch`,
  `keyflip_chatgpt_refresh` (all confirm-gated; never return a credential).

- **The refresh daemon now rotates the live ChatGPT/Codex login.** Within 24 hours of access-token
  expiry it refreshes `auth.json` against `https://auth.openai.com/oauth/token` — never while
  ChatGPT/Codex is running. Rotation is lineage-safe: a saved capture holding the exact refresh token
  that was just spent is updated too, while dormant captures are never refreshed independently, so one
  account cannot end up with two competing refresh tokens. A failed refresh leaves the file untouched
  and reports the provider error.

### Changed

- **What the conversation search is worth, measured and published.** The chunking work below shipped on
  the strength of an intuition ("a chunk that keeps its question should retrieve better"); this entry
  puts a number on it, and the number says the intuition was **wrong about ranking and right about
  everything else**. Measured on this machine's live 1,869-conversation / 117,503-chunk index with a
  frozen set of 84 developer-style queries — written by a local model from a random _message_, never
  from a chunk, so no chunk boundary is favoured — BM25 scores hit@1 **0.49** / hit@5 **0.83** /
  MRR **0.63** and the vector list alone **0.24 / 0.43 / 0.32**. On developer transcripts the rare
  term beats the meaning: hybrid at the shipped 1:0.25 weight lands _exactly_ on the BM25 numbers,
  and every heavier semantic weight is worse (1:0.5 → hit@1 0.46, 1:1 → 0.45, 1:2 → 0.25). So the
  turn-grouped chunking is ranking-neutral by design — a turn index and a window index differ by one
  or two queries in 84 — and what it actually buys is the text you get back (the question always
  travels with the answer) and the duplicate folding: without it **9.3 % of page slots repeat a
  paragraph the page already showed** (78 of 840 slots over those 84 queries), and folding turns each
  of those into a named `alsoIn` twin instead of a wasted slot. Vectors cost real CPU — a full
  scan-and-embed of 117,033 chunks took **2 h 35 min** on this machine (nomic-embed-text) — which is
  why the index embeds incrementally and the semantic list stays deliberately light. The numbers are
  published in the README (EN/TR), `docs/USE-CASES` (EN/TR) and the skill, so the claim is checkable
  instead of folkloric.

- **A chunk is now a question and the answer it got, and a duplicate paragraph fills one result
  slot.** The indexer packed messages into ~1,400-character windows and flushed as soon as the
  window filled, so a chunk could open with an `Assistant:` answer whose question sat in the
  previous chunk: 15,392 of 122,611 chunks (12.6%) on a live index were orphans like that, and a
  BM25 or vector match on one had no question terms to lean on. Chunking now works in turns — a
  user message plus everything said before the next question — and only breaks between turns; a
  turn too long to keep whole is split with overlap and every continuation keeps a short copy of
  its question. On the same index the orphaned-answer chunks fell to 15 of 117,033 (transcripts
  that genuinely start with an assistant turn). Forked and resumed sessions repeat earlier turns
  verbatim (19,389 duplicate chunk hashes on the live index), so `conv search` now shows that
  text once: the surviving hit lists the other conversations in `alsoIn`, `collapsed` counts the
  folded copies, and a page of 10 no longer spends 2.2 slots on the same paragraph. Measured on
  40 frozen paraphrase queries through the shipped search path, lexical quality held (hit@5
  0.625 → 0.60 and MRR 0.447 → 0.472 — one query either way at n=40; hit@1 0.30 → 0.35 when a
  hit naming the conversation in `alsoIn` counts, because 16 of the 40 targets are twins of
  another conversation). The manifest records a chunk scheme, so an existing index re-chunks
  itself on the next build instead of reusing windows cut the old way — and those new chunks need
  `keyflip conv index --embed` before semantic/hybrid search has vectors again.

- **Search over a 120k-chunk index is roughly 4× faster.** Lexical BM25 now reads a per-source
  token sidecar (`tokens/<key>.t32`: per-chunk `len` + `[token hash, tf]`, written with the chunks
  and derivable from them) instead of re-tokenizing ~150 MB of transcript text per query; snippets
  are built only for candidates that can reach the page, semantic search hydrates text only for its
  top hits, and hybrid runs lexical + semantic concurrently. Measured live (1850 conversations,
  121k chunks): lexical 4.2 s → 1.0 s, semantic minutes → 1.0 s, hybrid 4.2 s → 1.9 s. A missing or
  torn sidecar falls back to the text path, so an older index stays searchable and re-heals itself.

- **Incremental `keyflip conv index` passes no longer re-parse unchanged transcripts.** A source
  whose path, mtime and size match its manifest row reuses the row directly, so a no-op build is
  one `stat()` per source instead of re-reading every conversation (the previous code parsed all
  1850 of them, ~1 h, only to reuse the result). The post-parse mtime/hash checks remain for
  anything that did change. The manifest records which id scheme produced each row, so a change
  to how ids are derived re-parses the sources once instead of keeping ids that no longer belong
  to their transcript.

- **Semantic search is 2× faster and no longer allocates one object per chunk.** The vector scan
  read every float with `Buffer.readFloatLE` (~94 million calls on a 120k-chunk index), recomputed
  the query norm for every chunk, and then sorted all ~120k scored chunks to keep the best 200.
  It now reads the vector file through a `Float32Array` view, normalizes the query once per
  dimension, and keeps the best candidates in a bounded min-heap, so one query allocates a few
  hundred objects instead of 120k. The heap breaks ties by insertion order, which is the order a
  stable sort produced — two conversations with identical text still come back in index order,
  not in a random one. Both the lexical and the semantic path also stop hydrating once the page
  is full: reading a chunk file is a file read plus a JSON parse per line, and most of the top
  candidates belong to a conversation that is already on the page. Measured live (1856
  conversations, 122k chunks): semantic 610 ms → 304 ms per query. The ranking is unchanged —
  the hit lists of 147 live queries (109 verbatim, 38 paraphrased) are identical to before, and
  BM25 still scores hit@1 0.596 / hit@5 0.798.

- **`keyflip consolidate` now unions the base Claude Desktop store with every instance clone.**
  Recents (`claude-code-sessions`) and Cowork (`local-agent-mode-sessions`) pointers are merged across
  `~/.keyflip-instances/<tool>/<slug>/User Data/` as well as the base app, so a chat opened in one
  clone appears in all of them. A clone whose `instance.pid` is alive is skipped and reported;
  `--no-instances` limits a pass to the base app. Each store is backed up separately (clone backups are
  named per tool/slug) and the merge still only adds files.

- **The old ChatGPT cookie refresh strategy was removed; it could never have worked.** ChatGPT's
  on-disk cookie jar holds only Cloudflare/analytics entries, not a credential. The strategy now reads
  the real shared `auth.json`, and refresh metrics live under the active config dir instead of a
  hard-coded home path.

- `keyflip license status` (and the `keyflip_license_status` MCP tool) now also report whether the
  paywall is actually enforcing. A valid `pro` license with `KEYFLIP_LICENSING` unset used to read
  like a broken license; it now says `paywall: off (… not gated yet)`. Nothing is gated by default
  and nothing changed about that.

### Fixed

- **`keyflip agents` no longer calls an installed tool "not found".** Presence was decided by
  home-level _memory_ roots plus a config file, so a tool that keeps only a login (Kiro, opencode,
  Command Code) — or whose MCP file appears only after the first `mcpreg enable` — read as absent
  while `keyflip surfaces` and `mcpreg` saw it. Each registry row now carries an installation
  footprint (`detect`), a new `installedAgents()` drives the ●/○ mark, and a row with nothing to
  carry says `installed — nothing to carry here` instead of `not found`; the JSON listing gained
  `installed`. `presentAgents()` keeps its old meaning ("has memory to carry"), so the migrate
  paths are unchanged. Live: Kiro, opencode and Command Code now show as installed here.

- **`keyflip surfaces` says how to switch a switchable tool, and stopped denying it can.** The
  human listing printed only the detection line, so the footer still claimed "Switching other
  tools is not supported yet" after Command Code got its own group. A switchable row now prints its
  hint (`↳ keyflip commandcode status | switch <name>`), the footer names the tools that are
  switchable from the list, and the detect result — including `keyflip_surfaces` over MCP — carries
  `switchHint` instead of leaving the information inside `note`.

- **`conv search --limit` is honored when the semantic side is missing.** Hybrid runs the lexical
  retriever wide (50 candidates) so rank fusion has room to work; with no vectors to fuse, that
  wide list was handed back as the page, so `--limit 3` printed 50 results. The fallback now cuts
  back to the page that was asked for (live: 3 results for `--limit 3`), and its `collapsed` count
  only names duplicates that were folded into the hits actually shown.

- **The conversation index can no longer claim chunks or vectors that are not on disk.**
  An index row copied from a colliding id, or whose chunk file was deleted, is now re-chunked
  instead of reused; a source with zero chunks on disk is never recorded as embedded (that used to
  leave a 0-byte vector file and a healthy-looking count); a torn chunk file is reconciled to what
  the disk actually holds before embedding, and `status` counts a vector only when its file is
  exactly `dim × count × 4` bytes. The build report gained a `rechunk` count, and `stats.chunks`
  now always equals the chunk lines on disk.

- **Codex Desktop rollouts no longer collapse into one index entry.** A continued rollout logs
  the parent thread as `session_id`, and Codex Desktop writes a _second_ `session_meta` line that
  repeats the parent — the parser kept the last one, so a fork was filed under its parent's id.
  Two transcripts then shared one id: the second overwrote the first's chunk file while the
  manifest kept a single row, so the counts described a conversation that was not on disk. A
  rollout now keeps its own id (from its own `session_meta`, or from the file name for a fork
  whose name is `parent_own`); titles still resolve through the parent thread. Live: 4 colliding
  pairs became 4 extra conversations, and every index row now matches its own chunk file.

- **One id can no longer hold two conversations, and a row is only reused when its file is
  really there.** If two transcripts still resolve to the same id, the newcomer gets a stable,
  path-derived id and the build reports it (`duplicates` in the CLI and the MCP tool) instead of
  overwriting the first one. Every index row also stores the byte size of its chunk file, so a
  file that was replaced by a colliding source is re-chunked from its transcript rather than
  reused with a count that the disk does not back.

- **Hybrid search no longer ranks worse than plain BM25.** The rank fusion used RRF's classic
  k=60 — a constant meant for an ensemble of _many_ result lists. With only two, it flattened the
  rank so hard that a document found deep in both lists outranked the top hit of either: a
  document at rank 20 in both beat a document at rank 1 in one. Measured over 1856 live
  conversations, hybrid search scored a hit@1 of 0.330 against BM25's 0.596, so the default mode
  of `conv search` was destroying the stronger retriever. The fusion now uses a small constant and
  weights the lexical list above the vector one, so a vector-only hit can never push a BM25 hit
  off the page. Hybrid now ties BM25 on hit@1/hit@5 (0.596/0.798 verbatim, 0.447/0.763
  paraphrased) instead of trailing it (0.330/0.587 and 0.395/0.684).

- **A deleted conversation now actually leaves the index.** The build treated an empty app list
  as a filter, so `keyflip conv index` (which passes `apps: []` when no `--app` is given) never
  took the "full discovery" path and kept the row, the chunk file and the vector of a
  transcript that was gone from disk. An empty app list is now no filter, so an unfiltered
  build drops what is no longer there; a filtered build (`--app`, `--limit-sources`) still
  leaves the rest alone.

- **Consolidation no longer drops a session when two accounts use the same `local_*.json` filename.**
  The app names index files by its own local id, and two account folders can legitimately use the same
  name for different transcripts; the old `existsSync` check skipped one of them. keyflip now falls
  back to `local_<cliSessionId>.json` (with a numeric suffix on a true collision) and still respects a
  `deleted_<id>` tombstone.

- **The stale “repair with `codesign --force --deep --sign -`” troubleshooting line is gone.** Current
  keyflip re-signs the outer bundle ad-hoc after patching `Info.plist` and restores the original plist
  if signing fails; the README (EN/TR) now says to re-run `keyflip instance harden` or recreate the
  clone, and warns that `--deep` rewrites Apple's nested helpers.

- **The admin panel page was dead on arrival.** Its inline script referenced a `TIERS` list that only
  existed on the server, so the browser threw a `ReferenceError` on the first line of the panel and
  the page rendered but did nothing — no tier list, no Connect button, no issue button. The tier list
  is now injected from the server's own table, and a test **boots the panel script** in a `node:vm`
  sandbox with a small DOM stub, so an undefined global fails a test instead of shipping.

- **`jetbrains-keyflip` builds again, and its tests are green.** The Gradle wrapper binary was never
  committed, so `./gradlew` could not start; two real errors hid behind that. `gradle.properties`
  now pins an English JVM locale for the Gradle daemon — the plugin-structure parser uppercases
  `application` with the default locale, so a tr_TR host read the IDE's own descriptors as
  `APPLİCATİON` and silently skipped the bundled terminal plugin (its `builtinRegistry-1.xml` cache
  then kept that gap alive, and both READMEs say to delete the file). `KeyflipConfigurable` now
  overrides `disposeUIResources()`, the name build 232 gave `disposeUIComponent`. Evidence:
  `./gradlew test` = 16/16, `./gradlew buildPlugin` = `jetbrains-keyflip-0.3.0.zip` with the
  terminal `<depends>` intact.

### Security

- **Cursor's tool output entered the conversation index verbatim; it is now capped and labelled.**
  Cursor is the one adapter with nowhere else to keep a tool's payload — it lives in the message —
  so a `cat` of a large file was embedded as if the assistant had written it, and could fill several
  chunks. The message is now flagged `machine` and contributes at most 800 characters to the index,
  prefixed `Tool output:`; the full text is still exported and still searchable by its head, and a
  conversation that carries the flag re-chunks on its own (its hash changes), so no other source is
  re-parsed. Every other reader already dropped tool results: they index tool calls by name only,
  and a turn that held nothing but a tool result is skipped. Measured on this machine: 6 of 801
  sampled chunks (0.7%) carry any tool marker.

- **A skill could hide a credential in a dotfile and the install went ahead.** The pre-install scan
  walked the skill tree with a `name[0] === '.'` skip, so `.env`, `.env.local` and any other hidden
  file were never read — while `cpSync` copied them into the agent's directory, where the agent
  reads them. The scan now covers **every** file, binary ones skipped by content, and a hit names
  the file and the kind of secret (`refusing to install '<name>': it carries a credential
(.env: AWS_SECRET_ACCESS_KEY)`) without ever printing the value: both token shapes and
  `KEY=value` lines whose key looks credential-shaped and whose value has entropy are caught.
  Placeholder lines (`.env.example`, `${FOO}`, `<your-key>`) are still allowed through.

- **A skill could put a symlink in an agent's directory that pointed at `~/.ssh`.** Installing used
  `cpSync(..., {dereference:true})`, which — proved by probe — still copies a leaf symlink **as a
  link**, with an absolute target back into the source tree; deleting the temp source then left a
  dangling link, and an absolute link to `/etc` or `~/.ssh` survived verbatim. A skill is now
  required to be self-contained: any symlink refuses the install, whether it points outside the
  skill or back inside it. Copying also never carries `.git`, so the tree that lands in the agent's
  directory is exactly the tree that was scanned.

- **The manifest could redirect `sync` and `remove` anywhere on disk.** `installed-skills.json` is a
  file on disk — editable, restorable from a backup, copyable from another machine — and its `dir`
  was used verbatim, so a poisoned entry turned `keyflip skill sync` into "delete `~/.ssh` and put
  the skill there". A target is now resolved through keyflip's own table of agent directories, and
  the manifest's `dir` is only a _label_: an unknown one is reported as `skipped-unknown-target`
  and nothing is written or deleted. The skill name from the same file is validated too — `remove`
  accepts only a plain name (`^[A-Za-z0-9][A-Za-z0-9._-]*$`) and refuses the rest, `list` reports
  such an entry as `unsafe-name` instead of trusting it.

- **Editing a hidden file in an installed skill looked like an untouched copy.** The per-target
  SHA-256 covered visible regular files only, so a `.env` or a `.mcp.json` added, changed or
  removed under an installed skill kept the "ok" state — and `sync` overwrote it as if the user
  had never touched it. The fingerprint (v2) now covers every file, hidden ones included, and
  hashes a link by its target string. Manifest rows record `fp`; a row written by an older keyflip
  (no `fp`, or `fp: 1`) is still read with the old algorithm, so existing installs do not all turn
  into "edited" on upgrade.

- **Installing or removing a skill wrote into the user's agents without asking.** `keyflip skill
add` fetched a repo and copied it into every detected agent's directory, and `skill remove`
  deleted across all of them, from a script or an agent with no prompt at all. Both now confirm:
  on a terminal a `[y/N]` question (printed per target before anything is written), and in a
  non-interactive run they refuse with "re-run with --yes to confirm." An MCP caller that declines
  gets `skipped: [{reason: 'not approved'}]` and zero writes. `--dry-run` still needs no approval.

## [1.5.7] - 2026-10-23

### Added

- **Generic multi-instance management (`keyflip instance`).** Create isolated app clones for AI tools using APFS copy-on-write for near-zero disk overhead. Each instance runs independently with its own user data directory, solving the ~30-day cookie expiry problem. Commands: `list`, `create`, `launch`, `focus`, `kill`, `harden`, `enable-all`. Adapters ship for `claude`, `kiro`, `chatgpt` (verified against the real app bundles on macOS) and `cursor` (standard path; app not present on the verification machine). macOS-only due to APFS requirement. MCP endpoints: `keyflip_instances`, `keyflip_instance_create`, `keyflip_instance_launch`, `keyflip_instance_focus`, `keyflip_instance_kill`, `keyflip_instance_harden`. Backward compatible with old `keyflip claude-profiles` commands via compatibility wrapper.

- **Auto-update state is controllable, recorded and checked.** Claude ships Squirrel, so the old Info.plist hardening never affected it; `instance create` now writes Claude's own `"disableAutoUpdates": true` into the clone's `User Data/config.json` before first launch (mirroring the app's `autoUpdate.disabled ?? disableAutoUpdates` precedence) and records the live state read back after the write, not adapter intent. ChatGPT keeps its best-effort Sparkle hardening; Kiro/Cursor expose no switch. New `keyflip instance harden [tool] [account]` re-applies the switch to existing clones (MCP: `keyflip_instance_harden`, confirm-gated). `keyflip doctor` gained a `desktop auto-updates` row that reads the base app and every instance live: a controllable clone still ON is a warning with the harden fix, while a base app that updates itself or a tool with no switch is reported without nagging.

- **Background token refresh daemon (`keyflip refresh --daemon-start`).** Runs continuously as a
  launchd KeepAlive agent (macOS) or @reboot crontab entry (Linux), checking credential expiry every
  5 minutes. Proactively refreshes Antigravity (Google OAuth) and ChatGPT (session token → bearer
  conversion) before they expire. Kiro uses reactive-only hash comparison to detect IDE/CLI rotation
  — proactive refresh is forbidden due to single-use refresh_token race conditions. Claude Desktop
  session extraction from encrypted cookie database using AES-128-CBC decryption (Keychain "Claude
  Safe Storage" key, PBKDF2-HMAC-SHA1 derivation). Manage with `--daemon-start`, `--daemon-stop`,
  `--daemon-status`. Logs to `~/Library/Logs/refresh-keyflip.log` (macOS). Complements the existing
  nightly `--schedule` timer that runs `refresh --all` once per day.

- **Error handling with retry logic and metrics tracking.** Failed refreshes use exponential backoff
  (1min → 5min → 15min, max 3 retries). Persistent metrics file at
  `~/.config/keyflip/refresh-metrics.json` tracks checks, refreshes, failures per account. View with
  `keyflip refresh --metrics`. Daemon continues operating even when individual tool refreshes fail.

- **Kiro reactive hash change detection.** When Kiro CLI or IDE rotates the refresh token, daemon
  detects the SHA256 hash change and logs a warning with old/new hash prefixes. No action required —
  this is expected behavior during normal Kiro re-authentication. Hash history stored in
  `~/.config/keyflip/surfaces/kiro/<account>/refresh_token_hash.json`.

- **Claude Desktop session extraction.** Extracts `sessionKey` cookie from Claude's encrypted SQLite
  database (`~/Library/Application Support/Claude/Cookies`) using Keychain-stored AES key. Decryption
  uses PBKDF2-HMAC-SHA1 (saltysalt, 1003 iterations) + AES-128-CBC (IV: 16 spaces). Session has ~30
  day lifetime; daemon monitors for changes but cannot proactively refresh (requires human
  re-login). Extracted sessions tracked via hash comparison similar to Kiro.

- **`keyflip antigravity` — save, switch and inspect Antigravity (formerly Gemini CLI) accounts.**
  Antigravity stores its OAuth token in the macOS Keychain under service "gemini", account
  "antigravity". The adapter captures the current login into a slug directory (`token.json` secret +
  `meta.json` public), switches by writing the stored token back to the keychain, and lists all saved
  accounts. Supports `status`, `list`, `capture`, `switch`, `remove` subcommands with `--dry-run`
  and `--force` flags. macOS-only for now.

- **`migrate push`/`pull` now stream large bundles over WebDAV, removing the 256 MB in-memory cap.**
  Small bundles (≤256 MB) still use the legacy in-memory path for cross-version compatibility with
  older clients. Large bundles build to a temp file, encrypt, and stream-upload via `davPutFile`,
  while `pullBundle` downloads to a temp file and decrypts in-place. The CLI cleans up temp files
  after apply, even on failure. This enables migrating multi-gigabyte transcript sets through cloud
  storage without hitting V8's string limit or OOM.

- **`migrate export`/`import` stream the transcript tier, ending the large-history OOM (issue #1).**
  The bundle used to embed every transcript in ONE JSON string: around 830 MB `JSON.stringify`
  exhausted the heap, and encrypting it then base64-encoded the whole ciphertext into a second giant
  string past V8's max-string limit. Bundles are now a record stream (`KEYFLIP-MIGRATE-STREAM/2`,
  one JSON line per record): the small metadata tier first, then each transcript copied in 128 KiB
  chunks, so memory stays flat — measured 308 MB export / 316 MB import peak RSS on an encrypted
  2 GB, 4-session set (the bundle itself was 3.6 GB). With `--passphrase-file` every record is
  sealed on its own with AES-256-GCM under one scrypt-derived key and bound to the previous tag +
  sequence in the AAD, so tampering, reordering, truncation and trailing data all fail; a missing
  `end` record is an error. Import stays a union (`--force` overwrites) and renames each session
  only after its declared byte count agrees. Small legacy bundles (plain or `keyflip-sync`) still
  import; a legacy file above 256 MB is refused with a pointer to re-export on the source machine.
  `migrate push`/`pull` still build one in-memory payload, so `push` refuses a transcript set above
  256 MB and points at the streaming file export, and `pull` refuses a remote bundle whose
  `content-length` exceeds the same cap.

- **`keyflip kiro` — save, switch and inspect Kiro accounts across its CLI and IDE (macOS).** Kiro
  keeps two independent login stores: the CLI's Keychain items (`kirocli:odic:token`,
  `kirocli:odic:device-registration`) and the IDE's `~/.aws/sso/cache/kiro-auth-token.json` plus its
  registration file. `capture` saves both (or `--cli-only` / `--ide-only`), `switch` writes both and
  reads every byte back, rolling the touched surfaces back if the identity check fails, `usage` reads
  the agent's own usage log (plan, limit, overage, reset date), `import` migrates the legacy
  `keyflip:surface:kiro:*` Keychain captures, and `status`/`list`/`remove` round it out. Saved bundles
  live under `~/.config/keyflip/surfaces/kiro/<account>/` at mode 0600 with a secret-free `meta.json`
  (expiries, sizes, registration state and the account label — never a token or credential
  fingerprint). A Kiro switch refuses
  while Kiro or the CLI is running unless `--force`; `--dry-run` performs no reads that could refresh
  a token. The Keychain is written through a small compiled helper that takes the secret on stdin
  (`SecItemUpdate`, so the item's ACL is preserved) — never in argv and never through a file; the
  helper retries with an older installed SDK when the default one cannot link. Note: the CLI and IDE
  share one refresh chain per account, so switching the CLI can rotate the IDE's token too; a
  post-switch capture records that.

- **Per-profile Chromium support — each account can keep its own browser profile.** One Chromium
  profile holds exactly one claude.ai account, so two live accounts needed two profiles, which
  keyflip could not see. `browser.catalog()` now expands each browser into one entry per profile
  from `Local State` (`Default` keeps the bare id `chrome`, so every existing capture still
  resolves; others become `chrome-Profile-2`), the switch leg restores each profile from its own
  snapshot, and several profiles of one browser quit and reopen that browser only once. Capture age
  and days-left per surface already came from `keyflip freshness`.

- **`keyflip_fleet_push` — an agent can check in with the fleet over MCP.** One confirm-gated tool
  publishes this machine's encrypted status and processes the inbox, with two independent consent
  flags: `with_secrets` decides whether credentials are published, and `apply` decides whether queued
  switch / save-account commands are honoured (`false` reports them as skipped, which stays the safe
  default). The inbox gate now lives in one shared `fleet.processInbox` used by both the CLI and MCP,
  so the two paths cannot drift; the MCP result carries counts and per-command outcomes, never
  credentials.

### Changed

- **Chat consolidation is explicitly Claude-Desktop-only.** Kiro stores chat state in one IDE
  profile keyed by workspace (`workspaceStorage/<hash>/state.vscdb` and
  `globalStorage/kiro.kiroagent/artifacts/sess_*`), not by account, so switching credentials leaves
  the local history in place. ChatGPT keeps conversations server-side per account (like claude.ai
  Chat) and shares one local data root, so there is no per-account index to merge. The README,
  Turkish README and agent skill now say this instead of leaving “Kiro/ChatGPT consolidation” as an
  open gap; only Claude Desktop writes the per-account Recents folders that `consolidate` joins.

### Fixed

- **`keyflip instance launch` now actually starts the app.** The launch passed `{ env }` in
  `exec.run`'s stdin slot instead of its options slot, so every tool failed with
  “options.stdio[0] must be a string or Buffer” before `open` was even called. Found by the first
  live GUI launch test.

- **Kiro clones launch: instance storage moved to a short path.** Kiro's main process creates a
  Unix-domain socket at `<user-data-dir>/1.3.-main.sock`, and macOS caps `sun_path` at 103
  characters. Under `~/Library/Application Support/keyflip-instances` every Kiro clone died with
  `listen EINVAL`, even with a short account slug. Instances now live in
  `~/.keyflip-instances/` (with an automatic same-volume move of the old tree on first use), which
  leaves room for normal account names. Verified by creating and launching real Kiro and ChatGPT
  clones, checking the `--user-data-dir` in `ps`, and killing them again.

- **ChatGPT clones stay launchable after Sparkle hardening.** The Sparkle keys live in
  `Info.plist`, which is sealed by the code signature; patching it produced a clone that
  LaunchServices refused to start (`launchd job spawn failed`). `create`/`harden` now re-sign the
  outer bundle ad-hoc with a minimal entitlement set (nested Apple-signed helpers untouched); if
  signing fails, the original plist is restored so the clone still starts, and the live update
  state is reported honestly.

- **`instance kill` no longer leaves helper processes behind.** Killing only the PID that `open`
  started left ChatGPT's crashpad handlers and its global `bare-modifier-monitor` running. The
  kill now terminates every process whose command line points into that instance directory, then
  SIGKILLs anything left after a two-second grace period.

- **The fleet no longer reports a machine as its own untrusted peer.** `fleet push` compared every
  published status against the pinned keys without skipping the local machine, so each push warned
  "new machine `<self>` is publishing but NOT trusted" and `keys` counted a phantom pending
  entry. `reconcileKeys` now skips the local `machineId`; a Docker simulation asserts a machine never
  flags itself.

- **Windows CI is green again.** The suite had been failing on `windows-latest` since before 1.5.4
  (19 tests, node 20 and 22 alike), so a red CI built nothing. The failures were two kinds: tests
  that assert real POSIX mode bits (`chmod 600`, world-readable detection) now skip on Windows —
  NTFS cannot express them — while genuine portability bugs were fixed in the code: the loose-mode
  risk scan keys on the real OS as well as `ctx.platform` (a 666-on-NTFS secret is not an exposure),
  `secrets tolerate` accepts a pasted `C:/…` path, agent-facing thread paths stay POSIX-separated,
  `llm` finds the `claude.cmd` shim, and the CLI-spawning tests pin `KEYFLIP_CONFIG_DIR` instead of
  assuming `~/.config/keyflip`.

### Tooling

- **Live fleet discovery tests (`test/fleet-discovery.test.js`).** Two real `keyflip --json fleet
discover` processes start at once with separate HOMEs and find each other over actual multicast
  (each excludes its own machine id), and `--no-announce` is proven silent while still hearing an
  announcer. The Tailscale fallback runs the production code path with a fake `tailscale`
  executable on PATH (including failure and malformed JSON), because Tailscale is not installed
  on the test host. The fallback mapping moved into pure `lanfleet.peersFromTailscale`, which now
  drops offline/addressless peers and deduplicates hostnames that sanitise to one machine id.

- **Docker fleet simulation (`test/fleet-docker/`).** Three keyflip machines in containers share one
  rendezvous volume and exercise the real CLI end to end: encrypted status at rest (no plaintext
  account data, mode 0600, wrong passphrase sees nothing), invite/join plus explicit trust pinning,
  the keys audit, consent-gated switch apply and replay protection, and rejection of both an unpinned
  sender and a peer whose key changed. `./run-simulation.sh` runs 10 checks and exits non-zero on
  failure; `--keep` preserves the containers for inspection. Scope limits are documented: LAN
  multicast discovery and token-bearing `send-account` are not simulated.

## [1.5.6] - 2026-10-19

### Added

- **`keyflip login <account> --long-lived` — a ONE-YEAR CLI token per account.** Mints it with the
  same official OAuth flow `claude setup-token` uses (one browser Authorize click), stores it in the
  credential store as `longlived__<account>` and NEVER prints it. A switch hands the CLI the normal
  login while it is alive or refreshable, and the one-year token when that login is dead for good —
  the failure mode where `keyflip verify` said "needs a real login" and nothing else could help.
  `verify`, `refresh --all` and `doctor` now report it; removing an account removes its token too.
  Trade-off, printed at mint time: the token is INFERENCE-ONLY — chat, code and tools work; Remote
  Control and Claude in Chrome still need a full `keyflip login`. Verified live: Claude Code accepts
  the inference-only credential from the Keychain item.
- **`keyflip mcp --register` — self-registration with absolute paths.** A bare `keyflip` command in
  an MCP server entry only works for launchers whose `$PATH` includes it; GUI apps (Claude
  Desktop/Code) inherit launchd's minimal PATH, and an fnm node switch silently drops global bins —
  both produced "Executable not found in $PATH". `--register` writes the running node binary +
  script paths into Claude Code and the desktop config; `--setup` now prints the same absolute
  entry.

### Changed

- **`keyflip <account>` now moves EVERY surface by default — CLI, desktop app AND the browser's
  claude.ai session** (and with it the Claude Chrome extension), from saved snapshots. Switching
  used to leave the browser on the old account unless you remembered `--browser`. A surface that
  cannot move is skipped and named (`⏭ browser Chrome NOT switched: …`) while the others still
  switch. An open browser that would not restore its tabs after a quit is left alone rather than
  closed behind your back; `--browser` (or `--only browser`) is the consent to close it. Before a
  browser is restored, the session it is LEAVING is re-snapshotted under its own account, so the
  outgoing account's capture stays fresh. `--dry-run` and the MCP `keyflip_switch_plan` show the
  per-browser decision.

### Added

- **`keyflip freshness` (alias `age`) — how old every saved login is, before it bites.** Each
  account gets three rows: the CLI token (renewable — `keyflip refresh` / `--schedule` already
  keep it alive), the desktop app's saved claude.ai sign-in, and each browser's saved sign-in.
  A claude.ai `sessionKey` lasts a fixed 28 days from the moment a human signed in and **cannot be
  renewed by any program**, so these rows report the sign-in age and days left (read from the
  cookie jar's creation/expiry timestamps — never a cookie value). The server can also refuse an
  older sign-in early with "Sign in again" (`session_stale_relogin` in Claude's `main.log`):
  keyflip now detects that refusal after a switch and during the nightly refresh, records the
  refused age under `freshness/` in the state dir, and from then on warns ahead of the youngest
  age that was ever refused — the threshold is learned, not guessed. The same age shows up as a
  `keyflip doctor` row ("claude.ai sign-in age") and as a switch-plan warning when the target's
  saved app sign-in is aging; a switch that lands on the refusal says so and names the fix
  (sign in once, then `keyflip add <account> --app`).
- **`keyflip <account> --only cli|app|browser`** (comma-separated) switches just those surfaces:
  `--only cli` swaps the credential in place without closing Claude, `--only app` moves only the
  desktop login, `--only browser` only the claude.ai session.
- **`keyflip fleet invite` / `fleet join <host-id> --code <code>` — pair a new machine with a
  one-time code, no silent trust.** Adding a machine is now a deliberate, two-sided act: `invite`
  mints a short one-time code (shown once, ~15 min) and drops an invite file encrypted **with that
  code** (never cleartext); `join --code` opens it, pins the inviter's real key, and writes a
  code-encrypted join back; the inviter's next `fleet push --accept-join <host-id> --code-file <f>`
  pins the joiner. Both ends only ever pin a key that was proven by the code — a leaked passphrase
  alone cannot add a machine.
- **`keyflip fleet discover` now announces this machine while it listens** (ON by default;
  `keyflip fleet announce on|off` to change, `--no-announce` for one run), so two machines
  discovering at the same time see each other.

### Security

- **Fleet no longer trusts a machine on first sight.** `reconcileKeys` used to pin any peer that
  published a status and had a valid key — classic TOFU — which meant anyone holding the passphrase
  and write access to the rendezvous folder could add a machine, have it auto-trusted, and have its
  commands accepted. Now a new peer is merely **reported** (`pending` on push, `unpinned` in
  `fleet keys`) and its commands are **rejected**: pinning happens only through the invite/join
  pairing above or an explicit `keyflip fleet trust` after an out-of-band fingerprint check. A pinned
  key that CHANGES is still a conflict (possible substitution), never silently overwritten.

- **`keyflip api` — the monthly Claude API credit a Max/Team plan grants its linked Console org.**
  Since 7 Oct 2026 Max 5x carries $100 and Max 20x $200 a month of Claude Platform credit
  (Team per seat, capped at $500), granted to the one Console organization the claude.ai
  account links in Settings → Billing → API credits. `api add <account>` saves the org's
  **Admin** API key (`sk-ant-admin01-…`) to the OS credential store (`keyflip:admin-key` /
  `api:<account>` — never the metadata file, never argv, and it goes to exactly one host,
  `api.anthropic.com`) with the plan, the cycle anchor day and an optional grant override in
  the commit-safe `api-accounts.json`. `api status` reads the Admin **cost report** over the
  current cycle and prints grant − spent per org, labelled as the estimate it is: the true
  balance lives in the Console and no API reads it (`/v1/organizations/balance` 404s), so an
  admin key reads what it can — the money spent — and the plan's grant fills the rest. `api
orgs` lists the orgs a key can see (the linked one is yours to pick), `api test` fires the
  read once, `api remove` drops key and metadata together. A Team org must be told its grant
  once (`--grant`, it is per seat); `--cycle-day` is the day the credit lands each month
  (default `1`). Individual Console orgs have no Admin API to talk to ("The Admin API is
  unavailable for individual accounts"), so `api add` also works **without a key**: such an
  account runs in manual mode and `api set <account> --balance <usd>` records the balance
  the Console Credits page shows — one capped entry per reading in `api-accounts.json`,
  never a secret — while `status` prints the last balance with its trend, no network needed,
  and re-adding the account keeps the readings. Like `provusage`, the reader is
  zero-dependency and fail-closed: no fetch is injected, no request leaves, and the key never
  appears in a result, an error, or a log.

## [1.5.5] - 2026-10-17

### Added

- **`keyflip fleet discover` — find your other keyflip machines on the LAN, no shared folder.**
  Fleet's transport is a synced rendezvous folder, which needs a path set up on every machine and a
  sync round-trip before peers appear; on one network that is friction for nothing. `discover` sends
  and listens for a zero-dependency UDP multicast beacon (the same group as `transfer`, its own tag
  so the two never confuse each other) and lists who answered. The beacon carries **public identity
  only** — machine id, display name, and the short SHA-256 fingerprint of the Ed25519 signing key —
  never the fleet passphrase, a private key, or a command, so the output is safe to print and gives
  nothing away. A discovered peer is only _reachable_: acting on one still needs the passphrase, and
  a key is still pinned by TOFU (`fleet keys` / `fleet trust`) after an out-of-band fingerprint
  comparison. A network that blocks multicast degrades to "found nobody" and the shared folder stays
  the fallback. Exposed to agents as `keyflip_fleet_discover`. A hostile datagram can never inject an
  id that reaches a bus filename (the id charset is the same one the filenames enforce), and nothing
  is written on a discovery.
- **`keyflip add --dry-run`** — `add` writes to the git-versioned state repo and to a credential
  store, so it now gets the same "plan first, then write" contract a switch already had: the dry run
  reports what it WOULD capture (which account, whether the profile is new or refreshed, and whether
  the app's cookie jar actually holds a usable session) and stops before the first write — including
  the audit-log line. A dry run whose app jar has no `sessionKey` yet says so, because that capture
  would be incomplete and a switch to it would land on the sign-in screen.

### Fixed

- **`doctor` now explains the post-update sign-out instead of implying a broken capture.** When the
  Claude desktop app updates itself (Squirrel/ShipIt swaps the bundle and relaunches it), Chromium may
  not have flushed the `claude.ai` session cookie back to disk on that relaunch, so the LIVE jar reads
  as signed-out while keyflip's saved capture is intact — exactly how a working setup starts "not
  letting me log in any more" with no code change on our side. The check dates the installed bundle
  and, when it was written in the last few days, reports "the app was UPDATED <date> (vX) and its jar
  holds no session cookie yet" with the fix "sign in once, then `keyflip add`". Provenance, not a
  guess: the version and mtime come from `Info.plist` and the app binary, and a stale bundle never
  claims a recent update.

## [1.5.4] - 2026-10-16

### Added

- **`keyflip sessions attribute [--apply] [--min-confidence high|medium]`** — threads only see work
  that is split across accounts once sessions are attributed to one, so an unassigned history makes
  `threads suggest` return nothing and the `[t]` menu screen look empty. Asking the user to run
  `sessions assign` for every session is the tedious half of the feature. This reconstructs keyflip's
  own switch timeline from its action log (secret-free: account names + timestamps, no transcript is
  read) and proposes the account each unassigned session was worked on, with the evidence: `high`
  when the session's whole logged span sits inside one account's window, `medium` when the span is
  thin (no start timestamp, or it opens before the logged history) but all visible time is one
  account, `low` — and flagged as _spanning_ — when it crosses a switch, in which case the account
  holding the most logged time is chosen and said so. Nothing is written without `--apply`; an
  account that is no longer a saved profile is reported, never proposed; sessions the user already
  assigned are counted, never proposed over.
  **Provenance is recorded, not assumed:** every applied inference goes to
  `<configDir>/session-accounts-source.json` (a reserved state file, 0600, names + timestamps only)
  so the threads screen prints `yahoo (inferred)` instead of presenting a guess as a fact, and
  `keyflip sessions assign` overwrites a guess with the user's word. A switch now also records one
  canonical `active -> <name>` line from `core.performSwitch`, so every path — CLI, menu, TUI, MCP,
  fleet, autoswitch — lands on the timeline that this reads. Exposed to agents as
  `keyflip_sessions_attribute`. To see which account a session is really tied to, run
  `keyflip doctor` or `keyflip list`: no credential value is ever echoed.

## [1.5.3] - 2026-10-16

### Added

- **`keyflip verify [account] [--usage] [--live]`** — answers "would switching there actually work",
  which no earlier command did. Every failure of a switch is a _silent_ one: a stored access token
  expired 115 days ago, a desktop-app cookie capture whose `sessionKey` expired last month, a
  capture written in a shape the tool refuses to parse. Those all follow successful writes, so exit
  codes cannot catch them — `src/verify.js` re-reads each surface the way its own application does
  (stored vs **live** credential, the app token cache, the cookie DB's session cookie _and its
  expiry_, browser capture age) and rolls the account up to ok / warn / fail / none. It reports
  presence, expiry and age only — never a token or cookie value, and a test asserts that.
- **`keyflip refresh [account|--all]`** — the same guarded OAuth refresh `switch` already performs,
  now runnable for every saved account at once, so an idle machine can keep all of them alive
  instead of discovering a dead capture mid-task. It refuses outright while Claude Code or the
  desktop app is running: Anthropic rotates the refresh token on each use, so rotating one under a
  live session logs a surface out. `persist-failed` (refreshed but not saved = the stored token is
  now stale) stays as loud as it was.
- **Switch preflight: `keyflip <account> --dry-run`, a read-back after every switch, and opt-in
  `--rollback-on-fail`.** `src/switchplan.js` turns the live facts (which surfaces are captured, is
  Claude running, can keyflip close it, does a policy allow this directory, and what `verify` says
  about the target) into a plan of writes / skips / warnings / blockers, rendered before anything
  happens — and it is pure by construction, so a dry run provably cannot write. A refusal empties the
  write list rather than leaving half a plan. Then `cmdSwitch` no longer trusts its own successful
  writes: it re-reads the account it moved to and prints `verified: usable now` or the failing
  checks, and `--rollback-on-fail` re-applies the previous profile when the read-back shows the
  machine did not land (app on its sign-in screen, dead capture, or the CLI credential still the old
  account). Rollback is deliberately opt-in and scope-limited: `keyflip undo` reverts only the
  metadata git repo and never a credential store, so only accounts that were themselves saved
  profiles can be restored — and `rollbackScope()` says so instead of half-restoring.
- **The same preflight for agents: `keyflip_switch_plan`, `keyflip_verify`, `keyflip_refresh` over
  MCP.** `src/switchfacts.js` is the single read-only fact collector both surfaces use, so an agent
  and a terminal cannot get different stories about the same machine. Planning is its own
  `readOnlyHint: true` tool rather than a `dry_run` flag on `keyflip_switch`, because every mutating
  MCP tool must require `confirm` (enforced by `test/mcp.test.js`) — an agent can now ask "would this
  switch land, and is that account still usable?" without asking permission to read. `keyflip_switch`
  itself returns the read-back (`verified`, `cliEmailAfterSwitch`), and `keyflip_refresh` performs the
  guarded token refresh with the same refuse-while-running rule.
- **`keyflip llm` — the chores' cost is now a choice, stated before it is spent.** `dream`,
  `sessions distill` and `recall --answer` all shelled `claude -p`, so housekeeping burned the **active
  subscription account's** quota — and `dream schedule` repeated that nightly, unattended. `src/llm.js`
  resolves a provider (`claude` / `ollama` / any OpenAI-compatible `openai` endpoint) from
  `opts > KEYFLIP_LLM_* env > config.json`, and every chore prints
  `distills via <provider> <model> — <cost>` before its first call. An endpoint key is never stored:
  `llm.key_env` holds the _name_ of an environment variable, read from the process environment at call
  time only, so nothing key-shaped can land in the git-versioned state dir, a log line or an error —
  and a value that looks like a key rather than a name is refused by `llm set --key-env`. Provenance
  follows the work: keepsakes record `distillProvider`/`distillModel`, the `dream schedule` receipt
  records the provider it was installed with, and a new `keyflip doctor` check ("chore provider")
  warns when a nightly job sits on the subscription, or when the live config diverged from that receipt.
  Over MCP: read-only `keyflip_llm` (with an optional `probe`) and `keyflip_recall {answer:true}`.
- **`keyflip doctor --history` + `keyflip scrub-history` — a secret you untracked is not a secret you
  removed.** The old "secrets in git" check only looked at what is tracked _now_, so an account capture
  that predated a `.gitignore` rule stayed fully readable from the commit that recorded it, and the
  repair (`git rm --cached`) looked like it had worked. `src/leakscan.js` walks **every blob keyflip
  ever committed** and reports file + secret KIND + blob id + how many commits still hold it — never the
  content, so the report cannot become another copy of the leak. A capture under a secret path counts
  even when its bytes match no known shape. `scrub-history` is a dry run by default; `--apply` refuses
  unless `git-filter-repo` is installed (no hand-rolled rewrites), writes a `git bundle` backup first
  and refuses to continue if that bundle does not verify, then re-scans and reports whether the history
  is provably clean. Paths **still tracked today are left alone** unless `--include-tracked`, because
  dropping a live file from history also drops it from the working tree — and a match resting only on
  the generic long-hex shape is labelled `[weak match]`, so an identifier such as a 64-hex `userID` can
  never masquerade as a credential worth destroying a file for. `keyflip memory audit [--apply]` runs
  the same scanner over keyflip's own keepsakes (a summarized chat can innocently preserve "my key is
  sk-ant-…") and redacts in place, keeping each original as `<key>.md.pre-scrub` — which is why
  `pre-scrub` joined the secret-extension set: a reversible copy of a secret is exactly as secret as
  the file it came from, and must never be versioned or backed up. Over MCP: read-only
  `keyflip_history_audit` and `keyflip_memory_audit`, confirm-gated `keyflip_history_scrub` and
  `keyflip_memory_redact`.
- **`keyflip secrets list|tolerate|untolerate` — a finding the user already decided about stops being an
  alarm, and keeps being cleaned up.** The scan is honest, which means it is sometimes repetitive: a free
  Google AI key, a JWT whose session expired weeks ago, a throwaway account's capture are all genuinely
  secrets and none of them want rotation advice. Reprinting ✗ over a settled decision is not safety, it is
  the noise that gets the one real leak skimmed past. `src/secretpolicy.js` stores that decision once — a
  rule is a **path + secret KIND**, never a value, because a value in the policy would put a fingerprint of
  the secret into the git-versioned state repo (the same rule `chains` already holds), and `--note` text is
  redacted through the secret scanner before it is written. Crucially the policy is an **ALARM control, not
  a cleanliness control**: a tolerated path stays in `planScrub`'s `paths` and is still removed by
  `scrub-history --apply`; what ends is the rotation warning and the ✗ in `doctor --history`, whose headline
  now counts alarms and adds a dim line naming what the policy silenced. There is no "keep this secret in
  history" option — that is a leak with a config file. Refused by construction: an unknown `--kind` (it
  would silence nothing and the surviving alarm would read like a bug), a bare `*` with no kinds (that is the
  scanner switched off), and any value-shaped note. `*` cannot cross a directory, broad rules are printed
  with their **reach** because they also cover anything new at that path, a corrupt policy **fails closed**
  (no rules applied, `policy_error`, every finding still alarming, dropped rules counted), and keepsakes are
  never silenced — a distilled "my key is sk-ant-…" is text keyflip wrote _about_ the user, not config they
  chose to keep. `secrets-policy.json` is deliberately not a secret path, so it rides along with `keyflip
backup` and is reversible with `keyflip undo`. Over MCP: read-only `keyflip_secrets_policy` +
  confirm-gated `keyflip_secrets_tolerate`, and `keyflip_history_audit` now separates `alarm_count` from
  `tolerated_count` so an agent cannot report a clean repo it merely silenced. Tests assert the scrub still
  contains the tolerated path, that no secret value or absolute keepsake path appears in any payload, and
  that `untolerate` brings the alarm back.
- **`keyflip threads` — one name for the same task when it is spread over two accounts.** A quota runs
  out mid-task, the switch happens, and the work is suddenly two Claude Code sessions with unrelated
  ids plus a cloud chat nobody can point at — `keyflip chat` can reach the other account, but only
  piece by piece, and nothing says "these three are one job". `src/threads.js` is keyflip's own store
  for that: `~/.config/keyflip/threads/<slug>.json` holds **POINTERS** (session ids, claude.ai chat
  uuids, the account each belongs to), never a copy of the conversation. The transcripts stay exactly
  where Claude put them, so nothing duplicates, and a thread that is deleted, corrupted or carried to
  another machine cannot lose a single message — only a name. `create / add / remove / drop / list /
show / open / where / suggest / mirror / unmirror`, and:
  - **`threads suggest` finds the fragmentation instead of asking for it.** It groups recent sessions by
    project folder and keeps the folders where **two or more NAMED accounts** worked, minus sessions a
    thread already covers, so the list shrinks as work gets named — and one account plus unassigned
    sessions is deliberately _not_ reported (that is an account nobody assigned, not a split). An
    unassigned session is never treated as a switch.
  - **Ids you can actually paste.** `suggest` and `list` print 8-char ids; `resolveSessionId()` expands
    a unique prefix to the full id at write time and refuses an ambiguous one, so a thread never stores
    a dead pointer. (This was found by a test, not by review: the CLI used to write the short id
    straight into the pointer file, where it resolved to nothing.)
  - **One merged timeline, honestly labelled.** Turns sort chronologically across members; a member with
    no timestamps becomes a front _group_ rather than being smuggled between decisions; provenance
    dividers show `↪ from gmail · session aaaaaaaa`, so the account switch is visible _inside_ the
    conversation; a cloud chat contributes no turns offline and lands in `unavailable` with the
    `keyflip chat get …` command that would. Caps announce themselves (`cappedMembers`,
    `droppedFromStart` — going over `maxTotal` drops the OLDEST end, because the recent tail is what
    continuing the work needs) and reads stream under `threads.mergeMaxMiB` (default 8), since real
    transcripts here run to 24 MB and a thread merges several.
  - **`threads open` resumes where the work stopped, as the account that owns it** — `newest()` only
    considers transcripts, and a member whose account cannot be resolved is warned about rather than
    resumed under whatever happens to be active.
  - **The prose stays opt-in, and provable.** `threads mirror` writes the merged conversation to
    `~/.config/keyflip/thread-mirror/<slug>.md` only when BOTH the `threads.mirror` config flag (default
    **off**) and the call say yes; the directory is registered in `secretpaths.SECRET_DIRS`, so it is
    0600 and git-ignored, and `privacyCheck` still refuses when the state repo has a git remote
    (`--force` overrides). Three carriers were then read back rather than assumed, because each is a
    different code path: `keyflip backup` **does** walk `configDir` and skips it only via `SECRET_DIRS`,
    while `migrate` and `sync` send a curated payload that has no thread keys at all — so the pointers
    stay on the machine that named them and their prose cannot leave. A test asserts the mirror dir is a
    secret dir and the pointer dir is NOT (the mirror is the only thing between a merged transcript and a
    versioned file), and the same test walks a real backup for the mirror-only strings. Nothing
    auto-copies transcript text into a pointer either: `threads add` stores the project key only, and the
    preview is read live — a thread whose first prompt was a pasted API key must not put that key into a
    versioned file.
  - Names are filenames, so they are normalized, not trusted: `../secrets/x` cannot escape `threads/`,
    and a slug keeps its word — NFD + diacritic folding plus `ı→i`, because these threads are titled in
    Turkish and a naive `[^a-z0-9]` fold renders "düğüm" as "d-g-m".
  - A corrupt or hand-edited file is **reported**, never treated as empty (`list` shows it, `read`
    refuses to write over it, dropped members are counted and never persisted). `keyflip doctor` gained a
    `threads` row for the three silent failures: unreadable files, members with no resolvable account,
    and the mirror being on. Over MCP: read-only `keyflip_threads` (show / `timeline` / `suggest` /
    reverse `id` lookup) plus confirm-gated `keyflip_thread_create|add|remove|drop|mirror`; their
    payloads report the pointer file relative to the state dir and the transcript relative to
    `~/.claude/projects`, the way `keyflip_chains` does, because the result is copied into an agent
    transcript — and the CLI's `--json` now follows the same rule (it used to print `/Users/<name>/…`),
    while the human output keeps real paths so they can be opened, and a resume command's `cwd` stays
    absolute because running it needs it. `threads show --md` prints ONLY the markdown document, so it
    pipes into a file or an agent context without a human header glued to the front.
- **The account switcher can now show a thread: `keyflip menu` → `[t]`.** A thread only earns its keep at
  the moment an account is about to change, and that moment is the menu, not a terminal running
  `keyflip threads list`. The screen is deliberately **read-only**: every thread with its members — which
  named account each belongs to, where its transcript is, how fresh it is, and the exact
  `cd … && claude --resume …` line that continues it — plus `[s]`, which _looks for_ split work instead of
  making the user enumerate it, and a header that counts the members which would silently resume as the
  **current** account. It never reads a transcript body, never writes, never spends quota; creating,
  adding and dropping stay CLI/MCP, because naming a task is the user's call. Building it surfaced a real
  input bug: piping answers to the menu lost every line after the first, because `rl.question` drops a
  `line` event that arrives while no question is pending and a piped chunk delivers them all at once.
  `src/menu.js` now shares one queued reader between the account list and its sub-screens, so
  `printf 't\ns\n\nq\n' | keyflip menu` walks the whole screen. Tests drive both input modes (queued lines
  and keypresses) and byte-compare the `threads/` directory before and after, so "read-only" is an
  assertion rather than a comment.
- **`keyflip chains [account] [--tighten [--apply]]` — what one "login" is actually made of, and who
  can keep it alive.** An account is never one file: it is a live credential plus every copy keyflip
  has taken from it (an OAuth profile, the desktop app's token cache _and_ its session cookie, a
  browser cookie snapshot, a provider key, a third-party `surfaces/` capture). `src/chains.js` maps
  that graph from **paths and file stats only** — it never reads a secret's content, never spawns
  `security … -w` (a Keychain item is therefore reported `exists: null`, unprobed, rather than
  fetched), and writes nothing into the state repo, so it cannot leave a fingerprint of a value in
  git. Three failures that were otherwise only visible _after_ a switch misbehaved become plain:
  **renewal** (the app's `oauth:tokenCache` is derived from its `sessionKey` cookie, so the cookie is
  the chain's root and nothing renews it but a human — "switched account opens the onboarding screen"
  while every token blob looks healthy); **staleness** (a capture whose source store has a newer
  mtime is a copy of the past — on a real machine, eight captures were 48–198 h behind their
  sources); and **sharing** (one browser profile or one app cookie jar holds exactly one account, so
  four captures taken from `Chrome/Default/Cookies` contend by construction). It also reports
  captures filed under an account with no profile (`keyflip list` can never show them), profiles with
  nothing to restore, and secret files inside the state repo whose mode grants access beyond the
  owner — the one finding class `--tighten --apply` fixes with a re-scan that proves the chmod
  landed. Modes of stores keyflip does _not_ own are deliberately not flagged: Chrome's own cookie DB
  being 644 is normal, and a permanent warning over it would train everyone to ignore warnings.
  `keyflip doctor` gained a "credential chains" row that only goes red for the fixable exposure.
  Over MCP: read-only `keyflip_chains` and confirm-gated `keyflip_chains_tighten`; both the CLI
  `--json` and the MCP payload strip absolute paths (`publicNode`/`publicRisk`) so a transcript of
  the map stays safe to paste into a chat.
- **`keyflip refresh --schedule [--at 04:30] | --unschedule | --schedule-status` — the tokens renew
  themselves, on the machine's own clock.** `refresh --all` already existed, but "run it when the CLI
  is idle" is advice nobody follows at 04:30, and an Anthropic token expires on the calendar rather
  than on the day you happen to switch. `src/schedule.js` became a two-JOB scheduler (`JOBS.dream` /
  `JOBS.refresh`) instead of a dream-only module: each job carries its own launchd label, its own
  managed crontab marker, its own receipt file, its own plist and log path, so installing or removing
  one can never clobber the other — while `jobOf()` defaults to `dream`, leaving every call site and
  test written before this unchanged. The refresh argv is FIXED (`refresh --all`): nothing from `opts`
  reaches the Linux `/bin/sh -c` cron line, so this job cannot be steered the way `older_than_days`
  once could, and its default hour is deliberately 04:30 rather than the dream's 03:00. The plist now
  declares two things learned the hard way: `AbandonProcessGroup` (launchd otherwise kills the job's
  whole process group when the job exits — that is what murdered the detached workers a scheduled
  dream used to start) and `StandardOutPath`/`StandardErrorPath` into `~/Library/Logs/<job>-keyflip.log`,
  because an unattended job nobody can read after it ran is a job nobody can debug. launchd's PATH is
  `/usr/bin:/bin:/usr/sbin:/sbin`, which is not where an fnm-installed `keyflip` lives, so the argv is
  asserted as a whole now: `test/schedule.test.js` parses `ProgramArguments` and requires
  `[node, <keyflip.js>, refresh, --all]` — a grep for the string "refresh --all" passed on a plist that
  could not run. `--json` is read from `JSON_MODE` (a command-local `rest.indexOf('--json')` can never
  see it: `main()` consumes the global flag first), and the refuse-while-running path emits
  `{refused, instances, changed:false}` instead of prose, since exit 0 plus a paragraph is how a no-op
  gets mistaken for a renewal. Receipts are metadata-only and now git-ignored: a receipt that travelled
  with the state repo to a second machine would make `doctor` report a nightly job that is not scheduled
  there. The new `token renewal` doctor row (warn: N accounts and nothing renews their tokens; green:
  renewed nightly at 04:30) reads the receipt, so `doctor` stays offline and hermetic. Over MCP:
  `keyflip_refresh_schedule` — its own tool rather than a `job` flag on `keyflip_dream_schedule`,
  because that tool's "spends your quota" wording would be a lie about a job that calls no model — and
  confirm-gated like every mutating tool. Verified on the machine it was built on, not by exit code:
  `launchctl print gui/501/com.keyflip.refresh` reports `runs = 1`, `last exit code = 0`,
  `properties = abandon process group | inferred program`, and the log holds the guard's own refusal —
  "Claude Code is running on this machine … nothing was changed" — which is the designed outcome for a
  night the user was still working.

### Fixed

- **A keyflip state file was listed as a saved account.** `profiles.list()` decides "is this an account?"
  by taking every top-level `<configDir>/*.json` and subtracting `RESERVED_FILES`, and
  `refresh-schedule.json` — written by the new `refresh --schedule` — had been added to the git-ignore
  list and never to that one. So the machine running the feature listed `refresh-schedule` as an account
  in `keyflip list`, in the interactive menu, and in every count; worse, `isValidName()` did not reject
  the name, so an account called that could overwrite the receipt. `dream-schedule`, `refresh-schedule`
  and `secrets-policy` are reserved now, with the invariant written above the list, and the new test
  imports the filenames **from the modules that write them** (`schedule.RECORD_NAME`,
  `secretpolicy.FILE_NAME`) and iterates the whole reserved list — the drift fails in the commit that
  would cause it instead of on the user's machine.
- **`surfaces/` captures were versioned and backed up.** The secret set in
  `src/secretpaths.js` listed `creds/`, `app/`, `browser-sessions/` and
  `pre-sync-backups/`, but not the directory third-party tool captures live in.
  Because those files have innocent basenames (`auth.json`, `CURRENT`, `000003.log`),
  neither the managed `.gitignore`, nor `keyflip backup`, nor `keyflip doctor`'s
  "secrets in git" check caught a Codex/ChatGPT capture: its OAuth tokens and API key
  were committed to the state repo and reported as clean. `surfaces/` is now a secret
  directory, `auth.json` is a secret basename, and `ensureRepo`'s existing stale-ignore
  purge removes any already-tracked copy on the next command.

  Correction to the first version of this entry (and to commit `0b1cbba`): it also
  claimed the tokens had been copied into metadata backups. `backup.js` really does
  walk any directory missing from `SECRET_DIRS`, so the exposure was latent — but on
  the machine where this was found, both backups predate the capture and contain zero
  `surfaces/` files. The backup risk is a code property, not an observed leak.

- Three defects in the new `threads` layer, all found by **running** it rather than reading it:
  - `keyflip threads add <id>` died with `Assignment to constant variable.` on **every id that resolved**
    (`src/cli.js` declared `const member` and then reassigned it to the expanded member). The unit and
    MCP layers both call the module, so only the CLI path hit it; `test/cli.test.js` now drives the real
    binary over a throwaway `HOME`, including that "expands to the full id" line, so the regression is
    covered at the layer that missed it.
  - `threads.read()` returned two different shapes depending on **how the name matched** — the exact-slug
    path gave the bare record, the prefix path gave a `list()` row — so `keyflip threads show <exact-slug>`
    printed `undefined` for `thread.file`. Both now return the same row.
  - The doctor `threads` row spelled the mirror directory as an absolute path, and `doctor --json` /
    `keyflip_doctor` are built to be pasted into an agent transcript. It now names the directory
    (`thread-mirror/`), and the mirror status clause rides on the **warning** row too — a warning that
    hides "you have conversation text on disk" is a leak the user stops seeing.

### Added

- `test/backup.test.js`: a metadata backup must carry `accounts.json` and never a
  surface capture, an app cookie file or an `auth.json`.

## [1.5.2] - 2026-10-13

Everything that has shipped since 1.5.0, which was the last published release
(1.5.1 was never tagged). The entries before this release were not tracked here,
and the 1.5.2 entry that used to sit in this file described the tooling work that
is now folded into the Tooling section below, under a wrong date.

### Added — accounts and surfaces

- `keyflip onboard`: guided multi-surface first run — sign in, capture the CLI and
  browser, point the live CLI at that account, capture the desktop app, sync chats.
  It signs the browser out of the previous account between captures, so account #2
  is a clean login. `keyflip setup` is the lighter wizard; `login --manual` takes a
  pasted code or redirect URL for email-code and magic-link sign-ins; `login --fresh`
  and cross-surface logout came with it.
- The **browser** (and with it the Claude Chrome extension, which has no login of its
  own) is a first-class surface: `keyflip list` shows it per account, `--browser`
  aligns it on a switch, and `browser capture|status|logout|sync` manage it.
- The **Claude desktop app** login can be captured and switched: on macOS (token cache
  plus the session cookie in the app's own jar), on Linux, and the Windows app-auth
  crypto foundation (DPAPI + AES-256-GCM) with the non-crypto parts.
- `keyflip reset` and `keyflip uninstall`; `reset --logout` closes every surface for a
  total zero. `keyflip consolidate` syncs chats across accounts (also `keyflip_consolidate`).

### Added — reading conversations

- `keyflip chat` reads claude.ai cloud Chat history, resolves the 8-char id a listing
  prints (or a unique title) to a conversation, and `--as <account>` reads another
  account from its saved session — no switching required.
- `keyflip foreign --list` discovers other agents' session logs (Cursor, opencode,
  Gemini, Qoder, Copilot, Aider) and normalizes one into the same view, through
  from-scratch zero-dependency SQLite and YAML readers.
- `keyflip sessions export <id>` writes a chat as clean markdown / HTML / JSON; session
  lifecycle commands delete, PII-scrub and surgically edit; `sessions rebind` follows a
  moved project folder, including the Claude config surfaces that name it.
- `keyflip doctor` state-hygiene checks: secrets tracked in git, orphaned sessions,
  rebind backups, empty project folders, versioning, quota headroom, settings.json.

### Added — automation, control plane, companions

- `keyflip autoswitch` — an unattended background service that rotates the CLI account at
  a usage threshold, honouring `autoswitch.strategy` / `autoswitch.group`.
- `keyflip usage --providers`: usage and limits across the other AI tools on the machine.
  Also cost intelligence, groups, budgets, notifications, `shell-init` so `cd` activates
  the pinned account, `.env` import, WAL-merge reading, and an audit log.
- Fleet: a multi-machine control plane with per-machine Ed25519 origin authentication
  (TOFU-pinned), cross-machine migration, QR pairing, dashboards, and the zero-knowledge
  self-hostable internet relay (`keyflip transfer relay`, `keyflip_transfer_relay_pull`).
  `--agent-config-secrets` opts in to carrying real keys between your own machines.
- MCP parity with the CLI — 50+ tools covering gateway, mcpreg, speedtest, share, sync,
  link and transfer.
- Companions: a VS Code view (accounts tree, mismatch status bar, re-link), an IntelliJ
  Platform plugin, a menu-bar plugin (xbar/SwiftBar) with Linux tray via Argos/kargos, a
  TUI, and a command palette.
- Context Layer: portable project memory in `.keyflip/`. Opt-in Gemini "brain"
  (suggest-and-approve). `install --link` developer mode for a checkout install.
- Productization groundwork, off by default: a multi-provider license issuer skeleton
  (Ed25519 + payment-provider webhooks) and env-gated paywall enforcement behind
  `KEYFLIP_LICENSING`.

### Changed

- **Breaking:** `keyflip reset` is now a FACTORY reset (it deletes all data), and the
  `clean` command is dropped — `reset` is the one wipe and also sweeps stray backups.

### Fixed

- A saved desktop-app _capture_ is now told apart from a _live login_: `list` marks an app
  that will open on its sign-in screen, `doctor` gained a desktop-app-session check, and a
  switch that reopens Claude verifies the app came back signed in instead of claiming a
  clean switch.
- Project keys are encoded the way Claude actually encodes them, orphan and deletion claims
  are provable rather than asserted, and `rebind` no longer drops the `cliSessionId` that a
  desktop-app Code session needs to reopen after a folder move.
- Store folders that are not accounts (`skills-plugin/…`, anything not UUID-named) are no
  longer read or written by consolidate, and a `deleted_<id>` tombstone keeps a deleted
  session deleted. Foreign-session discovery no longer lists `auth.json`-style credential
  files as chats.
- Never force-clear a running browser's Cookies DB during a logout; warn on an unflushed
  Cursor `-wal` instead of silently dropping the recent chats; proxy accepts port 0 and
  rejects on listen errors; auto-named profiles disambiguate by domain instead of colliding
  on the local part.
- The redaction module that a `secrets*` gitignore rule had silently excluded from the
  package is restored; the half-connected config and notify plumbing is wired; three
  advertised-but-inert settings were removed and the last two wired.
- Multiple adversarial-review fixes across the fleet, vault, policy, swarm and parser work
  (cross-inbox signature replay, policy bypass, WAL-merge DoS cap, MCP lock races, among
  others).

### Tooling

- The whole codebase moved from CommonJS to ES Modules; ESLint, Prettier, Husky and
  lint-staged; TypeScript type-checking through JSDoc annotations (`tsc --noEmit`);
  `.nvmrc`; a coverage script; CI matrix (macOS/Linux/Windows × Node 20/22) with lint,
  format, type-check, test and security-audit gates.
- Architecture and labels documentation; the EN and TR READMEs aligned section for section.
- For this release: every test process now runs inside a private temp root it removes on
  exit (the suite was leaving ~14k directories per run), the suites that build real SQLite
  cookie jars skip instead of failing where the `sqlite3` CLI is absent, and the GitHub
  Actions and dev dependencies Dependabot had been asking for are applied, including the
  patched `brace-expansion` that clears the high-severity audit gate.

## [1.5.0] - 2026-07-02

Earlier history is not recorded in this file.

[Unreleased]: https://github.com/hakkisagdic/keyflip/compare/v1.6.1...HEAD
[1.6.1]: https://github.com/hakkisagdic/keyflip/compare/v1.6.0...v1.6.1
[1.6.0]: https://github.com/hakkisagdic/keyflip/compare/v1.5.7...v1.6.0
[1.5.7]: https://github.com/hakkisagdic/keyflip/compare/v1.5.6...v1.5.7
[1.5.2]: https://github.com/hakkisagdic/keyflip/compare/v1.5.0...v1.5.2
[1.5.0]: https://github.com/hakkisagdic/keyflip/releases/tag/v1.5.0
