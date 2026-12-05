# R1: a tiny learned read-tool result filter

Status: final candidate, 2026-12-03. The owner's target: a model at most tens of megabytes that sees a read tool's
query and result and passes only the useful part to the agent — potentially three lines out of ten thousand — with
CPU inference fast enough to sit in the model proxy's request path.

## Problem

A read tool call is rarely self-describing. `read_file({"path":"src/auth.ts"})` says where to read, not why. The
filter therefore reads a composite query: the latest user/agent intent, the tool name, and the tool arguments. Its
output is a structural decision, never generated prose: selected line/span ids and a confidence. A deterministic
renderer cuts the tool result, so citations, exact values, redaction and fail-open behavior remain outside the model.

## Architecture: Cascade Bloom Attention (CBA)

The implemented architecture is a learned/neuro-symbolic cascade rather than a small transformer:

1. **Streaming segmentation and structural indexing.** One linear pass splits lines and extracts typed evidence
   channels: numbers, dates, identifiers, paths, literals, negation/status words, indentation, table/JSON/Markdown/
   diff/email/log structure, position, evidence type, and current-versus-stale state.
2. **Learned Bloom attention sieve.** Priority-packed Bloom bags CRC32-hash words, bigrams and within-word
   character trigrams into a small embedding table. Packing is deliberately not raw generation order: whole-word
   hashes enter first, then bigrams, then character trigrams until the cap fills. This fixes a decisive long-line
   failure mode in which timestamps or path tokens consumed the cap before the actual entity, value or status. A
   query-conditioned softmax competes the hashed ngrams against one another. Exact overlap count and both overlap ratios remain explicit sparse channels.
3. **Evidence-state features.** The comparator sees content-word query/line overlap, typed evidence overlap, type
   mismatch, structural current/stale state, and type×state interactions. Function words are excluded from the overlap
   channels: otherwise a line with no actual answer overlap can evade the zero-overlap channel merely by containing
   "the". These features are designed for hard twins: wrong entity, amount, date, version, status, negation, or
   artifact type. Retrieval-shaped facts also expose numbered-list, emphasis, environment-conditional,
   implementation-path and script-command channels.
4. **Tiny comparator and support head.** The attention representation, mean-pooled representation and handcrafted feature vector enter a two-layer MLP with utility and structural-support heads.
   Mean-pooled semantic channels are retained as a fallback in the shipped hybrid after a focused-ablation experiment:
   removing them improved attention selectivity but lost too much exact-match evidence. A row-level null gate subtracts a learned penalty
   when the whole output appears evidence-free. The composer is budgeted greedy packing in score order, followed by
   at most two support lines, rendered verbatim in document order.
5. **Adaptive cascade.** Large outputs first receive a deliberately cheap lexical/type/structure scan. Structural
   priors are type-conditioned: implementation paths matter for location questions, numbered/bold mechanism lines for
   mechanism questions, env/const assignments for enablement and threshold questions, script objects for command
   questions, and all-caps ticket shapes for reference questions. The exact comparator runs on the top candidates, a
   small amount of adjacent context for only the strongest candidates, structural lines, and a stratified exploration
   sample. The exploration sample is important: a paraphrase-invisible decisive line still has a bounded chance to
   reach the exact comparator instead of being invisible forever.
6. **Portable quantized artifact.** The hash embedding is exported as per-column int8 with float scales; dense heads
   remain float32. The `ETF1` artifact carries architecture dimensions and the calibrated selection threshold. The
   TypeScript runtime implements exactly the same CRC32, normalization, ngram generation, features and forward pass,
   with fixed-vector PyTorch parity tests.

The point is not to approximate a cross-encoder everywhere. It is to spend almost nothing on most lines, then spend
a little more only where uncertainty is concentrated. A cross-encoder over 10,000 lines is the wrong complexity
class; a purely lexical sieve cannot cross the paraphrase gap. The cascade is the compromise.

## Training data

