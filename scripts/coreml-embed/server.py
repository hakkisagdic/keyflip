#!/usr/bin/env python3
"""Local Ollama-compatible Core ML (CPU_AND_NE) embedding server for BAAI/bge-m3."""

import argparse
import fcntl
import json
import math
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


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
        raise RuntimeError(f"fallback endpoint returned HTTP {exc.code}: {body}") from exc
    except urllib.error.URLError as exc:
        raise RuntimeError(f"fallback endpoint unreachable: {exc.reason}") from exc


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
        raise RuntimeError("unexpected fallback embedding response shape")
    if len(embs) != expected_count:
        raise RuntimeError(f"fallback returned {len(embs)} embeddings for {expected_count} inputs")
    return embs


def default_busy_file():
    """keyflip's `compute/mac-ane.jsonl`, found the way keyflip finds its config directory."""
    base = os.environ.get("KEYFLIP_CONFIG_DIR")
    if not base:
        xdg = os.environ.get("XDG_CONFIG_HOME") or os.path.join(os.path.expanduser("~"), ".config")
        base = os.path.join(xdg, "keyflip")
    return os.path.join(base, "compute", "mac-ane.jsonl")


class BusyLog:
    """Writes how long the Neural Engine worked: one JSON line per busy minute, as docs/POOL-PACE.md describes.

    macOS shows that load to root only. A failed write is reported once and never stops the embedding.
    """

    def __init__(self, path, source="coreml-embed", log_fn=None, clock=time.time):
        self.path = path
        self.source = source
        self.log_fn = log_fn or (lambda msg: print(msg, file=sys.stderr, flush=True))
        self.clock = clock
        self._minutes = {}
        self._lock = threading.Lock()
        self._failed = False

    def add(self, start, end):
        """Work from start to end (seconds since 1970), split at the full minutes."""
        with self._lock:
            while start < end:
                minute = int(start // 60)
                stop = min(end, (minute + 1) * 60)
                self._minutes[minute] = self._minutes.get(minute, 0.0) + stop - start
                start = stop

    def flush(self, everything=False):
        """Appends the minutes that are over, or all of them when the server stops."""
        now = int(self.clock() // 60)
        with self._lock:
            done = sorted(m for m in self._minutes if everything or m < now)
            lines = [(m, min(60.0, self._minutes.pop(m))) for m in done]
        if not lines:
            return
        text = "".join(
            json.dumps(
                {
                    "ts": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(minute * 60)),
                    "source": self.source,
                    "busySec": round(sec, 3),
                }
            )
            + "\n"
            for minute, sec in lines
        )
        try:
            os.makedirs(os.path.dirname(self.path), mode=0o700, exist_ok=True)
            fd = os.open(self.path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                os.write(fd, text.encode("utf-8"))
            finally:
                os.close(fd)
        except OSError as exc:
            if not self._failed:
                self.log_fn(f"[coreml-embed] busy time not written: {exc.strerror}")
            self._failed = True

    def run(self, stop_event, every=20):
        """Flushes in the background until stop_event is set, then writes the rest."""

        def loop():
            while not stop_event.wait(every):
                self.flush()

        threading.Thread(target=loop, daemon=True).start()


class CoreMLBackend:
    """Lazy-loaded Core ML (CPU_AND_NE) + offline Hugging Face tokenizer backend."""

    def __init__(self, model_path, tokenizer_id="BAAI/bge-m3", busy_log=None):
        self.busy_log = busy_log
        os.environ["HF_HUB_OFFLINE"] = "1"
        os.environ["TRANSFORMERS_OFFLINE"] = "1"

        import coremltools as ct
        import numpy as np
        from transformers import AutoTokenizer

        self._np = np
        try:
            self.tokenizer = AutoTokenizer.from_pretrained(tokenizer_id, local_files_only=True)
        except OSError as exc:
            raise RuntimeError(
                f"tokenizer {tokenizer_id!r} missing from local Hugging Face cache (HF_HUB_OFFLINE=1)"
            ) from exc

        self.mlmodel = ct.models.MLModel(model_path, compute_units=ct.ComputeUnit.CPU_AND_NE)
        meta_raw = self.mlmodel.user_defined_metadata.get("keyflip_embed_meta")
        meta = json.loads(meta_raw) if meta_raw else {}

        seq_lengths = meta.get("seq_lengths")
        batch_sizes = meta.get("batch_sizes")
        if not seq_lengths or not batch_sizes:
            seq_lengths, batch_sizes = self._infer_shapes_from_spec()

        self.seq_lengths = sorted(int(x) for x in seq_lengths)
        self.batch_sizes = sorted(int(x) for x in batch_sizes)
        self.max_seq_len = max(self.seq_lengths)
        self.pad_token_id = self.tokenizer.pad_token_id if self.tokenizer.pad_token_id is not None else 1
        self._lock = threading.Lock()

    def _infer_shapes_from_spec(self):
        spec = self.mlmodel.get_spec()
        seqs = set()
        batches = set()
        for inp in spec.description.input:
            if inp.name != "input_ids":
                continue
            mat = inp.type.multiArrayType
            if mat.enumeratedShapes.shapes:
                for sh in mat.enumeratedShapes.shapes:
                    if len(sh.shape) == 2:
                        batches.add(int(sh.shape[0]))
                        seqs.add(int(sh.shape[1]))
            elif len(mat.shape) == 2:
                batches.add(int(mat.shape[0]))
                seqs.add(int(mat.shape[1]))
        if not seqs or not batches:
            return [512], [8]
        return sorted(seqs), sorted(batches)

    def tokenize(self, text):
        return self.tokenizer.encode(text, add_special_tokens=True, truncation=False, padding=False)

    def predict_batch(self, batch_ids, seq_len, batch_size):
        np = self._np
        ids_arr = np.full((batch_size, seq_len), self.pad_token_id, dtype=np.int32)
        mask_arr = np.zeros((batch_size, seq_len), dtype=np.int32)
        for row_i, ids in enumerate(batch_ids):
            n = len(ids)
            ids_arr[row_i, :n] = ids
            mask_arr[row_i, :n] = 1
        with self._lock:
            started = time.time()
            t0 = time.monotonic()
            res = self.mlmodel.predict({"input_ids": ids_arr, "attention_mask": mask_arr})
            if self.busy_log:
                self.busy_log.add(started, started + time.monotonic() - t0)
        vecs = next(iter(res.values()))
        out = []
        for row_i in range(len(batch_ids)):
            vec = [float(x) for x in vecs[row_i]]
            if not all(math.isfinite(x) for x in vec):
                raise RuntimeError("non-finite embedding value from Core ML model")
            out.append(vec)
        return out


class FakeBackend:
    """Deterministic lightweight backend for --self-test (no Core ML or HF weights needed)."""

    def __init__(self, seq_lengths=(4, 8), batch_sizes=(1, 4), dims=8):
        self.seq_lengths = sorted(seq_lengths)
        self.batch_sizes = sorted(batch_sizes)
        self.max_seq_len = max(self.seq_lengths)
        self.pad_token_id = 0
        self.dims = dims
        self.calls = []
        self._lock = threading.Lock()

    def tokenize(self, text):
        # Simulate CLS + whitespace tokens + SEP without truncating.
        toks = [101]
        for w in str(text).split():
            toks.append(1000 + (sum(ord(c) for c in w) % 5000))
        toks.append(102)
        return toks

    def predict_batch(self, batch_ids, seq_len, batch_size):
        assert seq_len in self.seq_lengths, f"unexpected seq_len {seq_len}"
        assert batch_size in self.batch_sizes, f"unexpected batch_size {batch_size}"
        assert 1 <= len(batch_ids) <= batch_size, f"invalid batch count {len(batch_ids)} for {batch_size}"
        with self._lock:
            self.calls.append(
                {
                    "count": len(batch_ids),
                    "seq_len": seq_len,
                    "batch_size": batch_size,
                    "padded_rows": batch_size - len(batch_ids),
                }
            )
        out = []
        for ids in batch_ids:
            raw = [0.0] * self.dims
            for pos, tid in enumerate(ids):
                raw[(tid + pos) % self.dims] += 1.0
            norm = math.sqrt(sum(x * x for x in raw)) or 1.0
            out.append([x / norm for x in raw])
        return out


class EmbedService:
    """Coordinates bucketing, fallback forwarding, hold-file pausing, and safe count/timing logs."""

    def __init__(
        self,
        backend,
        model_name="bge-m3",
        fallback_url="",
        hold_files=None,
        hold_poll_sec=0.25,
        log_fn=None,
    ):
        self.backend = backend
        self.model_name = model_name
        self.fallback_url = fallback_url or ""
        self.hold_files = list(hold_files or [])
        self.hold_poll_sec = max(0.02, float(hold_poll_sec))
        self.stop_event = threading.Event()
        self.log_fn = log_fn or (lambda msg: print(msg, file=sys.stderr, flush=True))

    def wait_if_held(self):
        held = any_hold_file(self.hold_files)
        if not held:
            return
        t0 = time.monotonic()
        self.log_fn("[coreml-embed] paused: hold file present")
        while any_hold_file(self.hold_files) and not self.stop_event.is_set():
            self.stop_event.wait(self.hold_poll_sec)
        if not self.stop_event.is_set():
            elapsed = time.monotonic() - t0
            self.log_fn(f"[coreml-embed] resumed after {elapsed:.2f}s")

    def embed_texts(self, texts):
        t0 = time.perf_counter()
        if not texts:
            return []

        self.wait_if_held()
        if self.stop_event.is_set():
            raise RuntimeError("server shutting down")

        tokenized = [self.backend.tokenize(t) for t in texts]
        buckets = {}
        long_items = []
        for idx, ids in enumerate(tokenized):
            if len(ids) > self.backend.max_seq_len:
                long_items.append((idx, texts[idx]))
            else:
                seq_len = next(l for l in self.backend.seq_lengths if l >= len(ids))
                buckets.setdefault(seq_len, []).append((idx, ids))

        out = [None] * len(texts)

        if long_items:
            if not self.fallback_url:
                raise ValueError(
                    f"{len(long_items)} input(s) exceed max compiled length {self.backend.max_seq_len} "
                    "and no --fallback-url is configured"
                )
            self.wait_if_held()
            long_texts = [t for _, t in long_items]
            resp = post_json(self.fallback_url, {"model": self.model_name, "input": long_texts})
            fb_vecs = extract_embeddings(resp, len(long_texts))
            for (orig_idx, _), vec in zip(long_items, fb_vecs):
                out[orig_idx] = vec

        sorted_bs = sorted(self.backend.batch_sizes, reverse=True)
        min_bs = min(self.backend.batch_sizes)
        bucket_counts = {}

        for seq_len in sorted(buckets.keys()):
            items = buckets[seq_len]
            bucket_counts[seq_len] = len(items)
            pos = 0
            while pos < len(items):
                self.wait_if_held()
                if self.stop_event.is_set():
                    raise RuntimeError("server shutting down")
                rem = len(items) - pos
                bs = next((b for b in sorted_bs if b <= rem), min_bs)
                take = min(bs, rem)
                chunk = items[pos : pos + take]
                pos += take
                vecs = self.backend.predict_batch([ids for _, ids in chunk], seq_len, bs)
                for (orig_idx, _), vec in zip(chunk, vecs):
                    out[orig_idx] = vec

        elapsed_ms = (time.perf_counter() - t0) * 1000.0
        local_n = len(texts) - len(long_items)
        self.log_fn(
            f"[coreml-embed] batch={len(texts)} local={local_n} fallback={len(long_items)} "
            f"buckets={bucket_counts} ms={elapsed_ms:.1f}"
        )
        return out


class EmbedHTTPServer(ThreadingHTTPServer):
    allow_reuse_address = False
    daemon_threads = True

    def __init__(self, server_address, service):
        self.service = service
        super().__init__(server_address, EmbedRequestHandler)


class EmbedRequestHandler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):
        # Suppress BaseHTTPRequestHandler default request logging to avoid unintended output.
        return

    def _send_json(self, code, payload):
        body = json.dumps(payload).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path != "/health":
            self._send_json(404, {"error": "not found"})
            return
        svc = self.server.service
        self._send_json(
            200,
            {
                "ok": True,
                "model": svc.model_name,
                "seq_lengths": svc.backend.seq_lengths,
                "batch_sizes": svc.backend.batch_sizes,
                "max_seq_len": svc.backend.max_seq_len,
                "held": bool(any_hold_file(svc.hold_files)),
            },
        )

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
        raw = self.rfile.read(length) if length > 0 else b""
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
        except Exception as exc:
            self._send_json(502, {"error": str(exc)})
            return

        self._send_json(200, {"model": svc.model_name, "embeddings": embeddings})


def run_self_test():
    logs = []
    log_lock = threading.Lock()

    def record_log(line):
        with log_lock:
            logs.append(line)

    with tempfile.TemporaryDirectory(prefix="coreml-embed-test-") as tmp:
        model_path = os.path.join(tmp, "fake.mlpackage")
        os.makedirs(model_path, exist_ok=True)
        lock_path = os.path.abspath(model_path) + ".pid.lock"
        hold_path = os.path.join(tmp, "hold.flag")

        # 1. Start mock fallback server for > max_seq_len inputs.
        fallback_calls = []

        class FallbackHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                fallback_calls.append(body)
                embs = [[0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0] for _ in body["input"]]
                out = json.dumps({"model": body.get("model", "bge-m3"), "embeddings": embs}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        fb_server = ThreadingHTTPServer(("127.0.0.1", 0), FallbackHandler)
        fb_port = fb_server.server_address[1]
        fb_thread = threading.Thread(target=fb_server.serve_forever, daemon=True)
        fb_thread.start()

        lock1 = InstanceLock(lock_path)
        lock1.acquire(port=0)

        backend = FakeBackend(seq_lengths=(4, 8), batch_sizes=(1, 4), dims=8)
        svc = EmbedService(
            backend,
            model_name="bge-m3",
            fallback_url=f"http://127.0.0.1:{fb_port}/api/embed",
            hold_files=[hold_path],
            hold_poll_sec=0.05,
            log_fn=record_log,
        )
        server = EmbedHTTPServer(("127.0.0.1", 0), svc)
        port = server.server_address[1]
        srv_thread = threading.Thread(target=server.serve_forever, daemon=True)
        srv_thread.start()

        try:
            # Test 1: HTTP shape, model name, bucketing, and order preservation with fallback forwarding.
            sentinel = "SECRET_SENTINEL_DO_NOT_LOG"
            short_txt = f"{sentinel} hi"  # 4 tokens -> bucket 4
            long_txt = " ".join(["longword"] * 10)  # 12 tokens -> > 8 -> fallback
            med_txt = "one two three four"  # 6 tokens -> bucket 8
            resp = post_json(
                f"http://127.0.0.1:{port}/api/embed",
                {"model": "bge-m3", "input": [short_txt, long_txt, med_txt]},
            )
            assert resp["model"] == "bge-m3", resp
            assert len(resp["embeddings"]) == 3, resp
            assert resp["embeddings"][1] == [0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0], resp
            assert len(fallback_calls) == 1 and fallback_calls[0]["input"] == [long_txt], fallback_calls
            seq_lens_used = sorted(c["seq_len"] for c in backend.calls)
            assert seq_lens_used == [4, 8], backend.calls

            # Single-string input shape.
            resp_single = post_json(
                f"http://127.0.0.1:{port}/api/embed",
                {"model": "bge-m3", "input": "single"},
            )
            assert resp_single["model"] == "bge-m3" and len(resp_single["embeddings"]) == 1

            # Test 2: Single-instance refusal (PID lock and port bind).
            lock2 = InstanceLock(lock_path)
            lock_refused = False
            try:
                lock2.acquire(port=port)
            except RuntimeError:
                lock_refused = True
            assert lock_refused, "second PID lock acquisition must fail"

            port_refused = False
            try:
                dup_srv = EmbedHTTPServer(("127.0.0.1", port), svc)
                dup_srv.server_close()
            except OSError:
                port_refused = True
            assert port_refused, "second bind on same port must fail"

            # Test 3: Hold file pauses and resumes.
            with open(hold_path, "w", encoding="utf-8") as fh:
                fh.write("hold\n")

            hold_result = {}
            done_evt = threading.Event()

            def run_held():
                try:
                    hold_result["resp"] = post_json(
                        f"http://127.0.0.1:{port}/api/embed",
                        {"model": "bge-m3", "input": ["held text"]},
                    )
                except Exception as exc:
                    hold_result["err"] = exc
                finally:
                    done_evt.set()

            t = threading.Thread(target=run_held, daemon=True)
            t.start()
            assert not done_evt.wait(0.2), "request must pause while hold file exists"
            os.remove(hold_path)
            assert done_evt.wait(2.0), "request must resume once hold file is removed"
            assert "resp" in hold_result and len(hold_result["resp"]["embeddings"]) == 1, hold_result

            # Test 4: Without fallback, oversized input fails with HTTP 400 (never truncated).
            svc.fallback_url = ""
            got_400 = False
            try:
                post_json(f"http://127.0.0.1:{port}/api/embed", {"model": "bge-m3", "input": [long_txt]})
            except RuntimeError as exc:
                got_400 = "HTTP 400" in str(exc)
            assert got_400, "oversized input without fallback must fail with HTTP 400"

            # Test 5: Privacy — logs must never contain input text or vectors.
            joined_logs = "\n".join(logs)
            assert sentinel not in joined_logs, "input text leaked into logs"
            assert "longword" not in joined_logs, "fallback text leaked into logs"
            assert "held text" not in joined_logs, "held text leaked into logs"
        finally:
            svc.stop_event.set()
            server.shutdown()
            server.server_close()
            lock1.release()
            fb_server.shutdown()
            fb_server.server_close()

        # Re-acquiring lock after release succeeds.
        lock3 = InstanceLock(lock_path)
        lock3.acquire(port=0)
        lock3.release()

        # Test 6: Fixed (8, 512) model serving with padding rows and untruncated >512 fallback.
        fixed_fb_calls = []

        class FixedFallbackHandler(BaseHTTPRequestHandler):
            def log_message(self, format, *args):
                return

            def do_POST(self):
                length = int(self.headers.get("Content-Length", "0"))
                body = json.loads(self.rfile.read(length).decode("utf-8"))
                fixed_fb_calls.append(body)
                embs = [[0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0] for _ in body["input"]]
                out = json.dumps({"model": body.get("model", "bge-m3"), "embeddings": embs}).encode("utf-8")
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(out)))
                self.end_headers()
                self.wfile.write(out)

        fixed_fb_srv = ThreadingHTTPServer(("127.0.0.1", 0), FixedFallbackHandler)
        fixed_fb_port = fixed_fb_srv.server_address[1]
        threading.Thread(target=fixed_fb_srv.serve_forever, daemon=True).start()

        fixed_backend = FakeBackend(seq_lengths=(512,), batch_sizes=(8,), dims=8)
        fixed_svc = EmbedService(
            fixed_backend,
            model_name="bge-m3",
            fallback_url=f"http://127.0.0.1:{fixed_fb_port}/api/embed",
            log_fn=record_log,
        )
        fixed_srv = EmbedHTTPServer(("127.0.0.1", 0), fixed_svc)
        fixed_port = fixed_srv.server_address[1]
        threading.Thread(target=fixed_srv.serve_forever, daemon=True).start()

        try:
            # 1 input -> padded to batch 8, returns 1 embedding
            r1 = post_json(f"http://127.0.0.1:{fixed_port}/api/embed", {"model": "bge-m3", "input": ["alpha"]})
            assert len(r1["embeddings"]) == 1, r1
            assert fixed_backend.calls == [{"count": 1, "seq_len": 512, "batch_size": 8, "padded_rows": 7}], fixed_backend.calls

            # 8 inputs -> exact batch 8, zero padded rows
            fixed_backend.calls.clear()
            inputs8 = [f"item-{i} payload" for i in range(8)]
            r8 = post_json(f"http://127.0.0.1:{fixed_port}/api/embed", {"model": "bge-m3", "input": inputs8})
            assert len(r8["embeddings"]) == 8, r8
            assert fixed_backend.calls == [{"count": 8, "seq_len": 512, "batch_size": 8, "padded_rows": 0}], fixed_backend.calls

            # 11 inputs -> 8 + 3 padded to 8, returns 11 embeddings in order
            fixed_backend.calls.clear()
            inputs11 = [f"row-{i} text" for i in range(11)]
            r11 = post_json(f"http://127.0.0.1:{fixed_port}/api/embed", {"model": "bge-m3", "input": inputs11})
            assert len(r11["embeddings"]) == 11, r11
            assert fixed_backend.calls == [
                {"count": 8, "seq_len": 512, "batch_size": 8, "padded_rows": 0},
                {"count": 3, "seq_len": 512, "batch_size": 8, "padded_rows": 5},
            ], fixed_backend.calls
            expected11 = fixed_backend.predict_batch([fixed_backend.tokenize(t) for t in inputs11[:8]], 512, 8) + \
                fixed_backend.predict_batch([fixed_backend.tokenize(t) for t in inputs11[8:]], 512, 8)
            assert r11["embeddings"] == expected11, "11-input order mismatch"

            # >512 token input forwarded untruncated to fallback alongside local fixed-(8, 512) batch
            fixed_backend.calls.clear()
            oversized = " ".join(["bigtok"] * 520)
            rmix = post_json(
                f"http://127.0.0.1:{fixed_port}/api/embed",
                {"model": "bge-m3", "input": ["short one", oversized, "short two"]},
            )
            assert len(rmix["embeddings"]) == 3, rmix
            assert rmix["embeddings"][1] == [0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 0.0, 0.0], rmix
            assert len(fixed_fb_calls) == 1 and fixed_fb_calls[0]["input"] == [oversized], fixed_fb_calls
            assert fixed_backend.calls == [{"count": 2, "seq_len": 512, "batch_size": 8, "padded_rows": 6}], fixed_backend.calls
        finally:
            fixed_svc.stop_event.set()
            fixed_srv.shutdown()
            fixed_srv.server_close()
            fixed_fb_srv.shutdown()
            fixed_fb_srv.server_close()

    print("self-test passed: HTTP shape, fixed (8, 512) padding, fallback forwarding, single-instance lock/port, hold-file pause/resume, log privacy")


