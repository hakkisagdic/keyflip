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
import socket
import socketserver
import sys
import tempfile
import threading
import time
import traceback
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
# float16 is fast; float32 is for a machine where a text's vector depends on the other texts of its batch.
PRECISIONS = ("float16", "float32")
# --double-check: two passes of one text agree at this cosine; a text that never agrees with itself in
# DOUBLE_CHECK_PASSES passes gets no vector (the request fails) rather than a wrong one.
DOUBLE_CHECK_COSINE = 0.9999
DOUBLE_CHECK_PASSES = 5
REQUIRED_MODEL_FILES = ("config.json", "model.safetensors", "tokenizer.json")
# Largest body keyflip sends: at most 512 texts a request (conv.embedBatch and --embed-batch
# stop at 512, src/config.js and src/cli.js), each cut to 6000 UTF-16 units
# (EMBED_MAX_CHARS, src/convindex.js); JSON writes one unit as at most 6 bytes (\uXXXX), so
# 512 * 6000 * 6 = 18,432,000 bytes plus framing. 32 MiB leaves about 80 % room.
MAX_BODY_BYTES = 32 * 1024 * 1024
# Every socket read and write of one request gives up after this many seconds, so a client
# that announces more body than it sends, or never reads the answer, frees its thread.
REQUEST_IO_TIMEOUT_S = 30.0
# After SIGTERM the server waits at most this long for open requests to write their answer.
DRAIN_LIMIT_S = 120.0
# Buffer cache and memory calls: MLX moved them from mlx.core.metal to mlx.core; both are
# looked up through mlx_memory_fn.
MLX_MEMORY_CALLS = ("set_cache_limit", "clear_cache", "get_active_memory")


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
        data = resp["data"]
        # OpenAI shape: every item names its input by `index`. A boolean, a float, a
        # missing, repeated or out-of-range index would put a vector next to the wrong
        # text and the comparison would measure nothing, so any of them is an error.
        embs = [None] * len(data)
        seen = set()
        for pos, item in enumerate(data):
            if not isinstance(item, dict):
                raise RuntimeError(f"endpoint data item {pos} is not an object")
            idx = item.get("index")
            if isinstance(idx, bool) or not isinstance(idx, int):
                raise RuntimeError(
                    f"endpoint data item {pos} has index {idx!r}; expected a whole number"
                )
            if not 0 <= idx < len(data):
                raise RuntimeError(
                    f"endpoint data item {pos} has index {idx}, outside 0..{len(data) - 1}"
                )
            if idx in seen:
                raise RuntimeError(f"endpoint data index {idx} appears more than once")
            seen.add(idx)
            embs[idx] = item.get("embedding")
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


def same_vector(a, b):
    """True when two passes of one text agree; NaN or infinity agrees with nothing."""
    try:
        return cosine(a, b) >= DOUBLE_CHECK_COSINE
    except RuntimeError:
        return False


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
        # Real token count of every row of every batch, in the order the rows were sent.
        self.batch_lengths = []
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

    def predict(self, ids_rows, mask_rows):
        self.entered.set()
        if self.delay_s:
            time.sleep(self.delay_s)
        self.entered.clear()
        with self._lock:
            self.calls.append({"count": len(ids_rows), "padded_len": len(ids_rows[0])})
            self.batch_lengths.append([sum(mask) for mask in mask_rows])
        out = []
        for ids, mask in zip(ids_rows, mask_rows):
            # Padding is masked out, so a text's vector does not depend on its batch.
            raw = [0.0] * self.dims
            for pos, (tid, keep) in enumerate(zip(ids, mask)):
                if keep:
                    raw[(tid + pos) % self.dims] += 1.0
            norm = math.sqrt(sum(x * x for x in raw)) or 1.0
            out.append([x / norm for x in raw])
        return out


def mlx_memory_fn(mx, name):
    """Return mx.<name>, else mx.metal.<name> (MLX before the move), else None."""
    fn = getattr(mx, name, None)
    if not callable(fn):
        fn = getattr(getattr(mx, "metal", None), name, None)
    return fn if callable(fn) else None


# Every MLX function the server calls besides plain array ops, with the reason it matters.
MLX_REQUIRED_FUNCTIONS = (
    (
        "mlx.nn.gelu_approx",
        "the tanh GELU replacement is gone and vectors would leave the Ollama vector space",
    ),
    ("mlx.fast.scaled_dot_product_attention", "the attention of every layer uses it"),
    (
        "mlx.fast.layer_norm",
        "the float16 layernorm would overflow and every layer would add error",
    ),
) + tuple(
    (f"mlx.core.{name}", "the buffer cache and memory report use it")
    for name in MLX_MEMORY_CALLS
)


def missing_mlx_functions(mx, nn):
    fast = getattr(mx, "fast", None)
    missing = []
    for label, reason in MLX_REQUIRED_FUNCTIONS:
        if label == "mlx.nn.gelu_approx":
            present = callable(getattr(nn, "gelu_approx", None))
        elif label.startswith("mlx.fast."):
            present = callable(getattr(fast, label[len("mlx.fast.") :], None))
        else:
            present = mlx_memory_fn(mx, label[len("mlx.core.") :]) is not None
        if not present:
            if label.startswith("mlx.core."):
                name = label[len("mlx.core.") :]
                label = f"{label} (and mlx.core.metal.{name})"
            missing.append((label, reason))
    return missing


def require_mlx_features(mx, nn):
    """Refuse to start when this MLX build lacks a function the server depends on.

    The checks take the modules as arguments so the self-test can pass fakes. main()
    calls this before the server listens and _load calls it again before any weight is
    read; both apply the buffer cache limit. MLX otherwise keeps every freed buffer, so
    batches of different lengths never fit the old ones and the process grows without
    bound. The error is one line that names every missing function.
    """
    missing = missing_mlx_functions(mx, nn)
    if missing:
        names = ", ".join(label for label, _ in missing)
        reasons = "; ".join(f"{label}: {reason}" for label, reason in missing)
        raise RuntimeError(f"MLX is missing {names}; refusing to start ({reasons})")
    mlx_memory_fn(mx, "set_cache_limit")(CACHE_LIMIT_BYTES)


