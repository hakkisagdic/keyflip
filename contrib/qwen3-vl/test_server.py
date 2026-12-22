from __future__ import annotations

import base64
import contextlib
import http.client
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import threading
import types
import unittest
from unittest import mock
import urllib.error
import urllib.request
import zlib

CONTRIB_DIR = Path(__file__).resolve().parent
if str(CONTRIB_DIR) not in sys.path:
    sys.path.insert(0, str(CONTRIB_DIR))

import server  # noqa: E402


def make_png(r: int = 255, g: int = 0, b: int = 0) -> bytes:
    """Build a valid 1x1 RGB PNG image using only the Python standard library."""

    def chunk(tag: bytes, data: bytes) -> bytes:
        crc = zlib.crc32(tag + data) & 0xFFFFFFFF
        return struct.pack("!I", len(data)) + tag + data + struct.pack("!I", crc)

    ihdr = struct.pack("!IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
    raw_scanline = b"\x00" + bytes([r & 0xFF, g & 0xFF, b & 0xFF])
    idat = zlib.compress(raw_scanline)
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", idat) + chunk(b"IEND", b"")


def l2_norm(vec: list[float]) -> float:
    return math.sqrt(sum(v * v for v in vec))


def request_json(
    port: int,
    method: str,
    path: str,
    body: object | None = None,
    raw_body: bytes | None = None,
    headers: dict[str, str] | None = None,
) -> tuple[int, dict]:
    req_headers: dict[str, str] = {}
    if headers:
        req_headers.update(headers)
    payload: bytes | None = raw_body
    if payload is None and body is not None:
        payload = json.dumps(body).encode("utf-8")
        req_headers.setdefault("Content-Type", "application/json")
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=10)
    try:
        conn.request(method, path, body=payload, headers=req_headers)
        resp = conn.getresponse()
        data = resp.read()
        return resp.status, json.loads(data.decode("utf-8"))
    finally:
        conn.close()


class FakeServerHarness:
    """Starts server.create_server in a daemon thread on port 0."""

    def __init__(self, **config_overrides: object) -> None:
        self.logs: list[str] = []
        self._logged = threading.Condition()
        kwargs: dict[str, object] = {
            "host": "127.0.0.1",
            "port": 0,
            "fake": True,
            "allow_dirs": [],
        }
        kwargs.update(config_overrides)
        self.config = server.ServerConfig(**kwargs)  # type: ignore[arg-type]
        self.httpd = server.create_server(self.config, log_fn=self._log)
        self.port = int(self.httpd.server_address[1])
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

    def _log(self, line: str) -> None:
        with self._logged:
            self.logs.append(line)
            self._logged.notify_all()

    def wait_logs(self, count: int) -> None:
        """The server logs a request after its answer, so the client can be here first."""
        with self._logged:
            self._logged.wait_for(lambda: len(self.logs) >= count, timeout=10)

    def close(self) -> None:
        self.httpd.shutdown()
        self.httpd.server_close()
        self.thread.join(timeout=5)


class QwenServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self._harnesses: list[FakeServerHarness] = []

    def tearDown(self) -> None:
        while self._harnesses:
            self._harnesses.pop().close()

    def start_server(self, **overrides: object) -> FakeServerHarness:
        h = FakeServerHarness(**overrides)
        self._harnesses.append(h)
        return h

    def test_no_torch_imported_in_fake_mode(self) -> None:
        h = self.start_server()
        status, _ = request_json(h.port, "GET", "/health")
        self.assertEqual(status, 200)
        status, _ = request_json(h.port, "POST", "/api/embed", {"input": ["hello"]})
        self.assertEqual(status, 200)
        status, _ = request_json(
            h.port, "POST", "/api/rerank", {"query": "hello", "documents": ["hello", "world"]}
        )
        self.assertEqual(status, 200)
        self.assertNotIn("torch", sys.modules)
        self.assertNotIn("transformers", sys.modules)

        probe_script = (
            "import http.client, json, sys, threading\n"
            f"sys.path.insert(0, {str(CONTRIB_DIR)!r})\n"
            "class Blocker:\n"
            "    def find_spec(self, fullname, path=None, target=None):\n"
            "        top = fullname.split('.')[0]\n"
            "        if top in ('torch', 'transformers', 'huggingface_hub', 'PIL', 'qwen_vl_utils'):\n"
            "            raise ImportError('blocked in fake mode test: ' + fullname)\n"
            "        return None\n"
            "sys.meta_path.insert(0, Blocker())\n"
            "import server\n"
            "cfg = server.ServerConfig(host='127.0.0.1', port=0, fake=True)\n"
            "httpd = server.create_server(cfg, log_fn=lambda _: None)\n"
            "t = threading.Thread(target=httpd.serve_forever, daemon=True)\n"
            "t.start()\n"
            "port = httpd.server_address[1]\n"
            "try:\n"
            "    for method, path, body in [\n"
            "        ('GET', '/health', None),\n"
            "        ('POST', '/api/embed', {'input': ['abc']}),\n"
            "        ('POST', '/api/rerank', {'query': 'abc', 'documents': ['abc', 'xyz']}),\n"
            "    ]:\n"
            "        conn = http.client.HTTPConnection('127.0.0.1', port, timeout=5)\n"
            "        hdrs = {'Content-Type': 'application/json'} if body is not None else {}\n"
            "        conn.request(method, path, body=json.dumps(body) if body is not None else None, headers=hdrs)\n"
            "        resp = conn.getresponse()\n"
            "        assert resp.status == 200, (path, resp.status)\n"
            "        resp.read()\n"
            "        conn.close()\n"
            "    assert 'torch' not in sys.modules\n"
            "    assert 'transformers' not in sys.modules\n"
            "finally:\n"
            "    httpd.shutdown()\n"
            "    httpd.server_close()\n"
        )
        proc = subprocess.run(
            [sys.executable, "-B", "-c", probe_script],
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)

    def test_health_reports_fake(self) -> None:
        h = self.start_server()
        status, data = request_json(h.port, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(data["ok"])
        self.assertTrue(data["fake"])
        self.assertEqual(data["embedModel"], server.DEFAULT_EMBED_MODEL)
        self.assertEqual(data["rerankModel"], server.DEFAULT_RERANK_MODEL)
        self.assertIn("device", data)
        self.assertIn("dtype", data)
        self.assertEqual(data["loaded"], {"embed": False, "rerank": False})

        status, _ = request_json(h.port, "POST", "/api/embed", {"input": "ping"})
        self.assertEqual(status, 200)
        status, data2 = request_json(h.port, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertTrue(data2["loaded"]["embed"])
        self.assertFalse(data2["loaded"]["rerank"])

    def test_text_embed_order_unit_length_and_determinism(self) -> None:
        h = self.start_server()
        status, batch = request_json(h.port, "POST", "/api/embed", {"input": ["alpha", "beta", "gamma"]})
        self.assertEqual(status, 200)
        self.assertEqual(batch["dims"], 64)
        self.assertEqual(batch["model"], server.DEFAULT_EMBED_MODEL)
        vecs = batch["embeddings"]
        self.assertEqual(len(vecs), 3)
        for v in vecs:
            self.assertEqual(len(v), 64)
            self.assertAlmostEqual(l2_norm(v), 1.0, places=5)
        self.assertNotEqual(vecs[0], vecs[1])
        self.assertNotEqual(vecs[1], vecs[2])

        status, single_beta = request_json(h.port, "POST", "/api/embed", {"input": ["beta"]})
        self.assertEqual(status, 200)
        self.assertEqual(single_beta["embeddings"][0], vecs[1])

        status, str_alpha = request_json(h.port, "POST", "/api/embed", {"input": "alpha"})
        self.assertEqual(status, 200)
        self.assertEqual(len(str_alpha["embeddings"]), 1)
        self.assertEqual(str_alpha["embeddings"][0], vecs[0])

        status, repeat = request_json(h.port, "POST", "/api/embed", {"input": ["alpha", "beta", "gamma"]})
        self.assertEqual(status, 200)
        self.assertEqual(repeat["embeddings"], vecs)

    def test_embed_dimensions_truncation(self) -> None:
        h = self.start_server()
        status, d32 = request_json(h.port, "POST", "/api/embed", {"input": ["hello"], "dimensions": 32})
        self.assertEqual(status, 200)
        self.assertEqual(d32["dims"], 32)
        self.assertEqual(len(d32["embeddings"][0]), 32)
        self.assertAlmostEqual(l2_norm(d32["embeddings"][0]), 1.0, places=5)

        status, d128 = request_json(h.port, "POST", "/api/embed", {"input": ["hello"], "dimensions": 128})
        self.assertEqual(status, 200)
        self.assertEqual(d128["dims"], 128)
        self.assertEqual(len(d128["embeddings"][0]), 128)
        self.assertAlmostEqual(l2_norm(d128["embeddings"][0]), 1.0, places=5)

        for bad in (31, 4097, True, "32"):
            status, err = request_json(h.port, "POST", "/api/embed", {"input": ["hello"], "dimensions": bad})
            self.assertEqual(status, 400, msg=f"bad dimensions={bad!r}")
            self.assertIn("error", err)

    def test_embed_image_base64(self) -> None:
        h = self.start_server()
        red_b64 = base64.b64encode(make_png(255, 0, 0)).decode("ascii")
        blue_b64 = base64.b64encode(make_png(0, 0, 255)).decode("ascii")

        status, r1 = request_json(h.port, "POST", "/api/embed", {"input": [{"image": red_b64}]})
        self.assertEqual(status, 200)
        self.assertAlmostEqual(l2_norm(r1["embeddings"][0]), 1.0, places=5)

        status, r2 = request_json(
            h.port, "POST", "/api/embed", {"input": [{"text": "caption", "image": red_b64}]}
        )
        self.assertEqual(status, 200)
        self.assertAlmostEqual(l2_norm(r2["embeddings"][0]), 1.0, places=5)
        self.assertNotEqual(r1["embeddings"][0], r2["embeddings"][0])

        status, r3 = request_json(h.port, "POST", "/api/embed", {"input": [{"image": blue_b64}]})
        self.assertEqual(status, 200)
        self.assertNotEqual(r1["embeddings"][0], r3["embeddings"][0])

        for bad_b64 in ("!!!not_base64!!!", base64.b64encode(b"plain text not an image").decode("ascii")):
            status, err = request_json(h.port, "POST", "/api/embed", {"input": [{"image": bad_b64}]})
            self.assertEqual(status, 400)
            self.assertIn("error", err)

    def test_undecodable_images_return_400(self) -> None:
        valid_png = make_png(10, 20, 30)
        # PNG without IEND chunk (the 16 Dec truncated PNG shape)
        png_no_iend = valid_png[:-12]
        # PNG truncated mid-chunk
        png_mid_chunk = valid_png[:20]
        # PNG with corrupt zlib data inside IDAT
        def _chunk(tag: bytes, payload: bytes) -> bytes:
            import zlib as _z

            return struct.pack("!I", len(payload)) + tag + payload + struct.pack("!I", _z.crc32(tag + payload) & 0xFFFFFFFF)

        ihdr_1x1 = struct.pack("!IIBBBBB", 1, 1, 8, 2, 0, 0, 0)
        png_corrupt_idat = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr_1x1) + _chunk(b"IDAT", b"\x00\xff\xff\xff") + _chunk(b"IEND", b"")
        ihdr_0x1 = struct.pack("!IIBBBBB", 0, 1, 8, 2, 0, 0, 0)
        png_zero_dim = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr_0x1) + _chunk(b"IDAT", zlib.compress(b"\x00\x00\x00\x00")) + _chunk(b"IEND", b"")
        png_no_idat = b"\x89PNG\r\n\x1a\n" + _chunk(b"IHDR", ihdr_1x1) + _chunk(b"IEND", b"")
        trunc_jpeg = b"\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00"
        trunc_webp = b"RIFF\xff\x00\x00\x00WEBP"
        trunc_gif = b"GIF89a\x01\x00\x01\x00"
        unknown_bytes = b"not-an-image-at-all"

        bad_samples = [
            ("png_no_iend", png_no_iend),
            ("png_mid_chunk", png_mid_chunk),
            ("png_corrupt_idat", png_corrupt_idat),
            ("png_zero_dim", png_zero_dim),
            ("png_no_idat", png_no_idat),
            ("trunc_jpeg", trunc_jpeg),
            ("trunc_webp", trunc_webp),
            ("trunc_gif", trunc_gif),
            ("unknown_bytes", unknown_bytes),
        ]

        with tempfile.TemporaryDirectory() as tmpdir:
            allowed = Path(tmpdir)
            h = self.start_server(allow_dirs=[str(allowed)])
            for name, payload in bad_samples:
                b64 = base64.b64encode(payload).decode("ascii")
                st_b64, err_b64 = request_json(h.port, "POST", "/api/embed", {"input": [{"image": b64}]})
                self.assertEqual(st_b64, 400, msg=f"{name} base64 embed: {err_b64}")
                self.assertTrue(err_b64.get("error"), msg=name)

                img_file = allowed / f"{name}.bin"
                img_file.write_bytes(payload)
                st_path, err_path = request_json(
                    h.port, "POST", "/api/embed", {"input": [{"image_path": str(img_file)}]}
                )
                self.assertEqual(st_path, 400, msg=f"{name} image_path embed: {err_path}")
                self.assertTrue(err_path.get("error"), msg=name)

                st_rerank, err_rerank = request_json(
                    h.port, "POST", "/api/rerank", {"query": "q", "documents": [{"image": b64}]}
                )
                self.assertEqual(st_rerank, 400, msg=f"{name} rerank doc: {err_rerank}")
                self.assertTrue(err_rerank.get("error"), msg=name)

    def test_image_path_allow_dir_and_symlink_escape(self) -> None:
        with tempfile.TemporaryDirectory() as tmpdir:
            root = Path(tmpdir)
            allowed = root / "allowed"
            outside = root / "outside"
            allowed.mkdir()
            outside.mkdir()

            png_bytes = make_png(12, 34, 56)
            allowed_img = allowed / "ok.png"
            outside_img = outside / "secret.png"
            allowed_img.write_bytes(png_bytes)
            outside_img.write_bytes(make_png(99, 88, 77))

            symlink_escape = allowed / "link.png"
            os.symlink(outside_img, symlink_escape)

            h = self.start_server(allow_dirs=[str(allowed)])
            b64 = base64.b64encode(png_bytes).decode("ascii")
            status, via_b64 = request_json(h.port, "POST", "/api/embed", {"input": [{"image": b64}]})
            self.assertEqual(status, 200)

            status, via_path = request_json(
                h.port, "POST", "/api/embed", {"input": [{"image_path": str(allowed_img)}]}
            )
            self.assertEqual(status, 200)
            self.assertEqual(via_path["embeddings"][0], via_b64["embeddings"][0])

            traversal = str(allowed / ".." / "outside" / "secret.png")
            for forbidden in (str(outside_img), str(symlink_escape), traversal):
                status, err = request_json(
                    h.port, "POST", "/api/embed", {"input": [{"image_path": forbidden}]}
                )
                self.assertEqual(status, 403, msg=f"expected 403 for {forbidden}")
                self.assertIn("error", err)

            h_no_dirs = self.start_server(allow_dirs=[])
            status, err = request_json(
                h_no_dirs.port, "POST", "/api/embed", {"input": [{"image_path": str(allowed_img)}]}
            )
            self.assertEqual(status, 403)
            self.assertIn("error", err)

    def test_limits_413(self) -> None:
        h = self.start_server()
        too_many = [f"item-{i}" for i in range(257)]
        status, err = request_json(h.port, "POST", "/api/embed", {"input": too_many})
        self.assertEqual(status, 413)
        self.assertIn("error", err)

        status, err = request_json(
            h.port, "POST", "/api/rerank", {"query": "q", "documents": too_many}
        )
        self.assertEqual(status, 413)
        self.assertIn("error", err)

        # Declared Content-Length above 64 MiB must be rejected with 413 immediately.
        conn = http.client.HTTPConnection("127.0.0.1", h.port, timeout=5)
        try:
            conn.putrequest("POST", "/api/embed")
            conn.putheader("Content-Type", "application/json")
            conn.putheader("Content-Length", str(64 * 1024 * 1024 + 1))
            conn.endheaders()
            resp = conn.getresponse()
            body = json.loads(resp.read().decode("utf-8"))
            self.assertEqual(resp.status, 413)
            self.assertIn("error", body)
        finally:
            conn.close()

        # Also test streaming body limit with a smaller configured max_body_bytes.
        h_small = self.start_server(max_body_bytes=64)
        status, err = request_json(
            h_small.port, "POST", "/api/embed", {"input": ["x" * 200]}
        )
        self.assertEqual(status, 413)
        self.assertIn("error", err)

    def test_bad_json_and_bad_items_400(self) -> None:
        h = self.start_server()
        status, err = request_json(
            h.port,
            "POST",
            "/api/embed",
            raw_body=b"{not valid json",
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 400)
        self.assertIn("error", err)

        b64 = base64.b64encode(make_png()).decode("ascii")
        for bad_body in (
            {"input": []},
            {"input": [{}]},
            {"input": [{"image": b64, "image_path": "/some/path.png"}]},
            {"input": [123]},
            {},
        ):
            status, err = request_json(h.port, "POST", "/api/embed", bad_body)
            self.assertEqual(status, 400, msg=f"bad_body={bad_body!r}")
            self.assertIn("error", err)

    def test_batching_inside_single_request(self) -> None:
        h = self.start_server(max_batch=3)
        items = [f"chunk-{i}" for i in range(10)]
        status, res = request_json(h.port, "POST", "/api/embed", {"input": items})
        self.assertEqual(status, 200)
        self.assertEqual(len(res["embeddings"]), 10)
        for i, item in enumerate(items):
            status_one, one = request_json(h.port, "POST", "/api/embed", {"input": [item]})
            self.assertEqual(status_one, 200)
            self.assertEqual(res["embeddings"][i], one["embeddings"][0])

    def test_rerank_sorted_and_top_n(self) -> None:
        h = self.start_server()
        docs = ["unrelated one", "target phrase", "another doc", "fourth doc"]
        status, full = request_json(
            h.port, "POST", "/api/rerank", {"query": "target phrase", "documents": docs}
        )
        self.assertEqual(status, 200)
        self.assertEqual(full["model"], server.DEFAULT_RERANK_MODEL)
        results = full["results"]
        self.assertEqual(len(results), 4)
        self.assertEqual(results[0]["index"], 1)
        self.assertAlmostEqual(results[0]["relevance_score"], 1.0, places=5)
        scores = [r["relevance_score"] for r in results]
        self.assertEqual(scores, sorted(scores, reverse=True))

        status, top2 = request_json(
            h.port,
            "POST",
            "/api/rerank",
            {"query": "target phrase", "documents": docs, "top_n": 2},
        )
        self.assertEqual(status, 200)
        self.assertEqual(len(top2["results"]), 2)
        self.assertEqual(top2["results"], results[:2])

    def test_rerank_disabled_404(self) -> None:
        h = self.start_server(rerank_model=None)
        status, health = request_json(h.port, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertIsNone(health["rerankModel"])

        status, err = request_json(
            h.port, "POST", "/api/rerank", {"query": "q", "documents": ["a", "b"]}
        )
        self.assertEqual(status, 404)
        self.assertIn("error", err)

    def test_non_loopback_exits_nonzero(self) -> None:
        self.assertTrue(server.is_loopback_host("127.0.0.1"))
        self.assertTrue(server.is_loopback_host("::1"))
        self.assertTrue(server.is_loopback_host("localhost"))
        self.assertFalse(server.is_loopback_host("0.0.0.0"))
        self.assertFalse(server.is_loopback_host("::"))
        self.assertFalse(server.is_loopback_host("192.0.2.5"))

        proc = subprocess.run(
            [sys.executable, "-B", str(CONTRIB_DIR / "server.py"), "--fake", "--host", "0.0.0.0", "--port", "0"],
            capture_output=True,
            text=True,
            timeout=120,
        )
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn("loopback", proc.stderr.lower())

    def test_request_log_contains_no_input_text(self) -> None:
        h = self.start_server()
        embed_canary = "CANARY_EMBED_SECRET_TOKEN_XYZ"
        rerank_canary = "CANARY_RERANK_SECRET_TOKEN_XYZ"
        status, _ = request_json(h.port, "POST", "/api/embed", {"input": [embed_canary]})
        self.assertEqual(status, 200)
        h.wait_logs(1)
        status, _ = request_json(
            h.port, "POST", "/api/rerank", {"query": rerank_canary, "documents": [rerank_canary, "other"]}
        )
        self.assertEqual(status, 200)
        h.wait_logs(2)
        self.assertGreaterEqual(len(h.logs), 2)
        joined = "\n".join(h.logs)
        self.assertNotIn(embed_canary, joined)
        self.assertNotIn(rerank_canary, joined)
        self.assertIn("POST /api/embed", h.logs[0])
        self.assertIn("items=1", h.logs[0])
        self.assertIn("status=200", h.logs[0])
        self.assertIn("ms=", h.logs[0])
        self.assertIn("POST /api/rerank", h.logs[1])
        self.assertIn("items=2", h.logs[1])

    def test_control_tokens_in_text_are_neutralised(self) -> None:
        for token in ("<|image_pad|>", "<|vision_start|>", "<|video_pad|>", "<|im_start|>", "<|endoftext|>"):
            raw = f"a {token} b"
            for item in (raw, {"text": raw}):
                got = server.normalize_item(item, [], 1024).text
                self.assertIsNotNone(got)
                self.assertNotIn(token, got, msg=token)
                # Only a zero-width space is added; every visible character stays.
                self.assertEqual(got.replace("\u200b", ""), raw)
        for plain in ("a <| b |> c", "x <|> y", "if (a<b || c>d)", "<think>ok</think>", "caf\u00e9 \u0131\u015f"):
            self.assertEqual(server.normalize_item(plain, [], 1024).text, plain)

    def test_control_tokens_never_reach_the_model(self) -> None:
        h = self.start_server()
        seen: list[str | None] = []
        real_embed = h.httpd.runtime.embed
        real_rerank = h.httpd.runtime.rerank

        def spy_embed(items, **kwargs):  # type: ignore[no-untyped-def]
            seen.extend([*(it.text for it in items), kwargs["instruction"]])
            return real_embed(items, **kwargs)

        def spy_rerank(query, documents, **kwargs):  # type: ignore[no-untyped-def]
            seen.extend([query.text, *(it.text for it in documents), kwargs["instruction"]])
            return real_rerank(query, documents, **kwargs)

        text = "made-up <|image_pad|> sentence"
        with mock.patch.object(h.httpd.runtime, "embed", spy_embed), mock.patch.object(
            h.httpd.runtime, "rerank", spy_rerank
        ):
            st, _ = request_json(h.port, "POST", "/api/embed", {"input": [text], "instruction": text})
            self.assertEqual(st, 200)
            st, _ = request_json(
                h.port, "POST", "/api/rerank", {"query": text, "documents": [text], "instruction": text}
            )
            self.assertEqual(st, 200)
        self.assertEqual(len(seen), 5)
        for got in seen:
            self.assertNotIn("<|image_pad|>", got)

    def test_unexpected_error_logs_class_and_place_without_text(self) -> None:
        h = self.start_server()
        canary = "CANARY_FAILING_ITEM_TEXT"

        def boom(items, **_kwargs):  # type: ignore[no-untyped-def]
            raise RuntimeError(f"cannot process {items[0].text}")

        with mock.patch.object(h.httpd.runtime, "embed", boom):
            st, err = request_json(h.port, "POST", "/api/embed", {"input": [canary]})
        self.assertEqual(st, 500)
        self.assertEqual(err, {"error": "internal error: RuntimeError"})
        lines = [line for line in h.logs if "RuntimeError" in line]
        self.assertEqual(len(lines), 1, msg=h.logs)
        place = f"{Path(__file__).name}:{boom.__code__.co_firstlineno + 1}"
        self.assertTrue(lines[0].endswith(f" {place}"), msg=lines[0])
        self.assertNotIn(canary, "\n".join(h.logs))
        self.assertNotIn(str(Path(__file__).parent), "\n".join(h.logs))

    def test_bench_url_mode_against_fake_server(self) -> None:
        h = self.start_server()
        with tempfile.TemporaryDirectory() as tmpdir:
            texts_path = Path(tmpdir) / "texts.jsonl"
            lines = [json.dumps({"text": f"CANARY_BENCH_TEXT_{i:03d}"}) for i in range(20)]
            texts_path.write_text("\n".join(lines) + "\n", encoding="utf-8")

            proc = subprocess.run(
                [
                    sys.executable,
                    "-B",
                    str(CONTRIB_DIR / "bench.py"),
                    "--texts",
                    str(texts_path),
                    "--url",
                    f"http://127.0.0.1:{h.port}/api/embed",
                    "--batch",
                    "4",
                    "--compare-dims",
                    "64,32",
                ],
                capture_output=True,
                text=True,
                timeout=120,
            )
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
            self.assertNotIn("CANARY_BENCH_TEXT", proc.stdout)
            payload = json.loads(proc.stdout)
            self.assertEqual(payload["n_texts"], 20)
            self.assertEqual(payload["dims"], 64)
            self.assertIn("seconds", payload)
            self.assertIn("texts_per_s", payload)
            self.assertIn("compare_dims", payload)
            overlap = payload["compare_dims"]["mean_top10_overlap"]
            self.assertAlmostEqual(overlap["64"], 1.0, places=5)
            self.assertIn("32", overlap)


class _StubDevice:
    def __init__(self, spec: object) -> None:
        self.type = str(spec)

    def __eq__(self, other: object) -> bool:
        if isinstance(other, _StubDevice):
            return self.type == other.type
        return False

    def __repr__(self) -> str:
        return f"device(type={self.type!r})"


def _make_stub_torch(*, mps_available: bool = True, cuda_available: bool = False) -> types.ModuleType:
    stub = types.ModuleType("torch")
    stub.bfloat16 = "bfloat16"
    stub.float16 = "float16"
    stub.float32 = "float32"
    stub.device = _StubDevice
    stub.inference_mode = contextlib.nullcontext
    stub.backends = types.SimpleNamespace(
        mps=types.SimpleNamespace(is_available=lambda: mps_available)
    )
    stub.cuda = types.SimpleNamespace(is_available=lambda: cuda_available)
    nn_mod = types.ModuleType("torch.nn")
    nn_mod.Module = type("Module", (), {})
    stub.nn = nn_mod
    return stub


class QwenServerRealPathTests(unittest.TestCase):
    def setUp(self) -> None:
        self._saved_modules = {
            name: sys.modules.get(name) for name in ("torch", "torch.nn", "PIL", "PIL.Image")
        }
        self._saved_sys_path = sys.path[:]
        self._saved_hf_offline = os.environ.get("HF_HUB_OFFLINE")
        self._servers: list[tuple[server.QwenHTTPServer, threading.Thread]] = []

    def tearDown(self) -> None:
        while self._servers:
            httpd, thread = self._servers.pop()
            httpd.shutdown()
            httpd.server_close()
            thread.join(timeout=5)
        for name, mod in self._saved_modules.items():
            if mod is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = mod
        sys.path[:] = self._saved_sys_path
        if self._saved_hf_offline is None:
            os.environ.pop("HF_HUB_OFFLINE", None)
        else:
            os.environ["HF_HUB_OFFLINE"] = self._saved_hf_offline

    def test_real_model_path_embed_and_rerank(self) -> None:
        stub_torch = _make_stub_torch(mps_available=True, cuda_available=False)
        sys.modules["torch"] = stub_torch
        sys.modules["torch.nn"] = stub_torch.nn

        embed_script = """import torch


class StubModule(torch.nn.Module):
    def __init__(self):
        self.to_calls = []
        self.eval_calls = 0

    def to(self, *args, **kwargs):
        self.to_calls.append((args, kwargs))
        return self

    def eval(self):
        self.eval_calls += 1
        return self


_UNSET = object()


class Qwen3VLEmbedder:
    def __init__(self, model_name_or_path, max_length=_UNSET, **kwargs):
        self.model_name_or_path = model_name_or_path
        self.received_kwargs = dict(kwargs)
        if max_length is not _UNSET:
            self.received_kwargs["max_length"] = max_length
        self.model = StubModule()

    def process(self, inputs, normalize=True):
        rows = []
        for idx, _ in enumerate(inputs):
            rows.append([
                float(idx + 1),
                float(idx + 2),
                0.5,
                -0.5,
                1.0,
                2.0,
                -1.0,
                0.25,
            ])
        return rows
"""
        rerank_script = """import torch


class StubModule(torch.nn.Module):
    def __init__(self):
        self.to_calls = []
        self.eval_calls = 0

    def to(self, *args, **kwargs):
        self.to_calls.append((args, kwargs))
        return self

    def eval(self):
        self.eval_calls += 1
        return self


_UNSET = object()


class Qwen3VLReranker:
    def __init__(self, model_name_or_path, max_length=_UNSET, **kwargs):
        self.model_name_or_path = model_name_or_path
        self.received_kwargs = dict(kwargs)
        if max_length is not _UNSET:
            self.received_kwargs["max_length"] = max_length
        self.device = torch.device("cpu")
        self.model = StubModule()
        self.score_linear = StubModule()

    def process(self, payload):
        return [float(len(doc.get("text", ""))) for doc in payload["documents"]]
"""

        with tempfile.TemporaryDirectory() as tmpdir:
            snapshot_dir = Path(tmpdir)
            scripts_dir = snapshot_dir / "scripts"
            scripts_dir.mkdir(parents=True)
            (scripts_dir / "qwen3_vl_embedding.py").write_text(embed_script, encoding="utf-8")
            (scripts_dir / "qwen3_vl_reranker.py").write_text(rerank_script, encoding="utf-8")

            args = server.build_arg_parser().parse_args([
                "--host",
                "127.0.0.1",
                "--port",
                "0",
                "--embed-model",
                str(snapshot_dir),
                "--rerank-model",
                str(snapshot_dir),
                "--max-length",
                "2048",
            ])
            config = server.ServerConfig(
                host=args.host,
                port=args.port,
                embed_model=args.embed_model,
                rerank_model=args.rerank_model,
                device=args.device,
                dtype=args.dtype,
                max_batch=args.max_batch,
                max_length=args.max_length,
                allow_dirs=list(args.allow_dirs),
                allow_remote=bool(args.allow_remote),
                fake=bool(args.fake),
            )
            logs: list[str] = []
            httpd = server.create_server(config, log_fn=logs.append)
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            self._servers.append((httpd, thread))
            port = int(httpd.server_address[1])

            status, embed_resp = request_json(
                port, "POST", "/api/embed", {"input": ["first", "second"]}
            )
            self.assertEqual(status, 200)
            self.assertEqual(embed_resp["dims"], 8)
            expected_row0 = [1.0, 2.0, 0.5, -0.5, 1.0, 2.0, -1.0, 0.25]
            expected_row1 = [2.0, 3.0, 0.5, -0.5, 1.0, 2.0, -1.0, 0.25]
            self.assertEqual(embed_resp["embeddings"], [expected_row0, expected_row1])

            # Production MIN_DIMENSIONS is 32; lower temporarily to verify dimensions=4 truncation.
            with mock.patch.object(server, "MIN_DIMENSIONS", 1):
                status, trunc_resp = request_json(
                    port, "POST", "/api/embed", {"input": ["first"], "dimensions": 4}
                )
            self.assertEqual(status, 200)
            self.assertEqual(trunc_resp["dims"], 4)
            trunc_vec = trunc_resp["embeddings"][0]
            self.assertEqual(len(trunc_vec), 4)
            self.assertAlmostEqual(l2_norm(trunc_vec), 1.0, places=6)
            expected_trunc = server.l2_normalize(expected_row0[:4])
            for got, exp in zip(trunc_vec, expected_trunc):
                self.assertAlmostEqual(got, exp, places=6)

            embedder = httpd.runtime._embedder
            self.assertIsNotNone(embedder)
            self.assertEqual(embedder.model_name_or_path, str(snapshot_dir))
            self.assertEqual(set(embedder.received_kwargs.keys()), {"max_length", "dtype"})
            self.assertEqual(embedder.received_kwargs["max_length"], 2048)
            self.assertIs(embedder.received_kwargs["dtype"], stub_torch.bfloat16)
            self.assertNotIn("device", embedder.received_kwargs)
            self.assertNotIn("torch_dtype", embedder.received_kwargs)
            self.assertEqual(
                embedder.model.to_calls,
                [((), {"device": "mps", "dtype": stub_torch.bfloat16})],
            )
            self.assertEqual(embedder.model.eval_calls, 1)

            docs = ["short", "longest document here", "medium text", "tiny"]
            status, rerank_resp = request_json(
                port, "POST", "/api/rerank", {"query": "q", "documents": docs}
            )
            self.assertEqual(status, 200)
            self.assertEqual(
                rerank_resp["results"],
                [
                    {"index": 1, "relevance_score": 21.0},
                    {"index": 2, "relevance_score": 11.0},
                    {"index": 0, "relevance_score": 5.0},
                    {"index": 3, "relevance_score": 4.0},
                ],
            )

            status, top2_resp = request_json(
                port,
                "POST",
                "/api/rerank",
                {"query": "q", "documents": docs, "top_n": 2},
            )
            self.assertEqual(status, 200)
            self.assertEqual(
                top2_resp["results"],
                [
                    {"index": 1, "relevance_score": 21.0},
                    {"index": 2, "relevance_score": 11.0},
                ],
            )

            reranker = httpd.runtime._reranker
            self.assertIsNotNone(reranker)
            self.assertEqual(reranker.model_name_or_path, str(snapshot_dir))
            self.assertEqual(set(reranker.received_kwargs.keys()), {"max_length", "dtype"})
            self.assertEqual(reranker.received_kwargs["max_length"], 2048)
            self.assertIs(reranker.received_kwargs["dtype"], stub_torch.bfloat16)
            self.assertNotIn("device", reranker.received_kwargs)
            self.assertNotIn("torch_dtype", reranker.received_kwargs)
            self.assertEqual(
                reranker.model.to_calls,
                [((), {"device": "mps", "dtype": stub_torch.bfloat16})],
            )
            self.assertEqual(reranker.model.eval_calls, 1)
            self.assertEqual(
                reranker.score_linear.to_calls,
                [((), {"device": "mps", "dtype": stub_torch.bfloat16})],
            )
            self.assertEqual(reranker.score_linear.eval_calls, 1)
            self.assertEqual(reranker.device, stub_torch.device("mps"))

    def test_filter_init_kwargs_without_var_keyword(self) -> None:
        class StrictWrapper:
            def __init__(self, model_name_or_path: str, dtype: object = None) -> None:
                self.model_name_or_path = model_name_or_path
                self.dtype = dtype

        filtered = server._filter_init_kwargs(
            StrictWrapper,
            {"model_name_or_path": "/snap", "max_length": 1024, "dtype": "bfloat16"},
        )
        self.assertEqual(filtered, {"model_name_or_path": "/snap", "dtype": "bfloat16"})

    def test_real_path_image_decode_400_and_server_fault_500(self) -> None:
        stub_torch = _make_stub_torch(mps_available=True, cuda_available=False)
        sys.modules["torch"] = stub_torch
        sys.modules["torch.nn"] = stub_torch.nn

        class UnidentifiedImageError(OSError):
            pass

        class DecompressionBombError(Exception):
            pass

        decode_mode = {"exc": None}

        class StubPilImage:
            def __init__(self, raw: bytes) -> None:
                self._raw = raw

            def __enter__(self) -> StubPilImage:
                return self

            def __exit__(self, *args: object) -> None:
                return None

            def load(self) -> None:
                if decode_mode["exc"] is not None:
                    raise decode_mode["exc"]

            def convert(self, mode: str) -> bytes:
                return self._raw

        pil_pkg = types.ModuleType("PIL")
        pil_image = types.ModuleType("PIL.Image")
        pil_image.UnidentifiedImageError = UnidentifiedImageError
        pil_image.DecompressionBombError = DecompressionBombError
        pil_image.open = lambda bio: StubPilImage(bio.read())
        pil_pkg.Image = pil_image
        sys.modules["PIL"] = pil_pkg
        sys.modules["PIL.Image"] = pil_image

        embed_script = """import torch

class StubModule(torch.nn.Module):
    def to(self, *args, **kwargs):
        return self
    def eval(self):
        return self

class Qwen3VLEmbedder:
    def __init__(self, model_name_or_path, max_length=None, **kwargs):
        self.model = StubModule()

    def process(self, inputs, normalize=True):
        for item in inputs:
            t = item.get("text")
            if t == "trigger_runtime_err":
                raise RuntimeError("mps out of memory")
            if t == "trigger_os_err":
                raise OSError("device lost")
        return [[1.0, 0.0, 0.0, 0.0] for _ in inputs]
"""
        rerank_script = """import torch

class StubModule(torch.nn.Module):
    def to(self, *args, **kwargs):
        return self
    def eval(self):
        return self

class Qwen3VLReranker:
    def __init__(self, model_name_or_path, max_length=None, **kwargs):
        self.model = StubModule()

    def process(self, payload):
        return [0.5 for _ in payload["documents"]]
"""
        with tempfile.TemporaryDirectory() as tmpdir:
            snap = Path(tmpdir)
            scripts_dir = snap / "scripts"
            scripts_dir.mkdir(parents=True)
            (scripts_dir / "qwen3_vl_embedding.py").write_text(embed_script, encoding="utf-8")
            (scripts_dir / "qwen3_vl_reranker.py").write_text(rerank_script, encoding="utf-8")

            cfg = server.ServerConfig(
                host="127.0.0.1",
                port=0,
                embed_model=str(snap),
                rerank_model=str(snap),
                fake=False,
            )
            httpd = server.create_server(cfg, log_fn=lambda _: None)
            thread = threading.Thread(target=httpd.serve_forever, daemon=True)
            thread.start()
            self._servers.append((httpd, thread))
            port = int(httpd.server_address[1])

            good_b64 = base64.b64encode(make_png(1, 2, 3)).decode("ascii")
            st_ok, _ = request_json(port, "POST", "/api/embed", {"input": [{"image": good_b64}]})
            self.assertEqual(st_ok, 200)

            for exc in (
                OSError("image file is truncated"),
                ValueError("invalid image palette"),
                UnidentifiedImageError("cannot identify image file"),
            ):
                decode_mode["exc"] = exc
                st, err = request_json(port, "POST", "/api/embed", {"input": [{"image": good_b64}]})
                self.assertEqual(st, 400, msg=repr(exc))
                self.assertIn("cannot decode image", err["error"])

                st_r, err_r = request_json(
                    port, "POST", "/api/rerank", {"query": {"image": good_b64}, "documents": ["doc"]}
                )
                self.assertEqual(st_r, 400, msg=repr(exc))
                self.assertIn("cannot decode image", err_r["error"])

            decode_mode["exc"] = None
            for trigger in ("trigger_runtime_err", "trigger_os_err"):
                st_500, err_500 = request_json(port, "POST", "/api/embed", {"input": [trigger]})
                self.assertEqual(st_500, 500, msg=trigger)
                self.assertIn("internal error", err_500["error"])

            # Missing PIL must remain a 500 server fault, not 400.
            with mock.patch.dict(sys.modules, {"PIL": None, "PIL.Image": None}):
                st_no_pil, err_no_pil = request_json(port, "POST", "/api/embed", {"input": [{"image": good_b64}]})
                self.assertEqual(st_no_pil, 500)
                self.assertIn("internal error", err_no_pil["error"])


if __name__ == "__main__":
    unittest.main()
