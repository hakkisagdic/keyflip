import json
import random
import string
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

import common  # noqa: E402
import embed  # noqa: E402
import score  # noqa: E402
import split  # noqa: E402
from testkit import FakeServer, TempCase, key, quiet, write_home  # noqa: E402


class Statistics(unittest.TestCase):
    def test_rank(self):
        self.assertEqual(score.rank_of(["a", "b", "c"], {"c", "b"}), 2)
        self.assertEqual(score.rank_of(["a"], {"x"}), 0)
        self.assertEqual([f(0) for f in score.METRICS.values()], [0, 0, 0, 0])
        self.assertEqual([f(1) for f in score.METRICS.values()], [1, 1, 1, 1])
        self.assertEqual([f(4) for f in score.METRICS.values()], [0, 1, 1, 0.25])
        self.assertEqual([f(10) for f in score.METRICS.values()], [0, 0, 1, 0.1])

    def test_sign_test_is_exact(self):
        self.assertEqual(score.sign_test(0, 0), 1)
        self.assertEqual(score.sign_test(3, 3), 1)
        self.assertAlmostEqual(score.sign_test(5, 0), 2 / 32)
        self.assertAlmostEqual(score.sign_test(1, 7), 2 * (1 + 8) / 256)
        self.assertEqual(score.sign_test(7, 1), score.sign_test(1, 7))

    def test_interval(self):
        picks = score.draws(100, 500)
        self.assertEqual(score.interval([1.0] * 100, picks), (1, 1))
        low, high = score.interval([1.0] * 50 + [0.0] * 50, picks)
        self.assertTrue(0.37 < low < 0.44 and 0.56 < high < 0.63, (low, high))

    def test_won_and_lost(self):
        cell = score.compare([1, 0, 1, 1], [0, 1, 1, 0], score.draws(4, 50))
        self.assertEqual((cell["value"], cell["won"], cell["lost"]), (0.75, 2, 1))


def talk(topic, n):
    """A long answer about one topic, whose sentences no other conversation has."""
    return " ".join(f"The {topic} needs {topic}part{i} and care on day {i}." for i in range(n))


