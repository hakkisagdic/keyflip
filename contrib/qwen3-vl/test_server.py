from __future__ import annotations

import base64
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
import unittest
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
        kwargs: dict[str, object] = {
            "host": "127.0.0.1",
            "port": 0,
            "fake": True,
            "allow_dirs": [],
        }
        kwargs.update(config_overrides)
        self.config = server.ServerConfig(**kwargs)  # type: ignore[arg-type]
        self.httpd = server.create_server(self.config, log_fn=self.logs.append)
        self.port = int(self.httpd.server_address[1])
        self.thread = threading.Thread(target=self.httpd.serve_forever, daemon=True)
        self.thread.start()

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
        self.assertFalse(server.is_loopback_host("192.168.1.5"))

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
        status, _ = request_json(
            h.port, "POST", "/api/rerank", {"query": rerank_canary, "documents": [rerank_canary, "other"]}
        )
        self.assertEqual(status, 200)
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


if __name__ == "__main__":
    unittest.main()
