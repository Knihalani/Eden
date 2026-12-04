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

The final candidate is the 18-bit/40-dimensional CBA artifact exported with int4 embeddings at threshold 1 and
margin 12 (`packages/proxy/src/toolfilter.bin`, **5,320,488 bytes**). The gain over R2 is not a larger model. It is a
composition layer around the same tiny comparator:

- hierarchical reading: long retrieval items are miniature documents, and sentence/semistructured spans are rescored
  before promoting decisive evidence to the parent line;
- provenance-preserving structure: citations, result locators, nested continuations and direct-item rescues are
  deterministic rather than learned, so source IDs needed for follow-up reads survive;
- entity-aware lexical composition: plural-normalised topic coverage, exact query bigrams, temporal scope and unique
  ownership statements can rescue or reject evidence when renderer shift makes raw utility poorly calibrated;
- comparative lexical dominance: once high-coverage evidence answers the query, partial-overlap same-date twins are
  treated as redundant/wrong rather than complementary;
- typed staleness and absence guards: explicitly alternative/archived/superseded evidence is rejected unless the
  query asks for history, and empty verdicts become `[toolfilter: no relevant lines found]` only when compression is
  safe; uncertain empty verdicts fail open;
- set-cover rescue: explicit multi-part questions can select complementary same-topic evidence for a requested type;
- bounded locator binding: a result title binds only its immediate evidence-like body, not an entire section.

Final TypeScript measurements use disjoint natural topics, indirect and paraphrase-held-out questions, unseen
renderer families, span-level required evidence, real captured Hermes rows, operational held-out rows and huge-output
stress rows. `proxy byte` is the honest production ratio: uncertain empty verdicts fail open instead of claiming
compression. `decisive span` checks exact required evidence substrings after refinement. `knowable hard` counts hard
twins with a detectable stale/alternative cue; active wrong values without such a cue are often indistinguishable in
a single output and are reported separately rather than hidden.

| suite                            |  rows | recall / decisive span | exact rows | hard-twin rows | knowable-cue hard | correct nulls | proxy byte ratio |
| -------------------------------- | ----: | ---------------------: | ---------: | -------------: | ----------------: | ------------: | ---------------: |
| natural holdout                  |   800 |                   .996 |       .996 |              0 |                 0 |         1.000 |             .075 |
| unseen natural topics            |   800 |                  1.000 |       .993 |           .004 |              .004 |          .991 |             .083 |
| paraphrase-held-out questions    |   800 |                  1.000 |       .995 |           .002 |              .002 |          .991 |             .083 |
| compound decision questions      |   800 |                   .999 |       .975 |           .006 |              .006 |         1.000 |             .072 |
| real-world probe contexts        |    80 |                  1.000 |       .988 |              0 |                 0 |         1.000 |             .022 |
| real captured Hermes bench       |     7 |                  1.000 |      1.000 |              0 |                 0 |         1.000 |             .608 |
| semistructured dense retrieval   |   300 |                   .967 |       .930 |           .051 |              .027 |          .936 |             .068 |
| renderer-held-out anti-overfit   |   800 |                   .953 |       .684 |           .341 |                 0 |          .723 |             .084 |
| operational unseen vocabulary    | 1,200 |                   .947 |       .897 |           .034 |              .002 |          .842 |             .124 |
| informal operational paraphrases | 1,200 |                   .991 |       .940 |           .046 |                 0 |          .872 |             .070 |
| zero-shot operational topics     | 1,200 |                   .995 |       .982 |           .013 |              .003 |          .813 |             .074 |
| huge-output stress               |   240 |                   .979 |       .917 |           .029 |                 0 |          .833 |             .085 |

The renderer-held-out suite remains the honest hard case. Strict exactness is .684 because active wrong values often
carry the same entity, type and temporal tokens as correct values. The model cannot know which active value is true
without staleness or contradiction cues. Detectable stale/archived/alternative hard selections are zero on this
final run. This is not literal zero-loss or zero-noise, and the proxy's fail-open behaviour is therefore essential.

Smaller artifacts were trained and rejected rather than hidden. A 1.10 MB bits16/dim32 int4 artifact was perfect on
the real-world probe but fell to .875 exact rows and .050 hard rows on huge-output stress versus .917/.029 for the
final artifact. A 2.15 MB bits17/dim32 semi-augmented artifact reached .888 exact rows on the same stress subset but
lost real captured Hermes evidence (.857 recall versus 1.000) and unseen-topic recall (.980 versus 1.000). The final
5.32 MB artifact is therefore the quality choice while remaining far below the tens-of-megabytes constraint.

Mean latency is roughly 5–10 ms for ordinary retrieval rows and about 110–125 ms for uncached 10k-line stress rows.
Hermes repeats the same tool result through cumulative conversation history; bounded cross-request memoisation makes
those repeated scorings cheap. End-to-end token savings depend on agent behaviour because compression can change how
many follow-up tools the agent calls, so the real Hermes ablation is reported separately from offline byte ratios.
