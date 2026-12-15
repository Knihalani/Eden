# Generalisation 1: the baseline across people, sources, wordings and question kinds

Status: 2026-12-14, finding (D2351). The first run of the generalisation benchmark ([plans/generalisation.md](../plans/generalisation.md),
D2350) on main at `64e8e0b`, model-free. Every number here can be rerun with the commands at the end.

## What was measured

- **Corpora.** 14 people's sources from public data: 10 Enron mailboxes (in the gmail connector's exact item shape,
  served as the shipped first-party connector), 3 Stack Exchange forums and the huggingface/datasets issue tracker (both
  served as an MCP server Eden has never seen, through `McpSource` in discovery mode, rows in the platform's own API
  shape). 1,015–6,000 items each.
- **Splits, fixed before any question was written** (`packages/sim/src/gen/splits.ts`). Dev: 4 mailboxes and one forum,
  questions of kinds lookup, who and when. Locked test: 6 other mailboxes, 2 other forums and the issue tracker (a
  source kind held out whole), plus the `list` kind held out whole.
- **Questions.** 280, written by agents that saw only [bench/gen/WRITER.md](../../bench/gen/WRITER.md) and a seeded
  40-item sample of one corpus, never the engine; every gold item and verbatim evidence span validated against the full
  corpus; frozen with hashes in `bench/gen/questions/MANIFEST.json`. Each question in four wordings: a natural
  question, an imperative, a terse lowercase line with a typo, and an indirect one that describes the user's situation
  without the item's distinctive words.
- **Engine.** As `eden-local` runs it: the shipped default with local mode's `compactAsk`, the background sync run to a
  settled copy (3,000-item cap), no model. 1,120 asks, p50 14 ms.
- **Scores**, per question and wording. `cited`: a gold item (or a copy holding its evidence) is among the answer's
  citations. `shown`: the evidence itself is in the answer text the agent reads. `worst`: the question counts only if
  all four wordings do. Intervals are 95% bootstraps over questions; arm differences are paired by question.
