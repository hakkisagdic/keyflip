import json
import math
import struct
import sys
import unittest
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent))

import embed  # noqa: E402
from testkit import DIM, FakeServer, TempCase, fake_vector, quiet  # noqa: E402

TEXTS = [f"lamp oil number {i} ışık" for i in range(10)]
QUESTION = "how much oil?"


class Embed(TempCase):
    def setUp(self):
        super().setUp()
        self.server = FakeServer(self)
        self.out = self.tmp / "race"
        self.out.mkdir()
        rows = [{"h": embed.cache_key(QUESTION, "find"), "text": QUESTION, "embed": 1, "instruction": "find"}]
        rows += [{"h": embed.cache_key(t), "text": t, "embed": 1} for t in TEXTS]
        rows.append({"h": embed.cache_key("words only"), "text": "words only"})
        (self.out / "texts.jsonl").write_text("".join(json.dumps(r) + "\n" for r in rows))
        patch = mock.patch.object(embed, "PAUSES", [0, 0])
        patch.start()
        self.addCleanup(patch.stop)

    def run_it(self, *more):
        args = ["--out", self.out, "--url", self.server.url, "--batch", 3, "--min-free-gib", 0, *more]
        return quiet(embed.main, *args)

    def vectors(self, folder="vectors"):
        found = {}
        for file in (self.out / folder).glob("*.f16"):
            line, _, data = file.read_bytes().partition(b"\n")
            head = json.loads(line)
            for i, h in enumerate(head["hashes"]):
                self.assertNotIn(h, found, "embedded twice")
                found[h] = struct.unpack_from(f"<{head['dim']}e", data, i * head["dim"] * 2)
        return found

    def test_every_text_once_as_unit_float16_and_nothing_the_second_time(self):
        code, said = self.run_it()
        self.assertEqual(code, 0, said)
        self.assertNotIn("lamp", said)
        self.assertCountEqual(self.server.texts, [QUESTION, *TEXTS])
        self.assertEqual([len(r["input"]) for r in self.server.requests], [1, 3, 3, 3, 1])
        self.assertEqual([r.get("instruction") for r in self.server.requests], ["find", None, None, None, None])
        self.assertEqual({r["model"] for r in self.server.requests}, {"Qwen/Qwen3-VL-Embedding-8B"})
        found = self.vectors()
        self.assertEqual(len(found), 11)
        got, want = found[embed.cache_key(TEXTS[4])], fake_vector(TEXTS[4])
        norm = math.sqrt(sum(x * x for x in want))
        self.assertEqual(len(got), DIM)
        for a, b in zip(got, want):
            self.assertAlmostEqual(a, b / norm, places=3)
        speed = json.loads((self.out / "speed.json").read_text())
        self.assertEqual((speed["texts"], speed["chars"]), (10, sum(map(len, TEXTS))))  # the question is not counted
        self.assertEqual(self.run_it()[0], 0)
        self.assertEqual(len(self.server.requests), 5)

    def test_dur_stops_within_one_batch_and_the_next_run_goes_on(self):
        dur = self.out / "DUR"
        self.server.before = lambda n: n == 2 and dur.touch()
        code, said = self.run_it()
        self.assertEqual((code, len(self.server.requests)), (3, 2), said)
        self.assertIn("DUR", said)
        self.assertEqual(len(self.vectors()), 4)
        dur.unlink()
        self.assertEqual(self.run_it()[0], 0)
        self.assertCountEqual(self.server.texts, [QUESTION, *TEXTS])
        self.assertEqual(len(self.vectors()), 11)

    def test_a_full_disk_and_the_time_limit_stop_it(self):
        self.assertEqual(self.run_it("--min-free-gib", 1e9)[0], 3)
        self.assertEqual(self.run_it("--max-minutes", 1e-9)[0], 3)
        self.assertEqual(self.server.requests, [])

    def test_ctrl_c_keeps_what_is_done(self):
        real, calls = embed.post, []

        def post(*args):
            calls.append(1)
            if len(calls) == 3:
                raise KeyboardInterrupt
            return real(*args)

        with mock.patch.object(embed, "post", post):
            self.assertEqual(self.run_it()[0], 3)
        self.assertEqual(len(self.vectors()), 4)

    def test_a_signal_anywhere_in_add_leaves_a_readable_file(self):
        """Ctrl-C at every single instruction of Cache.add, then what main() does: save and close."""
        step, interrupted = 0, True
        while interrupted:
            step += 1
            folder = f"signal{step}"
            cache = embed.Cache(self.out / folder, "invented", 0)
            cache.add("first", [1.0, 0.0])
            left = step

            def trace(frame, event, arg):
                nonlocal left
                if frame.f_code is not embed.Cache.add.__code__:
                    return None
                frame.f_trace_opcodes = True
                if event == "call" and sys.version_info[:2] == (3, 12):
                    sys.settrace(trace)  # only this version needs it before the line above counts
                left -= event == "opcode"
                if not left:
                    raise KeyboardInterrupt
                return trace

            before = sys.gettrace()
            sys.settrace(trace)
            try:
                cache.add("second", [0.0, 1.0])
                interrupted = False
            except KeyboardInterrupt:
                pass
            finally:
                sys.settrace(before)
            cache.save()
            cache.close()
            embed.Cache(self.out / folder, "invented", 0).close()  # stops when the size does not fit the hashes
            found = self.vectors(folder)
            self.assertEqual(found.pop("first"), (1, 0))
            self.assertIn(found, [{}, {"second": (0, 1)}])
        self.assertGreater(step, 30, "the trace did not reach the instructions")

    def test_a_server_that_restarts_costs_only_retries(self):
        self.server.fail = [200, 503, 500]
        with mock.patch.object(embed, "PAUSES", [0.4, 0.4]):
            self.assertEqual(self.run_it()[0], 0)
        self.assertEqual(len(self.server.requests), 7)
        self.assertLess(json.loads((self.out / "speed.json").read_text())["seconds"], 0.4, "waiting is not speed")

    def test_an_error_keeps_what_is_done_and_shows_no_text(self):
        self.server.fail = [200, 200, 400]
        code, said = self.run_it()
        self.assertEqual(code, 1)
        self.assertIn("http 400", said)
        self.assertNotIn("lamp", said)
        self.assertEqual(len(self.vectors()), 4)
        self.assertEqual(self.run_it()[0], 0)
        self.assertEqual(len(self.vectors()), 11)

    def test_a_half_written_file_is_never_read(self):
        self.run_it("--max-minutes", 1e-9)
        (self.out / "vectors" / "000001.f16.tmp").write_bytes(b'{"dim": 64, "hash')
        self.assertEqual(self.run_it()[0], 0)
        file = next((self.out / "vectors").glob("*.f16"))
        file.write_bytes(file.read_bytes()[:-1])
        self.assertIn("damaged", self.run_it()[0])

    def test_it_refuses_another_model_another_machine_a_repository_and_a_second_run(self):
        self.assertEqual(self.run_it()[0], 0)
        self.assertIn("another model", self.run_it("--model", "other")[0])
        self.assertIn("another model", self.run_it("--dims", 32)[0])
        self.assertIn("on this machine", self.run_it("--url", "http://embed.example/api/embed")[0])
        cache = embed.Cache(self.out / "vectors", embed.MODEL, 0)
        self.assertIn("another embed.py", self.run_it()[0])
        cache.close()
        (self.tmp / ".git").mkdir()
        self.assertIn("git work tree", self.run_it()[0])
        self.assertEqual(len(self.server.requests), 5)


if __name__ == "__main__":
    unittest.main()