def clear_exception_frames(exc):
    """Drop the local variables of every finished frame of exc and of its causes."""
    seen = set()
    while exc is not None and id(exc) not in seen:
        seen.add(id(exc))
        traceback.clear_frames(exc.__traceback__)
        exc = exc.__cause__ or exc.__context__


def import_mlx():
    """Import mlx.core and mlx.nn only: no weight, no tokenizer, no Metal work."""
    import mlx.core as mx
    import mlx.nn as nn

    return mx, nn


def check_mlx_at_start():
    """Run the feature check before the server listens; raise RuntimeError on any gap."""
    try:
        mx, nn = import_mlx()
    except Exception as exc:
        raise RuntimeError(f"cannot import MLX: {type(exc).__name__}: {exc}") from exc
    require_mlx_features(mx, nn)


class MlxBackend:
    """Lazy MLX XLM-RoBERTa encoder loaded from a local model folder."""

    def __init__(self, model_dir, log_fn=None, precision="float16"):
        if precision not in PRECISIONS:
            raise ValueError(f"unknown precision {precision!r}")
        self.precision = precision
        # Nothing is downloaded: the folder on disk is the only source of weights.
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"
        self.model_dir = model_dir
        self.log_fn = log_fn or (lambda msg: print(msg, file=sys.stderr, flush=True))
        self.loaded = False
        self.mx = None
        self.nn = None
        self.weights = {}
        self.config = {}
        self.tokenizer = None
        self.pad_token_id = 1
        self._load_lock = threading.Lock()
        self._missing_logged = set()

    def _memory_call(self, name, *args):
        """Call mx.<name> or mx.metal.<name>; log once and return None when neither exists."""
        fn = mlx_memory_fn(self.mx, name) if self.mx is not None else None
        if fn is None:
            if name not in self._missing_logged:
                self._missing_logged.add(name)
                self.log_fn(f"[mlx-embed] MLX has neither mx.{name} nor mx.metal.{name}")
            return None
        return fn(*args)

    def _clear_cache(self):
        try:
            self._memory_call("clear_cache")
        except Exception as exc:
            self.log_fn(f"[mlx-embed] clearing the MLX buffer cache failed ({type(exc).__name__})")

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

        mx, nn = import_mlx()

        # We compute the tanh form of GELU in every layer instead of the exact form.
        # Ollama's engine (llama.cpp) uses tanh GELU; using the same form keeps our
        # vectors in the space that --verify-url measures against Ollama.
        # If a future MLX drops the method we replace, refuse to start instead of
        # silently computing another form. The same gate covers the higher-precision
        # layer_norm and the buffer cache calls, and applies the limit before any weight
        # is read so freed buffers are reused instead of kept. main() ran it once already.
        require_mlx_features(mx, nn)
        self.mx = mx
        self.nn = nn

        try:
            state = self._read_model(mx)
        except BaseException as exc:
            # The traceback keeps the frames of _read_model alive and with them every array
            # it loaded; clear them, then give the freed buffers back to the system.
            clear_exception_frames(exc)
            self.weights = {}
            self.tokenizer = None
            self.loaded = False
            self._clear_cache()
            raise
        self.weights, self.config, self.tokenizer, self.pad_token_id = state
        self.loaded = True

    def _read_model(self, mx):
        from tokenizers import Tokenizer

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
                weights[name] = value.astype(getattr(mx, self.precision))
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

        return weights, config, tokenizer, int(config["pad_token_id"])

    def unload(self):
        if not self.loaded:
            return
        self.weights = {}
        self.tokenizer = None
        self.loaded = False
        self._clear_cache()

    def active_gb(self):
        """GB in use by MLX; None when MLX cannot say (never a made-up 0)."""
        if not self.loaded or self.mx is None:
            return 0.0
        try:
            active = self._memory_call("get_active_memory")
        except Exception as exc:
            self.log_fn(f"[mlx-embed] reading MLX active memory failed ({type(exc).__name__})")
            return None
        if active is None:
            return None
        return round(float(active) / 1e9, 3)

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
        dtype = getattr(mx, self.precision)
        mask_bool = mx.array(mask_rows, dtype=dtype)
        additive_mask = mx.where(
            mask_bool[:, None, None, :] > 0,
            mx.array(0.0, dtype=dtype),
            mx.array(-65504.0, dtype=dtype),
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
        double_check=False,
    ):
        self.backend = backend
        self.double_check = bool(double_check)
        self.recomputed = 0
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
        self._inflight = 0
        self._inflight_cond = threading.Condition()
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

    def request_started(self):
        """Count one HTTP connection until its answer is written or has failed."""
        with self._inflight_cond:
            self._inflight += 1

    def request_finished(self):
        with self._inflight_cond:
            self._inflight -= 1
            self._inflight_cond.notify_all()

    def open_requests(self):
        with self._inflight_cond:
            return self._inflight

    def wait_idle(self, timeout=DRAIN_LIMIT_S):
        """Wait until no batch runs and every open request has written its answer.

        Returns False when `timeout` seconds pass first; the caller then exits anyway.
        """
        deadline = time.monotonic() + timeout
        with self._inflight_cond:
            while self._inflight or self._active:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    return False
                # _active changes without a notify (direct embed_texts calls), so poll it.
                self._inflight_cond.wait(min(remaining, 0.02))
            return True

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
            "precision": getattr(self.backend, "precision", None),
            "double_check": self.double_check,
            "recomputed": self.recomputed,
            "max_text_tokens": self.max_text_tokens,
        }

    def _predict(self, ids_rows, mask_rows):
        """One batch. With double_check every row is computed until two passes agree.

        On one Mac about 1 % of the vectors of a long run were wrong, a different few each time, and
        the same request gave the right ones when it was sent again (FAB-4935). The cause is not known,
        so the check does not depend on it: a wrong vector does not repeat, two passes tell it apart.
        """
        results = self.backend.predict(ids_rows, mask_rows)
        if not self.double_check:
            return results
        seen = [[vec] for vec in results]
        open_rows = list(range(len(results)))
        for number in range(1, DOUBLE_CHECK_PASSES):
            again = self.backend.predict(
                [ids_rows[i] for i in open_rows], [mask_rows[i] for i in open_rows]
            )
            if len(again) != len(open_rows):
                raise RuntimeError(f"backend returned {len(again)} vectors for {len(open_rows)} inputs")
            left = []
            for i, vec in zip(open_rows, again):
                if any(same_vector(vec, old) for old in seen[i]):
                    results[i] = vec
                else:
                    seen[i].append(vec)
                    left.append(i)
            if number == 1:
                self.recomputed += len(left)
            open_rows = left
            if not open_rows:
                return results
        raise RuntimeError(
            f"{len(open_rows)} text(s) gave another vector in each of {DOUBLE_CHECK_PASSES} passes"
        )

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
                    results = self._predict(ids_rows, mask_rows)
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

    def __init__(
        self,
        server_address,
        service,
        io_timeout_s=REQUEST_IO_TIMEOUT_S,
        max_body_bytes=MAX_BODY_BYTES,
    ):
        self.service = service
        self.io_timeout_s = float(io_timeout_s)
        self.max_body_bytes = int(max_body_bytes)
        super().__init__(server_address, EmbedRequestHandler)

    # HTTPServer.server_bind also looks up a host name for the address. Nothing here uses the
    # name, and the lookup can hold the start for many seconds (seen on macOS).
    def server_bind(self):
        socketserver.TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address[:2]

    # Handler threads are daemon threads and die with the process, so the service counts
    # every connection from accept until its socket is closed; the SIGTERM drain waits for
    # that count, not only for the batch, so a computed answer still reaches its client.
    def process_request(self, request, client_address):
        self.service.request_started()
        try:
            super().process_request(request, client_address)
        except BaseException:
            self.service.request_finished()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.service.request_finished()


