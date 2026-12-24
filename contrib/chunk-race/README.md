# chunk-race: which way of cutting long turns finds the right conversation?

`keyflip conv search` cuts a turn over 2100 characters every 1400 characters, even inside a word. This tool measures
other ways on your own conversations and questions, before the whole index is embedded again.

**The outputs hold private conversations.** Keep them outside every repository; each step refuses an output directory
inside a git work tree or keyflip's index. The steps print counts and ids, never text. `embed.py` talks to a server on this machine only.

## The steps

Run them from the root of the repository. Python 3.10 or newer, Node, macOS or Linux; only steps 2 and 5 need a
package. These are the commands of one evening, in order: every way without the header first, then the header for the
best ways only.

```sh
OUT=~/chunk-race-1            # a new directory, outside every repository
IN=~/chunk-race-questions     # your three files
INDEX=~/.config/keyflip/conv-index
SPACE=0123456789abcdef        # the directory under $INDEX/spaces with the vectors of the same model
CHONKIE="uvx --python 3.12 --exclude-newer 2026-07-08 --with chonkie[semantic,code]==1.7.0 python"

# 0. Do the ways with Chonkie work here? Invented text only. Downloads the package and two models the first time.
${=CHONKIE} contrib/chunk-race/split.py --check        # zsh; in bash: $CHONKIE

# 1. Pick and mask the conversations.
node contrib/chunk-race/sample.js --questions $IN/questions.json --pieces $IN/pieces.json \
  --correct $IN/correct.json --index $INDEX --out $OUT  # --chunks 8000 --max-source-chars 200000 --seed 1

# 2. Cut the long turns in every way.
${=CHONKIE} contrib/chunk-race/split.py --out $OUT     # --ways today,boundary,... for a part

# 3. Make the chunks of every way, without the header.
node contrib/chunk-race/chunks.js --out $OUT --header-for none

# 4. Embed. Can be stopped and started again.
python3 contrib/chunk-race/embed.py --out $OUT --url http://127.0.0.1:11435/api/embed --batch 8 --max-minutes 240

# 5. Compare the questions with the rest of the real index. Once is enough: it does not depend on the ways.
uvx --with numpy python contrib/chunk-race/background.py --out $OUT --index $INDEX --space $SPACE      # --dim 4096

# 6. The table.
python3 contrib/chunk-race/score.py --out $OUT > $OUT/score-1.md

# 3, 4 and 6 again, with the header for the best ways of that table (and for `today`, to compare).
node contrib/chunk-race/chunks.js --out $OUT --header-for today,boundary
python3 contrib/chunk-race/embed.py --out $OUT --url http://127.0.0.1:11435/api/embed --batch 8 --max-minutes 240
python3 contrib/chunk-race/score.py --out $OUT > $OUT/score-2.md
```

`sample.js` loads the source conversation of every question and random others up to `--chunks`. Known copies are only
listed: one that comes in as a random other counts as correct. A question whose source has more than
`--max-source-chars` characters of messages is left out, and the step prints how many.

`--header-for` takes `all` (the default), `none` or a list of ways. The runs without the header are always made. A
second call replaces `chunks.json`, `texts.jsonl` and `runs/`; `embed.py` keeps its vectors by the hash of the text, so
it embeds only what is new.

`--exclude-newer` takes the packages Chonkie needs as they were the day after its release: tokenizers 1.0 and
tree-sitter-language-pack 2 no longer fit it.

Step 0 must say `works` for every way. It stops when the installed Chonkie takes other arguments than this script
gives; do not go on with that way then. `--ways today,boundary` needs no package at all.

## The background

A sample of a few thousand chunks is so easy to search that all ways look alike. The real index is hard to search, and
it already holds the vectors of today's cut for most conversations. So `background.py` computes the exact cosine of
every question with all of them and keeps the best 60 conversations per question in `background.json`. `score.py`
then sorts them together with the conversations of a run: `vectors in the whole index`. Nothing is embedded for it.

- Left out: the conversations of the sample, every listed copy of a question, what `conv forget` removed, and vector
  files whose size does not fit their list of chunks (counted). A conversation that changed after its vectors were made
  is still in, with its old text; that is the same for every way.