def main():
    parser = argparse.ArgumentParser(description="Ollama-compatible Core ML (CPU_AND_NE) embedding server.")
    parser.add_argument("--model", help="Path to compiled .mlpackage")
    parser.add_argument("--port", type=int, default=11435, help="Loopback TCP port on 127.0.0.1")
    parser.add_argument("--model-name", default="bge-m3", help="Configured Ollama model name to report in responses")
    parser.add_argument("--tokenizer", default="BAAI/bge-m3", help="Hugging Face tokenizer id in local cache")
    parser.add_argument("--fallback-url", default="", help="Ollama /api/embed URL for inputs over max compiled length")
    parser.add_argument("--hold-file", action="append", default=[], help="Pause while this file exists (repeatable)")
    parser.add_argument(
        "--busy-file",
        default=None,
        help="Where to write the Neural Engine's busy time for keyflip (default: keyflip's compute/mac-ane.jsonl; '' = off)",
    )
    parser.add_argument("--self-test", action="store_true", help="Run built-in unit self-test without Core ML")
    args = parser.parse_args()

    if args.self_test:
        run_self_test()
        return

    if not args.model:
        parser.error("--model is required unless --self-test is set")

    model_abs = os.path.abspath(args.model)
    if not os.path.exists(model_abs):
        print(f"error: model not found: {model_abs}", file=sys.stderr)
        sys.exit(1)

    lock = InstanceLock(model_abs + ".pid.lock")
    try:
        lock.acquire(port=args.port)
    except RuntimeError as exc:
        print(f"error: {exc}", file=sys.stderr)
        sys.exit(1)

    server = None
    svc = None
    busy_log = None
    try:
        busy_path = default_busy_file() if args.busy_file is None else args.busy_file
        busy_log = BusyLog(busy_path) if busy_path else None
        backend = CoreMLBackend(model_abs, tokenizer_id=args.tokenizer, busy_log=busy_log)
        svc = EmbedService(
            backend,
            model_name=args.model_name,
            fallback_url=args.fallback_url,
            hold_files=args.hold_file,
        )
        server = EmbedHTTPServer(("127.0.0.1", args.port), svc)
        if busy_log:
            busy_log.run(svc.stop_event)
        print(
            f"[coreml-embed] listening on 127.0.0.1:{args.port} model={args.model_name} "
            f"seq_lengths={backend.seq_lengths} batch_sizes={backend.batch_sizes}",
            file=sys.stderr,
            flush=True,
        )
        server.serve_forever()
    except OSError as exc:
        print(f"error: cannot bind 127.0.0.1:{args.port}: {exc}", file=sys.stderr)
        sys.exit(1)
    except KeyboardInterrupt:
        pass
    finally:
        if svc is not None:
            svc.stop_event.set()
        if server is not None:
            server.server_close()
        if busy_log is not None:
            busy_log.flush(everything=True)
        lock.release()


if __name__ == "__main__":
    main()
