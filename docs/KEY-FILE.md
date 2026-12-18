# Endpoint keys read from a file (`llm.key_file`, `provider --key-file-ref`)

Some endpoint keys already live in a file you keep yourself, for example the key a local gateway gave
you. keyflip can use such a key **without copying it**: it stores only the PATH of the file and reads
the key from it at every request. The key never goes into keyflip's config, its credential store, a
cache, a log, the ledger or any command output.

Two settings use it:

| Setting | Used by | Set it with |
| --- | --- | --- |
| `llm.key_file` | the background chores (`dream`, `sessions distill`, `recall --answer`) when `llm.provider` is `openai` | `keyflip llm set --key-file ~/.config/mygateway/endpoint.key` (or `keyflip config set llm.key_file …`) |
| `keyFileRef` of a provider profile | the keyflip agent's model chain (`agent.provider`, `agent.apiProvider`) and fallback jobs (`keyflip run --fallback`) | `keyflip provider add <name> --base-url <url> --key-file-ref ~/.config/mygateway/endpoint.key` |

`llm.key_file` wins over `llm.key_env` when both are set. A profile with both a stored key and a
`keyFileRef` uses the file. A file that fails its checks refuses the request; keyflip never falls back
to another key.

## What the file must be

keyflip checks the **opened** file before every read, so the file cannot be swapped between the check
and the read:

- an absolute path or one starting with `~/` (a relative path is refused);
- a regular file, not a symlink, not a directory, not a FIFO;
- owned by the user running keyflip;
- mode exactly `0600` (`chmod 600 <file>`): no group or other bits;
- 1 to 4096 bytes, holding one key on one line (printable ASCII, no spaces). A trailing newline is fine.

Anything else is refused with a message that names the path and the reason, never the content:

```text
key file /home/you/.config/mygateway/endpoint.key: mode is 0644, must be 0600 (chmod 600)
```

Windows cannot show the owner and mode bits keyflip checks, so there every key file is refused; use
`llm.key_env` or `provider add --key-file` there.

## Checking a setting

Setting the path never reads the key. keyflip opens the file, checks it and reports `usable` or the
reason:

```bash
keyflip llm set --provider openai --base-url https://gateway.example.com/v1 --key-file ~/.config/mygateway/endpoint.key
keyflip llm                  # key: file ~/.config/mygateway/endpoint.key (usable)
keyflip provider list        # … key file ~/.config/mygateway/endpoint.key (usable)
keyflip llm test             # one real request with the key read from the file
```

A value that is not a path (for example a key pasted where the path belongs) is refused, not stored
and not echoed.

## What is not supported

`keyflip use <profile>` refuses a profile with a `keyFileRef`: Claude Code reads its endpoint key from
`settings.json`, so switching would write a copy of the key there. Keep a separate profile saved with
`--key-file` for that.

## Undo

```bash
keyflip config unset llm.key_file     # or: keyflip llm off (resets every llm.* setting)
keyflip provider remove <name>        # forgets the profile and its path
```

The key file itself is never changed, moved or deleted by keyflip.
