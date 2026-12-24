#!/usr/bin/env python3
"""Step 4: embed every distinct text once. Can be stopped at any time and started again; it goes on where it was.

Exit code 0: everything is embedded. 3: stopped before that (DUR, disk, time, Ctrl-C). 1: an error.
"""
import argparse
import fcntl
import hashlib
import json
import math
import shutil
import signal
import struct
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

from common import out_dir, read_lines, write_atomic, write_json

MODEL = "Qwen/Qwen3-VL-Embedding-8B"
GIB = 2**30
PAUSES = [2, 10, 30, 60]  # seconds before each new try: a server that restarts needs about a minute to load its model
SAVE_TEXTS = 512  # a vector file holds about this many rows ...
SAVE_SECONDS = 30  # ... or half a minute of work, which is all a crash can cost
SAY_SECONDS = 10


def cache_key(text, instruction=""):
    return hashlib.sha256(((instruction + "\0" if instruction else "") + text).encode("utf-8")).hexdigest()


class Cache:
    """vectors/<n>.f16: a JSON line {dim, hashes}, then the rows as little-endian float16, each of length 1."""

    def __init__(self, folder, model, dims):
        folder.mkdir(mode=0o700, exist_ok=True)
        self.folder = folder
        self.lock = open(folder / ".lock", "w")
        try:
            fcntl.flock(self.lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            sys.exit("another embed.py is working in this directory")
        space = {"model": model, "dims": dims}
        if (folder / "space.json").exists():
            if json.loads((folder / "space.json").read_text()) != space:
                sys.exit("the vectors here are of another model or size; take a new directory")
        else:
            write_json(folder / "space.json", space)
        self.dim, self.done, self.number = 0, set(), 0
        for file in sorted(folder.glob("*.f16")):
            with open(file, "rb") as f:
                line = f.readline()
            head = json.loads(line)
            if file.stat().st_size != len(line) + len(head["hashes"]) * head["dim"] * 2:
                sys.exit(f"{file} is damaged: delete it and start again")
            self.dim = head["dim"]
            self.done.update(head["hashes"])
            self.number = int(file.stem)
        self.new = []  # (hash, row): one append, so a signal never leaves one without the other

    def add(self, h, vector):
        norm = math.sqrt(sum(x * x for x in vector))
        if not vector or not math.isfinite(norm) or norm == 0:
            raise ValueError("the server sent a vector that is empty, zero or not a number")
        if len(vector) != (self.dim or len(vector)):
            raise ValueError(f"the server sent {len(vector)} dimensions after {self.dim}")
        self.dim = len(vector)
        self.new.append((h, struct.pack(f"<{self.dim}e", *(x / norm for x in vector))))

    def save(self):
        if not self.new:
            return
        hashes, rows = zip(*self.new)
        head = json.dumps({"dim": self.dim, "hashes": hashes}).encode("ascii") + b"\n"
        write_atomic(self.folder / f"{self.number + 1:06d}.f16", head, *rows)
        self.number += 1
        self.done.update(hashes)
        self.new = []

    def close(self):
        self.lock.close()


def post(url, body, count):
    """One request -> the vectors in the order of the texts, and the seconds of the try that worked: waiting for a server
    that restarts is not its speed. The text never appears in an error."""
    data = json.dumps(body).encode("ascii")
    request = urllib.request.Request(url, data, {"Content-Type": "application/json"})
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))  # never through a proxy
    for pause in [*PAUSES, None]:
        before = time.monotonic()
        try:
            with opener.open(request, timeout=min(300, max(60, count * 5))) as response:
                vectors = json.load(response).get("embeddings")
            if not isinstance(vectors, list) or len(vectors) != count:
                raise ValueError("the server did not send one vector per text")
            return vectors, time.monotonic() - before
        except urllib.error.HTTPError as e:
            why = f"http {e.code}"
            if e.code < 500:
                break
        except OSError as e:  # refused, reset, timed out
            why = type(e).__name__
        if pause is not None:
            time.sleep(pause)
    raise RuntimeError(f"the embedding server failed: {why}")