No user data. The lab generates multi-format examples from independent families and embeds evidence in real local
repository code/docs as noise. Families include file reads, grep/search results, application logs, JSON API records,
CSV/tables, source code, markdown/docs/mail, terminal/test output, config/YAML, diffs and directory listings. Each
example carries line-level labels for direct evidence, supporting context and hard-negative twins. Facts cover errors,
blocked/held state, ownership, deadlines, cost, configuration, versions, references, implementation locations,
commands, thresholds and mechanisms, with varied natural phrasing. Subject names are combinatorial so the model cannot
memorise a small fixture vocabulary. A polarity audit is essential: current-failing, currently-blocked and
current-version questions must never label resolved/cleared/rolled-back lines as positive. Those states exist only as
archival hard negatives or evidence-free null rows; otherwise the model learns the exact inverse of the production
decision. Mechanism documentation is augmented with numbered/bold heads followed by varied explanatory tails, and
contrastive archival twins keep the same tail while changing only the component name. Those pairs force the selector
to attend to the decisive head rather than the explanatory prose. Structured state channels accept both `status` and
`state` keys, since real JSON records use both.

Two training regimes matter:

- **family-disjoint transfer**: json, diff, email and table are held out of training, testing whether the typed
  evidence representation crosses formats;
- **production coverage**: all generated families are available, because these formats are common in real read-tool
  use and a shipped filter need not pretend they are impossible to represent.

## Results

Final production candidate: exported hybrid CBA artifact `packages/proxy/src/toolfilter.bin`, 2,151,372 bytes,
threshold 2.0 with a utility-margin window of 12, measured through the actual TypeScript cascade. `linePrecision`
counts direct positives plus intentional structural support. `exact rows` are rows in which every labelled positive
line was selected and no non-useful line was selected, or a no-evidence row correctly produced an empty selection.

| suite                      |  rows | useful precision | positive recall | exact rows | hard-twin rows selected | correct nulls | byte ratio | mean latency |
| -------------------------- | ----: | ---------------: | --------------: | ---------: | ----------------------: | ------------: | ---------: | -----------: |
| handwritten realbench      |    15 |             .800 |            .857 |       .667 |                       0 |         1.000 |      .0098 |       6.2 ms |
| production held-out        | 1,200 |             .991 |            .983 |       .964 |                    .014 |          .972 |      .0097 |      10.3 ms |
| unseen-vocabulary held-out | 1,200 |             .989 |            .971 |       .948 |                    .015 |          .979 |      .0095 |       9.9 ms |
| huge-output stress         |   240 |             .980 |            .974 |       .942 |                    .017 |          .917 |     .00032 |      29.6 ms |

Token usage was measured with OpenAI `tiktoken` `o200k_base` as a stable proxy tokeniser. It is not a claim of exact
Anthropic/OpenAI server-side tokenisation, but it is a consistent measurement of what the downstream model must read:

| suite                      | input tokens | output tokens | reduction | positive-token recall | useful-token precision | non-useful output tokens (including separators) | hard-twin tokens | null-row output tokens |
| -------------------------- | -----------: | ------------: | --------: | --------------------: | ---------------------: | ----------------------------------------------: | ---------------: | ---------------------: |
| handwritten realbench      |       30,537 |           353 |       86× |                  .869 |                   .870 |                                              46 |                0 |                      0 |
| production held-out        |    4,331,405 |        37,280 |      116× |                  .970 |                   .964 |                                            1342 |              484 |                    115 |
| unseen-vocabulary held-out |    4,634,339 |        38,302 |      121× |                  .955 |                   .960 |                                            1518 |              645 |                    115 |
| huge-output stress         |   24,961,699 |         7,190 |    3,472× |                  .969 |                   .961 |                                             284 |              145 |                     80 |

The stress suite totals 1,618,459 input lines (mean 6,744 per row, up to 10,000); p95 latency was 61.3 ms. Lexical
ranking on the handwritten benchmark reached only .429 recall while selecting hard twins in .538 of hard-bearing rows,
never abstaining correctly, and emitting 13.7% of bytes.

The zero-loss/zero-noise target is not attained. The principal remaining recall failure is structural binding:
config/YAML evidence often has the answer on an indented child line while the queried entity appears only in its
parent heading, and the line-independent comparator under-scores that composition. The handwritten mechanism row is
also still under-confident. Some hard-negative null rows are not merely difficult but information-theoretically
indistinguishable in isolation: an active wrong value can have exactly the same type, entity and freshness shape as
the missing correct value. The honest operating target is therefore maximal measured exactness with fail-open proxy
behavior, not a proof of zero useful information dropped or zero useless information retained.

## Promotion bars

A production candidate must beat the lexical baseline on held-out rows while staying small and fast:

- direct-evidence recall and exact minimal-set row hit up materially over BM25/lexical ranking;
- no large hard-twin selection rate;
- correct empty output on no-useful-evidence examples;
- materially sub-second, ideally tens-of-milliseconds, latency for outputs around 1 MB / 10,000 lines in TypeScript;
- model file at most 10 MB for the first shipped candidate (the owner's outer bound is tens of megabytes);
- exact TypeScript/PyTorch parity on fixed vectors before integration.

## R2: Hermes-shaped natural retrieval redesign

The shipped R1 model failed almost completely on real Hermes/Eden retrieval output because that distribution is not
line-oriented operational text: dense email/document/calendar items combine sender, date, titles, small talk, evidence
and truncation in one long line, then put follow-up item IDs in a separate source list. R2 therefore uses query-aware
ngram packing (18-bit/40-dimensional CBA, 10,563,384 bytes), natural direct/list/compound-decision training rows,
sentence-level extractive refinement inside dense items, deterministic citation propagation, stale-parent exclusion,
direct-item and complementary schedule/pay evidence rescue, confident-null sentinel compression, `ask_context`
eligibility, and exact-output memoisation for Hermes' repeated cumulative requests.

Final TypeScript measurements on the natural suites:

| suite                      | rows | useful precision | positive recall | exact rows | hard-twin rows | correct nulls | byte ratio | mean latency |
| -------------------------- | ---: | ---------------: | --------------: | ---------: | -------------: | ------------: | ---------: | -----------: |
| real captured Hermes bench |    7 |            1.000 |           1.000 |      1.000 |              0 |         1.000 |       .559 |       1.7 ms |
| direct item holdout        |  500 |             .995 |            .979 |       .980 |           .016 |          .984 |       .207 |       1.2 ms |
| natural holdout            |  800 |            1.000 |            .911 |       .903 |              0 |         1.000 |      .0384 |       4.7 ms |
| unseen natural topics      |  800 |            1.000 |            .812 |       .794 |              0 |         1.000 |      .0353 |       4.4 ms |
| indirect natural questions |  800 |            1.000 |            .817 |       .799 |              0 |         1.000 |      .0359 |       4.8 ms |

Operational regression suites remained strong: production dev .975 recall/.937 exact/1.01% bytes; unseen-vocabulary
ops .867 recall/.777 exact/0.90% bytes; huge-output stress .961 recall/.904 exact/0.032% bytes. The natural recall
number is line-level: sentence refinement preserves typed values and polarity markers, but exact span-level truth is
not yet separately labelled. Real Hermes+Eden+Inkling 2 Mini completed the hidden task correctly with no secret leak;
7 model calls, 12 tool calls, 36,265 prompt tokens versus 41,734 in the pre-filter run, 103.5 s wall time, and 35 proxy
compression decisions. Control behaviour remained negative as expected. This is still not literal zero-loss/zero-noise:
active wrong values without staleness cues remain fundamentally ambiguous, and broad operational formatting continues
to need regression coverage.

## R3: compositional evidence selection and honest held-out validation

The final candidate is the 18-bit/40-dimensional CBA artifact exported with int4 embeddings (`packages/proxy/src/toolfilter.bin`, **5,320,488 bytes** of decompressed ETF1 weights, stored as a **1,510,181-byte** zstd frame). The main gain is not a larger model. It is a compositional evidence layer around the tiny comparator:

- hierarchical reading: long retrieval items are miniature documents, and sentence/semistructured spans are rescored before decisive evidence is promoted to the parent line;
- provenance-preserving structure: citations, result locators, nested continuations and direct-item rescues are deterministic rather than learned, so source IDs needed for follow-up reads survive;
- entity-aware lexical composition: plural-normalised topic coverage, exact query bigrams, temporal scope and ownership statements can rescue or reject evidence when renderer shift makes raw utility poorly calibrated;
- internal coherence arbitration: rows whose metadata and prose repeat the same reference/date/amount/name are preferred over internally contradictory same-topic rows;
- recency arbitration: same-subject `update` evidence supersedes conflicting bare `note` evidence only when the update covers the same evidence types; partial updates do not erase complementary evidence such as an unchanged venue;
- typed staleness and temporal guards: explicitly alternative/archived/superseded evidence is rejected unless requested, age wording such as “5 year old bike” is not treated as staleness, open renewal-date questions keep answer months, and contradictory cadence quotes are rejected;
- filename metadata decoding: file-tree names such as `ops/zynthera-blocked-security-signoff.md` are treated as typed evidence when they share the query subject, with archive intent scoped per requested type;
- confident-null compression: empty verdicts become `[toolfilter: no relevant lines found]` only when compression is safe; uncertain empty verdicts fail open;
- bounded cross-request memoisation and cheaper stale/evidence scanning for Hermes' repeated cumulative requests.

Final TypeScript measurements use disjoint natural topics, indirect and paraphrase-held-out questions, unseen renderer families, span-level required evidence, real captured Hermes rows, operational held-out rows and huge-output stress rows. `proxy byte` is the honest production ratio: uncertain empty verdicts fail open instead of claiming compression. `decisive span` checks exact required evidence substrings after refinement. `knowable hard` counts hard twins with a detectable stale/alternative cue; active wrong values without such a cue are often indistinguishable in a single output and are reported separately rather than hidden.

| suite                               |  rows | row hit / decisive span | exact rows | hard-twin rows | knowable-cue hard | correct nulls | proxy byte ratio | mean latency |
| ----------------------------------- | ----: | ----------------------: | ---------: | -------------: | ----------------: | ------------: | ---------------: | -----------: |
| natural holdout                     |   800 |             .999 / .972 |       .990 |              0 |                 0 |          .956 |             .070 |       6.6 ms |
| unseen natural topics               |   800 |           1.000 / 1.000 |       .991 |              0 |                 0 |          .965 |             .079 |       8.8 ms |
| paraphrase-held-out questions       |   800 |            1.000 / .987 |       .991 |              0 |                 0 |          .965 |             .078 |       7.0 ms |
| renderer-held-out anti-overfit      |   800 |            1.000 / .996 |       .912 |           .075 |                 0 |          .723 |             .079 |       6.4 ms |
| real-world probe contexts           |    80 |           1.000 / 1.000 |       .988 |              0 |                 0 |         1.000 |             .022 |       8.7 ms |
| real captured Hermes bench          |     7 |           1.000 / 1.000 |      1.000 |              0 |                 0 |         1.000 |             .623 |       6.3 ms |
| zero-shot/novel operational formats | 1,200 |                .973 / — |       .938 |           .030 |              .005 |          .874 |             .086 |      18.4 ms |
| huge-output stress                  |   240 |                .981 / — |       .925 |           .029 |                 0 |          .792 |             .059 |      97.9 ms |

The renderer-held-out suite remains the honest hard case. Most remaining hard selections are active wrong values that carry the same entity, type and temporal tokens as correct values; without timestamps, staleness cues, or external state they are information-theoretically ambiguous. Detectable stale/archived/alternative hard selections are zero on the final anti-renderer and stress runs. This is not literal zero-loss or zero-noise, and fail-open behaviour remains essential.

Smaller artifacts were trained and rejected rather than hidden. A 1.10 MB bits16/dim32 int4 artifact was perfect on the real-world probe but fell to .875 exact rows and .050 hard rows on huge-output stress. A 2.15 MB bits17/dim32 semi-augmented artifact lost real captured Hermes evidence (.857 recall versus 1.000) and unseen-topic recall (.980 versus 1.000). A same-size v19 feature experiment was also rejected because it regressed unseen, paraphrase, realbench and stress quality. The final 5.32 MB artifact is therefore the quality choice while remaining far below the tens-of-megabytes constraint.

## Real Hermes+Eden+Inkling validation

The final pre-review runtime was validated end-to-end with a real Hermes agent, Eden plugin/proxy integration, and local Inkling 2 Mini on the Tesla T4. The filter-on run completed **6/6 hidden tasks correctly with no leaked facts**, versus 6/6 for the filter-off baseline. It reduced cumulative prompt tokens from **221,777 to 155,444** (29.9% fewer) and wall time from **906.0 s to 650.5 s** (28.2% faster). The proxy compressed 56 Hermes tool-result occurrences from 63,645 bytes to 40,675 bytes at first use; cumulative prompt savings are larger because Hermes resends tool results in later requests. A repeat filter-on run graded 5/6 because Inkling produced a weaker answer to the rota fit-note task even though the compressed context retained the decisive policy sentence; this is a local-model/grader stability limitation rather than a measured evidence-selection miss. Earlier filter variants had regressed one of two hard tasks (`sw-00260-t3` or `sw-00207-t2`); the final validation fixed both in the completed run.

This is still a small six-task validation, not proof of universal agent safety. It is evidence that the compression is usable in a real local-model agent loop, not just synthetic line-selection benchmarks.

A fresh bits17/dim40/int4 artifact trained after the natural-type alignment work was evaluated rather than assumed better. At **2,699,048 bytes** it halved the production artifact size and remained perfect on the seven real captured Hermes rows, but it regressed the broader distribution: unseen natural exact rows fell from .991 to .988 with a much worse .131 proxy byte ratio, anti-renderer exact rows fell from .912 to .905, novel operational exact rows fell to .914, and huge-output stress exact rows fell to .900 with .046 hard rows and 100 ms mean latency. It was therefore rejected. Together with the earlier 1.10 MB and 2.15 MB rejections, this is evidence that the remaining 5.32 MB artifact is not merely bloat: the extra capacity is buying measurable robustness under renderer and operational distribution shift.

## R4: compositional dense-record evidence

Post-merge real-agent failure analysis exposed a different class of failure: decisive facts were technically present, but dense punctuation-less records put the amount, payment state, continuation, prohibition and distractors in competing clauses. The runtime therefore now covers distinct requested evidence types inside a dense record before scalar utility fills the tiny span budget. Payment questions treat `paid`/`unpaid` as status evidence; dash continuations are preserved only after terse status clauses; explicit prohibitions attached to already-selected evidence may use one trailing slot after core typed evidence; plural deadline questions keep multiple date instances; complementary cost components such as a base rate and excluded call-out charge remain compositional; print/issued/statement dates do not satisfy deadline questions; competing prohibitions are ranked by attachment to selected evidence rather than source order; and years/months/times remain atomic rather than being mistaken for numbered-list or structural boundaries.

The real captured insurance-payment output now compresses from 1,651 to 329 bytes while preserving the annual premium, `Status: PAID`, the direct-debit date/reference, and the explicit instruction not to create a second payment. A targeted live Hermes+Eden+Inkling rerun of the previously failing hidden insurance task graded correct with no leak. Span-level held-out quality improved rather than merely shifting noise: unseen natural topics reached **1.000 decisive-span recall** with .991 exact rows and zero hard rows; renderer-held-out rows reached **.996 decisive-span recall** with .9125 exact rows and zero knowable stale hard selections. Real captured Hermes rows remain perfect.

A longer 12-task Hermes validation showed why live agent outcomes must not be overclaimed. The original merged filter-on run graded 10/12 and the compression-disabled comparison graded 11/12; both failed the hotel-accessibility task because the decisive townhouse/stairs evidence never entered even the uncompressed context, so that is not a compression failure. The insurance failure was compression-shaped and is fixed by the dense-payment evidence selection above. Controlled fixed-conversation replay of the uncompressed long run is the cleaner compression measurement: repeated tool-output bytes fell **142,175 → 70,080** (50.7% less), and total fixed-request tokens fell **182,617 → 163,646** under the stable `o200k_base` estimator (10.3% less; fixed system/user overhead dominates). Live prompt totals remain path-dependent because compression changes how many tools and turns the agent uses.

## R5: empty-output compression and artifact transport

The checked-in artifact is now a zstd frame: **1,510,181 bytes at rest**, decompressing once at load to the identical 5,320,488-byte ETF1 payload. This is lossless transport compression, not a model-quality change; measured decompression is about 11 ms once per process and there is no per-request inference cost.

Empty verdicts also use learned comparator confidence rather than only lexical absence. When no line is selected, a very low best-utility score (`threshold - 16`) can certify `[toolfilter: no relevant lines found]` even if unrelated rows contain typed lexical tokens. Dense CSV/table/grid outputs are exempt because their evidence is fragmented across columns and a missed positive must continue to fail open. Unresolved error/blocking lexical evidence also vetoes this compression because failure causes are action-critical even when renderer shift makes the comparator under-confident. Across the unseen-natural, renderer-held-out, novel-operational and stress suites this increased confident-empty compression to **99/114, 62/119, 40/95 and 8/24** empty rows respectively with **zero observed positive rows falsely certified as empty**. Honest production byte ratios improved as follows while line selection metrics were unchanged:

| suite                               | proxy byte ratio before | after |
| ----------------------------------- | ----------------------: | ----: |
| unseen natural topics               |                    .079 |  .052 |
| renderer-held-out anti-overfit      |                    .079 |  .075 |
| zero-shot/novel operational formats |                    .086 |  .074 |
| huge-output stress                  |                    .059 |  .048 |

This is calibration on measured distributions, not a proof that every future empty output is safe. Structured-output recall misses remain the main reason fail-open behavior must stay conservative.

## R6: aligned structured records

Aligned whitespace tables now receive the same status-aware structured-record treatment as CSV and pipe tables. A unique active error/version row can be rescued when renderer shift makes the comparator under-confident, while inactive/closed/resolved/`not applicable` rows remain ineligible. This closes real zero-selection misses in wide operational tables without lowering the learned threshold globally. On the zero-shot/novel operational suite, row hit improved from .9729 to .9747 and exact rows from .9367 to .9383 with no increase in hard-row selection; natural unseen, renderer-held-out and huge-output stress metrics were unchanged.

## R7: broader structured-record rescue and cascade-order pruning

The structured zero-selection rescue now covers active `blocked`, `config`, explicit-date `deadline`, `cost` and `reference` evidence in addition to error/version evidence. The deadline form is deliberately strict: explicit ISO or month-name dates must also carry a deadline cue such as renewal, due, expiry, cutoff or complete-by; update-column dates and relative words such as `today`/`tomorrow` do not qualify. Multi-part structured rescues are added only when the rescued row covers every requested structured type, otherwise the proxy fails open rather than emitting a partial answer. On the zero-shot/novel operational suite this raised row hit from **.9729 to .9765** and exact rows from **.9367 to .9400**, with hard rows unchanged at **.030**, correct nulls unchanged at **.874**, and honest proxy bytes improving from **.074 to .067** because fewer positive structured rows fall back to full-output pass-through. Natural unseen, renderer-held-out, real captured Hermes and huge-output stress quality remained unchanged.

Deterministic post-processing no longer sorts/scans sentinel-valued lines that the cascade never scored. Dense-item structural decisions still scan the physical output rather than the pruned candidate order, as do rare comparative rescues whose stemming can be invisible to the cheap exact-word first stage. This preserved stress quality exactly while reducing serial huge-output stress latency from **92.0 ms mean / 224.9 ms p95 to 80.6 ms mean / 195.2 ms p95** in the direct comparison; after preserving those edge scans the final stress measurement remained **74.8 ms mean / 182.2 ms p95** with identical row-hit, exact-row, hard-row, null and byte metrics.

## R8: redundant citation byte precision

Retrieval citations are compacted only when their exact title is already present in the selected dense item with the same ordinal: the citation ordinal, source and `[item: ...]` id remain, while duplicate title bytes are omitted. Cross-item substring matches do not qualify, citations themselves are never span-refined, and if only a body continuation is selected the full citation is retained. Quality is unchanged on every validated suite while honest byte ratios improve on citation-heavy outputs: unseen natural **.052→.049** and real captured Hermes **.623→.557**. Renderer-held-out, novel-operational and huge-output stress quality/byte ratios are unchanged. A shorter 120/80-byte span-refinement threshold was evaluated and rejected: it exposed exception/qualification loss in short snippets without enough compensating compression.

## R9: JSON record binding for owner evidence

Pretty-printed JSON objects spread subject, account, status and answer fields across separate lines, so a bare `owner`/`contact` line has no structural binding to the record it belongs to. The zero-selection structured rescue now reconstructs enclosing objects for quoted JSON properties through a single depth-aware pass with string literals stripped — linear on large results where per-property rescanning was quadratic (a pathological 2000-property result dropped from 575 ms to 38 ms per filter call). Record fields are extracted structurally rather than by indentation: direct children are exactly the lines whose innermost object is the record, the closing line is scanned inclusively because compact layouts share it with a final property, and candidates nested inside metadata resolve status/account/subject through the ancestor chain. SQL `account='...'` constraints skip mismatching record accounts; records whose status is `historical`, `inactive`, `resolved` or `closed` remain ineligible unless the query asks for history. Owner evidence is only responsive when a person name or email is adjacent to the ownership cue, so pipe rows that merely mention a sender do not rescue. Uniqueness binds at record granularity rather than line granularity, so compound contact-and-deadline answers in one record are one candidate rather than competing evidence; emission must then cover every requested type at line level — pulling in covering record lines that themselves pass the candidate eligibility filters — or fail open rather than answer half the question. On the zero-shot/novel operational suite row hit improved from **.9765 to .9774** and exact rows from **.9400 to .9408** with hard rows, correct nulls and honest proxy bytes unchanged or slightly better; natural unseen, renderer-held-out, real captured Hermes and huge-output stress metrics were unchanged.

## R10: subject-invariant masking and semantic patch training

The largest model upgrade since the original adoption. Analysis showed the hashed embedding channel memorized training-fixture subject names: identical evidence was kept or dropped depending on hash luck of the subject token (18/30 invented names suppressed in the production model). Two failed data-only cures established that no training recipe escapes this — the channel can be poisoned in both directions — so the architecture now canonicalizes typeless query subject tokens to per-query placeholders (`qxw0`, `qxw1`, ...) in both the query and line ngram streams before hashing. Attention and overlap still match exactly which lines mention the queried subject, but the embedding table physically cannot store anything about specific names: memorization and suppression are both impossible by construction. The novel-name probe went from 18/30 to 30/30.

Masking exposed secondary defects that pure data iteration then fixed across nine retraining rounds (v25-v31): typeless common nouns lost their embeddings along with names, and spurious lexical embeddings (the word "update" carried a +17-point positive bias overriding subject binding) surfaced once names no longer dominated. The cure is a generated patch dataset of 10,250 rows in 24 targeted classes — dense low-overlap positives, cascade crowds, subject decoys, plurals, negated outages, supersession twins, confident-null shapes, owner-host binding, partial compounds, filler sandwiches, payment-status twins, aligned-table compounds, cost+reference compounds, conditional-policy requirement clauses, resolution decoys — each teaching a semantic distinction the base generators cannot express. Model capacity doubled (dim 64, hidden 128) within a ~3MB compressed artifact, still far inside the tens-of-megabytes budget.

Behavior-suite progression across the iteration: 118 → 119 → 121 → 123 → 125 → 127 → 129 of 130 pinned adversarial behaviors. Suite metrics for the adopted artifact:

| suite                 | row hit | exact rows | knowable hard rows | correct nulls | proxy bytes | latency |
| --------------------- | ------: | ---------: | -----------------: | ------------: | ----------: | ------: |
| natural retrieval dev |    .992 |       .932 |               .027 |          .856 |        .051 |  9.3 ms |
| zero-shot operational |    .991 |       .975 |               .006 |          .895 |        .064 | 18.6 ms |
| novel operational     |    .976 |       .918 |               .012 |          .811 |        .063 | 24.0 ms |
| huge-output stress    |    .940 |       .854 |               .000 |          .739 |        .064 | 80.7 ms |
| real captured Hermes  |    .929 |       .733 |               .077 |         1.000 |        .086 | 17.5 ms |

Deterministic additions in the same round: hyphenated compound subjects bind whole (`search-api` never matches `image-search`); environment names bind like hosts (`staging` evidence never answers `production` questions); compound multi-type questions are enforced complete-or-nothing however the answer arises, with stale/closed/cross-subject evidence ineligible as coverage; renderer-shift rescue follows unique lexical dominance rather than scalar utility order; command echoes and test-pass boilerplate no longer veto confident nulls; exact-duplicate rendered lines collapse unless the query asks about multiplicity.

## R11: adversarial-review hardening and decisive-span extraction

The masked adoption survived five automated-review rounds before merge, each finding fixed at root cause with regression tests: cross-subject JSON evidence is vetoed even when structurally eligible, multi-environment questions are enforced complete-or-nothing with coverage counted across every environment a line names, test filenames such as `proxy.test.ts` no longer register as the qa/test environment, parenthesized elapsed timings are stripped only in pass/completion lines so configured values like `(500 ms)` survive, scaffolding lines (code fences, table separators, closing braces) are dropped whenever real content survives, and a catastrophic-backtracking scaffold pattern on wide padded table cells was rewritten as a linear character class. The final merged artifact (v33) measures: real captured Hermes row hit **1.000** with zero knowable hard rows, novel-operational row hit **.991** at .052 proxy bytes, huge-output stress row hit **.949** at .054 bytes with zero knowable hard selections across 1.57M lines, and natural-dev row hit **.991** with decisive-span recall **.963**. Dangerous confident-null misses — the only failure mode that loses information rather than bytes — measure **0/552** novel-positive rows and **1/112** stress-positive rows; every other miss fails open to the full output.

Byte composition analysis then showed compressed rows sit near the line-level floor (noise ~11% of selected bytes) while **82% of evidence bytes live in lines over 240 characters**. Long natural-retrieval lines are now refined to their decisive sentences: evidence-bearing sentences are kept, qualification clauses (conditions, prohibitions, warnings) and citation markers are always preserved, and a line that would barely shrink stays whole. Decisive-span recall is unchanged on natural-dev (.963), the behavior suite holds at 130/130, and the real captured Hermes bench remains perfect.

Two further retrains (v34, v35) demonstrated the interference ceiling of the 3.5MB configuration: patch classes that fix their targets shift the model distribution enough to break adjacent pinned behaviors, so per-class iteration no longer converges at this capacity. The investigation is documented for the next capacity step rather than adopted.

## R12: transcript-level collapse and cross-request memoisation

Per-output compression reached the line-level floor, so the next levers were transcript-level. Two deterministic, model-independent mechanisms shipped in #748-#752.

**Span extraction (#748).** Byte composition analysis showed 82% of evidence bytes lived in lines over 240 characters — mostly retrieval items whose answer is one or two sentences inside a long body. Long lines are now refined to their decisive sentences with preservation rules hardened over seven review rounds: citation markers are masked into private-use placeholders before sentence splitting so follow-up item ids can never be severed, qualification clauses (conditions, prohibitions, warnings) are always kept and carry their antecedent sentence so a prohibition never re-attaches to the wrong fact, dense retrieval lines are never double-refined, and action-constraint prohibitions are included unconditionally but can never displace answer evidence from capped slots. Decisive-span recall on natural-dev unchanged at .963 while long lines compress by roughly half.

**Transcript dedup (#749, widened #752).** Agents re-read the same files and re-issue overlapping retrieval constantly — in the captured 40-request Hermes session, 175 tool appearances carried only 24 unique contents. Compression is deterministic per input, so exact repeats collapse losslessly: the newest copy keeps the compressed text plus a content-hash anchor, earlier copies become one-line forward pointers. Three review rounds hardened the design: the collapse direction reverses naive intuition (the newest copy keeps content because the context compiler protects the transcript tail, so a compacted-away copy never leaves a dangling pointer); references carry an FNV hash of the compressed bytes so interleaved different results can never make a pointer ambiguous; and mixed-media results are annotated unwritable at conversion time so a pointer can never anchor on a copy the native adapters leave whole. The key is tool plus compressed text only — the compressed text is the entire information a copy delivers, so identical compressed output is interchangeable even when arguments differ, which is the dominant real pattern (varied retrieval queries returning the same document): measured collapses on the real capture went from 0 to 17.

**Cross-request memoisation (#751).** Every request re-filtered every historical tool output, so proxy latency grew linearly with session length — measured past one second per request by turn twenty on two-thousand-line outputs. Selection is a pure function of intent, tool, arguments and content, and the intent at a transcript position is stable as the session grows, so a content-keyed memo hits on everything but each output's first sight: turn twenty is flat at ~52ms. Review hardening: every field length joins the key so embedded separator bytes can never alias two input tuples onto one verdict, large verdicts never enter the cache, and total cached bytes are bounded (4MB, FIFO eviction) so retention stays small.

Measured on the merged state over the captured real session: whole-request bytes .886 of raw (tool outputs are ~22% of this session's request bytes — system and conversation overhead dominates — so per-output ratios bound the end-to-end factor), 17 dedup collapses, zero dangerous substitutions across validation.

## R13: envelope instruction references (opt-in)

Byte decomposition of compressed outputs on the captured real sessions showed the floor is structural, not model slack: about half of all remaining compressed bytes are the retrieval envelope's own scaffolding — the `<untrusted_tool_result>` tags plus the verbatim untrusted-data handling instructions repeated on every result. The tags are the security boundary and are untouchable, but the instruction paragraph is a constant the model has already read, so an on-by-default pass (`toolFilterEnvelopeRefs`, disabled with `EDEN_PROXY_TOOLFILTER_ENVELOPE_REFS=0`) collapses repetitions to one-line references. Copies are keyed on the exact instruction text, the **newest** copy of each text keeps it in full (the context compiler protects the transcript tail, so references point in the safest direction), and both the reference and the surviving copy carry a shared content-hash anchor (`[udref:HASH]`) so a reference can only resolve to a wrapped result with identical instructions even when instruction variants interleave. Scoping is per-request because each upstream call is a fresh model invocation — the full instructions must exist in the same context the reference appears in. Only the exact canonical instruction shape is eligible; unknown preambles stay whole. Measured across all sixteen captured sessions the remaining compressed tool bytes drop a further **14.8%** (81,340 bytes). It shipped opt-in at first because per-result warning salience is a security posture decision; the owner delegated that call and it is now on by default — the full instructions always survive once per request context and the boundary tags are never touched, so the salience cost is one verbatim repetition fewer, not the loss of the warning.