- **References.** `search-only`: no Eden, the wording sent to the source's own search and its top five items handed
  over whole (byte-unbounded, so its `shown` is an upper bound Eden's budgeted packet cannot match). `mcp-all`: the same
  mailboxes served through an unfamiliar MCP mail server instead of the first-party connector.

The test split's aggregate numbers were read once for this baseline; no test item's failure was read. It is not spent.

## Results

|                                                             | cited                     | worst wording | shown |
| ----------------------------------------------------------- | ------------------------- | ------------- | ----- |
| dev (100 questions)                                         | 55.0 [48.8, 61.0]         | 17.0          | 35.0  |
| test (180 questions)                                        | 49.6 [44.4, 54.7]         | 17.2          | 34.0  |
| test mail, first-party (120)                                | 55.2                      | 22.1          | 42.5  |
| test forum, MCP (40)                                        | 30.1                      | 7.5           | 13.8  |
| test issues, MCP (20)                                       | 55.0                      | 7.5           | 23.1  |
| test `list` kind (45)                                       | 21.7                      | 4.4           | 10.8  |
| wording: question / imperative / terse / indirect (all 280) | 62.6 / 55.4 / 58.5 / 29.6 |               |       |

The dev − test gap on the shared kinds is −3.9 points: nothing has been tuned on dev yet, so this is the reference
every later change is held to.

### Against the source's own search (paired, points, `search-only` − Eden)

|             | cited               | worst wording       | shown                |
| ----------- | ------------------- | ------------------- | -------------------- |
| test mail   | −11.6 [−17.1, −5.8] | −14.6 [−22.2, −7.2] | +0.5                 |
| test forum  | −0.1                | −7.5                | +16.3 [+6.3, +26.0]  |
| test issues | −0.6                | +7.5                | +31.3 [+10.0, +50.0] |
| dev, all    | +0.3                | −10.0 [−18.0, −2.0] | +20.0 [+13.0, +27.3] |

Eden finds the right mail more often than the mail search alone does, and holds up better across wordings. On the
forum and the issue tracker it adds nothing measurable over their own search.

### Ablations of the recent special cases (paired, points, arm − baseline, cited)

| switched off                          | dev                            | test              |
| ------------------------------------- | ------------------------------ | ----------------- |
| `timedSynthesis` (D2219)              | 0.0                            | 0.0               |
| `contactLane` (D2318)                 | 0.0                            | 0.0               |
| `senderBonus` 0 (D2225)               | −0.3                           | −0.0              |
| `bulkScore` 1 (D2344)                 | +2.3 [−0.5, +5.0]              | −0.3              |
| `compactAsk` (D2310)                  | 0.0 (shown +3.3)               | 0.0 (shown +2.1)  |
| mail through an unfamiliar MCP server | +2.5 (worst +7.0 [0.0, +14.0]) | +0.6 (worst +2.9) |

The payment ordering, spend enumeration, month-and-year windows, typo correction and role-mailbox rules have no switch
and could not be ablated; giving them one is the first step of phase 2.

## What this says

1. **The narrow lanes are inert.** Not one of 280 blind questions in four wordings reaches the timed-synthesis or
   contact lane: they fire only on the phrasings they were built from. They neither help nor hurt here.
2. **Wording is the largest gap.** The indirect wording, the way a person describes a need rather than an item, is
   found 29.6% of the time against 62.6% for the plain question; only 17% of questions survive all four wordings.
3. **Found is not shown.** About a third of the items Eden finds reach the agent without the sentence that answers the
   question (cited 49.6, shown 34.0 on test): the excerpting and compaction keep the wrong part.
4. **Unfamiliar sources lose their structure.** Through `McpSource`, no item of any kind carries a time (it reads no
   `created_at`, `creation_date`, `date` or `updated_at`), and forum and issue items carry no author (it reads no
   `user.login` or `owner.display_name`): `measureConformance` scores timed 0, authored 0, addressed 0 for both, on 200
   items each. The same mailboxes served that way lose nothing measurable, so today's structural reading adds nothing
   measurable on these kinds of questions either.
5. **Lists are weakest** (21.7% on the held-out kind).

## Reproduce

```bash
# once: download the public datasets into $EDEN_GEN_RAW (see packages/sim/src/gen/build.ts), then
EDEN_GEN_RAW=… bun run gen:build
bun run gen:bench --split all --out baseline-all
bun run gen:bench --split all --search-only --out search-all
bun run gen:bench --split all --serve mcp --out mcp-all
bun run gen:bench --split all --config '{"contactLane":false}' --out minus-contactLane   # and the other arms
bun packages/sim/src/gen/compare.ts baseline-all search-all mcp-all minus-contactLane
```

## Follow-up: time and writer for every source (D2352)

The first change measured against this baseline. `McpSource` reads a row's time and writer by the shape APIs name them
(timestamp-shaped keys, person objects under `display_name`/`login`/`username`, writer keys, and `creator`/`owner`/
`organizer` when nothing else names one), and every packet line carries `(with X, date)` for an addressed item or
`(by W, date)` for an unaddressed one. The scorer gained `answered`: a who-question's name or a when-question's date
in the answer text in any common form, else the evidence span (score.ts). Paired against main with that scorer:

|             | answered            | cited |
| ----------- | ------------------- | ----- |
| dev forum   | +11.3 [0.0, +25.0]  | 0.0   |
| dev mail    | +0.3                | 0.0   |
| test forum  | +6.9 [+0.6, +14.4]  | +0.6  |
| test issues | +13.8 [+3.1, +27.5] | +3.8  |
| test mail   | +0.6                | 0.0   |

Totals after: dev cited 55.0, answered 43.0; test cited 50.1, answered 41.3. The gains are on two source kinds and no
locked-test score fell, so it meets D2350's rule.

## Follow-up: excerpts and bare-name writers (D2353)

On dev, 11 of the 16 found-but-not-shown cases were the top citation, cut at the same 320 bytes as every other item
while the answer used about half its 4 KB. `askSpare` gives each item the room the items below it would not use at 320
bytes each, so the top match is said fully. The forum's lines also lacked their writer: a `from` with a name and no
address read as no one. Paired against D2352:

|             | answered            | shown              | cited |
| ----------- | ------------------- | ------------------ | ----- |
| dev forum   | +11.3 [+1.3, +23.8] | +3.8               | 0.0   |
| dev mail    | +4.4 [+1.9, +6.9]   | +5.9 [+2.8, +9.4]  | 0.0   |
| test forum  | +8.1 [+2.5, +15.6]  | +6.3 [+1.3, +12.5] | 0.0   |
| test issues | +9.4 [+3.1, +17.5]  | +3.1               | 0.0   |
| test mail   | +4.6 [+2.3, +7.3]   | +6.1 [+3.2, +9.2]  | 0.0   |

Totals after: dev cited 55.0, answered 48.8; test cited 50.1, answered 47.2. Fifty test asks are better and one is
worse. The worst-wording score did not move: the indirect wording, which retrieval misses, sets it.

## Correction: the harness clock (D2354)

The harness asked a corpus's 80 questions at one frozen instant. A forum is larger than the 3,000-item copy, so Eden
searches it live for older posts, and those searches draw on a per-minute call budget that only time refills: after
the first few questions every live search answered `limited`. Questions now come a simulated minute apart with a sync
tick between. The engine did not change; the comparisons above were paired on one harness and stand, but their
absolute forum numbers were too low. Re-read on the D2353 tree:

|             | cited before | cited after | answered after |
| ----------- | ------------ | ----------- | -------------- |
| dev forum   | 32.5         | 48.8        | 50.0           |
| dev mail    | 60.6         | 60.6        | 52.2           |
| test forum  | 30.7         | 43.9        | 42.7           |
| test issues | 58.8         | 58.8        | 46.3           |
| test mail   | 55.2         | 55.0        | 53.2           |

Totals: dev cited 58.3, answered 51.7; test cited 52.9, answered 50.1. Future comparisons are against `clock-all`.

## Lane ablation (D2355)

Nine lanes found on one mailbox now have a switch each. Each turned off, paired against `clock-all` on dev:

| Lane off           | dev cited         | note                                              |
| ------------------ | ----------------- | ------------------------------------------------- |
| `spendWindow`      | 0.0               | no question takes its shape                       |
| `windowCount`      | 0.0               |                                                   |
| `frameCarry`       | 0.0               |                                                   |
| `enumerationUncut` | 0.0               |                                                   |
| `timedFirst`       | 0.0               |                                                   |
| `monthWindows`     | −0.3              |                                                   |
| `paymentOrder`     | +0.8              |                                                   |
| `entityRoundRobin` | −0.3              |                                                   |
| `entityTypos`      | +3.8 [+1.3, +6.3] | test +2.6 [+0.7, +4.4]; the lowercase-person half |

With `timedSynthesis` and `contactLane` (D2351), that is ten lanes inert on blind questions and one that costs. The
costly one stays on because the eval's synthetic `people-and-days` turn needs it; see D2355 for the fixes tried.

## The optional dense lane (D2356)

`gen:bench --embed URL,MODEL` wires the embedder eden-local uses when `EDEN_EMBED_MODEL` is set. Two small CPU models
(bge-small, bge-base) against `clock-all` on dev:

|                         | bge-small           | bge-base            |
| ----------------------- | ------------------- | ------------------- |
| mail answered           | +10.3 [+4.1, +16.9] | +9.4 [+2.8, +16.3]  |
| mail worst wording      | +16.3 [+5.0, +27.5] | +16.3 [+5.0, +28.7] |
| forum cited             | −11.3               | −12.5               |
| indirect wording, cited | 30 → 42             | 30 → 44             |

The forum's loss is on posts outside the dense window (the newest 2,000): older than the copy they fall from 50 to
17–19 cited, while those inside it rise from 47 to 62.

## Follow-up: the encoder decides (D2366–D2370)

With a sentence encoder (bge-small) and a cross-encoder (ms-marco-MiniLM-L-6) wired, both served locally at $0, the
lexical and dense lanes only nominate and the cross-encoder orders the explicit ask's pool (D2366). A probe then
followed each of the 165 dev misses through the ask:

| Where the gold item was lost                                  | Misses | What took it                    |
| ------------------------------------------------------------- | -----: | ------------------------------- |
| never among `rank`'s candidates, outside the 3,000-item copy  |     46 | — (the connector's own search)  |
| never among `rank`'s candidates, inside the copy              |     59 | thread seating (D2369), in part |
| in the reranked pool, below its fifth seat                    |     52 | unsure widening (D2370)         |
| dropped by `contradicts`' name check before any model read it |      7 | D2367                           |
| below the lexical admission gate                              |      1 | —                               |

