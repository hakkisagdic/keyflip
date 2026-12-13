#!/usr/bin/env python3
"""Local Ollama-compatible MLX (Metal GPU) embedding server for BAAI/bge-m3.

Same request/answer shapes as scripts/coreml-embed/server.py, but the encoder runs on
the GPU through MLX. Nothing is downloaded: the model folder must already hold
config.json, model.safetensors and tokenizer.json.
"""

import argparse
import fcntl
import json
import math
import os
import signal
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

LOOPBACK_HOST = "127.0.0.1"
DEFAULT_PORT = 11435
MAX_TEXT_TOKENS = 8192
MAX_BATCH_TEXTS = 256
PAD_MULTIPLE = 16
CACHE_LIMIT_BYTES = 2 * 10**9
REQUIRED_MODEL_FILES = ("config.json", "model.safetensors", "tokenizer.json")


class InstanceLock:
    """Exclusive non-blocking PID lock next to the model path."""

    def __init__(self, lock_path):
        self.lock_path = lock_path
        self.fd = None

    def acquire(self, port=None):
        parent = os.path.dirname(os.path.abspath(self.lock_path))
        if parent:
            os.makedirs(parent, exist_ok=True)
        fd = os.open(self.lock_path, os.O_CREAT | os.O_RDWR, 0o600)
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            holder = self._read_holder(fd)
            os.close(fd)
            detail = f" (pid {holder.get('pid')})" if holder and holder.get("pid") else ""
            raise RuntimeError(f"Another worker holds lock {self.lock_path}{detail}") from exc
        except Exception:
            os.close(fd)
            raise

        self.fd = fd
        payload = {
            "pid": os.getpid(),
            "port": port,
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        os.ftruncate(fd, 0)
        os.lseek(fd, 0, os.SEEK_SET)
        os.write(fd, (json.dumps(payload) + "\n").encode("utf-8"))

    @staticmethod
    def _read_holder(fd):
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            raw = os.read(fd, 4096).decode("utf-8", errors="replace").strip()
            return json.loads(raw) if raw else None
        except Exception:
            return None

    def release(self):
        if self.fd is not None:
            fd = self.fd
            self.fd = None
            try:
                fcntl.flock(fd, fcntl.LOCK_UN)
            except Exception:
                pass
            try:
                os.close(fd)
            except Exception:
                pass


def any_hold_file(hold_files):
    for p in hold_files or ():
        if p and os.path.exists(p):
            return p
    return None


def is_loopback_url(url):
    host = (urllib.parse.urlparse(url).hostname or "").lower()
    return host in ("127.0.0.1", "localhost", "::1") or host.endswith(".localhost")


def post_json(url, payload, timeout=120):
    data = json.dumps(payload).encode("utf-8")
    req = urllib.request.Request(
        url,
        data=data,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    opener = (
        urllib.request.build_opener(urllib.request.ProxyHandler({}))
        if is_loopback_url(url)
        else urllib.request.build_opener()
    )
    try:
        with opener.open(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        body = ""
        try:
            body = exc.read().decode("utf-8", errors="replace")[:200]
        except Exception:
            pass
        raise RuntimeError(f"endpoint returned HTTP {exc.code}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"endpoint unreachable: {exc.reason}") from exc


def extract_embeddings(resp, expected_count):
    if isinstance(resp, dict) and isinstance(resp.get("embeddings"), list):
        embs = resp["embeddings"]
    elif isinstance(resp, dict) and isinstance(resp.get("data"), list):
        embs = [None] * len(resp["data"])
        for i, item in enumerate(resp["data"]):
            idx = item.get("index", i) if isinstance(item, dict) else i
            embs[idx] = item.get("embedding") if isinstance(item, dict) else None
    elif isinstance(resp, dict) and isinstance(resp.get("embedding"), list):
        embs = [resp["embedding"]]
    else:
        raise RuntimeError("unexpected endpoint embedding response shape")
    if len(embs) != expected_count:
        raise RuntimeError(f"endpoint returned {len(embs)} embeddings for {expected_count} inputs")
    for emb in embs:
        if not isinstance(emb, list) or not all(
            isinstance(x, (int, float)) and not isinstance(x, bool) for x in emb
        ):
            raise RuntimeError("endpoint returned an embedding that is not a numeric vector")
    return embs


def cosine(a, b):
    if len(a) != len(b):
        raise RuntimeError(f"vector dimension mismatch: {len(a)} vs {len(b)}")
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a)) or 1.0
    nb = math.sqrt(sum(y * y for y in b)) or 1.0
    score = dot / (na * nb)
    if not math.isfinite(score):
        raise RuntimeError("cosine is not finite; one vector holds NaN or infinity")
    return score


def pad_to_multiple(n, multiple=PAD_MULTIPLE):
    return max(multiple, ((n + multiple - 1) // multiple) * multiple)


def plan_batches(lengths, batch_tokens, max_texts=MAX_BATCH_TEXTS):
    """Group token lengths into batches of at most batch_tokens padded tokens and max_texts texts.

    Lengths are sorted ascending, and every row is padded up to a multiple of 16, so the
    padded token count of a batch is (number of texts) * pad16(longest text in the batch).
    A single text over the budget still gets its own batch: it is never cut.
    """
    order = sorted(range(len(lengths)), key=lambda i: (lengths[i], i))
    batches = []
    current = []
    current_max = 0
    for idx in order:
        padded = pad_to_multiple(lengths[idx])
        next_max = max(current_max, padded)
        next_count = len(current) + 1
        if current and (next_count > max_texts or next_count * next_max > batch_tokens):
            batches.append((current, current_max))
            current = [idx]
            current_max = padded
        else:
            current.append(idx)
            current_max = next_max
    if current:
        batches.append((current, current_max))
    return batches


class ServerShuttingDown(Exception):
    """Raised between batches when SIGTERM asked the server to stop."""


class FakeBackend:
    """Deterministic backend for --self-test (no MLX, no model files)."""

    def __init__(self, dims=8, delay_s=0.0):
        self.dims = dims
        self.delay_s = delay_s
        self.pad_token_id = 0
        self.loaded = False
        self.calls = []
        self.entered = threading.Event()
        self._lock = threading.Lock()

    def ensure_loaded(self):
        self.loaded = True

    def unload(self):
        self.loaded = False

    def active_gb(self):
        return 0.0

    def tokenize(self, text):
        # Simulate CLS + whitespace tokens + SEP without truncating.
        toks = [101]
        for word in str(text).split():
            toks.append(1000 + (sum(ord(c) for c in word) % 5000))
        toks.append(102)
        return toks

    def predict(self, ids_rows, _mask_rows):
        self.entered.set()
        if self.delay_s:
            time.sleep(self.delay_s)
        self.entered.clear()
        with self._lock:
            self.calls.append({"count": len(ids_rows), "padded_len": len(ids_rows[0])})
        out = []
        for ids in ids_rows:
            raw = [0.0] * self.dims
            for pos, tid in enumerate(ids):
                raw[(tid + pos) % self.dims] += 1.0
            norm = math.sqrt(sum(x * x for x in raw)) or 1.0
            out.append([x / norm for x in raw])
        return out


def require_mlx_features(mx, nn):
    """Refuse to start when this MLX build lacks an op the encoder depends on.

    The checks take the modules as arguments so the self-test can pass fakes; _load
    calls this once, before any weight is read, and it also applies the buffer cache
    limit. MLX otherwise keeps every freed buffer, so batches of different lengths never
    fit the old ones and the process grows without bound.
    """
    fast = getattr(mx, "fast", None)
    if not hasattr(nn, "gelu_approx"):
        raise RuntimeError(
            "mlx.nn.gelu_approx is missing; refusing to start: the tanh GELU replacement "
            "is gone and vectors would leave the Ollama vector space"
        )
    if not hasattr(fast, "scaled_dot_product_attention"):
        raise RuntimeError(
            "mlx.fast.scaled_dot_product_attention is missing; refusing to start"
        )
    if not hasattr(fast, "layer_norm"):
        raise RuntimeError(
            "mlx.fast.layer_norm is missing; refusing to start: the float16 layernorm "
            "would overflow and every layer would add error"
        )
    set_limit = getattr(mx, "set_cache_limit", None)
    if set_limit is None:
        set_limit = getattr(getattr(mx, "metal", None), "set_cache_limit", None)
    if set_limit is None:
        raise RuntimeError(
            "neither mlx.set_cache_limit nor mlx.metal.set_cache_limit exists; "
            "refusing to start"
        )
    set_limit(CACHE_LIMIT_BYTES)


class MlxBackend:
    """Lazy MLX XLM-RoBERTa encoder loaded from a local model folder."""

    def __init__(self, model_dir):
        # Nothing is downloaded: the folder on disk is the only source of weights.
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        self.model_dir = model_dir
        self.loaded = False
        self.mx = None
        self.nn = None
        self.weights = {}
        self.config = {}
        self.tokenizer = None
        self.pad_token_id = 1
        self._load_lock = threading.Lock()

    def ensure_loaded(self):
        with self._load_lock:
            if self.loaded:
                return
            self._load()

    def _load(self):
        for name in REQUIRED_MODEL_FILES:
            path = os.path.join(self.model_dir, name)
            if not os.path.isfile(path):
                raise RuntimeError(f"model folder {self.model_dir} is missing {name}")

        import mlx.core as mx
        import mlx.nn as nn
        from tokenizers import Tokenizer

        # We compute the tanh form of GELU in every layer instead of the exact form.
        # Ollama's engine (llama.cpp) uses tanh GELU; using the same form keeps our
        # vectors in the space that --verify-url measures against Ollama.
        # If a future MLX drops the method we replace, refuse to start instead of
        # silently computing another form. The same gate covers the higher-precision
        # layer_norm and the buffer cache limit, and applies the limit before any weight
        # is read so freed buffers are reused instead of kept.
        require_mlx_features(mx, nn)

        with open(os.path.join(self.model_dir, "config.json"), "r", encoding="utf-8") as fh:
            config = json.load(fh)

        for key in ("hidden_size", "num_attention_heads", "num_hidden_layers", "pad_token_id"):
            if key not in config:
                raise RuntimeError(f"config.json is missing {key}")

        raw = mx.load(os.path.join(self.model_dir, "model.safetensors"))
        weights = {}
        for key, value in raw.items():
            name = key
            for prefix in ("roberta.", "model."):
                if name.startswith(prefix):
                    name = name[len(prefix) :]
                    break
            # Keep only parameters; integer buffers such as position_ids are not used.
            if not (name.endswith(".weight") or name.endswith(".bias")):
                continue
            try:
                weights[name] = value.astype(mx.float16)
            except Exception as exc:
                raise RuntimeError(f"model.safetensors weight {name} is not float") from exc

        required = (
            "embeddings.word_embeddings.weight",
            "embeddings.position_embeddings.weight",
            "embeddings.LayerNorm.weight",
        )
        for name in required:
            if name not in weights:
                raise RuntimeError(f"model.safetensors is missing weight {name}")
        for i in range(int(config["num_hidden_layers"])):
            prefix = f"encoder.layer.{i}"
            for suffix in (
                ".attention.self.query.weight",
                ".attention.output.dense.weight",
                ".intermediate.dense.weight",
                ".output.dense.weight",
            ):
                if prefix + suffix not in weights:
                    raise RuntimeError(f"model.safetensors is missing weight {prefix}{suffix}")

        tokenizer = Tokenizer.from_file(os.path.join(self.model_dir, "tokenizer.json"))
        if not hasattr(tokenizer, "no_truncation"):
            raise RuntimeError("tokenizer library cannot disable truncation; refusing to start")
        tokenizer.no_truncation()
        tokenizer.no_padding()

        pad_token_id = config["pad_token_id"]

        self.mx = mx
        self.nn = nn
        self.weights = weights
        self.config = config
        self.tokenizer = tokenizer
        self.pad_token_id = int(pad_token_id)
        self.loaded = True

    def unload(self):
        if not self.loaded:
            return
        self.weights = {}
        self.tokenizer = None
        self.loaded = False
        if self.mx is not None:
            try:
                self.mx.clear_cache()
            except Exception:
                pass

    def active_gb(self):
        if not self.loaded or self.mx is None:
            return 0.0
        try:
            return round(float(self.mx.get_active_memory()) / 1e9, 3)
        except AttributeError:
            try:
                return round(float(self.mx.metal.get_active_memory()) / 1e9, 3)
            except Exception:
                return 0.0

    def tokenize(self, text):
        return list(self.tokenizer.encode(str(text)).ids)

    def _linear(self, x, name):
        mx = self.mx
        w = self.weights[name + ".weight"]
        y = mx.matmul(x, w.transpose())
        b = self.weights.get(name + ".bias")
        if b is not None:
            y = y + b
        return y

    def _layernorm(self, x, name, eps):
        # The hand-written formula ran in float16: squaring overflowed and the mean lost
        # its digits, so every layer added error and vectors drifted from Ollama's.
        # mx.fast.layer_norm does the reduction in higher precision inside one call.
        return self.mx.fast.layer_norm(
            x, self.weights[name + ".weight"], self.weights[name + ".bias"], eps
        )

    def predict(self, ids_rows, mask_rows):
        mx = self.mx
        nn = self.nn
        cfg = self.config
        weights = self.weights

        batch = len(ids_rows)
        seq_len = len(ids_rows[0])
        heads = int(cfg["num_attention_heads"])
        hidden = int(cfg["hidden_size"])
        head_dim = hidden // heads
        eps = float(cfg.get("layer_norm_eps", 1e-5))
        layers = int(cfg["num_hidden_layers"])

        ids = mx.array(ids_rows, dtype=mx.int32)
        mask_bool = mx.array(mask_rows, dtype=mx.float16)
        additive_mask = mx.where(
            mask_bool[:, None, None, :] > 0,
            mx.array(0.0, dtype=mx.float16),
            mx.array(-65504.0, dtype=mx.float16),
        )

        x = weights["embeddings.word_embeddings.weight"][ids]
        # XLM-R positions are offset by pad_token_id + 1: the first real token uses
        # position row 2 (see XLMRobertaEmbeddings.create_position_ids_from_input_ids),
        # and padding rows use the pad row. Real texts never carry leading padding.
        index = mx.arange(seq_len, dtype=mx.int32)[None, :]
        positions = mx.where(
            mask_bool > 0,
            index + (self.pad_token_id + 1),
            mx.array(self.pad_token_id, dtype=mx.int32),
        )
        x = x + weights["embeddings.position_embeddings.weight"][positions]
        # XLM-R only uses token type 0; its row is still a learned per-dimension bias.
        if "embeddings.token_type_embeddings.weight" in weights:
            x = x + weights["embeddings.token_type_embeddings.weight"][0]
        x = self._layernorm(x, "embeddings.LayerNorm", eps)

        for i in range(layers):
            prefix = f"encoder.layer.{i}"
            q = self._linear(x, prefix + ".attention.self.query")
            k = self._linear(x, prefix + ".attention.self.key")
            v = self._linear(x, prefix + ".attention.self.value")
            q = q.reshape(batch, seq_len, heads, head_dim).transpose(0, 2, 1, 3)
            k = k.reshape(batch, seq_len, heads, head_dim).transpose(0, 2, 1, 3)
            v = v.reshape(batch, seq_len, heads, head_dim).transpose(0, 2, 1, 3)
            ctx = mx.fast.scaled_dot_product_attention(
                q, k, v, scale=head_dim ** -0.5, mask=additive_mask
            )
            ctx = ctx.transpose(0, 2, 1, 3).reshape(batch, seq_len, hidden)
            ctx = self._linear(ctx, prefix + ".attention.output.dense")
            x = self._layernorm(x + ctx, prefix + ".attention.output.LayerNorm", eps)
            inter = nn.gelu_approx(self._linear(x, prefix + ".intermediate.dense"))
            inter = self._linear(inter, prefix + ".output.dense")
            x = self._layernorm(x + inter, prefix + ".output.LayerNorm", eps)

        cls = x[:, 0, :].astype(mx.float32)
        norm = mx.sqrt(mx.sum(cls * cls, axis=-1, keepdims=True))
        normalised = cls / mx.maximum(norm, mx.array(1e-12, dtype=mx.float32))
        mx.eval(normalised)
        return normalised.tolist()


class EmbedService:
    """One request at a time: dedupe, length grouping, idle unload, hold file, counts."""

    def __init__(
        self,
        backend,
        model_name="bge-m3",
        hold_files=None,
        hold_poll_sec=0.25,
        idle_unload_s=300.0,
        batch_tokens=16384,
        max_text_tokens=MAX_TEXT_TOKENS,
        max_texts=MAX_BATCH_TEXTS,
        log_fn=None,
    ):
        self.backend = backend
        self.model_name = model_name
        self.hold_files = list(hold_files or [])
        self.hold_poll_sec = max(0.02, float(hold_poll_sec))
        self.idle_unload_s = float(idle_unload_s)
        self.batch_tokens = int(batch_tokens)
        self.max_text_tokens = int(max_text_tokens)
        self.max_texts = int(max_texts)
        self.stop_event = threading.Event()
        self.log_fn = log_fn or (lambda msg: print(msg, file=sys.stderr, flush=True))

        self._work_lock = threading.Lock()
        self._active = 0
        self.last_activity = None
        self.requests = 0
        self.texts = 0
        self.tokens = 0
        self.busy_ms = 0.0

        self._idle_poll = min(1.0, max(0.02, self.idle_unload_s / 4.0))
        self._idle_thread = None
        if self.idle_unload_s > 0:
            self._idle_thread = threading.Thread(target=self._idle_loop, daemon=True)
            self._idle_thread.start()

    def request_stop(self):
        self.stop_event.set()

    def wait_if_held(self):
        held = any_hold_file(self.hold_files)
        if not held:
            return
        t0 = time.monotonic()
        self.log_fn("[mlx-embed] paused: hold file present")
        while any_hold_file(self.hold_files) and not self.stop_event.is_set():
            self.stop_event.wait(self.hold_poll_sec)
        if self.stop_event.is_set():
            raise ServerShuttingDown()
        elapsed = time.monotonic() - t0
        self.log_fn(f"[mlx-embed] resumed after {elapsed:.2f}s")

    def _idle_loop(self):
        while not self.stop_event.wait(self._idle_poll):
            if self.idle_unload_s <= 0:
                continue
            if not self._work_lock.acquire(False):
                continue
            try:
                if self._active or not self.backend.loaded:
                    continue
                last = self.last_activity
                if last is None:
                    continue
                idle = time.monotonic() - last
                if idle >= self.idle_unload_s:
                    self.backend.unload()
                    self.last_activity = None
                    self.log_fn(f"[mlx-embed] unloaded idle={idle:.2f}s")
            finally:
                self._work_lock.release()

    def wait_idle(self, timeout=120.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            if self._active == 0:
                return True
            time.sleep(0.02)
        return self._active == 0

    def health(self):
        return {
            "ok": True,
            "model": self.model_name,
            "loaded": bool(self.backend.loaded),
            "active_gb": self.backend.active_gb(),
            "requests": self.requests,
            "texts": self.texts,
            "tokens": self.tokens,
            "busy_ms": round(self.busy_ms, 1),
            "held": bool(any_hold_file(self.hold_files)),
            "idle_unload_s": self.idle_unload_s,
            "batch_tokens": self.batch_tokens,
            "max_text_tokens": self.max_text_tokens,
        }

    def embed_texts(self, texts):
        t0 = time.perf_counter()
        with self._work_lock:
            self._active += 1
            try:
                if self.stop_event.is_set():
                    raise ServerShuttingDown()
                # A hold file must also stop the first load of an idle model.
                self.wait_if_held()
                self.backend.ensure_loaded()

                # first_pos keeps the first position in the REQUEST, for the 400 message;
                # unique_index keeps the position in `unique`, which is what indexes the
                # per-distinct-text `vectors`. Mixing the two put a request position where
                # a unique index was needed, so [a, a, b] indexed past `vectors`.
                unique = []
                first_pos = {}
                unique_index = {}
                unique_of = []
                for pos, text in enumerate(texts):
                    if text not in unique_index:
                        first_pos[text] = pos
                        unique_index[text] = len(unique)
                        unique.append(text)
                    unique_of.append(unique_index[text])

                tokens = [self.backend.tokenize(t) for t in unique]
                for index, ids in enumerate(tokens):
                    if len(ids) > self.max_text_tokens:
                        raise ValueError(
                            f"input at position {first_pos[unique[index]]} has {len(ids)} tokens, "
                            f"over the {self.max_text_tokens} limit (not truncated)"
                        )

                length_by_text = {unique[i]: len(tokens[i]) for i in range(len(unique))}
                lengths = [len(t) for t in tokens]
                batches = plan_batches(lengths, self.batch_tokens, self.max_texts)

                vectors = [None] * len(unique)
                batch_counts = []
                for indices, padded_len in batches:
                    self.wait_if_held()
                    if self.stop_event.is_set():
                        raise ServerShuttingDown()
                    ids_rows = []
                    mask_rows = []
                    for idx in indices:
                        row_ids = tokens[idx]
                        pad = padded_len - len(row_ids)
                        ids_rows.append(row_ids + [self.backend.pad_token_id] * pad)
                        mask_rows.append([1] * len(row_ids) + [0] * pad)
                    results = self.backend.predict(ids_rows, mask_rows)
                    if len(results) != len(indices):
                        raise RuntimeError(
                            f"backend returned {len(results)} vectors for {len(indices)} inputs"
                        )
                    for idx, vec in zip(indices, results):
                        vectors[idx] = vec
                    batch_counts.append(len(indices))

                out = [None] * len(texts)
                for pos, text in enumerate(texts):
                    out[pos] = vectors[unique_of[pos]]
                for vec in out:
                    if not vec or not all(math.isfinite(x) for x in vec):
                        raise RuntimeError("non-finite embedding vector")

                elapsed_ms = (time.perf_counter() - t0) * 1000.0
                self.requests += 1
                self.texts += len(texts)
                self.tokens += sum(length_by_text[t] for t in texts)
                self.busy_ms += elapsed_ms
                self.log_fn(
                    f"[mlx-embed] batch={len(texts)} unique={len(unique)} "
                    f"tokens={sum(length_by_text[t] for t in texts)} batches={batch_counts} "
                    f"ms={elapsed_ms:.1f}"
                )
                return out
            finally:
                self._active -= 1
                self.last_activity = time.monotonic()


class EmbedHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, server_address, service):
        self.service = service
        super().__init__(server_address, EmbedRequestHandler)


class EmbedRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        return

    def _log(self, message):
        svc = getattr(self.server, "service", None)
        if svc is not None:
            svc.log_fn(message)

    def _send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        try:
            self.send_response(code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError, OSError) as exc:
            self._log(f"[mlx-embed] client disconnected before response ({type(exc).__name__})")

    def do_GET(self):
        if self.path != "/health":
            self._send_json(404, {"error": "not found"})
            return
        self._send_json(200, self.server.service.health())

    def do_POST(self):
        if self.path != "/api/embed":
            self._send_json(404, {"error": "not found"})
            return
        svc = self.server.service
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            self._send_json(400, {"error": "invalid Content-Length"})
            return
        try:
            raw = self.rfile.read(length) if length > 0 else b""
        except (ConnectionResetError, OSError) as exc:
            self._log(f"[mlx-embed] client disconnected before request ({type(exc).__name__})")
            return
        try:
            req = json.loads(raw.decode("utf-8"))
        except Exception:
            self._send_json(400, {"error": "invalid JSON"})
            return
        if not isinstance(req, dict):
            self._send_json(400, {"error": "request body must be a JSON object"})
            return

        inp = req.get("input")
        if isinstance(inp, str):
            texts = [inp]
        elif isinstance(inp, list) and all(isinstance(x, str) for x in inp):
            texts = inp
        else:
            self._send_json(400, {"error": "input must be a string or array of strings"})
            return

        try:
            embeddings = svc.embed_texts(texts)
        except ValueError as exc:
            self._send_json(400, {"error": str(exc)})
            return
        except ServerShuttingDown:
            self._log("[mlx-embed] shutdown requested; closing request")
            return
        except Exception as exc:
            self._send_json(502, {"error": str(exc)})
            return

        self._send_json(200, {"model": svc.model_name, "embeddings": embeddings})


INVENTED_WORDS = (
    "amber",
    "birch",
    "cobalt",
    "delta",
    "ember",
    "fjord",
    "garnet",
    "hazel",
    "indigo",
    "juniper",
    "kelp",
    "linen",
    "maple",
    "nimbus",
    "onyx",
    "pebble",
    "quartz",
    "russet",
    "slate",
    "timber",
    "umber",
    "violet",
    "willow",
    "yarrow",
    "zephyr",
    "aspen",
    "basalt",
    "cedar",
    "dune",
    "elm",
)


def default_verify_texts():
    texts = []
    for i in range(64):
        target = 20 + round((900 - 20) * i / 63)
        count = max(1, target - 2)
        words = [INVENTED_WORDS[(i * 13 + j * 7) % len(INVENTED_WORDS)] for j in range(count)]
        texts.append(" ".join(words))
    return texts


def load_verify_texts(path):
    if not path:
        return default_verify_texts()
    texts = []
    with open(path, "r", encoding="utf-8") as fh:
        for line in fh:
            line = line.strip()
            if line:
                texts.append(line)
    if not texts:
        raise RuntimeError(f"verify text file {path} has no texts")
    return texts


def run_verify(args, model_dir):
    backend = MlxBackend(model_dir)
    backend.ensure_loaded()
    service = EmbedService(
        backend,
        model_name=args.model_name,
        idle_unload_s=0.0,
        batch_tokens=args.batch_tokens,
    )
    try:
        texts = load_verify_texts(args.verify_texts)
        local = service.embed_texts(texts)
        resp = post_json(args.verify_url, {"model": args.model_name, "input": texts})
        remote = extract_embeddings(resp, len(texts))
        scores = sorted(cosine(a, b) for a, b in zip(local, remote))
        count = len(scores)
        median = scores[count // 2] if count % 2 else (scores[count // 2 - 1] + scores[count // 2]) / 2.0
        minimum = scores[0]
        below = sum(1 for s in scores if s < 0.9999)
        result = {
            "count": count,
            "median": round(median, 6),
            "min": round(minimum, 6),
            "below_0.9999": below,
        }
        print(json.dumps(result))
        if median < 0.99999 or minimum < 0.9995:
            return 1
        return 0
    finally:
        service.request_stop()
        backend.unload()


def run_self_test():
    logs = []
    log_lock = threading.Lock()

    def record_log(line):
        with log_lock:
            logs.append(line)

    def get_health(port):
        with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as resp:
            return json.loads(resp.read().decode("utf-8"))

    with tempfile.TemporaryDirectory(prefix="mlx-embed-test-") as tmp:
        model_dir = os.path.join(tmp, "fake-model")
        os.makedirs(model_dir, exist_ok=True)
        lock_path = os.path.abspath(model_dir) + ".pid.lock"
        hold_path = os.path.join(tmp, "hold.flag")

        lock1 = InstanceLock(lock_path)
        lock1.acquire(port=0)

        backend = FakeBackend(dims=8)
        svc = EmbedService(
            backend,
            model_name="bge-m3",
            hold_files=[hold_path],
            hold_poll_sec=0.05,
            idle_unload_s=0.0,
            log_fn=record_log,
        )
        server = EmbedHTTPServer((LOOPBACK_HOST, 0), svc)
        port = server.server_address[1]
        threading.Thread(target=server.serve_forever, daemon=True).start()

        try:
            health = get_health(port)
            assert health["loaded"] is False and health["requests"] == 0, health

            # Order, dedupe and grouping: the repeated text is computed once, order is kept.
            sentinel = "SECRET_SENTINEL_DO_NOT_LOG"
            a = f"{sentinel} alpha"
            b = "bravo charlie delta echo"
            resp = post_json(
                f"http://127.0.0.1:{port}/api/embed",
                {"model": "bge-m3", "input": [a, b, a]},
            )
            assert resp["model"] == "bge-m3", resp
            assert len(resp["embeddings"]) == 3, resp
            assert resp["embeddings"][0] == resp["embeddings"][2], "repeated text must share one vector"
            assert backend.calls == [{"count": 2, "padded_len": 16}], backend.calls

            single = post_json(
                f"http://127.0.0.1:{port}/api/embed", {"model": "bge-m3", "input": "single"}
            )
            assert len(single["embeddings"]) == 1, single

            health = get_health(port)
            assert health["loaded"] is True and health["requests"] == 2, health
            assert health["texts"] == 4 and health["tokens"] > 0 and health["busy_ms"] > 0, health

            # One instance per model: a second lock or a second bind is refused.
            lock2 = InstanceLock(lock_path)
            refused = False
            try:
                lock2.acquire(port=port)
            except RuntimeError:
                refused = True
            assert refused, "second PID lock acquisition must fail"

            port_refused = False
            try:
                dup = EmbedHTTPServer((LOOPBACK_HOST, port), svc)
                dup.server_close()
            except OSError:
                port_refused = True
            assert port_refused, "second bind on same port must fail"

            # Hold file pauses and resumes.
            with open(hold_path, "w", encoding="utf-8") as fh:
                fh.write("hold\n")
            held = {}
            done = threading.Event()

            def run_held():
                try:
                    held["resp"] = post_json(
                        f"http://127.0.0.1:{port}/api/embed",
                        {"model": "bge-m3", "input": ["held text"]},
                    )
                except Exception as exc:
                    held["err"] = exc
                finally:
                    done.set()

            threading.Thread(target=run_held, daemon=True).start()
            assert not done.wait(0.2), "request must pause while hold file exists"
            os.remove(hold_path)
            assert done.wait(2.0), "request must resume once hold file is removed"
            assert "resp" in held and len(held["resp"]["embeddings"]) == 1, held

            # A text over 8192 tokens is a 400 naming its position, never truncated.
            huge = " ".join(["word"] * (MAX_TEXT_TOKENS + 1))
            too_long = False
            try:
                post_json(
                    f"http://127.0.0.1:{port}/api/embed",
                    {"model": "bge-m3", "input": ["short text", huge]},
                )
            except RuntimeError as exc:
                too_long = "HTTP 400" in str(exc) and "position 1" in str(exc)
            assert too_long, "oversized text must fail with HTTP 400 and its position"

            # Privacy: logs contain counts and times only, never texts.
            joined = "\n".join(logs)
            assert sentinel not in joined, "input text leaked into logs"
            assert "bravo" not in joined, "input text leaked into logs"
            assert "held text" not in joined, "input text leaked into logs"
        finally:
            svc.stop_event.set()
            server.shutdown()
            server.server_close()
            lock1.release()

        lock3 = InstanceLock(lock_path)
        lock3.acquire(port=0)
        lock3.release()

    # Grouping: sorted by length, batches under the padded-token budget, order preserved.
    grouping_backend = FakeBackend(dims=8)
    grouping_svc = EmbedService(
        grouping_backend, idle_unload_s=0.0, batch_tokens=32, log_fn=record_log
    )
    try:
        lengths = [3, 5, 9, 20]
        inputs = [" ".join(["w"] * (n - 2)) for n in lengths]
        out = grouping_svc.embed_texts(inputs)
        assert len(out) == 4
        assert grouping_backend.calls == [
            {"count": 2, "padded_len": 16},
            {"count": 1, "padded_len": 16},
            {"count": 1, "padded_len": 32},
        ], grouping_backend.calls

        direct = FakeBackend(dims=8)
        for n, text in zip(lengths, inputs):
            ids = direct.tokenize(text)
            padded = pad_to_multiple(len(ids))
            expected = direct.predict(
                [ids + [0] * (padded - len(ids))], [[1] * len(ids) + [0] * (padded - len(ids))]
            )[0]
            assert out[inputs.index(text)] == expected, "output order must follow the request"

        many_backend = FakeBackend(dims=4)
        many_svc = EmbedService(
            many_backend, idle_unload_s=0.0, batch_tokens=16384, log_fn=record_log
        )
        try:
            many = [f"row {i}" for i in range(300)]
            vecs = many_svc.embed_texts(many)
            assert len(vecs) == 300
            assert max(c["count"] for c in many_backend.calls) <= 256, many_backend.calls
            assert sum(c["count"] for c in many_backend.calls) == 300, many_backend.calls
        finally:
            many_svc.request_stop()
    finally:
        grouping_svc.request_stop()

    # Repeated texts in every position: each answer equals the vector of that text asked
    # alone, and each distinct text is computed once. Round 1 indexed `vectors` with a
    # request position, so [a, a, b] raised IndexError; these cases keep it fixed.
    dedupe_backend = FakeBackend(dims=8)
    dedupe_svc = EmbedService(
        dedupe_backend, idle_unload_s=0.0, batch_tokens=16384, log_fn=record_log
    )
    try:
        a = "amber cedar"
        b = "birch dune"
        c = "cobalt elm"
        alone = {text: dedupe_svc.embed_texts([text])[0] for text in (a, b, c)}
        for request, distinct in (
            ([a, b, a], 2),
            ([a, a, b], 2),
            ([a, a, b, c], 3),
            ([a, b, b, a, c], 3),
        ):
            dedupe_backend.calls = []
            out = dedupe_svc.embed_texts(request)
            assert len(out) == len(request), (request, len(out))
            for pos, text in enumerate(request):
                assert out[pos] == alone[text], (
                    f"{request} position {pos} does not match the text asked alone"
                )
            computed = sum(call["count"] for call in dedupe_backend.calls)
            assert computed == distinct, (
                f"{request} computed {computed} texts, expected {distinct}"
            )

        # The 400 still names the position in the request when repeated texts come first.
        huge = " ".join(["word"] * (MAX_TEXT_TOKENS + 1))
        try:
            dedupe_svc.embed_texts([a, a, huge])
        except ValueError as exc:
            assert "position 2" in str(exc), str(exc)
        else:
            raise AssertionError("a text over the limit with repeats before it must be a 400")
    finally:
        dedupe_svc.request_stop()

    # _layernorm must delegate to mx.fast.layer_norm in one call, never recompute in
    # float16; a fake mx that only records calls proves it.
    class RecordingFast:
        def __init__(self):
            self.calls = []

        def layer_norm(self, x, weight, bias, eps):
            self.calls.append((x, weight, bias, eps))
            return "fast-layernorm-result"

    class RecordingMx:
        def __init__(self):
            self.fast = RecordingFast()

    ln_backend = MlxBackend.__new__(MlxBackend)
    ln_backend.mx = RecordingMx()
    w = object()
    bias = object()
    ln_backend.weights = {"probe.LayerNorm.weight": w, "probe.LayerNorm.bias": bias}
    x = object()
    ln_result = ln_backend._layernorm(x, "probe.LayerNorm", 1e-5)
    assert ln_result == "fast-layernorm-result", ln_result
    assert ln_backend.mx.fast.calls == [(x, w, bias, 1e-5)], ln_backend.mx.fast.calls

    # _load refuses to start when fast.layer_norm or the cache limit call is missing;
    # the gate takes the mx and nn modules so fakes can prove each refusal.
    class FakeFastNoLayerNorm:
        @staticmethod
        def scaled_dot_product_attention(*args, **kwargs):
            return None

    class FakeFastComplete:
        @staticmethod
        def scaled_dot_product_attention(*args, **kwargs):
            return None

        @staticmethod
        def layer_norm(*args, **kwargs):
            return None

    class FakeNn:
        @staticmethod
        def gelu_approx(value):
            return value

    class FakeMx:
        def __init__(self, fast, cache_limit=True):
            self.fast = fast
            if cache_limit:
                self.set_cache_limit = lambda nbytes: None
            else:
                self.metal = object()

    def refuses(mx_mod, nn_mod, needle):
        try:
            require_mlx_features(mx_mod, nn_mod)
        except RuntimeError as exc:
            assert needle in str(exc), str(exc)
        else:
            raise AssertionError(f"expected a refusal mentioning {needle}")

    refuses(FakeMx(FakeFastNoLayerNorm()), FakeNn(), "layer_norm")
    refuses(FakeMx(FakeFastComplete(), cache_limit=False), FakeNn(), "set_cache_limit")
    applied = []
    mx_ok = FakeMx(FakeFastComplete())
    mx_ok.set_cache_limit = applied.append
    require_mlx_features(mx_ok, FakeNn())
    assert applied == [CACHE_LIMIT_BYTES], applied

    # Idle unload: the model leaves memory after --idle-unload-s without work.
    idle_backend = FakeBackend(dims=4)
    idle_svc = EmbedService(
        idle_backend, idle_unload_s=0.2, log_fn=record_log
    )
    try:
        idle_svc.embed_texts(["idle one"])
        assert idle_backend.loaded, "model must load on the first request"
        deadline = time.monotonic() + 3.0
        while idle_backend.loaded and time.monotonic() < deadline:
            time.sleep(0.05)
        assert not idle_backend.loaded, "model must unload after the idle time"
        health = idle_svc.health()
        assert health["loaded"] is False and health["active_gb"] == 0.0, health
    finally:
        idle_svc.request_stop()

    never_backend = FakeBackend(dims=4)
    never_svc = EmbedService(never_backend, idle_unload_s=0.0, log_fn=record_log)
    try:
        never_svc.embed_texts(["keep me"])
        time.sleep(0.3)
        assert never_backend.loaded, "idle-unload-s 0 must never unload"
    finally:
        never_svc.request_stop()

    # SIGTERM finishes the running batch, then stops before the next one.
    sig_backend = FakeBackend(dims=4, delay_s=0.3)
    sig_svc = EmbedService(sig_backend, idle_unload_s=0.0, log_fn=record_log)
    result = {}
    previous_handler = signal.getsignal(signal.SIGTERM)

    def on_sigterm(signum, frame):
        sig_svc.request_stop()

    try:
        signal.signal(signal.SIGTERM, on_sigterm)
        worker = threading.Thread(
            target=lambda: result.update(vecs=sig_svc.embed_texts(["first text", "second text"])),
            daemon=True,
        )
        worker.start()
        assert sig_backend.entered.wait(2.0), "batch did not start"
        os.kill(os.getpid(), signal.SIGTERM)
        worker.join(5.0)
        assert not worker.is_alive(), "SIGTERM left the batch running"
        assert len(result.get("vecs", [])) == 2, "the running batch must finish before shutdown"
        assert sig_svc.stop_event.is_set(), "SIGTERM must ask the service to stop"
    finally:
        signal.signal(signal.SIGTERM, previous_handler)
        sig_svc.request_stop()

    # A backend that drops or corrupts a vector is an error, never a silent default.
    class ShortBackend(FakeBackend):
        def predict(self, ids_rows, mask_rows):
            vectors = super().predict(ids_rows, mask_rows)
            return vectors[: max(0, len(vectors) - 1)]

    class NonFiniteBackend(FakeBackend):
        def predict(self, ids_rows, mask_rows):
            vectors = super().predict(ids_rows, mask_rows)
            if vectors:
                vectors[0][0] = float("nan")
            return vectors

    for broken in (ShortBackend(), NonFiniteBackend()):
        broken_svc = EmbedService(broken, idle_unload_s=0.0, log_fn=record_log)
        try:
            failed = False
            try:
                broken_svc.embed_texts(["one text", "two text"])
            except RuntimeError:
                failed = True
            assert failed, "a short or non-finite backend answer must raise, not pass silently"
        finally:
            broken_svc.request_stop()

    print(
        "self-test passed: order, length grouping, repeated text dedupe in every position, "
        "8192-token 400, layer_norm delegation, MLX feature gate, idle unload, "
        "hold-file pause/resume, single-instance lock, SIGTERM batch finish, "
        "backend failure detection, log privacy"
    )


def validate_model_folder(model_dir):
    if not os.path.isdir(model_dir):
        sys.stderr.write(f"error: model folder not found: {model_dir}\n")
        sys.exit(1)
    for name in REQUIRED_MODEL_FILES:
        if not os.path.isfile(os.path.join(model_dir, name)):
            sys.stderr.write(f"error: model folder {model_dir} is missing {name}\n")
            sys.exit(1)


def main():
    parser = argparse.ArgumentParser(
        description="Ollama-compatible MLX (Metal GPU) embedding server for bge-m3."
    )
    parser.add_argument(
        "--model", help="Folder with config.json, model.safetensors and tokenizer.json"
    )
    parser.add_argument(
        "--port", type=int, default=DEFAULT_PORT, help="Loopback TCP port on 127.0.0.1"
    )
    parser.add_argument(
        "--model-name", default="bge-m3", help="Model name reported in responses"
    )
    parser.add_argument(
        "--hold-file", action="append", default=[], help="Pause while this file exists (repeatable)"
    )
    parser.add_argument(
        "--batch-tokens",
        type=int,
        default=16384,
        help="Padded-token budget of one batch (default 16384)",
    )
    parser.add_argument(
        "--idle-unload-s",
        type=float,
        default=300.0,
        help="Unload the model after this many idle seconds; 0 = never (default 300)",
    )
    parser.add_argument(
        "--verify-url",
        default="",
        help="Ollama /api/embed URL to compare vector spaces against, then exit",
    )
    parser.add_argument(
        "--verify-texts", default="", help="File with one invented text per line for --verify-url"
    )
    parser.add_argument(
        "--self-test", action="store_true", help="Run the built-in self-test without MLX"
    )
    args = parser.parse_args()

    if not (0 <= args.port <= 65535):
        parser.error("--port must be between 0 and 65535")
    if args.batch_tokens <= 0:
        parser.error("--batch-tokens must be a positive number")
    if args.idle_unload_s < 0:
        parser.error("--idle-unload-s must be 0 or more")

    if args.self_test:
        run_self_test()
        return

    if not args.model:
        parser.error("--model is required unless --self-test is set")

    model_dir = os.path.abspath(args.model)
    validate_model_folder(model_dir)

    if args.verify_url:
        if not is_loopback_url(args.verify_url):
            sys.stderr.write("error: --verify-url must point at a loopback address\n")
            sys.exit(1)
        try:
            code = run_verify(args, model_dir)
        except Exception as exc:
            sys.stderr.write(f"error: verify failed: {exc}\n")
            sys.exit(1)
        sys.exit(code)

    lock = InstanceLock(model_dir + ".pid.lock")
    try:
        lock.acquire(port=args.port)
    except RuntimeError as exc:
        sys.stderr.write(f"error: {exc}\n")
        sys.exit(1)

    backend = MlxBackend(model_dir)
    svc = EmbedService(
        backend,
        model_name=args.model_name,
        hold_files=args.hold_file,
        idle_unload_s=args.idle_unload_s,
        batch_tokens=args.batch_tokens,
    )
    server = None
    try:
        server = EmbedHTTPServer((LOOPBACK_HOST, args.port), svc)

        def on_sigterm(signum, frame):
            svc.request_stop()
            threading.Thread(target=server.shutdown, daemon=True).start()

        signal.signal(signal.SIGTERM, on_sigterm)
        sys.stderr.write(
            f"[mlx-embed] listening on {LOOPBACK_HOST}:{args.port} model={args.model_name} "
            f"batch_tokens={args.batch_tokens} idle_unload_s={args.idle_unload_s}\n"
        )
        sys.stderr.flush()
        server.serve_forever()
    except OSError as exc:
        sys.stderr.write(f"error: cannot bind {LOOPBACK_HOST}:{args.port}: {exc}\n")
        sys.exit(1)
    except KeyboardInterrupt:
        pass
    finally:
        svc.request_stop()
        svc.wait_idle(120.0)
        if server is not None:
            server.server_close()
        backend.unload()
        lock.release()


if __name__ == "__main__":
    main()
