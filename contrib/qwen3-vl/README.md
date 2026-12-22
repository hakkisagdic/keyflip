# Local Qwen3-VL Embedding & Rerank Server

A small local HTTP server (`server.py`) and benchmark tool (`bench.py`) for serving `Qwen/Qwen3-VL-Embedding-8B` and `Qwen/Qwen3-VL-Reranker-8B` over Ollama's `/api/embed` shape plus `/api/rerank`, using only the Python 3.10+ standard library for HTTP.

`contrib/qwen3-vl/` is not bundled in the `keyflip` npm package so `keyflip` remains a zero-dependency Node CLI.

## Setup

Create an isolated virtual environment with `uv` and install the ML dependencies:

```bash
cd contrib/qwen3-vl
uv venv .venv
uv pip install --python .venv/bin/python -r requirements.txt
```

Models load lazily on first request from the local Hugging Face cache (`HF_HUB_OFFLINE=1` is set by default unless already configured in the environment).

## Running the Server

```bash
.venv/bin/python contrib/qwen3-vl/server.py
```

By default the server binds to `127.0.0.1:11435`. Binding to a non-loopback address (`0.0.0.0`, `::`, etc.) is refused unless `--allow-remote` is explicitly passed.

Useful flags:

- `--host 127.0.0.1 --port 11435`: bind address and port.
- `--embed-model Qwen/Qwen3-VL-Embedding-8B`: embedding model repo ID or local snapshot directory.
- `--rerank-model Qwen/Qwen3-VL-Reranker-8B`: rerank model repo ID, local directory, or `none` to disable `/api/rerank`.
- `--device auto|mps|cuda|cpu`: compute device (default `auto`: `mps`, then `cuda`, then `cpu`).
- `--dtype auto|bfloat16|float16|float32`: model dtype (default `bfloat16` on `mps`/`cuda`, `float32` on `cpu`).
- `--max-batch 16 --max-length 8192`: per-batch size and max token length.
- `--allow-dir DIR`: repeatable directory root from which `image_path` inputs may be read (symlinks pointing outside allowed roots return `403`).
- `--fake`: run deterministic SHA-256 fake embeddings without importing `torch` or `transformers` (useful for tests and wiring `keyflip` without a GPU).

## Pointing keyflip at the Server

```bash
export KEYFLIP_EMBED_URL=http://127.0.0.1:11435/api/embed
export KEYFLIP_EMBED_MODEL=Qwen/Qwen3-VL-Embedding-8B
```

Note: `keyflip` (`src/convindex.js`) keys its stored vector files by a hash of the embedding space (URL + model). Switching `KEYFLIP_EMBED_MODEL` from `bge-m3` to `Qwen/Qwen3-VL-Embedding-8B` starts a separate vector space so old `bge-m3` vectors are never mixed with Qwen3-VL vectors.

## HTTP Endpoints

- `GET /health` -> `{ ok, embedModel, rerankModel, device, dtype, fake, loaded: { embed, rerank } }`
- `POST /api/embed` -> `{ model?, input, dimensions?, instruction? }` returns `{ model, dims, embeddings }`.
  - `input` may be a string or a list of strings / `{ text?, image?, image_path? }` objects (`image` accepts base64 PNG/JPEG/WebP/GIF).
  - `dimensions` (`32..4096`) truncates each vector (Matryoshka) and re-normalizes to unit L2 length.
- `POST /api/rerank` -> `{ model?, query, documents, top_n?, instruction? }` returns `{ model, results: [{ index, relevance_score }, ...] }` sorted descending by score (`404` when rerank is disabled).

keyflip uses it for `conv context` once it has the address: `keyflip config set conv.rerankUrl http://127.0.0.1:11435/api/rerank`. `keyflip conv search --rerank` asks it too.

Requests are capped at 64 MiB and 256 input items (`413` above). Request logs record only method, path, item count, status, and latency.

## Benchmarking

Run in-process against the local model cache or against a running server with `--url`:

```bash
.venv/bin/python contrib/qwen3-vl/bench.py \
  --texts texts.jsonl \
  --n 2000 \
  --batch 16 \
  --compare-dims 4096,1024,512
```

Add `--images DIR` to measure image throughput, or `--url http://127.0.0.1:11435/api/embed` to benchmark a running server. Prints a single JSON summary to stdout.

## Running Tests

The unit test suite uses only the Python standard library and exercises both `--fake` mode and the real model-loading path (using stdlib stubs without importing `torch`):

```bash
python3 -m unittest discover -s contrib/qwen3-vl -p 'test_*.py' -v
```