class EmbedRequestHandler(BaseHTTPRequestHandler):
    def setup(self):
        # StreamRequestHandler.setup applies self.timeout to the socket: every read and
        # write of this connection ends after it instead of blocking for ever.
        self.timeout = self.server.io_timeout_s
        super().setup()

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

    def _refuse_body(self, code, message):
        # The body was not read, so this connection cannot carry another request.
        self.close_connection = True
        self._send_json(code, {"error": message})

    def _read_body(self):
        """Return the request body, or None after an error answer was sent.

        The announced length is checked before a single byte is read: only ASCII digits,
        one value, at most max_body_bytes. A missing Content-Length reads nothing, which
        keeps the old answer (400 invalid JSON).
        """
        values = self.headers.get_all("Content-Length") or []
        if not values:
            return b""
        announced = {value.strip() for value in values}
        if len(announced) != 1:
            self._refuse_body(400, "conflicting Content-Length headers")
            return None
        text = announced.pop()
        if not (text.isascii() and text.isdigit()):
            self._refuse_body(400, "invalid Content-Length: expected a whole number of bytes")
            return None
        limit = self.server.max_body_bytes
        # Compare the digit count first: int() of thousands of digits is itself refused.
        if len(text) > len(str(limit)) or int(text) > limit:
            self._refuse_body(413, f"request body over the {limit} byte limit")
            return None
        remaining = int(text)
        deadline = time.monotonic() + self.server.io_timeout_s
        chunks = []
        try:
            while remaining > 0:
                if time.monotonic() > deadline:
                    raise TimeoutError("request body deadline passed")
                chunk = self.rfile.read1(min(remaining, 1 << 16))
                if not chunk:
                    self._log("[mlx-embed] client closed the connection before the whole body")
                    self.close_connection = True
                    return None
                chunks.append(chunk)
                remaining -= len(chunk)
        except (TimeoutError, socket.timeout):
            self._log("[mlx-embed] request body timed out")
            self._refuse_body(408, "request body shorter than Content-Length (timed out)")
            return None
        except OSError as exc:
            self._log(f"[mlx-embed] client disconnected before request ({type(exc).__name__})")
            self.close_connection = True
            return None
        return b"".join(chunks)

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
        raw = self._read_body()
        if raw is None:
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
            self._log("[mlx-embed] shutdown requested; request not computed")
            self._send_json(503, {"error": "server is shutting down; request not computed"})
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


def batch_effect(service, texts, together):
    """Cosine of every text's vector in its batch to the vector of the same text sent alone.

    Padding is masked out, so all of them must be 1 up to rounding. A lower one means that the
    arithmetic of this machine lets the other rows of a batch change a row.
    """
    return [cosine(vec, service.embed_texts([text])[0]) for text, vec in zip(texts, together)]


def run_verify(args, model_dir):
    backend = MlxBackend(model_dir, precision=args.precision)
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
        batch_min = min(batch_effect(service, texts, local))
        result = {
            "count": count,
            "median": round(median, 6),
            "min": round(minimum, 6),
            "below_0.9999": below,
            "batch_min": round(batch_min, 6),
            "precision": args.precision,
        }
        print(json.dumps(result))
        if median < 0.99999 or minimum < 0.9995 or batch_min < 0.9995:
            return 1
        return 0
    finally:
        service.request_stop()
        backend.unload()


# ---- self-test helpers: no MLX, no model file, no network beyond 127.0.0.1 port 0 ----

