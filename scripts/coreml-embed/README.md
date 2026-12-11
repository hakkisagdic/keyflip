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

Optional flags:

- `--probe-long` tests adding `1024` and `2048` sequence lengths and keeps them only if they compile cleanly on `CPU_AND_NE` without non-finite outputs (and, when `--verify-url` is set, preserve cosine `>= 0.9999`).
- `--verify-url http://127.0.0.1:11434/api/embed` measures mean/min cosine against Ollama's `bge-m3` and tokens/s on `CPU_AND_NE` over 100 sample texts that fit the compiled lengths, failing if minimum cosine drops below `0.9999`.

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
- Texts longer than the largest compiled sequence length are never truncated; they are forwarded to `--fallback-url` (Ollama on GPU).
- `--hold-file` is repeatable; while any hold file exists, requests wait and resume automatically once all hold files are removed.
- Logs only request counts and timings (never input texts or vectors).

## 4. Point sharded `keyflip conv index` workers at GPU + ANE

Main layer (`--embed-only`):

```sh
# Shard 1/2 -> configured Ollama space URL (GPU)
keyflip conv index --embed-only --shard 1/2

# Shard 2/2 -> ANE worker transport URL (writes into the exact same space store)
keyflip conv index --embed-only --shard 2/2 \
  --embed-url http://127.0.0.1:11435/api/embed \
  --hold-file /path/to/hold.flag
```

Raw layer (`--embed-raw`):

```sh
keyflip conv index --embed-raw --shard 1/2
keyflip conv index --embed-raw --shard 2/2 \
  --embed-url http://127.0.0.1:11435/api/embed \
  --hold-file /path/to/hold.flag
```

Check live shard progress with `keyflip conv status`.

## 5. Run the Python self-test (no Core ML required)

```sh
python3 scripts/coreml-embed/server.py --self-test
```
