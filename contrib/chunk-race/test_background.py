import importlib.util
import json
import math
import random
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import embed  # noqa: E402
from testkit import TempCase, key, quiet, write_space  # noqa: E402

HAS_NUMPY = importlib.util.find_spec("numpy") is not None
if HAS_NUMPY:
    import background
DIM = 16
SPACE = "0123456789abcdef"


def cosine(a, b):
    size = math.sqrt(sum(x * x for x in a)) * math.sqrt(sum(x * x for x in b))
    return sum(x * y for x, y in zip(a, b)) / size if size else 0.0


@unittest.skipUnless(HAS_NUMPY, "numpy is not installed")
class Background(TempCase):
    def setUp(self):
        super().setUp()
        rng = random.Random(11)
        self.asked = {"1": [rng.gauss(0, 1) for _ in range(DIM)], "2": [rng.gauss(0, 1) for _ in range(DIM)]}
        self.talks = {
            f"claude:local:t{i}": [[rng.gauss(0, 3) for _ in range(DIM)] for _ in range(rng.randrange(1, 6))]
            for i in range(90)
        }
        self.talks["claude:local:long"] = [[rng.gauss(0, 1) for _ in range(DIM)] for _ in range(40)]
        # Each of these would be the best answer to a question if it were not left out.
        for name in ("sample", "copy", "forgotten", "short", "missing"):
            self.talks[f"claude:local:{name}"] = [self.asked["1"], self.asked["2"]]
        self.out, self.index = self.tmp / "race", self.tmp / "conv-index"
        self.out.mkdir()
        self.vectors = write_space(self.index, SPACE, self.talks)
        short = self.vectors / f"{key('claude:local:short')}.f32"
        short.write_bytes(short.read_bytes()[:-4])
        (self.vectors / f"{key('claude:local:missing')}.f32").unlink()
        cache = embed.Cache(self.out / "vectors", embed.MODEL, 0)
        cache.add("a text", [1.0] * DIM)
        for q, v in self.asked.items():
            cache.add("hash" + q, v)
            cache.save()
        cache.close()
        (self.out / "chunks.json").write_text(json.dumps({"runs": [], "questions": {"1": "hash1", "2": "hash2"}}))
        sample = {
            "questions": [{"q": "1", "correct": [key("claude:local:copy")]}, {"q": "2", "correct": []}],
            "conversations": [key("claude:local:sample")],
            "forgotten": [key("claude:local:forgotten")],
        }
        (self.out / "sample.json").write_text(json.dumps(sample))

    def run_it(self, *more):
        args = ["--out", self.out, "--index", self.index, "--space", SPACE, "--dim", DIM, *more]
        return quiet(background.main, *args)

    def check(self, talks):
        found = json.loads((self.out / "background.json").read_text())
        for q, v in self.asked.items():
            size = math.sqrt(sum(x * x for x in v))  # as embed.py stores it: float16, which can swap two near scores
            v = struct.unpack(f"<{DIM}e", struct.pack(f"<{DIM}e", *(x / size for x in v)))
            best = {key(cid): max(cosine(v, row) for row in rows) for cid, rows in talks.items()}
            order = sorted(best, key=best.get, reverse=True)[:60]
            self.assertEqual([k for _, k in found["questions"][q]], order)
            for score, k in found["questions"][q]:
                self.assertAlmostEqual(score, best[k], places=5)
        return found

    def test_the_best_conversations_by_exact_cosine_and_the_index_stays_as_it_is(self):
        files = lambda: sorted((p, p.stat().st_mtime_ns) for p in self.index.rglob("*"))  # noqa: E731
        before = files()
        code, said = self.run_it()
        self.assertEqual(code, 0, said)
        self.assertEqual(files(), before)
        used = {c: v for c, v in self.talks.items() if c[13:] not in ("sample", "copy", "forgotten", "short", "missing")}
        found = self.check(used)
        rows = sum(map(len, used.values()))
        self.assertEqual((found["space"], found["conversations"], found["chunks"]), (SPACE, 91, rows))
        self.assertIn(f"2 questions against 91 conversations with {rows} chunks", said)
        self.assertIn("left out: 3 of the sample, listed as a copy or forgotten; 2 without", said)
        self.assertNotIn("claude", said)
        self.assertEqual([p.name for p in self.out.glob("*.tmp")], [])

    def test_a_long_conversation_in_several_groups_gives_the_same(self):
        self.run_it()
        whole = json.loads((self.out / "background.json").read_text())["questions"]
        with mock.patch.object(background, "GROUP", 7):
            self.assertEqual(self.run_it()[0], 0)
            sizes = [sum(n for _, _, n in g) for g in background.groups([3, 40, 1])]
        self.assertEqual(sizes, [7, 7, 7, 7, 7, 7, 2])
        for q, rows in json.loads((self.out / "background.json").read_text())["questions"].items():
            self.assertEqual([k for _, k in rows], [k for _, k in whole[q]])
            for (a, _), (b, _) in zip(rows, whole[q]):
                self.assertAlmostEqual(a, b, places=5)

    def test_a_zero_row_scores_zero(self):
        against = [-x for x in self.asked["1"]]
        talks = {"claude:local:zero": [against, [0.0] * DIM], "claude:local:against": [against]}
        write_space(self.index, "zero", talks)
        self.assertEqual(self.run_it("--space", "zero")[0], 0)
        first, second = json.loads((self.out / "background.json").read_text())["questions"]["1"]
        self.assertEqual(first, [0.0, key("claude:local:zero")])
        self.assertAlmostEqual(second[0], -1, places=3)

    def test_it_refuses_another_model_another_size_and_questions_without_vectors(self):
        self.assertIn("no vec.json", self.run_it("--space", "typo")[0])
        write_space(self.index, "other", {"claude:local:a": [[1.0] * DIM]}, model="other")
        self.assertIn("another model", self.run_it("--space", "other")[0])
        self.assertIn("--dim is 8", self.run_it("--dim", 8)[0])
        (self.out / "chunks.json").write_text(json.dumps({"runs": [], "questions": {"1": "hash1", "2": "hash3"}}))
        self.assertIn("run embed.py first", self.run_it()[0])
        self.assertFalse((self.out / "background.json").exists())


if __name__ == "__main__":
    unittest.main()
