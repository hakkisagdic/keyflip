# MLX (Metal GPU) `bge-m3` Embed Worker

Runs an Ollama-compatible `POST /api/embed` server on `127.0.0.1` backed by MLX on the
GPU for `BAAI/bge-m3`. It answers the same request and response shapes as the Core ML
worker in `scripts/coreml-embed/server.py`, so `keyflip conv index` can point at either
one with `--embed-url`.

This worker must be measured on the machine that has the model and the GPU: reaching
8,000 tokens/s needs requests of several hundred texts; with 128 texts a request it is
about a fifth lower. `GET /health` reports the counters used to check it. Grouping texts
by length keeps padding low, and batches respect `--batch-tokens`.

## 1. Python environment

```sh
python3 -m venv /path/to/mlx-embed-venv
/path/to/mlx-embed-venv/bin/pip install -r scripts/mlx-embed/requirements.txt
```

MLX needs Apple silicon. The server imports MLX only when the real backend starts, so
`--self-test` also runs on a machine without MLX.

## 2. Build the model folder from the local Hugging Face cache

The server never downloads anything: it sets `HF_HUB_OFFLINE=1` and reads three files
from one folder: `config.json`, `model.safetensors`, `tokenizer.json`. If one is
missing it stops with an error that names the file.

If `BAAI/bge-m3` is already in your local Hugging Face cache (for example after
`huggingface-cli download BAAI/bge-m3` on a machine with network access), copy the three
files out of the snapshot directory:

```sh
python3 - <<'PY'
import os
import shutil
from huggingface_hub import snapshot_download

# local_files_only=True: fail if the model is not already cached, never download.
snapshot = snapshot_download("BAAI/bge-m3", local_files_only=True)
target = os.path.expanduser("~/models/bge-m3-mlx")
os.makedirs(target, exist_ok=True)
for name in ("config.json", "model.safetensors", "tokenizer.json"):
    shutil.copyfile(os.path.join(snapshot, name), os.path.join(target, name))
    print("copied", name)
print("model folder:", target)
PY
```

`snapshot_download` prints the cache path; you can also copy the files by hand from
`~/.cache/huggingface/hub/models--BAAI--bge-m3/snapshots/<revision>/`. The model may be
stored there as `pytorch_model.bin`; convert it once to `model.safetensors` (for example
`safetensors.torch.save_file`) because this server reads safetensors only.

## 3. Start the server

```sh
/path/to/mlx-embed-venv/bin/python scripts/mlx-embed/server.py \
  --model ~/models/bge-m3-mlx \
  --port 11435 \
  --batch-tokens 16384 \
  --idle-unload-s 300
```

Notes:

- Listens on `127.0.0.1` only; there is no option to bind another address.
- One instance per model folder: a second start is refused by `<model>.pid.lock` or by
  the busy port.
- Before it opens the port, the server imports `mlx.core` and `mlx.nn` (no weights)
  and checks every MLX function it uses. If one is missing it exits with code `1` and
  one line on stderr that names it.
- The model loads on the first request and leaves memory after `--idle-unload-s`
  seconds without work (default `300`, `0` = never); unloading drops the weights and
  clears the MLX buffer cache. A load that fails half way also releases what it read
  and clears the cache.
- The cache and memory calls (`set_cache_limit`, `clear_cache`, `get_active_memory`)
  are looked up as `mx.<name>` first and `mx.metal.<name>` second, the place older MLX
  releases in `mlx>=0.16,<1` keep them.
- Per request: tokenize, sort by length, cut into batches of at most `--batch-tokens`
  padded tokens (default `16384`) and `256` texts, pad every text to a multiple of `16`,
  run in float16 (`--precision float32` for the other), take the first token of the last layer and normalise in float32.
  Vectors come back in request order.
- `--double-check` computes every batch twice and a text again until two passes agree (cosine
  `0.9999`); after five passes without agreement the request fails with HTTP `502` instead of
  returning a doubtful vector. It halves the speed. Use it when a long run left a few vectors
  that a second, equal request does not repeat; `--precision` does not help there and
  `--verify-url` does not see it. `recomputed` in `GET /health` counts the texts whose first two
  passes differed.
