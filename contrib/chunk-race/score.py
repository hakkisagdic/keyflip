#!/usr/bin/env python3
"""Step 6: how often each way of cutting finds the right conversation. One Markdown table, and score.json.

rank.js does the ranking with keyflip's own code; the counting and the statistics are here.
"""
import argparse
import json
import math
import random
import subprocess
import sys
from pathlib import Path

from common import out_dir, write_json

INDEX = "vectors in the whole index"  # rank.js gives it when background.json is there
WEIGHTS = ["1:0.25", "1:1", "1:2", "1:4"]  # words : vectors; the first is what keyflip uses
METRICS = {
    "first 1": lambda rank: float(rank == 1),
    "first 5": lambda rank: float(0 < rank <= 5),
    "first 10": lambda rank: float(0 < rank <= 10),
    "MRR": lambda rank: 1 / rank if rank else 0.0,
}
NOTE = (
    "The questions were written from chunks of today's cut, which favours `today`, most of all where the piece came "
    "from a long turn that today's cut had cut (`cut`). Where it was a whole turn (`whole`), every way has that same "
    "chunk. Read the two groups apart."
)
MAIN = (
    f"`{INDEX}` is the main measure: the sample alone is so easy to search that the ways look alike, and here the right "
    "conversation must also beat the rest of the real index, {conversations} conversations with {chunks} chunks. `bm25` "
    "and the fusions stay inside the sample: the background has vectors only, no words. It is today's cut without a "
    "header for every way, so check a gain of the header in `vectors` too."
)
NO_MAIN = "There is no background.json, so the main measure is missing: every ranking here stays inside the easy sample."


def rank_of(found, correct):
    """The place of the first correct conversation, counted from 1; 0 when it is not among the found ones."""
    return next((i for i, key in enumerate(found, 1) if key in correct), 0)


def sign_test(won, lost):
    """Two-sided exact p: how likely a split at least this uneven is if both ways were equally good."""
    n = won + lost
    return min(1.0, 2 * sum(math.comb(n, i) for i in range(min(won, lost) + 1)) / 2**n)


def draws(n, times, seed=1):
    """The bootstrap samples: the same ones for every way, so their intervals can be compared."""
    rng = random.Random(seed)
    return [rng.choices(range(n), k=n) for _ in range(times)]


def interval(values, picks):
    means = sorted(sum(map(values.__getitem__, p)) / len(p) for p in picks)
    cut = int(len(means) * 0.025)
    return means[cut], means[-1 - cut]


def compare(values, base, picks):
    low, high = interval(values, picks)
    cell = {"value": sum(values) / len(values), "low": low, "high": high}
    if base is not None:
        won = sum(a > b for a, b in zip(values, base))
        lost = sum(a < b for a, b in zip(values, base))
        cell.update(won=won, lost=lost, p=sign_test(won, lost))
    return cell


def cell_text(c):
    text = f"{c['value']:.3f} [{c['low']:.2f}–{c['high']:.2f}]"
    return text + (f" +{c['won']}/−{c['lost']} p={c['p']:.2g}" if "p" in c else "")


def score(ranked, sample, runs, speed, resamples):
    questions = sample["questions"]
    ranks = {}
    for name, run in ranked.items():
        for ranking, found in run["lists"].items():
            ranks[name, ranking] = {q["q"]: rank_of(found[q["q"]], set(q["correct"])) for q in questions}
    per_second = speed["chars"] / speed["seconds"] if speed.get("seconds") else 0
    base_chunks = next(r["chunks"] for r in runs if r["name"] == "today")
    rows = []
    for group in ["all", "cut", "whole", "unknown"]:
        asked = [q["q"] for q in questions if group in ("all", q["group"])]
        if not asked:
            continue
        picks = draws(len(asked), resamples)
        for ranking in [INDEX, "vectors", "bm25", *WEIGHTS]:
            for run in runs:
                mine, base = ranks.get((run["name"], ranking)), ranks.get(("today", ranking))
                if not mine:
                    continue
                if run["name"] == "today":
                    base = None
                whole_index = run["chars"] * sample["index"]["chunks"] / base_chunks
                rows.append(
                    {
                        "group": group,
                        "questions": len(asked),
                        "ranking": ranking,
                        "way": run["way"],
                        "header": run["header"],
                        "chunks": run["chunks"],
                        "chars": run["chars"],
                        "index_hours": whole_index / per_second / 3600 if per_second else None,
                        "metrics": {
                            name: compare([f(mine[q]) for q in asked], base and [f(base[q]) for q in asked], picks)
                            for name, f in METRICS.items()
                        },
                    }
                )
    return rows


def table(rows):
    head = ["questions", "ranking", "way", "header", *METRICS, "chunks", "M characters", "whole index"]
    lines = ["| " + " | ".join(head) + " |", "|" + " --- |" * len(head)]
    for r in rows:
        ranking = f"words:vectors {r['ranking']}" if ":" in r["ranking"] else r["ranking"]
        hours = "?" if r["index_hours"] is None else f"{r['index_hours']:.1f} h"
        cells = [f"{r['group']} ({r['questions']})", ranking, r["way"], "yes" if r["header"] else "no"]
        cells += [cell_text(c) for c in r["metrics"].values()]
        lines.append("| " + " | ".join([*cells, str(r["chunks"]), f"{r['chars'] / 1e6:.2f}", hours]) + " |")
    return "\n".join(lines)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__)
    ap.add_argument("--out", required=True)
    ap.add_argument("--resamples", type=int, default=2000)
    args = ap.parse_args(argv)
    out = out_dir(args.out)
    sample = json.loads((out / "sample.json").read_text())
    runs = json.loads((out / "chunks.json").read_text())["runs"]
    speed_file = out / "speed.json"
    speed = json.loads(speed_file.read_text()) if speed_file.exists() else {}
    if not sample["questions"]:
        sys.exit("the sample has no question")
    helper = Path(__file__).resolve().parent / "rank.js"
    done = subprocess.run(
        ["node", "--max-old-space-size=8192", str(helper), str(out), *WEIGHTS], stdout=subprocess.PIPE, check=True
    )
    ranked = json.loads(done.stdout)
    rows = score(ranked, sample, runs, speed, args.resamples)
    background = out / "background.json"
    main_note = MAIN.format(**json.loads(background.read_text())) if background.exists() else NO_MAIN
    print(table(rows) + "\n")
    print(main_note)
    print(NOTE)
    print(
        "In brackets: bootstrap 95 % interval over the questions. +won/−lost and p: against `today` without the header "
        "in the same ranking, exact sign test, not corrected for the number of comparisons. The numbers compare ways; "
        "they do not say how good the live search is."
    )
    missing = {name: r["missing"] for name, r in ranked.items() if r["missing"]}
    if missing:
        print("NOT COMPLETE, words only (chunks without a vector): " + json.dumps(missing))
    write_json(out / "score.json", {"main": main_note, "note": NOTE, "missing": missing, "speed": speed, "rows": rows})
    return 0


if __name__ == "__main__":
    sys.exit(main())