class Pipeline(TempCase):
    """sample.js, split.py, chunks.js, embed.py and score.py one after the other on an invented home."""

    def setUp(self):
        super().setUp()
        token = "ghp_" + "".join(random.SystemRandom().choices(string.ascii_letters + string.digits, k=36))
        self.token = token
        # The title is this message cut at 100 characters: in the middle of the token.
        cut_title = "please store this for the harbour office and never show it to any other person: " + token + " thanks"
        talks = {
            "lamp": [("user", "How do we keep the lamp?"), ("assistant", talk("lamp", 120))],
            "lampcopy": [("user", "Again: how do we keep the lamp?"), ("assistant", talk("lamp", 120))],
            # One of today's windows of this turn is only white space.
            "blank": [("user", "Is the log empty?"), ("assistant", "Read it." + " " * 4500 + "Yes, it is.")],
            "rope": [("user", "Which rope is best?"), ("assistant", "Hemp rope, tarred twice, dries fast.")],
            "token": [("user", cut_title), ("assistant", talk("office", 60))],
            "gone": [("user", "Where is the anchor?"), ("assistant", "In the shed.")],
        }
        talks.update({f"other{i}": [("user", f"About boat{i}"), ("assistant", talk(f"boat{i}", 40))] for i in range(12)})
        self.index = write_home(self.tmp / "home", talks)
        (self.tmp / "home/.claude/projects/-work-harbour/gone.jsonl").unlink()
        self.write("questions.json", {"1": "lamppart77 lamppart78 care", "2": "tarred hemp rope", "3": "", "4": "anchor?"})
        piece = {"app": "claude", "n": "0", "text": ""}
        pieces = [
            {**piece, "q": "1", "id": "claude:local:lamp", "n": "2"},
            {**piece, "q": "2", "id": "claude:local:rope"},
            {**piece, "q": "3", "id": "claude:local:other1"},
            {**piece, "q": "4", "id": "claude:local:gone"},
        ]
        self.write("pieces.json", pieces)
        self.write("correct.json", {"1": ["claude", [key("claude:local:lampcopy"), "0" * 16]], "2": ["claude", []]})
        self.out = self.tmp / "race"

    def write(self, name, value):
        (self.tmp / name).write_text(json.dumps(value))

    def sample(self, out, *more, ok=True):
        files = [x for n in ("questions", "pieces", "correct") for x in (f"--{n}", self.tmp / f"{n}.json")]
        return self.node("sample.js", *files, "--index", self.index, "--out", out, *more, ok=ok)

    def lines(self, name):
        return [json.loads(x) for x in (self.out / name).read_text().splitlines()]

    def test_the_whole_way(self):
        before = sorted((p, p.stat().st_mtime_ns) for p in (self.tmp / "home").rglob("*"))
        said = self.sample(self.out, "--chunks", 60).stdout
        self.assertEqual(before, sorted((p, p.stat().st_mtime_ns) for p in (self.tmp / "home").rglob("*")))
        info = json.loads((self.out / "sample.json").read_text())
        self.assertIn("the source conversation cannot be read: 4", said)
        self.assertEqual([(q["q"], q["group"]) for q in info["questions"]], [("1", "cut"), ("2", "whole")])
        self.assertEqual(info["count"]["source"], 2)
        self.assertEqual(info["count"]["cutDifferently"], 0)
        self.assertEqual(info["index"], {"sources": 18, "chunks": 90})

        self.assertEqual(quiet(split.main, "--out", self.out, "--ways", "today,boundary")[0], 0)
        said += self.node("chunks.js", "--out", self.out).stdout
        runs = {r["name"]: r for r in json.loads((self.out / "chunks.json").read_text())["runs"]}
        self.assertEqual(list(runs), ["today", "boundary", "today+header", "boundary+header"])
        self.assertEqual(runs["today"]["chunks"], info["chunks"])
        self.assertGreater(runs["today+header"]["chars"], runs["today"]["chars"])
        texts = [t["text"] for t in self.lines("texts.jsonl")]
        self.assertEqual(len(texts), len(set(texts)))
        self.assertIn("harbour · 2026-03-02 · Which rope is best?\n\nUser: Which rope", "\n".join(texts))

        server = FakeServer(self)
        args = ["--out", self.out, "--url", server.url, "--batch", 16, "--min-free-gib", 0]
        # Vectors of only a part: the ways that lack one are ranked by words, and the output says so.
        server.before = lambda n: n == 2 and (self.out / "DUR").touch()
        self.assertEqual(quiet(embed.main, *args)[0], 3)
        self.assertIn("NOT COMPLETE", quiet(score.main, "--out", self.out, "--resamples", 50)[1])
        (self.out / "DUR").unlink()
        code, more = quiet(embed.main, *args)
        self.assertEqual(code, 0, more)
        self.assertEqual(len(server.texts), len(set(server.texts)))

        code, shown = quiet(score.main, "--out", self.out, "--resamples", 50)
        self.assertEqual(code, 0, shown)
        self.assertNotIn("NOT COMPLETE", shown)
        self.assertIn("favours `today`", shown)
        self.assertIn("the main measure is missing", shown)
        self.assertEqual(shown.count("| words:vectors 1:4 | "), 4 * 3)  # every run for all, cut and whole
        self.assertEqual(shown.count("\n| --- |"), 1, "one table")
        rows = json.loads((self.out / "score.json").read_text())["rows"]
        for r in rows:
            self.assertGreater(r["index_hours"], 0)
            if r["ranking"] == "bm25":
                self.assertEqual(r["metrics"]["first 1"]["value"], 1, r)
            self.assertEqual("p" in r["metrics"]["MRR"], r["way"] != "today" or r["header"])
        for text in (said, more, shown):
            self.assertNotIn("lamppart", text)
            self.assertNotIn("rope", text)

    def test_copies_are_listed_and_never_loaded_for_a_question(self):
        self.sample(self.out, "--chunks", 1)  # no room for random others
        info = json.loads((self.out / "sample.json").read_text())
        lamp, copy, rope = (key(f"claude:local:{n}") for n in ("lamp", "lampcopy", "rope"))
        self.assertEqual(info["questions"][0]["correct"], [lamp, copy, "0" * 16])
        self.assertEqual([c["key"] for c in self.lines("sample.jsonl")], [lamp, rope])
        self.assertEqual(info["conversations"], [lamp, rope])
        said = self.sample(self.tmp / "all", "--chunks", 5000).stdout
        self.assertIn("1 of them are listed as a copy", said)

    def test_a_question_with_a_huge_source_is_left_out_and_counted(self):
        said = self.sample(self.out, "--max-source-chars", 3000, "--chunks", 5000).stdout
        self.assertIn("1 questions left out: their source has more than 3000 characters", said)
        info = json.loads((self.out / "sample.json").read_text())
        self.assertEqual([q["q"] for q in info["questions"]], ["2"])
        self.assertNotIn(key("claude:local:lamp"), info["conversations"])

    def test_what_keyflip_has_forgotten_is_named_for_the_background(self):
        gone = key("claude:local:other3")
        (self.index / "forgotten.json").write_text(json.dumps({"keys": {gone: "2026-03-01T00:00:00Z"}}))
        self.sample(self.out, "--chunks", 5000)
        info = json.loads((self.out / "sample.json").read_text())
        self.assertEqual(info["forgotten"], [gone])
        self.assertNotIn(gone, info["conversations"])

    def test_the_header_only_for_the_ways_that_are_named(self):
        self.sample(self.out, "--chunks", 60)
        quiet(split.main, "--out", self.out, "--ways", "today,boundary")
        server = FakeServer(self)

        def step(which):
            self.node("chunks.js", "--out", self.out, "--header-for", which)
            code, said = quiet(embed.main, "--out", self.out, "--url", server.url, "--min-free-gib", 0)
            self.assertEqual(code, 0, said)
            names = [r["name"] for r in json.loads((self.out / "chunks.json").read_text())["runs"]]
            self.assertEqual(sorted(p.name for p in (self.out / "runs").iterdir()), sorted(f"{n}.jsonl" for n in names))
            return names, {t["h"] for t in self.lines("texts.jsonl")}

        names, first = step("none")
        self.assertEqual(names, ["today", "boundary"])
        sent = len(server.texts)
        names, second = step("boundary")
        self.assertEqual(names, ["today", "boundary", "boundary+header"])
        self.assertEqual(len(server.texts) - sent, len(second - first), "only the new texts are embedded")
        self.assertEqual(len(server.texts), len(set(server.texts)))
        self.assertEqual(step("none"), (["today", "boundary"], first))  # nothing of the second call is left
        r = self.node("chunks.js", "--out", self.out, "--header-for", "boundary,semantic", ok=False)
        self.assertEqual(r.returncode, 1)
        self.assertIn('no pieces of "semantic"', r.stderr)
        self.assertEqual(len(self.lines("chunks.json")), 1, "a refused call changes nothing")

    def test_a_broken_line_is_named_not_quoted(self):
        self.sample(self.out, "--chunks", 60)
        quiet(split.main, "--out", self.out, "--ways", "today")
        with open(self.out / "pieces-today.jsonl", "a") as f:
            f.write("\nlamppart77 care\n")
        lines = (self.out / "pieces-today.jsonl").read_text().count("\n")
        r = self.node("chunks.js", "--out", self.out, ok=False)
        self.assertEqual((r.returncode, r.stderr), (1, f"pieces-today.jsonl line {lines} is not valid JSON\n"))

    def test_no_part_of_a_secret_reaches_a_chunk_through_the_title(self):
        self.sample(self.out, "--chunks", 500)
        quiet(split.main, "--out", self.out, "--ways", "today,boundary")
        self.node("chunks.js", "--out", self.out)
        title = next(c["title"] for c in self.lines("sample.jsonl") if c["id"] == "claude:local:token")
        self.assertTrue(title.startswith("please store this") and "[REDACTED" in title, title)
        for file in self.out.rglob("*.json*"):
            self.assertNotIn(self.token[:10], file.read_text(), file.name)

    def test_the_same_seed_gives_the_same_sample(self):
        picked = []
        for name, seed in (("a", 1), ("b", 1), ("c", 2)):
            self.sample(self.tmp / name, "--chunks", 25, "--seed", seed)
            rows = (self.tmp / name / "sample.jsonl").read_text().splitlines()
            picked.append([json.loads(x)["key"] for x in rows])
        self.assertEqual(picked[0], picked[1])
        self.assertNotEqual(picked[0], picked[2])

    def test_no_output_inside_a_repository_and_no_sample_over_another(self):
        repo = self.tmp / "repo"
        (repo / ".git").mkdir(parents=True)
        (self.tmp / "link").symlink_to(repo)
        for out in (repo / "x" / "y", self.tmp / "link" / "x"):
            r = self.sample(out, ok=False)
            self.assertEqual(r.returncode, 1)
            self.assertIn("git work tree", r.stderr)
        self.assertEqual([p.name for p in repo.iterdir()], [".git"])

    def test_no_output_inside_the_index(self):
        index = Path(self.index)
        before = sorted(index.rglob("*"))
        for out in (index, index / "x"):
            self.assertIn("keyflip's index", self.sample(out, ok=False).stderr)
        self.assertEqual(sorted(index.rglob("*")), before)
        with self.assertRaisesRegex(SystemExit, "keyflip's index"):
            common.out_dir(index)
        self.sample(self.out)
        self.assertIn("already", self.sample(self.out, ok=False).stderr)

    def test_a_broken_question_file_is_named_not_quoted(self):
        (self.tmp / "questions.json").write_text('{"1": lamppart77 care}')
        said = self.sample(self.out, ok=False).stderr
        self.assertIn("questions.json is not valid JSON", said)
        self.assertNotIn("lamppart", said)