# Written into a temp folder as the package `mlx` for child processes. FAKE_MLX_MISSING
# names functions (as in MLX_REQUIRED_FUNCTIONS) to leave out; load() leaves a marker so a
# test can prove that the start check never reads weights.
FAKE_MLX_CORE = '''
import os
_missing = set(filter(None, os.environ.get("FAKE_MLX_MISSING", "").split(",")))


class _Fast:
    pass


fast = _Fast()
for _name in ("scaled_dot_product_attention", "layer_norm"):
    if "mlx.fast." + _name not in _missing:
        setattr(fast, _name, lambda *args, **kwargs: None)


def _memory(*args):
    return 0


for _name in ("set_cache_limit", "clear_cache", "get_active_memory"):
    if "mlx.core." + _name not in _missing:
        globals()[_name] = _memory


def load(path):
    marker = os.environ.get("FAKE_MLX_LOAD_MARKER")
    if marker:
        open(marker, "w").close()
    raise RuntimeError("fake mlx holds no weights")
'''

FAKE_MLX_NN = '''
import os
if "mlx.nn.gelu_approx" not in os.environ.get("FAKE_MLX_MISSING", "").split(","):
    def gelu_approx(value):
        return value
'''

# Runs the real main() in a child process with FakeBackend in place of MlxBackend, so the
# process really exits after SIGTERM and its daemon threads really die with it.
CHILD_SERVE_FAKE = '''
import importlib.util, sys
path, model_dir, marker, dims, delay = sys.argv[1:6]
spec = importlib.util.spec_from_file_location("mlxserver_child", path)
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


class Backend(m.FakeBackend):
    def predict(self, ids_rows, mask_rows):
        open(marker, "w").close()
        return super().predict(ids_rows, mask_rows)


m.MlxBackend = lambda model_dir, precision: Backend(dims=int(dims), delay_s=float(delay))
sys.argv = [path, "--model", model_dir, "--port", "0", "--idle-unload-s", "0"]
m.main()
'''


def _st_fake_mlx(missing=(), metal_only=False):
    """In-process fake mx and nn; returns (mx, nn, calls of the memory functions)."""
    import types

    calls = []
    fast = types.SimpleNamespace()
    for name in ("scaled_dot_product_attention", "layer_norm"):
        if f"mlx.fast.{name}" not in missing:
            setattr(fast, name, lambda *args, **kwargs: None)
    mx = types.SimpleNamespace(fast=fast)
    holder = mx
    if metal_only:
        holder = types.SimpleNamespace()
        mx.metal = holder
    for name in MLX_MEMORY_CALLS:
        if f"mlx.core.{name}" not in missing:
            setattr(holder, name, (lambda n: lambda *args: calls.append((n,) + args) or 0)(name))
    nn = types.SimpleNamespace()
    if "mlx.nn.gelu_approx" not in missing:
        nn.gelu_approx = lambda value: value
    return mx, nn, calls


def _st_with_fake_mlx_modules(mx, nn, fn):
    """Run fn with mx, nn and an empty tokenizers module installed as imports."""
    import types

    keys = ("mlx", "mlx.core", "mlx.nn", "tokenizers")
    saved = {key: sys.modules.get(key) for key in keys}
    package = types.ModuleType("mlx")
    package.__path__ = []
    package.core = mx
    package.nn = nn
    tokenizers = types.ModuleType("tokenizers")
    tokenizers.Tokenizer = object
    sys.modules.update({"mlx": package, "mlx.core": mx, "mlx.nn": nn, "tokenizers": tokenizers})
    try:
        return fn()
    finally:
        for key, value in saved.items():
            if value is None:
                sys.modules.pop(key, None)
            else:
                sys.modules[key] = value


def _st_model_folder(root):
    model_dir = os.path.join(root, "model")
    os.makedirs(model_dir, exist_ok=True)
    config = {"hidden_size": 8, "num_attention_heads": 2, "num_hidden_layers": 1, "pad_token_id": 1}
    with open(os.path.join(model_dir, "config.json"), "w", encoding="utf-8") as fh:
        json.dump(config, fh)
    for name in ("model.safetensors", "tokenizer.json"):
        open(os.path.join(model_dir, name), "w").close()
    return model_dir


def _st_child_env(root, **extra):
    fake = os.path.join(root, "fake-mlx")
    package = os.path.join(fake, "mlx")
    if not os.path.isdir(package):
        os.makedirs(package)
        for name, text in (("__init__.py", ""), ("core.py", FAKE_MLX_CORE), ("nn.py", FAKE_MLX_NN)):
            with open(os.path.join(package, name), "w", encoding="utf-8") as fh:
                fh.write(text)
    env = dict(os.environ)
    env["PYTHONPATH"] = fake + (os.pathsep + env["PYTHONPATH"] if env.get("PYTHONPATH") else "")
    env.update(extra)
    return env


def _st_grouping(record_log):
    # Unsorted lengths and a repeated text: the batches must come from the sort by length,
    # and every answer must be the vector of the text in that position.
    backend = FakeBackend(dims=64)
    svc = EmbedService(backend, idle_unload_s=0.0, batch_tokens=32, log_fn=record_log)
    try:

        def text_of(tokens, offset):
            count = len(INVENTED_WORDS)
            return " ".join(INVENTED_WORDS[(offset + j) % count] for j in range(tokens - 2))

        t20, t3, t9, t5 = text_of(20, 0), text_of(3, 5), text_of(9, 9), text_of(5, 17)
        inputs = [t20, t3, t9, t5, t3]
        out = svc.embed_texts(inputs)
        assert backend.batch_lengths == [[3, 5], [9], [20]], backend.batch_lengths
        assert backend.calls == [
            {"count": 2, "padded_len": 16},
            {"count": 1, "padded_len": 16},
            {"count": 1, "padded_len": 32},
        ], backend.calls

        direct = FakeBackend(dims=64)
        for pos, text in enumerate(inputs):
            ids = direct.tokenize(text)
            pad = pad_to_multiple(len(ids)) - len(ids)
            expected = direct.predict([ids + [0] * pad], [[1] * len(ids) + [0] * pad])[0]
            assert out[pos] == expected, f"position {pos} holds the vector of another text"
        assert len({tuple(vec) for vec in out}) == 4, "four distinct texts need four vectors"
    finally:
        svc.request_stop()