Typos also reached the models raw: the word search read `askSpell`'s corrections, the encoder and the reranker did not
(D2368). Locked-test cited, each change read once against the one before:

| Defaults                                                        | Test cited | Answered | Paired, cited     |
| --------------------------------------------------------------- | ---------: | -------: | ----------------- |
| fusion, the question embedded as asked (D2365)                  |       68.7 |     64.4 |                   |
| cross-encoder reorders the pool (D2366)                         |       71.0 |     68.1 | +2.3*             |
| name check left to the encoder (D2367)                          |       71.3 |     68.3 | +0.3              |
| corrected wording for the models, threads seated (D2368, D2369) |       73.9 |     71.4 | +2.6 [+1.3, +4.0] |
| eight items when the encoder doubts its best (D2370)            |       75.4 |     71.8 | +1.5 [+0.8, +2.4] |

Without the `list` kind, whose gold is a writer's sample (D2363), test cited went 82.8 → 90.2 over the same steps. Measured and not adopted on
the way: a larger dense encoder (snowflake-arctic-embed-m, −0.3), a larger copy (every item, −0.3), the jina-turbo
reranker (−1.8*), the reranker choosing each answer's excerpt (shown +1.3, mail only), a second live query of the
question's rarest words (+0.3), thread siblings by title joining the reranked head (+0.0).

What is left is mostly paraphrase: the forum's indirect wording cites about half its answers ("what rough multiplier
did I mention" for a post that says "a multiple of an employee's hourly rate"), and many of those posts sit outside
the copy, where only the connector's own word search reaches them.
