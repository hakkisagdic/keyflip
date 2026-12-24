"""For the tests: an invented home with conversations and an index, and a fake embedding server on 127.0.0.1."""
import contextlib
import hashlib
import io
import json
import os
import re
import struct
import subprocess
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
DIM = 64


def quiet(main, *argv):
    """Run a script's main() -> (exit code or message, what it printed)."""
    said = io.StringIO()
    with contextlib.redirect_stdout(said), contextlib.redirect_stderr(said):
        try:
            code = main([str(a) for a in argv])
        except SystemExit as e:
            code = e.code
    return code, said.getvalue()


class TempCase(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="chunk-race-test-")
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name).resolve()

    def node(self, script, *argv, ok=True):
        """Run a Node step with the invented home only: no variable of the real user reaches it."""
        env = {"PATH": os.environ["PATH"], "HOME": str(self.tmp / "home"), "TMPDIR": str(self.tmp)}
        r = subprocess.run(["node", str(HERE / script), *map(str, argv)], env=env, capture_output=True, text=True)
        if ok:
            self.assertEqual(r.returncode, 0, r.stderr)
        return r


def fake_vector(text):
    """Texts that share words get similar vectors."""
    v = [0.0] * DIM
    for word in re.findall(r"\w+", text.lower()):
        v[int(hashlib.md5(word.encode()).hexdigest(), 16) % DIM] += 1.0
    return v if any(v) else [1.0] * DIM


class FakeServer:
    """Answers /api/embed. `fail` = status codes for the next requests; `before(n)` runs when request n arrives."""

    def __init__(self, case):
        self.requests, self.fail, self.before = [], [], lambda n: None
        fake = self

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self):
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                fake.requests.append(body)
                fake.before(len(fake.requests))
                status = fake.fail.pop(0) if fake.fail else 200
                answer = {"embeddings": [fake_vector(t) for t in body["input"]]} if status == 200 else {"error": "x"}
                data = json.dumps(answer).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def log_message(self, *args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        thread.start()
        case.addCleanup(thread.join)
        case.addCleanup(server.server_close)
        case.addCleanup(server.shutdown)
        self.url = f"http://127.0.0.1:{server.server_port}/api/embed"

    @property
    def texts(self):
        return [t for r in self.requests for t in r["input"]]


def key(conversation_id):
    return hashlib.sha1(conversation_id.encode()).hexdigest()[:16]


def write_space(index, name, rows, model="Qwen/Qwen3-VL-Embedding-8B"):
    """{conversation id: [vector, ...]} as a space of the index: vec.json and one .f32 file per conversation."""
    vectors = index / "spaces" / name / "vectors"
    vectors.mkdir(parents=True)
    for cid, chunks in rows.items():
        (vectors / f"{key(cid)}.f32").write_bytes(b"".join(struct.pack(f"<{len(v)}f", *v) for v in chunks))
    listed = {cid: {"vec": {"count": len(c)}, "chunkHashes": [f"{i:016x}" for i in range(len(c))]} for cid, c in rows.items()}
    (vectors.parent / "vec.json").write_text(json.dumps({"space": name, "model": model, "rows": listed}))
    return vectors


def write_home(home, talks, chunks=5):
    """{name: [(role, text), ...]} as Claude Code transcripts, and a meta.json that lists them. -> index directory"""
    projects = home / ".claude" / "projects" / "-work-harbour"
    index = home / ".config" / "keyflip" / "conv-index"
    projects.mkdir(parents=True)
    index.mkdir(parents=True)
    sources = {}
    for name, turns in talks.items():
        file = projects / f"{name}.jsonl"
        lines = [
            {
                "type": role,
                "cwd": "/work/harbour",
                "timestamp": f"2026-03-0{1 + i % 9}T10:00:00Z",
                "message": {"role": role, "content": text},
            }
            for i, (role, text) in enumerate(turns)
        ]
        file.write_text("".join(json.dumps(line) + "\n" for line in lines))
        cid = f"claude:local:{name}"
        sources[cid] = {"id": cid, "app": "claude", "path": str(file), "chunks": chunks}
    (index / "meta.json").write_text(json.dumps({"schemaVersion": 1, "sources": sources}))
    return index