def batches(rows, size):
    batch = []
    for row in rows:
        if batch and (len(batch) == size or batch[0].get("instruction") != row.get("instruction")):
            yield batch
            batch = []
        batch.append(row)
    if batch:
        yield batch


def why_stop(out, min_free_gib, deadline):
    if (out / "DUR").exists() or (out.parent / "DUR").exists():
        return "a file named DUR is there"
    free = shutil.disk_usage(out).free / GIB
    if free < min_free_gib:
        return f"{free:.0f} GiB of disk are free, the limit is {min_free_gib:g}"
    if deadline and time.monotonic() >= deadline:
        return "the time is over"
    return None


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", required=True)
    ap.add_argument("--url", required=True, help="for example http://127.0.0.1:11435/api/embed")
    ap.add_argument("--model", default=MODEL)
    ap.add_argument("--dims", type=int, default=0, help="shorter vectors, if the server can (default: its own size)")
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--min-free-gib", type=float, default=240)
    ap.add_argument("--max-minutes", type=float, default=0, help="0 = no limit")
    args = ap.parse_args(argv)
    if args.batch < 1:
        ap.error("--batch must be 1 or more")
    if urllib.parse.urlsplit(args.url).hostname not in ("127.0.0.1", "localhost", "::1"):
        sys.exit("refused: the texts are private conversations, so the server must be on this machine")
    out = out_dir(args.out)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    started = time.monotonic()
    deadline = started + args.max_minutes * 60 if args.max_minutes > 0 else 0

    cache = Cache(out / "vectors", args.model, args.dims)
    rows = [r for r in read_lines(out / "texts.jsonl") if r.get("embed")]
    todo = [r for r in rows if r["h"] not in cache.done]
    chars_left = sum(len(r["text"]) for r in todo)
    print(f"{len(rows)} texts, {len(rows) - len(todo)} are there already, {chars_left / 1e6:.2f} M characters to go", flush=True)

    speed_file = out / "speed.json"  # of all runs together, documents only: what the projection needs
    speed = json.loads(speed_file.read_text()) if speed_file.exists() else {"texts": 0, "chars": 0, "seconds": 0}
    done = done_chars = 0
    busy = 0.0
    said = saved = started
    stop = None

    def save():
        cache.save()
        write_json(speed_file, speed)

    try:
        for batch in batches(todo, args.batch):
            stop = why_stop(out, args.min_free_gib, deadline)
            if stop:
                break
            instruction = batch[0].get("instruction", "")
            if any(cache_key(r["text"], instruction) != r["h"] for r in batch):
                raise ValueError("a text in texts.jsonl does not match its hash")
            body = {"model": args.model, "input": [r["text"] for r in batch]}
            if instruction:
                body["instruction"] = instruction
            if args.dims:
                body["dimensions"] = args.dims
            vectors, seconds = post(args.url, body, len(batch))
            now = time.monotonic()
            for row, vector in zip(batch, vectors):
                cache.add(row["h"], vector)
            chars = sum(len(r["text"]) for r in batch)
            done, done_chars, busy = done + len(batch), done_chars + chars, busy + seconds
            if not instruction:
                speed["texts"] += len(batch)
                speed["chars"] += chars
                speed["seconds"] += seconds
            if len(cache.new) >= SAVE_TEXTS or now - saved >= SAVE_SECONDS:
                save()
                saved = now
            if now - said >= SAY_SECONDS:
                said = now
                left = (chars_left - done_chars) * (now - started) / max(1, done_chars)
                free = shutil.disk_usage(out).free / GIB
                print(
                    f"{done}/{len(todo)} texts, {done_chars / busy:.0f} characters/s, "
                    f"about {left // 3600:.0f} h {left % 3600 // 60:.0f} min left, {free:.0f} GiB free",
                    flush=True,
                )
    except KeyboardInterrupt:
        stop = "interrupted"
    except (RuntimeError, ValueError) as e:
        stop = str(e)
        save()
        print(f"ERROR after {done} texts: {e}", file=sys.stderr)
        return 1
    finally:
        save()
        cache.close()
    print(f"{done} texts embedded, {len(todo) - done} to go" + (f"; stopped: {stop}" if stop else ""))
    return 3 if stop else 0


if __name__ == "__main__":
    sys.exit(main())
