#!/usr/bin/env python3
"""Step 5: how near the rest of the real index comes to every question. Writes background.json for rank.js.

The index holds the vectors of today's cut of nearly every conversation, by the same model. Here every one of them
outside the sample is compared with every question, exactly. Needs numpy. Only reads the index; prints counts and time.
"""
import argparse
import hashlib
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import numpy as np

from common import out_dir, write_json

KEEP = 60  # conversations per question; rank.js looks at the best 50
GROUP = 8192  # rows one thread holds: 128 MiB with 4096 dimensions
THREADS = 4


def question_vectors(out, dim):
    """-> (the questions, their vectors as columns of length 1)"""
    wanted = json.loads((out / "chunks.json").read_text())["questions"]
    found = {}
    for file in sorted((out / "vectors").glob("*.f16")):
        with open(file, "rb") as f:
            head = json.loads(f.readline())
            for h in set(wanted.values()) & set(head["hashes"]):
                if head["dim"] != dim:
                    sys.exit(f"the questions have {head['dim']} dimensions, --dim is {dim}")
                row = np.fromfile(file, "<f2", dim, offset=f.tell() + head["hashes"].index(h) * dim * 2)
                found[h] = row.astype(np.float32) / np.linalg.norm(row.astype(np.float32))
    if not wanted or set(wanted.values()) - set(found):
        sys.exit("not every question has a vector yet: run embed.py first")
    return list(wanted), np.stack([found[h] for h in wanted.values()], axis=1)


def chunk_counts(file, model):
    """{conversation id: its number of chunks}; the millions of hashes are never all in memory."""

    def count(pairs):
        return {k: len(v or []) if k == "chunkHashes" else v for k, v in pairs}

    if not file.exists():
        sys.exit(f"there is no vec.json in {file.parent}")
    doc = json.loads(file.read_bytes(), object_pairs_hook=count)
    if doc.get("model", model) != model:
        sys.exit("this space is of another model than the vectors of the questions")
    return {cid: row.get("chunkHashes", 0) for cid, row in doc["rows"].items()}


def groups(counts):
    """Lists of (conversation, first row, rows), each list with at most GROUP rows; a long one is in several."""
    group, room = [], GROUP
    for i, n in enumerate(counts):
        at = 0
        while at < n:
            rows = min(room, n - at)
            group.append((i, at, rows))
            at, room = at + rows, room - rows
            if not room:
                yield group
                group, room = [], GROUP
    if group:
        yield group


def read_rows(file, count, at, into):
    """Fill `into` from row `at` on. False when the file is not there or not of `count` rows."""
    try:
        with open(file, "rb", buffering=0) as f:
            if os.fstat(f.fileno()).st_size != count * into.shape[1] * 4:
                return False
            f.seek(at * into.shape[1] * 4)
            left = memoryview(into).cast("B")
            while left:
                got = f.readinto(left)
                if not got:
                    return False
                left = left[got:]
            return True
    except OSError:
        return False


def best_scores(group, files, counts, queries):
    """-> [(conversation, its best cosine with every question, or None when its file does not fit)]"""
    block = np.empty((sum(rows for _, _, rows in group), len(queries)), "<f4")
    found, start = [], 0
    for i, at, rows in group:
        part = block[start : start + rows]
        start += rows
        if not read_rows(files[i], counts[i], at, part):
            found.append((i, None))
            continue
        with np.errstate(all="ignore"):
            norms = np.sqrt(np.einsum("ij,ij->i", part, part))[:, None]
            scores = part @ queries / norms
        scores[~((norms > 0) & np.isfinite(norms))[:, 0]] = 0  # a zero row is near nothing
        found.append((i, scores.max(axis=0)))
    return found


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", required=True)
    ap.add_argument("--index", required=True, help="keyflip's conv-index directory")
    ap.add_argument("--space", required=True, help="the name of a directory under spaces/")
    ap.add_argument("--dim", type=int, default=4096)
    args = ap.parse_args(argv)
    out = out_dir(args.out)
    started = time.monotonic()
    names, queries = question_vectors(out, args.dim)
    sample = json.loads((out / "sample.json").read_text())
    away = {*sample["conversations"], *sample["forgotten"], *(k for q in sample["questions"] for k in q["correct"])}

    space = Path(args.index).expanduser() / "spaces" / args.space
    model = json.loads((out / "vectors/space.json").read_text())["model"]
    rows = {hashlib.sha1(c.encode()).hexdigest()[:16]: n for c, n in chunk_counts(space / "vec.json", model).items()}
    keys = sorted(k for k, n in rows.items() if n and k not in away)
    counts = [rows[k] for k in keys]
    files = [space / "vectors" / f"{k}.f32" for k in keys]

    best = np.full((len(keys), len(names)), -np.inf, np.float32)
    skipped = set()
    with ThreadPoolExecutor(THREADS) as pool:
        for found in pool.map(lambda group: best_scores(group, files, counts, queries), groups(counts)):
            for i, scores in found:
                if scores is None:
                    skipped.add(i)
                else:
                    np.maximum(best[i], scores, out=best[i])
    used = np.array([i for i in range(len(keys)) if i not in skipped], int)
    if not len(used):
        sys.exit("no vectors to compare with in this space")
    questions = {}
    for q, column in zip(names, best[used].T):
        order = np.argsort(-column, kind="stable")[:KEEP]
        questions[q] = [[float(column[i]), keys[used[i]]] for i in order]
    chunks = sum(counts[i] for i in used)
    write_json(
        out / "background.json",
        {"space": args.space, "conversations": len(used), "chunks": chunks, "questions": questions},
    )
    print(
        f"{len(names)} questions against {len(used)} conversations with {chunks} chunks "
        f"in {time.monotonic() - started:.0f} s\n"
        f"left out: {len(away & set(rows))} of the sample, listed as a copy or forgotten; "
        f"{len(skipped)} without a vector file of the right size"
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())
