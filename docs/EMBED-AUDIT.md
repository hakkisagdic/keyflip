# Embedding-input audit (`keyflip conv index --audit-embed-input`)

The audit checks the exact text `embedInput()` would send to an embedding endpoint, after masking, and counts what
is still wrong with it. It never prints chunk text.

```
keyflip conv index --audit-embed-input --layer raw --remote --json
keyflip conv index --audit-embed-input --layer raw --remote --gitleaks-findings --json
```

- `--layer main|raw`: the layer to read. `--remote` simulates a non-loopback endpoint (PII masking on, dirty text refused).
- `--sample N`: stop after N chunks. Leave it out to check the whole layer.
- `--gitleaks-findings`: add a `gitleaks.findings` list. One row per rule, chunk, key name, shape and marker with a count.

## Whole-layer runs

The audit streams the chunk files one at a time. Masked text goes to gitleaks in batches of about 8 MB on standard input,
with `--redact` and `--ignore-gitleaks-allow`, and the findings are reduced to the safe fields below. A separator between
the chunks keeps a rule from matching across two of them, so a finding always belongs to one chunk. No text is written
to disk, memory stays bounded, no raw gitleaks report is kept, and a progress line goes to stderr every five minutes. A
stopped run leaves nothing behind; start it again from the beginning.

## What a finding row holds

| field        | meaning                                                                                                  |
| ------------ | -------------------------------------------------------------------------------------------------------- |
| `ruleId`     | the gitleaks rule, for example `generic-api-key` or `private-key`                                        |
| `chunkId`    | `<conversation file>#<chunk number>`, or `~file<n>#<n>` when the file name is not safe to print          |
| `keyName`    | the kind of name left of the assignment, from a fixed list (`OPENAI_API_KEY` gives `api_key`), or `null` |
| `shape`      | one of `pem`, `sk-`, `ghp_`, `AKIA`, `xox`, `uuid`, `hex32`, `base64`, `other`                           |
| `nearMarker` | a FAKE, EXAMPLE or placeholder marker sits within 80 characters                                          |
| `count`      | how many findings share these fields                                                                     |

The value, any part of it, its length and any digest never appear. The output is safe to paste.

## Pattern version

`secretscan.PATTERN_VERSION` (now 7) is stored with every raw row. Rows with an older version are re-scrubbed in place
before `--embed-raw` embeds them, so a new pattern reaches stored rows with no extra step.

## Split private keys

A key can be cut by a chunk boundary. `secretscan` masks a `BEGIN ... PRIVATE KEY` header with the base64 body after it,
and a base64 body that ends in an `END ... PRIVATE KEY` line, in the forms tool output gives a body: real or escaped
newlines (`\n`, `\r\n`, `\\n`), indented, quoted (`> `), diff (`+`, space), numbered (`2\t`, `2:`, `2|`), string
concatenation, arrays of lines, and any of these inside JSON. An escaped `\r` alone separates lines too, the header fields
of an encrypted key (`Proc-Type`, `DEK-Info`) are passed over, and a short line counts as body right after a `BEGIN` line
and right before an `END` line. The walk is linear (32 KB window per key).

For embedding input only, a header line that the boundary itself cut in two counts as well (`private-key-cut`). When
nothing but one to five dashes is left of an `END` line, the text above has to look like key body (mixed case with digits,
8 characters or more), so a heading over `---` stays.

The middle of a key spanning three chunks has neither header. For a remote endpoint only, `residualCheck` reports a run
of 3 or more consecutive base64 body lines of 56 to 76 characters as category `base64-body`: the chunk is refused, not
masked. Local endpoints are unchanged.

## A wider rule for embedding input only

gitleaks' `generic-api-key` rule matches more than `secretscan` reports to people: any value of 10 or more mixed characters
after `key`, `access`, `auth`, `token` and similar words, UUIDs and file names included. Text for an endpoint has to pass
gitleaks with no finding, so `embedInput()` masks all of it (`EMBED_PATTERNS`). The file and history scanners do not use
this rule, because there it would report model names, versions and settings.