def _st_mlx_features():
    labels = [label for label, _ in MLX_REQUIRED_FUNCTIONS]
    assert len(labels) == 6, labels
    names = [label.rsplit(".", 1)[1] for label in labels]
    for label, name in zip(labels, names):
        mx, nn, calls = _st_fake_mlx(missing=(label,))
        try:
            require_mlx_features(mx, nn)
        except RuntimeError as exc:
            message = str(exc)
            assert name in message and "\n" not in message, message
            for other in names:
                assert other == name or other not in message, (name, message)
        else:
            raise AssertionError(f"a missing {label} must refuse the start")
        assert calls == [], "no cache limit may be set when the check refuses"

    both = _st_fake_mlx(missing=("mlx.fast.layer_norm", "mlx.core.clear_cache"))
    try:
        require_mlx_features(both[0], both[1])
    except RuntimeError as exc:
        assert "layer_norm" in str(exc) and "clear_cache" in str(exc), str(exc)
    else:
        raise AssertionError("two missing functions must refuse the start")

    for metal_only in (False, True):
        mx, nn, calls = _st_fake_mlx(metal_only=metal_only)
        require_mlx_features(mx, nn)
        assert calls == [("set_cache_limit", CACHE_LIMIT_BYTES)], (metal_only, calls)


def _st_mlx_memory_calls():
    # unload() and active_gb() use the same mx / mx.metal lookup as the check.
    with tempfile.TemporaryDirectory(prefix="mlx-embed-mem-") as tmp:
        for metal_only in (False, True):
            mx, _nn, calls = _st_fake_mlx(metal_only=metal_only)
            backend = MlxBackend(tmp)
            backend.log_fn = lambda line: None
            backend.mx = mx
            backend.loaded = True
            assert backend.active_gb() == 0.0, backend.active_gb()
            backend.unload()
            assert ("clear_cache",) in calls, (metal_only, calls)
            assert not backend.loaded

        lines = []
        mx, _nn, calls = _st_fake_mlx(missing=tuple(f"mlx.core.{n}" for n in MLX_MEMORY_CALLS))
        backend = MlxBackend(tmp)
        backend.log_fn = lines.append
        backend.mx = mx
        for _ in range(2):
            backend.loaded = True
            assert backend.active_gb() is None, "an unknown memory figure is not 0"
            backend.unload()
            assert not backend.loaded
        cache_lines = [line for line in lines if "clear_cache" in line]
        assert len(cache_lines) == 1, lines

        def failing_clear():
            raise RuntimeError("metal device lost")

        lines.clear()
        backend.mx = mx
        mx.clear_cache = failing_clear
        backend.loaded = True
        backend.unload()
        assert not backend.loaded and any("clear" in line for line in lines), lines


def _st_load_failure_releases():
    # _load fails half way through the weights: what it read is released and the MLX
    # cache is cleared, and the error still reaches the caller.
    import gc
    import weakref

    class FakeArray:
        def __init__(self, convertible):
            self.convertible = convertible

        def astype(self, dtype):
            if not self.convertible:
                raise TypeError("not a float array")
            return FakeArray(True)

    refs = []

    def load(path):
        arrays = {
            "embeddings.word_embeddings.weight": FakeArray(True),
            "embeddings.position_embeddings.weight": FakeArray(True),
            "encoder.layer.0.attention.self.query.weight": FakeArray(False),
        }
        refs.extend(weakref.ref(value) for value in arrays.values())
        return arrays

    mx, nn, calls = _st_fake_mlx()
    mx.load = load
    mx.float16 = "float16"
    with tempfile.TemporaryDirectory(prefix="mlx-embed-load-") as tmp:
        backend = MlxBackend(_st_model_folder(tmp))
        backend.log_fn = lambda line: None

        def attempt():
            try:
                backend.ensure_loaded()
            except RuntimeError as exc:
                gc.collect()
                alive = [ref for ref in refs if ref() is not None]
                assert "not float" in str(exc), str(exc)
                assert not alive, f"{len(alive)} loaded arrays still held after the failure"
            else:
                raise AssertionError("a weight that is not float must fail the load")

        _st_with_fake_mlx_modules(mx, nn, attempt)
        assert len(refs) == 3, refs
        assert ("clear_cache",) in calls, calls
        assert not backend.loaded and backend.weights == {}, backend.weights


def _st_start_refuses_missing_mlx():
    import subprocess

    with tempfile.TemporaryDirectory(prefix="mlx-embed-start-") as tmp:
        model_dir = _st_model_folder(tmp)
        load_marker = os.path.join(tmp, "weights.loaded")
        for label in ("mlx.nn.gelu_approx", "mlx.core.clear_cache"):
            name = label.rsplit(".", 1)[1]
            env = _st_child_env(tmp, FAKE_MLX_MISSING=label, FAKE_MLX_LOAD_MARKER=load_marker)
            try:
                proc = subprocess.run(
                    [sys.executable, os.path.abspath(__file__), "--model", model_dir, "--port", "0"],
                    env=env,
                    capture_output=True,
                    text=True,
                    timeout=20,
                )
            except subprocess.TimeoutExpired as exc:
                raise AssertionError(f"a start without {label} kept running") from exc
            lines = [line for line in proc.stderr.splitlines() if line.strip()]
            assert proc.returncode != 0, (label, proc.returncode)
            assert len(lines) == 1 and name in lines[0], (label, proc.stderr)
            assert "listening" not in proc.stderr, "the port opened before the check"
            assert not os.path.exists(model_dir + ".pid.lock"), "the check runs before the lock"
            assert not os.path.exists(load_marker), "the start check read the weights"


