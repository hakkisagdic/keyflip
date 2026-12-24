"""What split.py, embed.py and score.py share: a safe output directory and JSONL files."""
import json
import os
import sys
from pathlib import Path


def out_dir(name):
    """The outputs hold private conversations, so they never go where a commit could pick them up."""
    out = Path(name).resolve()
    if any((d / ".git").exists() for d in (out, *out.parents)):
        sys.exit(f"refused: {name} is inside a git work tree")
    if any((d / "meta.json").exists() for d in (out, *out.parents)):
        sys.exit(f"refused: {name} is inside keyflip's index")
    if not out.is_dir():
        sys.exit(f"{name} does not exist: run sample.js first")
    return out


def read_lines(file):
    with open(file, encoding="utf-8") as f:
        for line in f:
            yield json.loads(line)


def write_atomic(file, *parts):
    """All of the bytes under the real name, or none of them."""
    file = Path(file)
    tmp = file.with_name(file.name + ".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with open(fd, "wb") as f:
        for part in parts:
            f.write(part)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, file)


def write_json(file, value):
    write_atomic(file, json.dumps(value, indent=1).encode("ascii"))