- The same text repeated in one request is computed once.
- The worker asks MLX for a 2 GB buffer cache limit, so freed buffers are reused; without
  it batches of different lengths keep their old buffers and the process grows.
- A text over `8,192` tokens is answered with HTTP `400` and its position; it is never
  truncated.
- `GET /health` reports `loaded`, `active_gb`, `requests`, `texts`, `tokens`,
  `busy_ms` and whether a hold file is present. `active_gb` is `null` when MLX cannot
  report its memory.
- A request body is at most 32 MiB (`MAX_BODY_BYTES`). keyflip sends at most 512 texts of
  at most 6,000 characters each, which is at most about 18.4 MB of JSON. A
  `Content-Length` that is negative or not a plain number, or two different ones, gets
  `400`; a larger one gets `413`. Nothing of the body is read in either case, so a client
  that is still sending may see a closed connection instead of the answer.
- Every socket read and write of a request gives up after 30 seconds
  (`REQUEST_IO_TIMEOUT_S`). A body shorter than its `Content-Length` gets `408`, and a
  client that never reads its answer is dropped.
- `--hold-file` is repeatable; while any hold file exists, requests wait and resume.
- Logs contain counts and times only, never a text, a vector or a token.
- `SIGTERM` finishes the running batch and stops before the next one. Requests that are
  not computed get `503`. A computed answer is still written to its client, then the
  server exits `0`. It waits at most 120 seconds (`DRAIN_LIMIT_S`) for open answers.

### Under launchd

The repository holds no launchd template for this server. In your own plist set
`ExitTimeOut` to at least `130`: after `SIGTERM` the server waits up to 120 seconds for
open answers, and launchd kills it after 20 seconds when the key is missing.

```xml
<key>ExitTimeOut</key><integer>130</integer>
```

A `503` during a restart costs keyflip no chunk: it asks twice more, then goes on through
the space's own URL (`--embed-url-fallback`) and comes back to this server later in the
same run. Without that flag the run stops and the next one goes on where it stopped.

## 4. Check the vector space against Ollama

```sh
/path/to/mlx-embed-venv/bin/python scripts/mlx-embed/server.py \
  --model ~/models/bge-m3-mlx \
  --verify-url http://127.0.0.1:11434/api/embed
```

It embeds the same 64 built-in invented texts (20 to 900 tokens) through MLX and
through Ollama, then prints one JSON line with `count`, `median`, `min` and
`below_0.9999`, plus `batch_min`: the lowest cosine between a text sent alone and the same
text among the others. Pass `--verify-texts FILE` for one invented text per line instead.
Exit code `1` when the median is under `0.99999` or any text is under `0.9995`,
or when `batch_min` is under `0.9995`.

`batch_min` should be `1.0`: padding is masked, so the other texts of a batch must not
change a vector. If it is lower, try the same command with `--precision float32` (slower,
twice the memory) and start the server with the value that passes. `GET /health` names the
one in use.

Run `--verify-url` once after every change of MLX, of the model folder or of this file;
the self-test cannot see a wrong vector.

The encoder uses the tanh form of GELU (`mlx.nn.gelu_approx`) in every layer because
Ollama's engine uses it, so the vectors stay in the space the parity check measures.
Layer normalisation goes through `mlx.fast.layer_norm`, which reduces in higher precision
than the float16 tensors it reads. If a future MLX no longer exposes that method,
`mlx.fast.scaled_dot_product_attention` or one of the cache and memory calls (in
`mlx.core` or `mlx.core.metal`), the server refuses to start.

With an OpenAI-shaped answer (`data` items), every `index` must be a whole number
from `0` to `n-1`, each exactly once. Any other index stops the check with one error.

## 5. Self-test (no MLX, no model)

```sh
python3 scripts/mlx-embed/server.py --self-test
```

The self-test covers request order, length grouping, repeated-text dedupe, the
8,192-token `400`, the MLX feature check (also a real start with a fake MLX package that
lacks one function), the cache calls and a failed load, the `index` check of
`--verify-url`, `--double-check` against a backend that is wrong now and then, the `Content-Length` limits and timeouts, idle unload, hold-file
pause/resume, the single-instance lock, and `SIGTERM`. For `SIGTERM` it checks that the
running batch finishes and that a computed answer still reaches its client. That last
check runs the real `main()` in a child process with a fake backend.
