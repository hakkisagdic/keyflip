# Core ML (Apple Neural Engine) `bge-m3` Embed Worker

Runs an Ollama-compatible `POST /api/embed` server on `127.0.0.1` backed by Apple's Neural Engine (`CPU_AND_NE`) for `BAAI/bge-m3`, so `keyflip conv index` can embed conversation chunks across GPU (Ollama) and ANE side-by-side without changing keyflip's zero-dependency Node runtime.

## 1. Python environment setup

```sh
python3 -m venv /path/to/coreml-embed-venv
/path/to/coreml-embed-venv/bin/pip install -r scripts/coreml-embed/requirements.txt
```

`BAAI/bge-m3` weights and tokenizer must already exist in your local Hugging Face cache. Both `convert.py` and `server.py` set `HF_HUB_OFFLINE=1` and never download weights.

## 2. Convert `BAAI/bge-m3` to Core ML (`fp16`, `CPU_AND_NE`)

```sh
HF_HUB_OFFLINE=1 /path/to/coreml-embed-venv/bin/python \
  scripts/coreml-embed/convert.py /path/to/bge-m3.mlpackage
```

By default `convert.py` compiles a fixed `(8, 512)` input shape (`--lengths 512 --batch-sizes 8`, `minimum_deployment_target=macOS15`, no `EnumeratedShapes`) and records it in `keyflip_embed_meta`. Passing multiple lengths or batch sizes uses `EnumeratedShapes`.

Optional flags:

- `--lengths` / `--batch-sizes` override the default `512` and `8`.
- `--probe-long` tests adding `1024` and `2048` sequence lengths and keeps them only if they compile cleanly on `CPU_AND_NE` without non-finite outputs (and, when `--verify-url` is set, pass the same-space cosine rule below).
- `--verify-url http://127.0.0.1:11434/api/embed` measures median/mean/min cosine against Ollama's `bge-m3` and tokens/s on `CPU_AND_NE` over 100 sample texts that fit the compiled lengths, failing unless median cosine `>= 0.9999` and minimum cosine `>= 0.995`.

## 3. Start the ANE embedding server

```sh
/path/to/coreml-embed-venv/bin/python scripts/coreml-embed/server.py \
  --model /path/to/bge-m3.mlpackage \
  --port 11435 \
  --model-name bge-m3 \
  --fallback-url http://127.0.0.1:11434/api/embed \
  --hold-file /path/to/hold.flag
```

Notes:

- Listens on `127.0.0.1` only.
- Refuses to start if the port is already bound or if `<model>.pid.lock` is held by a live worker.
- Pads batches smaller than the compiled fixed batch size (default `8`) with `attention_mask = 0` rows and returns only the real rows.
- Texts longer than the largest compiled sequence length (`512` by default) are never truncated; they are forwarded to `--fallback-url` (Ollama on GPU).
- `--hold-file` is repeatable; while any hold file exists, requests wait and resume automatically once all hold files are removed.
- Logs only request counts and timings (never input texts or vectors).
- Writes how long the model worked, one line per busy minute, to keyflip's `compute/mac-ane.jsonl` (`--busy-file PATH` for another file, `--busy-file ''` for none). `keyflip pools --compute` shows it as `mac-ane` and reports an idle Neural Engine from it; Core ML may run a small part of the model on the CPU, and that time is counted too.

## 4. Point sharded `keyflip conv index` workers at GPU + ANE

Main layer (`--embed-only`):

```sh
# Shard 1/2 -> configured Ollama space URL (GPU)
keyflip conv index --embed-only --shard 1/2

# Shard 2/2 -> ANE worker transport URL (writes into the exact same space store)
keyflip conv index --embed-only --shard 2/2 \
  --embed-url http://127.0.0.1:11435/api/embed \
  --embed-url-fallback \
  --hold-file /path/to/hold.flag
```

Raw layer (`--embed-raw`):

```sh
keyflip conv index --embed-raw --shard 1/2
keyflip conv index --embed-raw --shard 2/2 \
  --embed-url http://127.0.0.1:11435/api/embed \
  --embed-url-fallback \
  --hold-file /path/to/hold.flag
```

Same-space verification passes when the sample median cosine is `>= 0.9999` and the minimum is `>= 0.995` (up to 16 pending chunks). With `--embed-url-fallback` (or MCP `embed_url_fallback: true`), a low-cosine refusal or a transport error/unreachable worker falls back to the configured space URL and records one `ane.fallback` ledger event (numbers only; no text or URLs). Each `--embed-url` run also updates `<conv index dir>/embed-url-stats.json` (`0600`), surfaced in `keyflip conv status --json` as `embedUrlStats`. After a transport failure the run tries this worker again (5 minutes later, then after 10, 20, 40 and 60) and goes back to it when the same-space check passes; a request that times out is repeated with half as many texts first. `keyflip conv status` counts the failures by part: `transport` (no answer) or `check` (other vectors).

Check live shard progress with `keyflip conv status`.

## 5. Run the Python self-test (no Core ML required)

```sh
python3 scripts/coreml-embed/server.py --self-test
```

The self-test exercises fixed `(8, 512)` batch padding (`1`, `8`, and `11` inputs), untruncated `> 512`-token fallback forwarding, single-instance locking, hold-file pause/resume, and log privacy.