def _st_verify_index():
    vectors = [[1.0, 0.0], [0.0, 1.0], [0.6, 0.8]]
    shuffled = {"data": [{"index": i, "embedding": vectors[i]} for i in (2, 0, 1)]}
    assert extract_embeddings(shuffled, 3) == vectors

    def answer(indexes):
        return {
            "data": [
                {"embedding": vectors[pos]} if idx is None else {"index": idx, "embedding": vectors[pos]}
                for pos, idx in enumerate(indexes)
            ]
        }

    for indexes in (
        [0, True, 2],
        [0, 1.0, 2],
        [0, 1, -1],
        [0, 1, 3],
        [0, 0, 2],
        [0, None, 2],
        [0, "1", 2],
    ):
        try:
            extract_embeddings(answer(indexes), 3)
        except RuntimeError as exc:
            assert "index" in str(exc), (indexes, str(exc))
        else:
            raise AssertionError(f"OpenAI index list {indexes} must be refused")
    try:
        extract_embeddings({"data": [{"index": 0, "embedding": vectors[0]}, vectors[1]]}, 2)
    except RuntimeError:
        pass
    else:
        raise AssertionError("a data item that is not an object must be refused")


def _st_no_name_lookup():
    # The start asks no resolver: with a slow one the port would open late.
    def refuse(*_args):
        raise AssertionError("the server looked up a host name while it started")

    svc = EmbedService(FakeBackend(dims=4), idle_unload_s=0.0, log_fn=lambda line: None)
    real, socket.getfqdn = socket.getfqdn, refuse
    try:
        EmbedHTTPServer((LOOPBACK_HOST, 0), svc).server_close()
    finally:
        socket.getfqdn = real


def _st_content_length():
    backend = FakeBackend(dims=4)
    svc = EmbedService(backend, idle_unload_s=0.0, log_fn=lambda line: None)
    server = EmbedHTTPServer((LOOPBACK_HOST, 0), svc, io_timeout_s=2.0)
    port = server.server_address[1]
    threading.Thread(target=server.serve_forever, daemon=True).start()

    def exchange(headers, body=b""):
        sock = socket.create_connection((LOOPBACK_HOST, port), timeout=20.0)
        try:
            head = "POST /api/embed HTTP/1.1\r\nHost: 127.0.0.1\r\n"
            head += "".join(line + "\r\n" for line in headers) + "\r\n"
            sock.sendall(head.encode("latin-1") + body)
            data = b""
            while True:
                try:
                    chunk = sock.recv(65536)
                except (TimeoutError, socket.timeout) as exc:
                    raise AssertionError(f"no answer for {headers}") from exc
                if not chunk:
                    break
                data += chunk
        finally:
            sock.close()
        status_line, _, rest = data.partition(b"\r\n")
        assert status_line, f"connection closed without an answer for {headers}"
        payload = rest.partition(b"\r\n\r\n")[2]
        return int(status_line.split()[1]), json.loads(payload.decode("utf-8"))

    try:
        for value, code in (
            ("-1", 400),
            ("abc", 400),
            ("+12", 400),
            ("1_0", 400),
            (str(MAX_BODY_BYTES + 1), 413),
            ("9" * 40, 413),
            ("9" * 5000, 413),
        ):
            status, answer = exchange([f"Content-Length: {value}"])
            assert status == code, (value[:20], status, answer)
            assert "Content-Length" in answer["error"] or "limit" in answer["error"], answer

        status, answer = exchange(["Content-Length: 2", "Content-Length: 3"], b"{}")
        assert status == 400 and "Content-Length" in answer["error"], answer

        started = time.monotonic()
        status, answer = exchange(["Content-Length: 100"], b'{"input": "x"')
        assert status == 408, (status, answer)
        assert time.monotonic() - started < 15.0, "a short body must end after the socket timeout"

        status, answer = exchange([])
        assert status == 400 and answer["error"] == "invalid JSON", answer

        texts = ["abcd " * 1600] * 3 + [f"text {i} " + "efgh " * 1600 for i in range(10)]
        body = json.dumps({"model": "bge-m3", "input": texts}).encode("utf-8")
        assert len(body) > 1 << 16, "the body must span several reads"
        status, answer = exchange([f"Content-Length: {len(body)}"], body)
        assert status == 200 and len(answer["embeddings"]) == len(texts), status
        assert svc.wait_idle(15.0), "every request thread must be free again"
    finally:
        svc.request_stop()
        server.shutdown()
        server.server_close()


def _st_sigterm_between_batches(record_log):
    # Three batches, SIGTERM during the first, through the handler main() installs: the
    # first batch finishes, the other two never start, and a later request loads nothing.
    backend = FakeBackend(dims=4, delay_s=0.3)
    svc = EmbedService(backend, idle_unload_s=0.0, batch_tokens=16, log_fn=record_log)
    result = {}

    def work():
        try:
            result["vecs"] = svc.embed_texts(["first text", "second text here", "third"])
        except Exception as exc:
            result["error"] = exc

    previous = install_sigterm_handler(svc)
    try:
        worker = threading.Thread(target=work, daemon=True)
        worker.start()
        assert backend.entered.wait(2.0), "the first batch did not start"
        os.kill(os.getpid(), signal.SIGTERM)
        worker.join(5.0)
        assert not worker.is_alive(), "SIGTERM left the request running"
        assert isinstance(result.get("error"), ServerShuttingDown), result
        assert len(backend.calls) == 1, f"batches after SIGTERM ran: {backend.calls}"

        backend.unload()
        try:
            svc.embed_texts(["late text"])
        except ServerShuttingDown:
            pass
        else:
            raise AssertionError("a request after SIGTERM must be refused")
        assert not backend.loaded, "a request after SIGTERM must not load the model"
        assert len(backend.calls) == 1, backend.calls
    finally:
        signal.signal(signal.SIGTERM, previous)
        svc.request_stop()


