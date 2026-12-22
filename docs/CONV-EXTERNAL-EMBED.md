# Conversation index: external embedding run (local halves)

Embedding the raw layer on a machine other than this one (a rented GPU, a private notebook kernel) takes three
steps. keyflip does the first and the last on this Mac, with local files only. It has no upload code, no cloud
client and makes no network call for this feature, except the re-embed of the parity sample to the raw space's own
endpoint.

1. `keyflip conv index --export-embed-input`: write the chunks that need vectors.
2. Make the vectors somewhere else, from the same model, in float16 or float32 (never 8-bit: a T4 8-bit run gave
   cosine min 0.973 against the reference and cannot share an index).
3. `keyflip conv index --import-vectors`: check them, then write them into the raw space.

## Export

```
keyflip conv index --export-embed-input --layer raw --out DIR [--shard k/n] [--limit N] [--no-gitleaks]
```

- `DIR` is created `0700` and must not exist or must be empty. Files are `0600`.
- `chunks-0001.jsonl`, `chunks-0002.jsonl`, ... hold at most 50 000 lines of `{ "id": "<source>#<n>", "text": "..." }`.
  The text is the masked embedding input for a remote endpoint (secrets and personal data masked). A chunk that is
  not clean after masking is not written; refusals are counted by category in the manifest, never listed.
- Text that leaves the machine is masked with wider rules than reports use (`src/outboundmask.js`): anything that looks
  random, what follows the name of a password or a token, and words that could be a password beside such a name. That
  costs some search text (a digest or a file hash is masked, a commit id after the word `commit` is not). Long texts are
  stored in windows, so the end of the window before is read along and a cut word at either end is masked. A password
  made of letters only in a running sentence cannot be told from a word. A remote `--embed-raw` uses the same rules, but
  each window on its own.
- Only chunks without a vector in the raw space are written. A source's vectors are a prefix of its chunks, so
  nothing after a refused or dropped chunk of the same source is written either.
- A conversation on the `conv forget` list is never written, also when that forget was interrupted and its rows are
  still in the index. The list is read again after each scan and, under the raw lock, before the manifest is written: a
  conversation forgotten while the export runs is taken out of the package. The export waits up to 10 minutes for that
  lock, then fails and leaves nothing behind.
- `--shard k/n` uses the same split as `--embed-raw --shard`. `--limit N` stops after N chunks.
- The export streams: each chunk file is written as soon as it holds 50 000 lines, scanned, and dropped from memory
  before the next one starts, so peak memory does not depend on the number of chunks. A long run prints progress
  to stderr. Files are numbered by the files that are kept: a file that gitleaks empties takes no number.
- When `gitleaks` is on PATH it scans each file (`--redact`) as plain text on standard input (no temp file), so an
  escaped newline or quote in JSON cannot hide a secret from a rule; chunks with a finding are dropped and counted by
  rule in `gitleaksDropped`. A gitleaks run that gives no report stops the export. Without gitleaks the export refuses to run unless `--no-gitleaks` is given; the manifest then
  records `gitleaks: false`.
- `manifest.json`: `layer, exportId, model, dims, patternVersion, count, refused, files[{name, sha256, lines}], gitleaks,
gitleaksDropped, createdAt, keyflipVersion`.
- The index keeps one digest per exported conversation under `exports/<exportId>.json`, on this machine only. The import
  needs it; a package can be imported only into the index it came from.

## Vectors

For each `chunks-NNNN.jsonl` provide `vectors-NNNN.npy` (float16 `<f2` or float32 `<f4`, C order, shape
`[lines, dims]`, row i = line i) or `vectors-NNNN.jsonl` (`{ "id": ..., "v": [...] }` per line, same order).
L2-normalised vectors are the safe choice: they are stored as float16, so a vector whose largest component is above
65504 or below 0.001 is refused. Do not change the files while the import runs; a changed file is refused.

## Import

```
keyflip conv index --import-vectors DIR --layer raw [--parity-sample N] [--min-cos X] [--dry-run]
```

Checks, before anything is written:

- manifest model and dims equal the raw space's;
- every chunk file's sha256 matches the manifest, line counts and vector row counts match, no NaN or Infinity;
- every id that was not forgotten still exists, still has no vector, and continues its source's vectors without a gap;
- the index still holds the text that was exported. A conversation that was rebuilt or re-scrubbed since is left out
  and counted in `changed`; `--embed-raw` embeds it here. A conversation forgotten since the export is left out
  and counted in `forgotten`; one forgotten while the parity gate runs stops the import before anything is written.

Parity gate: at least 4 rows of every chunk file (its first and last row included), and at least `--parity-sample`
(default 64) rows in total, are embedded again through the raw space's own
endpoint, from the exported masked text, so one file with shifted rows cannot pass. The median cosine must be at least 0.9999 and the minimum at least
`--min-cos` (default 0.999). On failure nothing is written and the report gives the statistics and the file with the lowest cosine.
Vectors are stored as the endpoint returns them, as `--embed-raw` does; search divides by the stored vector's norm, so
the scale of an imported vector does not change a ranking.

The write goes through the same store path as `--embed-raw` (same space id), so the result is one index and
`--embed-raw` treats those chunks as done. The gate runs without a lock (a dry run never blocks `--embed-raw`). The write then takes the embed and raw locks,
reads the raw state again, and writes nothing when a source it touches (or the journal) changed meanwhile, for
example because `--embed-raw` committed vectors during the gate; run the import again. It refuses to run while a raw embedding or build holds its lock, or when a
progress journal is pending (run `--embed-raw` once to commit it). `--dry-run` runs every check and the parity gate
and writes nothing.