class Ranking(TempCase):
    def test_cosine_and_fusion_are_what_the_formulas_say(self):
        """Every conversation has one chunk here, so the fused score is 1/(2 + place) + w/(2 + place)."""
        out = self.tmp
        rng = random.Random(5)
        names = [f"h{i:02d}" for i in range(30)]
        vec = {h: [rng.gauss(0, 1) for _ in range(16)] for h in [*names, "query"]}
        cache = embed.Cache(out / "vectors", "invented", 0)
        for i, (h, v) in enumerate(vec.items()):
            cache.add(h, v)
            if i % 7 == 0:
                cache.save()
        cache.save()
        cache.close()
        # The more often a text has the word, the better its place among words; half of the texts do not have it.
        rows = [{"h": h, "text": "lamp " * (i // 2) + "oil " * (40 - i // 2), "embed": 1} for i, h in enumerate(names)]
        rows = [r if i % 2 else {**r, "text": "oil " * 40} for i, r in enumerate(rows)]
        (out / "runs").mkdir()
        (out / "runs/today.jsonl").write_text("".join(json.dumps({"key": h, "c": [[h, h]]}) + "\n" for h in names))
        rows.append({"h": "query", "text": "lamp", "embed": 1, "instruction": "find"})
        (out / "texts.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        (out / "chunks.json").write_text(json.dumps({"runs": [{"name": "today"}], "questions": {"1": "query"}}))
        (out / "sample.json").write_text(json.dumps({"questions": [{"q": "1", "text": "lamp", "correct": []}]}))
        got = json.loads(self.node("rank.js", out, *score.WEIGHTS).stdout)["today"]
        self.assertEqual(got["missing"], 0)

        def cosine(h):
            dot = sum(a * b for a, b in zip(vec[h], vec["query"]))
            return dot / sum(a * a for a in vec[h]) ** 0.5

        by_vector = sorted(names, key=cosine, reverse=True)
        by_word = [h for i, h in reversed(list(enumerate(names))) if i % 2 and i > 1]
        self.assertEqual(got["lists"]["vectors"]["1"], by_vector)
        self.assertEqual(got["lists"]["bm25"]["1"], by_word)
        for name in score.WEIGHTS:
            weight = float(name.split(":")[1])
            total = {h: 1 / (3 + i) for i, h in enumerate(by_word)}
            for i, h in enumerate(by_vector):
                total[h] = total.get(h, 0) + weight / (3 + i)
            self.assertEqual(got["lists"][name]["1"], sorted(total, key=total.get, reverse=True), name)

    def test_the_background_is_sorted_in_between(self):
        """Cosines of the sample: 0.8 for `right` (its best chunk), 0.6 for `other`. The rest comes from the index."""
        out = self.tmp
        cache = embed.Cache(out / "vectors", "invented", 0)
        for h, v in {"query": [1, 0], "h1": [0.8, 0.6], "h2": [0, 1], "h3": [0.6, 0.8]}.items():
            cache.add(h, [float(x) for x in v])
        cache.save()
        cache.close()
        (out / "runs").mkdir()
        rows = [{"key": "right", "c": [["h2", "h2"], ["h1", "h1"]]}, {"key": "other", "c": [["h3", "h3"]]}]
        (out / "runs/today.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        texts = [{"h": h, "text": "lamp", "embed": 1} for h in ("h1", "h2", "h3")]
        texts.append({"h": "query", "text": "lamp", "embed": 1, "instruction": "find"})
        (out / "texts.jsonl").write_text("".join(json.dumps(r) + "\n" for r in texts))
        run = {"name": "today", "way": "today", "header": False, "chunks": 3, "chars": 12}
        (out / "chunks.json").write_text(json.dumps({"runs": [run], "questions": {"1": "query"}}))
        asked = [{"q": "1", "text": "lamp", "correct": ["right"], "group": "cut"}]
        (out / "sample.json").write_text(json.dumps({"questions": asked, "index": {"chunks": 9}}))
        near = [[0.95, "b1"], [0.9, "b2"], [0.7, "b3"], *([0.5 - i / 1000, f"far{i}"] for i in range(57))]
        background = {"space": "s", "conversations": 1234, "chunks": 56789, "questions": {"1": near}}
        (out / "background.json").write_text(json.dumps(background))

        lists = json.loads(self.node("rank.js", out, *score.WEIGHTS).stdout)["today"]["lists"]
        want = ["b1", "b2", "right", "b3", "other", *(f"far{i}" for i in range(45))]
        self.assertEqual(lists[score.INDEX]["1"], want)
        for name in ("vectors", "bm25", *score.WEIGHTS):
            self.assertCountEqual(lists[name]["1"], ["right", "other"], name)

        code, shown = quiet(score.main, "--out", out, "--resamples", 10)
        self.assertEqual(code, 0, shown)
        self.assertIn("is the main measure", shown)
        self.assertIn("1234 conversations with 56789 chunks", shown)
        row = json.loads((out / "score.json").read_text())["rows"][0]
        self.assertEqual((row["ranking"], row["metrics"]["MRR"]["value"]), (score.INDEX, 1 / 3))

        (out / "background.json").write_text(json.dumps({**background, "questions": {"2": near}}))
        r = self.node("rank.js", out, *score.WEIGHTS, ok=False)
        self.assertIn("does not belong to this sample", r.stderr)

    def test_the_short_token_lists_of_rank_js_score_like_full_ones(self):
        """rank.js hands bm25.scores() only the words of the questions; the order must be that of the full texts."""
        out = self.tmp
        rng = random.Random(3)
        words = "lamp oil rope tar anchor shed boat sail wind the of ışık".split()
        texts = {f"h{i}": " ".join(rng.choices(words, k=rng.randrange(3, 60))) for i in range(40)}
        questions = [{"q": str(i), "text": " ".join(rng.choices(words, k=3)), "correct": ["h1"]} for i in range(6)]
        (out / "runs").mkdir()
        (out / "runs/today.jsonl").write_text("".join(json.dumps({"key": h, "c": [[h, h]]}) + "\n" for h in texts))
        (out / "texts.jsonl").write_text("".join(json.dumps({"h": h, "text": t}) + "\n" for h, t in texts.items()))
        (out / "chunks.json").write_text(json.dumps({"runs": [{"name": "today"}], "questions": {}}))
        (out / "sample.json").write_text(json.dumps({"questions": questions}))
        got = json.loads(self.node("rank.js", out, "1:0.25").stdout)["today"]
        self.assertEqual(got["missing"], 40)
        full = self.tmp / "full.mjs"
        full.write_text(
            "import fs from 'fs';\n"
            f"import {{ scores, tokenize }} from {json.dumps((Path(score.__file__).parents[2] / 'src/bm25.js').as_uri())};\n"
            "const { texts, questions } = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));\n"
            "const docs = Object.entries(texts).map(([id, t]) => ({ id: id, toks: tokenize(t) }));\n"
            "const best = (q) => scores(docs, q.text).slice(0, 50).map((s) => s.id);\n"
            "console.log(JSON.stringify(Object.fromEntries(questions.map((q) => [q.q, best(q)]))));\n"
        )
        (out / "in.json").write_text(json.dumps({"texts": texts, "questions": questions}))
        self.assertEqual(got["lists"]["bm25"], json.loads(self.node(full, out / "in.json").stdout))


if __name__ == "__main__":
    unittest.main()