def _st_drain_limit_with_client_not_reading(record_log):
    # The drain counts an answer that is still being written, but a client that never
    # reads frees its thread after the socket timeout, and wait_idle never waits past
    # its own limit.
    class SmallSendBufferServer(EmbedHTTPServer):
        def get_request(self):
            sock, addr = super().get_request()
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 4096)
            return sock, addr

    backend = FakeBackend(dims=200000)
    svc = EmbedService(backend, idle_unload_s=0.0, log_fn=record_log)
    server = SmallSendBufferServer((LOOPBACK_HOST, 0), svc, io_timeout_s=1.0)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    client = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    try:
        client.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 4096)
        client.connect(server.server_address)
        body = json.dumps({"input": ["never read"]}).encode("utf-8")
        client.sendall(
            b"POST /api/embed HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Length: %d\r\n\r\n" % len(body)
            + body
        )
        deadline = time.monotonic() + 5.0
        while not backend.calls and time.monotonic() < deadline:
            time.sleep(0.01)
        assert backend.calls, "the batch did not run"
        started = time.monotonic()
        assert svc.wait_idle(0.3) is False, "an answer still being written must hold the drain"
        assert time.monotonic() - started < 1.0, "wait_idle went past its limit"
        assert svc.wait_idle(10.0) is True, "a client that does not read must be dropped"
        assert time.monotonic() - started < 5.0, "the socket timeout did not free the thread"
    finally:
        client.close()
        svc.request_stop()
        server.shutdown()
        server.server_close()


def _st_sigterm_during_only_batch():
    # The real main() in a child process: SIGTERM while its only batch computes. The
    # client still gets its 200 with the full vector, read slowly, and the process exits 0.
    import http.client
    import subprocess

    dims = 400000
    with tempfile.TemporaryDirectory(prefix="mlx-embed-drain-") as tmp:
        model_dir = _st_model_folder(tmp)
        marker = os.path.join(tmp, "batch.started")
        load_marker = os.path.join(tmp, "weights.loaded")
        env = _st_child_env(tmp, FAKE_MLX_LOAD_MARKER=load_marker)
        proc = subprocess.Popen(
            [sys.executable, "-c", CHILD_SERVE_FAKE, os.path.abspath(__file__), model_dir,
             marker, str(dims), "1.5"],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        lines = []
        reader = threading.Thread(target=lambda: lines.extend(proc.stderr), daemon=True)
        reader.start()
        try:
            port = None
            deadline = time.monotonic() + 20.0
            while port is None and time.monotonic() < deadline and proc.poll() is None:
                for line in list(lines):
                    if "listening on 127.0.0.1:" in line:
                        port = int(line.split("listening on 127.0.0.1:")[1].split()[0])
                time.sleep(0.02)
            assert port, f"the child did not listen: {''.join(lines)[-400:]}"

            result = {}

            def client():
                try:
                    conn = http.client.HTTPConnection(LOOPBACK_HOST, port, timeout=30)
                    body = json.dumps({"model": "bge-m3", "input": ["only text"]})
                    conn.request("POST", "/api/embed", body=body,
                                 headers={"Content-Type": "application/json"})
                    resp = conn.getresponse()
                    result["status"] = resp.status
                    time.sleep(0.5)
                    result["answer"] = json.loads(resp.read().decode("utf-8"))
                    conn.close()
                except Exception as exc:
                    result["error"] = f"{type(exc).__name__}: {exc}"

            worker = threading.Thread(target=client, daemon=True)
            worker.start()
            deadline = time.monotonic() + 20.0
            while not os.path.exists(marker) and time.monotonic() < deadline:
                time.sleep(0.02)
            assert os.path.exists(marker), "the only batch did not start"
            proc.send_signal(signal.SIGTERM)
            worker.join(30.0)
            assert proc.wait(30.0) == 0, f"exit {proc.returncode}: {''.join(lines)[-400:]}"
            assert result.get("status") == 200, result.get("error", result.get("status"))
            vectors = result["answer"]["embeddings"]
            assert len(vectors) == 1 and len(vectors[0]) == dims, "the answer arrived cut short"
            assert not os.path.exists(load_marker), "the start check read the weights"
            assert "Traceback" not in "".join(lines), "".join(lines)[-400:]
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            reader.join(5.0)


def _st_batch_effect(record_log):
    """The verify step sees a row that depends on its batch, and sees nothing with a sound backend."""

    class LeakyBackend(FakeBackend):
        def predict(self, ids_rows, mask_rows):
            vectors = super().predict(ids_rows, mask_rows)
            if len(vectors) > 1:
                vectors[-1] = [x + 0.05 * (i % 2) for i, x in enumerate(vectors[-1])]
            return vectors

    texts = ["alpha bravo", "charlie delta echo", "golf hotel"]
    for backend, sound in ((FakeBackend(), True), (LeakyBackend(), False)):
        svc = EmbedService(backend, idle_unload_s=0.0, log_fn=record_log)
        try:
            low = min(batch_effect(svc, texts, svc.embed_texts(texts)))
        finally:
            svc.request_stop()
        assert (low > 0.9999999) == sound, low


def _st_double_check(record_log):
    """A vector that is wrong once is replaced; one that never repeats fails the request."""

    class FlakyBackend(FakeBackend):
        """Every call numbered in `bad` returns its last row wrong, each time in another way."""

        def __init__(self, bad):
            super().__init__()
            self.bad = bad
            self.count = 0

        def predict(self, ids_rows, mask_rows):
            vectors = super().predict(ids_rows, mask_rows)
            if self.count in self.bad:
                vectors[-1] = [x + 0.2 * ((i + self.count) % 5) for i, x in enumerate(vectors[-1])]
            self.count += 1
            return vectors

    texts = ["alpha bravo", "charlie delta echo", "golf hotel india juliett"]
    plain = EmbedService(FakeBackend(), idle_unload_s=0.0, log_fn=record_log)
    want = plain.embed_texts(texts)
    plain.request_stop()

    def run(bad, double_check):
        backend = FlakyBackend(bad)
        svc = EmbedService(backend, idle_unload_s=0.0, log_fn=record_log, double_check=double_check)
        try:
            got = svc.embed_texts(texts)
        except RuntimeError as exc:
            got = str(exc)
        finally:
            svc.request_stop()
        return got, [call["count"] for call in backend.calls], svc.health()["recomputed"]

    got, calls, recomputed = run({0}, False)
    assert got != want and calls == [3], "the fake must show the fault without the check"
    assert run(set(), True) == (want, [3, 3], 0), "a sound batch is computed twice, no more"
    for bad in ({0}, {1}):
        got, calls, recomputed = run(bad, True)
        assert got == want and calls == [3, 3, 1] and recomputed == 1, (bad, calls, recomputed)
    got, calls, recomputed = run({0, 1, 2}, True)
    assert got == want and calls == [3, 3, 1, 1, 1], calls
    got, calls, recomputed = run(set(range(DOUBLE_CHECK_PASSES)), True)
    assert isinstance(got, str) and "1 text(s) gave another vector" in got, got
    assert not same_vector([float("nan"), 1.0], [float("nan"), 1.0]), "NaN agrees with nothing"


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

    _st_grouping(record_log)

    # More than 256 texts are split into batches of at most 256.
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

    # Every MLX function the gate names is refused when missing; the memory calls also
    # work through mx.metal; a start with one missing exits before the port opens.
    _st_mlx_features()
    _st_mlx_memory_calls()
    _st_load_failure_releases()
    _st_start_refuses_missing_mlx()

    _st_verify_index()
    _st_batch_effect(record_log)
    _st_double_check(record_log)
    _st_content_length()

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

    # SIGTERM finishes the running batch, then stops before the next one; an answer that
    # is computed reaches its client before the process exits.
    _st_sigterm_between_batches(record_log)
    _st_drain_limit_with_client_not_reading(record_log)
    _st_no_name_lookup()
    _st_sigterm_during_only_batch()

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
        "8192-token 400, layer_norm delegation, MLX feature gate at start, MLX cache calls, "
        "load failure release, verify index check, Content-Length limits, idle unload, "
        "hold-file pause/resume, single-instance lock, SIGTERM batch finish and answer "
        "drain, backend failure detection, log privacy"
    )