- It only reads the index, in groups of 8192 rows on 4 threads: about 0.5 GB of vectors in memory at a time.
- It refuses a space of another model. It cannot see whether the server of step 4 runs that model in the same way as the
  one that filled the index did (another quantization, for example); use the same server.
- The background is the same for every way: today's cut, without a header. In a new index the others would be cut the new
  way too and have a header too. A header can therefore look better or worse here than it would be; `vectors`, where
  the whole sample has it, must agree.

## Stop and resume

`touch $OUT/DUR` (or a `DUR` beside `$OUT`) stops `embed.py` before its next batch, and so do Ctrl-C, `--max-minutes`
and less free disk than `--min-free-gib` (240). Remove `DUR` and give the same command again: it goes on where it was.
Exit code 0 = everything is embedded, 3 = stopped before that, 1 = an error. A crash costs at most about 30 seconds of
work. The ways without the header are embedded first. `score.py` works at any time; a way that lacks vectors is ranked
by words only, and the output names it.

## The ways

All have a target of 1400 characters and a hard maximum of 2100. Neighbouring pieces are joined while they fit in the
target, and a piece under 200 characters joins its neighbour, so the ways differ in where they cut, not in how much.

| way                  | cuts                                                                                                  |
| -------------------- | ----------------------------------------------------------------------------------------------------- |
| `today`              | every 1400 characters, 180 of them again in the next piece                                            |
| `boundary`           | after the last paragraph, else line, sentence or word in the second half of the target; no dependency |
| `recursive`          | Chonkie's `RecursiveChunker`                                                                          |
| `semantic`           | Chonkie's `SemanticChunker` with its default model                                                    |
| `semantic-multi`     | the same with `minishlab/potion-multilingual-128M`                                                    |
| `recursive+semantic` | recursive down to 2100, then semantic inside what is still over 1400                                  |

In the four ways with Chonkie, a fenced code block over 1400 characters is cut by its `CodeChunker`; a shorter one
stays whole. Where Chonkie fails on a block (a language it does not know), `boundary` cuts it, and the step prints how
often. The header is `project · date · title`.

## What each file holds

| file                                          | content                                                                     |
| --------------------------------------------- | --------------------------------------------------------------------------- |
| `sample.jsonl`                                | one masked conversation per line, and its long turns                        |
| `sample.json`                                 | the questions, their correct conversations, and the size of the whole index |
| `pieces-<way>.jsonl`                          | the pieces of every long turn                                               |
| `runs/<way>.jsonl`, `runs/<way>+header.jsonl` | per conversation, the hashes of its chunks                                  |
| `texts.jsonl`, `chunks.json`                  | every distinct text once; size of each run                                  |
| `vectors/*.f16`                               | a JSON line with the hashes, then float16 vectors                           |
| `speed.json`                                  | measured speed of all embedding runs together                               |
| `background.json`                             | per question, the best 60 conversations of the rest of the index            |
| `score.json`                                  | every number of the table                                                   |

## How to read the table

- **`vectors in the whole index` is the main measure**: only there must the right conversation beat the whole index.
  `vectors`, `bm25` and the fusions stay inside the sample, because the background has vectors but no words.
- **The questions favour `today`**, because they were written from chunks of today's cut. The group `cut` holds the
  questions whose piece came from a long, cut turn, `whole` those from a turn that every way leaves whole.
- `words:vectors 1:0.25` is the fusion keyflip uses now.
- Brackets: 95 % bootstrap interval. `+won/−lost p`: questions better and worse than `today` without the header, exact
  sign test. With this many comparisons, a few small p values appear by chance.
- `bm25` is `src/bm25.js` alone, without the typo search of `conv search`. Same text in two conversations is not folded
  into one hit. Only the best 50 conversations count.
- `whole index` is a projection from the measured speed and the number of chunks in the index.

## Tests

`uvx --with numpy python -m unittest contrib/chunk-race/test_*.py` and `node --test test/chunk-hook.test.js`. With
`python3` instead of `uvx`, the tests of `background.py` are skipped where numpy is missing. The test of the Chonkie ways
runs only where Chonkie is installed.
