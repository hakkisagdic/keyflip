#!/usr/bin/env python3
"""Step 2: cut every long turn of the sample in every way. Writes pieces-<way>.jsonl; prints counts only.

Sizes are UTF-16 units, as in JavaScript, so 1400 means the same here as in src/convindex.js.
`today` overlaps its pieces; the pieces of every other way joined together are the text again.
"""
import argparse
import importlib.metadata
import inspect
import json
import re
import sys
from collections import Counter

from common import out_dir, read_lines, write_atomic

TARGET = 1400  # CHUNK_TARGET
OVERLAP = 180  # CHUNK_OVERLAP
HARD = 2100  # a whole turn may be this long too (1.5 x the target)
SMALL = 200  # a piece under this joins its neighbour as long as both stay under HARD
CHONKIE = "1.7.0"
MULTILINGUAL = "minishlab/potion-multilingual-128M"
WAYS = ["today", "boundary", "recursive", "semantic", "semantic-multi", "recursive+semantic"]


def size(text):
    return len(text) if text.isascii() else len(text.encode("utf-16-le", "surrogatepass")) // 2


def today(text):
    """splitLong() of src/convindex.js. chunks.js stops when the two ever differ."""
    raw = text.encode("utf-16-le", "surrogatepass")
    out = []
    for i in range(0, len(raw), (TARGET - OVERLAP) * 2):
        out.append(raw[i : i + TARGET * 2].decode("utf-16-le", "surrogatepass"))
        if i + TARGET * 2 >= len(raw):
            break
    return out


# ---- boundary: paragraph, then line, then sentence, then word -------------------------------

BREAKS = [re.compile(p) for p in (r"\n[ \t]*\n\s*", r"\n\s*", r"[.!?…][\"'”’)\]]*\s+", r"\s+")]


