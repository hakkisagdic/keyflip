import importlib.util
import json
import random
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace

sys.path.insert(0, str(Path(__file__).resolve().parent))

import split  # noqa: E402
from testkit import TempCase, quiet  # noqa: E402

HAS_CHONKIE = importlib.util.find_spec("chonkie") is not None
CODE = "```python\n" + "".join(f"def f{i}():\n    return {i}\n\n" for i in range(150)) + "```\n"


def odd_texts():
    """Texts of every awkward shape, from a fixed seed."""
    rng = random.Random(7)
    alphabet = ["harbour", "ışık", "\U0001f6a2", ". ", "! ", "\n", "\n\n", "   ", "x" * 700, "```\n", "~~~", "…", "\t"]
    texts = ["".join(rng.choices(alphabet, k=rng.randrange(1, 400))) for _ in range(80)]
    return texts + ["a" * 9000, " " * 5000, "\U0001f6a2" * 3000, "\ud83d" * 3000, "word " * 1500, CODE]


class Boundary(unittest.TestCase):
    def test_every_text_comes_back_whole_and_under_the_maximum(self):
        for text in odd_texts():
            pieces = split.boundary(text)
            self.assertEqual("".join(pieces), text)
            self.assertTrue(all(pieces))
            self.assertLessEqual(max(map(split.size, pieces)), split.HARD)

    def test_it_prefers_paragraph_then_line_then_sentence_then_word(self):
        words = "lamp " * 180  # 900 characters
        for end in ("\n\n", "\n", ". "):
            text = words + "oil" + end + "lens " * 400
            self.assertEqual(split.boundary(text)[0], words + "oil" + end)
        better = words + "oil\n\n" + "lens. " * 60 + "\n" + "lens " * 400
        self.assertEqual(split.boundary(better)[0], words + "oil\n\n")

    def test_no_word_is_cut_when_there_are_spaces(self):
        text = " ".join(f"word{i}" for i in range(2000))
        for piece in split.boundary(text)[:-1]:
            self.assertTrue(piece.endswith(" "))

    def test_an_emoji_is_never_halved(self):
        for piece in split.boundary("\U0001f6a2" * 3000):
            piece.encode("utf-8")

    def test_a_small_rest_joins_its_neighbour(self):
        pieces = split.boundary("lamp " * 280 + "end")
        self.assertEqual(len(pieces), 1)


class Today(unittest.TestCase):
    def test_overlap_and_length(self):
        text = "".join(chr(97 + i % 26) for i in range(5000))
        pieces = split.today(text)
        self.assertEqual([len(p) for p in pieces], [1400, 1400, 1400, 1340])
        for a, b in zip(pieces, pieces[1:]):
            self.assertEqual(a[-180:], b[:180])

    def test_length_counts_like_javascript(self):
        self.assertEqual(split.size("a\U0001f6a2ı"), 4)
        self.assertEqual(split.size(split.today("\U0001f6a2" * 3000)[0]), 1400)


class Pieces(unittest.TestCase):
    def test_relay_gives_back_what_a_chunker_trimmed(self):
        self.assertEqual(split.relay("  one two \n three ", ["one", "two", "three"]), ["  one ", "two \n ", "three "])
        self.assertEqual(split.relay("ab", ["a", "", "b"]), ["a", "b"])
        with self.assertRaises(ValueError):
            split.relay("one two", ["one", "2"])

    def test_segments_find_fenced_blocks_and_lose_nothing(self):
        text = "before\n```js title\na()\n```\nbetween\n~~~\nplain\n~~~\nafter ``` not a block"
        found = list(split.segments(text))
        self.assertEqual([s[1] for s in found], [None, "js", None, "", None])
        self.assertEqual("".join((o or "") + body + (c or "") for o, _, body, c in found), text)

    def test_settle_joins_small_neighbours_and_cuts_what_is_too_long(self):
        self.assertEqual([len(p) for p in split.settle(["a" * 700, "b" * 700, "c" * 700])], [1400, 700])
        self.assertEqual([len(p) for p in split.settle(["a" * 1400, "b" * 100])], [1500])
        self.assertLessEqual(max(len(p) for p in split.settle(["a" * 9000])), split.HARD)

    def test_the_chonkie_ways_around_a_chunker_that_trims_and_one_that_fails(self):
        cut = split.Chonkie.__new__(split.Chonkie)
        cut.fell_back, cut.code_cut, cut.by_language = split.Counter(), 0, {}

        def by_line(text):
            return [SimpleNamespace(text=line.strip()) for line in text.split("\n")]

        def broken(text):
            raise LookupError("no such language")

        cut.steps = [(split.TARGET, by_line)]
        cut.by_language = {"python": by_line, "": broken}
        text = "The lamp turns.\n" * 200 + CODE + CODE.replace("python", "") + "\n end"
        pieces = cut(text)
        self.assertTrue(split.follows_rules("recursive", text, pieces))
        self.assertEqual(cut.code_cut, 2)
        self.assertEqual(dict(cut.fell_back), {("code", "LookupError"): 1})
        for odd in odd_texts():
            self.assertTrue(split.follows_rules("recursive", odd, cut(odd)))


class CommandLine(TempCase):
    def test_writes_every_way_once_and_prints_no_text(self):
        turn = "User: secretword " + "lamp oil. " * 900
        row = {"long": [{"h": "h1", "text": turn}]}
        (self.tmp / "sample.jsonl").write_text(json.dumps(row) + "\n" + json.dumps(row) + "\n")
        code, said = quiet(split.main, "--out", self.tmp, "--ways", "today,boundary")
        self.assertEqual(code, 0)
        self.assertNotIn("secretword", said)
        rows = [json.loads(x) for x in (self.tmp / "pieces-boundary.jsonl").read_text().splitlines()]
        self.assertEqual([r["h"] for r in rows], ["h1"])
        self.assertEqual("".join(rows[0]["pieces"]), turn)
        self.assertIn("boundary: there already", quiet(split.main, "--out", self.tmp, "--ways", "boundary")[1])

    def test_refuses_a_directory_in_a_repository(self):
        (self.tmp / ".git").write_text("gitdir: elsewhere\n")  # a worktree has a file here, not a directory
        (self.tmp / "deep").mkdir()
        self.assertIn("git work tree", quiet(split.main, "--out", self.tmp / "deep")[0])


@unittest.skipUnless(HAS_CHONKIE, "Chonkie is not installed")
class WithChonkie(unittest.TestCase):
    def test_every_way_cuts_by_the_rules_without_falling_back(self):
        for way in split.WAYS:
            cut, _ = split.working_cutter(way)
            for text in odd_texts():
                self.assertTrue(split.follows_rules(way, text, cut(text)), way)


if __name__ == "__main__":
    unittest.main()