def install_sigterm_handler(svc, server=None):
    """Install the SIGTERM handler main() uses; return the previous handler.

    The handler asks the service to stop (the running batch finishes, the next one is
    refused) and, when a server is given, stops serve_forever from another thread.
    """

    def on_sigterm(signum, frame):
        svc.request_stop()
        if server is not None:
            threading.Thread(target=server.shutdown, daemon=True).start()

    return signal.signal(signal.SIGTERM, on_sigterm)


def serve_until_stopped(server, svc, backend, lock=None, drain_s=DRAIN_LIMIT_S):
    """Serve until SIGTERM or Ctrl-C, then let open answers finish for at most drain_s."""
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        svc.request_stop()
        if not svc.wait_idle(drain_s):
            svc.log_fn(
                f"[mlx-embed] {svc.open_requests()} request(s) still open after "
                f"{drain_s:.0f}s; exiting without them"
            )
        server.server_close()
        backend.unload()
        if lock is not None:
            lock.release()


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
        "--precision",
        choices=PRECISIONS,
        default="float16",
        help="Arithmetic of the encoder; float32 is slower and takes twice the memory (default float16)",
    )
    parser.add_argument(
        "--double-check",
        action="store_true",
        help="Compute every batch twice and a text again until two passes agree; half the speed (default off)",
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

    # A missing MLX function must stop the start, not the first request: check before the
    # lock and the port. Only mlx.core and mlx.nn are imported; no weight is read.
    try:
        check_mlx_at_start()
    except RuntimeError as exc:
        sys.stderr.write("error: " + " ".join(str(exc).split()) + "\n")
        sys.exit(1)

    lock = InstanceLock(model_dir + ".pid.lock")
    try:
        lock.acquire(port=args.port)
    except RuntimeError as exc:
        sys.stderr.write(f"error: {exc}\n")
        sys.exit(1)

    backend = MlxBackend(model_dir, precision=args.precision)
    svc = EmbedService(
        backend,
        model_name=args.model_name,
        hold_files=args.hold_file,
        idle_unload_s=args.idle_unload_s,
        batch_tokens=args.batch_tokens,
        double_check=args.double_check,
    )
    try:
        server = EmbedHTTPServer((LOOPBACK_HOST, args.port), svc)
    except OSError as exc:
        svc.request_stop()
        lock.release()
        sys.stderr.write(f"error: cannot bind {LOOPBACK_HOST}:{args.port}: {exc}\n")
        sys.exit(1)

    install_sigterm_handler(svc, server)
    sys.stderr.write(
        f"[mlx-embed] listening on {LOOPBACK_HOST}:{server.server_address[1]} "
        f"model={args.model_name} batch_tokens={args.batch_tokens} precision={args.precision} "
        f"double_check={args.double_check} idle_unload_s={args.idle_unload_s}\n"
    )
    sys.stderr.flush()
    serve_until_stopped(server, svc, backend, lock)


if __name__ == "__main__":
    main()