def cut_at(text):
    """Where the first piece ends: after the last break of the best kind in the second half of the target."""
    window = text[:TARGET]
    while size(window) > TARGET:
        window = window[: len(window) - (size(window) - TARGET + 1) // 2]
    for least in (len(window) // 2, 1):
        for pattern in BREAKS:
            ends = [m.end() for m in pattern.finditer(window) if m.end() >= least]
            if ends:
                return ends[-1]
    return len(window)  # no space anywhere: a long key or a picture as text


def boundary(text):
    out = []
    while size(text) > TARGET:
        cut = cut_at(text)
        out.append(text[:cut])
        text = text[cut:]
    if text:
        out.append(text)
    return settle(out)


def settle(pieces):
    """The same size rule for every way: nothing over HARD, neighbours joined while they fit in the target."""
    out = []
    for piece in pieces:
        for part in boundary(piece) if size(piece) > HARD else [piece]:
            both = size(out[-1]) + size(part) if out else HARD + 1
            if both <= TARGET or (both <= HARD and min(size(out[-1]), size(part)) < SMALL):
                out[-1] += part
            elif part:
                out.append(part)
    return out


# ---- the ways with Chonkie ------------------------------------------------------------------

FENCE = re.compile(r"^( {0,3}(`{3,}|~{3,})([^\n]*)\n)(.*?)(^ {0,3}\2[`~]*[ \t]*(?:\n|\Z))", re.M | re.S)


def segments(text):
    """The text as (opening line, language, body, closing line) of a fenced block or (None, None, prose, None)."""
    at = 0
    for m in FENCE.finditer(text):
        if m.start() > at:
            yield None, None, text[at : m.start()], None
        yield m[1], (m[3].split() or [""])[0].lower(), m[4], m[5]
        at = m.end()
    if at < len(text):
        yield None, None, text[at:], None


def relay(text, parts):
    """A chunker may drop or trim white space. Find where its pieces start and cut the text itself there."""
    if "".join(parts) == text:
        return [p for p in parts if p]
    starts, at = [], 0
    for part in filter(None, map(str.strip, parts)):
        at = text.find(part, at)
        if at < 0:
            raise ValueError("a piece is not in the text")
        starts.append(at)
        at += len(part)
    starts = [0, *starts[1:], len(text)]
    return [text[a:b] for a, b in zip(starts, starts[1:]) if b > a]


def chunker(name, **options):
    """A Chonkie chunker, or a stop with the reason: a changed API must not turn into a silent fallback."""
    import chonkie

    cls = getattr(chonkie, name, None)
    known = inspect.signature(cls).parameters if cls else {}
    unknown = [k for k in options if k not in known]
    if not cls or unknown:
        sys.exit(f"chonkie {CHONKIE}: {name} takes ({', '.join(known)}), this script needs {', '.join(options)}")
    return cls(**options)


class Chonkie:
    def __init__(self, way):
        found = importlib.metadata.version("chonkie")
        if found != CHONKIE:
            sys.exit(f"this race was written for chonkie {CHONKIE}, found {found}")
        self.fell_back = Counter()  # (what, why) -> times `boundary` had to step in
        self.code_cut = 0
        self.by_language = {}
        steps = []
        if "recursive" in way:
            # Before semantic, structure only has to bring a text under the hard maximum.
            limit = HARD if "semantic" in way else TARGET
            steps.append((limit, chunker("RecursiveChunker", tokenizer="character", chunk_size=limit)))
        if "semantic" in way:
            # The semantic chunker counts tokens of its own model: about four characters each.
            model = {"embedding_model": MULTILINGUAL} if way == "semantic-multi" else {}
            steps.append((TARGET, chunker("SemanticChunker", chunk_size=TARGET // 4, **model)))
        self.steps = steps

    def run(self, what, chunk, text):
        try:
            return relay(text, [c.text for c in chunk(text)])
        except Exception as e:  # one odd block must not end a run of thousands; the counts are printed
            self.fell_back[what, type(e).__name__] += 1
            return boundary(text)

    def prose(self, text):
        parts = [text]
        for limit, chunk in self.steps:
            parts = [q for p in parts for q in (self.run("prose", chunk, p) if size(p) > limit else [p])]
        return parts

    def code(self, language, text):
        def chunk(body):
            if language not in self.by_language:
                self.by_language[language] = chunker("CodeChunker", tokenizer="character", chunk_size=TARGET, language=language)
            return self.by_language[language](body)

        self.code_cut += 1
        return self.run("code", chunk, text)

    def __call__(self, text):
        parts = []
        for opening, language, body, closing in segments(text):
            if opening is None:
                parts += self.prose(body)
            elif size(opening + body + closing) <= TARGET:
                parts.append(opening + body + closing)
            else:
                cut = self.code(language, body) or [""]
                cut[0] = opening + cut[0]
                cut[-1] += closing
                parts += cut
        return settle(parts)


def cutter(way):
    return {"today": today, "boundary": boundary}.get(way) or Chonkie(way)


# ---- command line ---------------------------------------------------------------------------

PROSE = "The lamp was cleaned before dusk. Its lens turned twice a minute! Gece yarısı sis bastı, feneri kimse görmedi.\n"
CHECK = (
    "User: how is the lamp kept?\n\n"
    + (PROSE * 9 + "\n") * 3
    + "```python\n"
    + "".join(f"def lamp_{i}(oil):\n    level = oil * {i}\n    return level\n\n" for i in range(60))
    + "```\n"
    + PROSE * 12
)


def follows_rules(way, text, pieces):
    return all(pieces) and max(map(size, pieces)) <= HARD and (way == "today" or "".join(pieces) == text)


def working_cutter(way):
    """A cutter that has just cut the invented text by the rules and without help from `boundary`, or a stop."""
    cut = cutter(way)
    pieces = cut(CHECK)
    fell_back = getattr(cut, "fell_back", Counter())
    if fell_back or not follows_rules(way, CHECK, pieces):
        sys.exit(f"{way} does not work here: pieces of {[size(p) for p in pieces]}, Chonkie failed on {dict(fell_back)}")
    if way not in ("today", "boundary"):
        cut.code_cut = 0
    return cut, pieces


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", help="the directory sample.js wrote")
    ap.add_argument("--ways", default=",".join(WAYS))
    ap.add_argument("--check", action="store_true", help="only try every way on an invented text")
    args = ap.parse_args(argv)
    ways = args.ways.split(",")
    if set(ways) - set(WAYS):
        ap.error("ways are " + ", ".join(WAYS))
    if args.check:
        for way in ways:
            print(f"{way} works: pieces of {[size(p) for p in working_cutter(way)[1]]}")
        return 0
    if not args.out:
        ap.error("--out is missing")
    out = out_dir(args.out)
    turns = {t["h"]: t["text"] for conv in read_lines(out / "sample.jsonl") for t in conv["long"]}
    for way in ways:
        file = out / f"pieces-{way}.jsonl"
        if file.exists():
            print(f"{way}: there already")
            continue
        cut, _ = working_cutter(way)
        rows, sizes = [], []
        for h, text in turns.items():
            pieces = cut(text)
            if not follows_rules(way, text, pieces):
                sys.exit(f"{way}: the pieces of turn {h} break the rules of a cut")
            sizes += map(size, pieces)
            rows.append(json.dumps({"h": h, "pieces": pieces}).encode("ascii") + b"\n")
        fell_back = getattr(cut, "fell_back", Counter())
        if turns and sum(n for (what, _), n in fell_back.items() if what == "prose") > len(turns) / 20:
            sys.exit(f"{way}: Chonkie failed on too much of the text: {dict(fell_back)}")
        write_atomic(file, *rows)
        print(f"{way}: {len(turns)} long turns, {len(sizes)} pieces, {sum(sizes) // max(1, len(sizes))} characters on average")
        if getattr(cut, "code_cut", 0):
            print(f"  long code blocks: {cut.code_cut}; cut by `boundary` instead of Chonkie: {dict(fell_back)}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
