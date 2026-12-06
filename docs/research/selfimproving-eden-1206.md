# Eden: context engineering, built and measured — December 5–6, 2026

## Executive summary

In one day, Eden went from losing to a naive vector-RAG baseline on real data (14/22 vs a perfect
22/22) to **matching the baseline's perfect score while barely needing retrieval at all** — and then
gained the ability to **measurably improve its own retrieval geometry from the user's own data,
automatically, in production wiring**.

Everything below is measured on real data (1,216 real Enron emails plus planted user-life facts)
with a real local model (inkling-iq3) driving real tool-use agent loops. No simulations.

## The three-layer validation ladder

### Layer 1 — end-to-end benchmark: 22/22 perfect, with proactive injection doing the work

| arm | wave 1 (16 lookups) | wave 2 (6 hard) | total |
|---|---|---|---|
| baseline vector RAG | 16/16 | 6/6 | 22/22 |
| eden, cold/mid-warmup | 10/16 | 4/6 | 14/22 |
| **eden, warm, v6 adapter** | **16/16** | **6/6** | **22/22** |

The difference in kind, not just score: 9 of 16 wave-1 tasks needed **zero retrieval calls** — the
answer was already in the proactively-injected context before the agent thought to search. Average
retrieval calls per task across both waves: ~1, versus the baseline's mandatory search-then-read
for every task. Wave-2 hard tasks with the adapter: router-model 1 call, office-location 1 call
(8-call failure at baseline), both honest-absence tasks pass, flat-insurance-excess 0 calls.

### Layer 2 — self-training: Eden improves its own geometry, end to end, no manual artifact

The merged `adapterAutoTrain` machinery (PR #784): when the dense index first reaches full coverage,
Eden samples the user's own items, screens them for personal-life facts with the deployment's small
model, generates synthetic owner-questions, trains a tiny low-rank embedding adapter in-process
(manual backprop in TypeScript, no python, no GPU dependency in the trainer itself), hot-swaps the
geometry, and re-embeds the corpus. Measured live: **3 minutes from kick to trained state** on a
shared T4.

Live validation caught two real defects, both fixed the same night:
- session budget caps silently truncated training generations (fixed: cost-only reservations,
  settled — free endpoints settle to zero)
- unscreened positive sampling trained the geometry *toward* corporate noise — measured collapse,
  worse than base geometry (fixed: small-model positive screen — 0 false positives in 16 corporate
  noise emails)

### Layer 3 — adapter margins, the mechanism underneath

Fact-minus-noise-max cosine margins on probe queries:

| geometry | office | isa | insurance |
|---|---|---|---|
| base | +0.083 | +0.159 | +0.018 |
| self-trained, screened (10 pairs) | **+0.930** | **+1.163** | **+1.157** |

Noise suppression at scale (1,223-item corpus, 120-noise sample): **zero noise items beat the facts**
in either geometry; the adapter drops noise-max cosine from ~0.35 to ~0.13 while facts rise to ~0.8.

## The honest frontier — what the data says remains unsolved

**1. Ownership discrimination is semantic, not geometric — but it is cheaply decidable.** The landlord's
insurance policy ranks above the user's own contents policy in *base* geometry (.59 vs .52) because the
query terms genuinely match it better. Retrieval correctly surfaces both; deciding whose policy answers
"am I covered" requires understanding the ownership relation. The design direction is proven: the same
small-model screening pattern that fixed positive selection discriminates ownership correctly on the
exact failure case — asked "does this document describe the user's OWN insurance or someone else's",
qwen3:4b-instruct answers "own" for the user's policy and "other" for the landlord's. An ownership
screen on the admission path is the measured next step, not a research unknown.

**2. Within-class collapse is real and robust.** The adapter amplifies *all* personal facts toward
*any* personal-style query (office items hit .72 for an ISA query, vs .23 base). Facts still order
correctly among themselves (the right fact is rank-1 or rank-2 within class in every probe), and the
cross-fact contrastive fix creates false-negative pressure (measured, v8); query-side structure
preservation does not fix it (measured, v9). The measured conclusion: within-class ordering must come
from the fusion architecture (lexical signal + dense ordering + possibly a tiny reranker), not from
geometry alone.

**3. Warmup is minutes, and silence is the enemy.** Cold-boot to dense-alive is ~4 minutes at
1,223 items on a shared GPU. During that window retrieval silently degrades — the source of every
cold-start failure. Readiness is now signaled in ask responses; the remaining work is prioritization
(most-relevant content first) and loud degradation.

**4. Scale end-to-end** — partial results at deadline (full 1,223-item corpus, offline v6 artifact):
isa-allowance PASS (4 calls); contents-insurance FAIL (the ownership frontier); travel-approval and
vet-appointment FAIL — step-limit spirals, the within-class ordering pattern: at 6x noise scale the right
fact enters citations but not first, and noise seats behind the dense band. Geometry margins hold perfectly
at scale (0/120 noise beats the facts in cosine space) — the divergence is downstream, in seating and
within-class discrimination, exactly as the geometry probes predicted.

## The capstone: the self-trained server, no manual artifact

The final validation ran the live agent benchmark against a server that trained its own adapter end to
end — screening, generation, training, hot-swap, all live, no human artifact anywhere. Results at deadline:

| task | result | retrieval calls |
|---|---|---|
| contents-insurance (the ownership-failure task in every prior run) | **PASS** | 2 |
| isa-allowance | **PASS** | **0** — pure proactive injection |
| (further tasks in flight at the deadline snapshot) | | |

Citation-level evidence underneath: pre-training, office and isa probes returned pure noise; post-training,
citations are fact-dominated (z13/z09/y03/y02/z11 across two probes, one noise seat). The within-class
ordering imperfection is visible but non-fatal at corpus200 scale — the right facts surface inside the
top seats, and the agent reads them.

## Numbers worth remembering

- 22/22 perfect benchmark score with the offline adapter — matches ideal RAG while needing ~1 retrieval call/task
- 9/16 wave-1 tasks answered with zero retrieval calls — proactive injection doing the work
- 3 minutes from coverage-trigger to trained geometry live on a shared T4
- +0.93–1.16 self-trained margins vs +0.02–0.16 base — a 10x widening with ten screened pairs
- 0 false positives in 16 corporate-noise emails for the small-model personal-fact screen
- 0/120 noise items beat facts at scale in adapted space; noise-max cosine drops .35 → .13
- 15+ PRs merged in the night, every one review-triaged same-round

## What is now true that was not true 24 hours ago

- Eden's answers say items whole; small models no longer spiral against cross-turn references (16/16 vs 6/9).
- Agents can tell a partial answer from a settled one (indexing.coverage in every ask response).
- Answers open with today's date behind a trial flag — agents stop burning steps asking what day it is.
- The dense lane works end-to-end on real data: zero-lexical-overlap queries surface the right fact first.
- The system trains its own retrieval geometry, validated live, with quality approaching the offline artifact.

## Addendum — noise and connector scale, December 6

The follow-up investigation pushed the corpus to full scale (1,223 items) and then past it to connector
scale (4,323 items across eight file-backed source definitions: the Enron-backed gmail source; synthetic
slack, calendar, ticket, bank, health, and crm noise; and a hard-negative mail slice — 300 items crafted to
sit near fact topics, with facts at 0.53% density). Headline: **16/16 perfect at full scale, 0.88 retrieval
calls per task, 8 of 16 tasks
answered purely from proactive injection** — against 2/7 before the scale work. Retrieval holds at XL scale in
the post-fix probes: noise and hard negatives never surface; the correct fact leads its citations in every
case tested.

The investigation's real yield was causal: four distinct mechanisms across ingestion, readiness, fusion
ordering, and cache-window management, each fixed in production wiring.

**1. Ingestion ordering starves facts behind noise.** Sources ingest newest-first by modification time, and
extraction throughput makes a large connector backlog take hours. Facts older than the noise ingest dead last
— answers depending on those facts are confidently wrong in that window while retrieval geometry is blameless
(verified decisively: facts first in ingestion order → correct fact first citation at full scale in minutes).
Production-relevant beyond benchmarks: a large new connector exactly reproduces this shape for everything
older than its backlog.

**2. Readiness was blind to ingestion completeness.** Embedding coverage only counts items already held, so a
half-ingested world read as complete. The ask response now carries `ingesting: true` while any source is in
its first pass, including sources the sync has not resolved yet (#795, #796).

**3. Within-class collapse is real — and architectural, not geometric.** Adapted geometry separates facts from
noise decisively (noise-max cosine .35 → .13) but amplifies every personal fact toward every personal-style
query, making cosine order inside the fact class near-noise. Geometric fixes failed (documented negative
results). The working division of labor (#794): cosine decides band membership, the lexical-fused score orders
within it — validated live at XL scale (isa query: correct fact moved from second to first).

**4. The dense window inverted recency past its cap.** The cache delivers items newest-first; the window logic
assumed oldest-first. Past the 2,000-item cap the dense lane covered the user's oldest content and evicted the
newest embeddings first — structural blindness to fresh content exactly when the cap binds. Window selection
and both eviction paths now key on item timestamps, with ties unified toward cache position and window
membership (#797, three review rounds).

Open at scale: the sync-level 3,000-item cap interaction with perpetually refreshing noise; within-class
ordering remains imperfect where lexical signal is genuinely ambiguous; authoritative-source discrimination
within a genre (below) is the precisely characterized frontier.

**End-to-end XL results (December 6, final).** Wave-1 15/16 (0.69 retrieval calls per task, 8 of 16 zero-call);
wave-2 6/6 perfect (1.0 calls per task on average) — including both honest-absence tasks, the temporal
conflict resolved with zero retrieval calls, the multihop chain in one call, and the landlord-insurance
distractor (the ownership case) answered purely from proactive injection. Combined 21/22 at 4,323 items. The
single failure, travel-approval, is the authoritative-source problem in its purest form: the planted fact is
itself a corporate broadcast, the hard negatives are the same genre and support similar answers, and nothing
in geometry, lexical signal, or ownership screening separates them — only source authority could. Value-aware
eviction shipped meanwhile (#805, hardened in #806): active canonical-memory fact provenance pins a bounded
lane of fact-bearing items in the dense window, noise and unpinned items evict first, cleared or superseded
facts stop pinning, and a recency lane is preserved — at zero model cost because the pin signal is provenance
the memory pipeline already produces.

## The aged-corpus validation and the extraction frontier (evening addendum)

The morning's XL validation carried a hidden crutch: the planted facts were the newest items in the corpus
(touched at setup). The honest worst case — facts eleven months old, noise fresh — was built as the aged
corpus (4,323 items, 8 connectors, facts mtime January, noise mtime November, plus 50 hard negatives
converted to realistically broadcast-addressed mail). What it measured:

**5. Extraction lag, not pinning, was the aged-facts failure — and contention amplifies it into hours.**
First aged probes surfaced zero facts: items ingest newest-first, so the oldest facts are extracted last,
and until the card maker reads an item it pins nothing — the dense window evicts it as oldest unpinned
before extraction ever reaches it. The race was massively amplified by test-infrastructure contention
(six stale servers sharing one GPU); uncontended, extraction caught up in minutes and the corpus
self-healed: isa and travel facts surface first, broadband second. The pinning mechanism is validated
worst-case — once an item is constraint-carded, age becomes irrelevant to its survival.

**6. Readiness needed a third leg.** Coverage counts embedded items, ingestion counts arrived items,
and neither says whether the card maker has read what arrived. The ask response now reports
`extracting: true` while a user's extraction queue or an in-flight batch is unfinished — sampled both
at candidate selection and at answer time, so extraction pending at any point during the ask flags the
answer as computed with incomplete intelligence (#812, three review rounds).

**7. The factoid hole is in the extraction prefilter itself.** An appointment confirmation ("Biscuit's
appointment on 14 March at 10:30, please arrive early") matches zero deontic patterns: the prefilter
drops it entirely — no card, no memory fact, no pin, embeddings only. Measured: even a hyper-specific
query with unique exact terms never surfaces it on the aged corpus, while constraint-bearing facts of
the same age lead their queries. Schedule and factoid content — most of personal life — is structurally
the first casualty of scale.

**8. Screen-then-extract: the design space is measured.** Zero-shot small-model screening on aged-corpus
samples: a strict personal-life prompt rejects noise perfectly (0/24 false positives across Enron mail,
hard negatives, connector noise) but recalls only half the facts; a loose prompt (examples including
appointments and personally-binding rules) recalls 9/10 — rescuing the vet appointment — at 4/12 noise
false positives. Even the loose operating point cuts extraction load roughly 3x at production noise
fractions, because noise is 99.5% of volume. The throughput case for screening is solid; the precision
case is not sufficient alone.

**9. Same-genre discrimination is content-irreducible — but addressing is real metadata.** The true
travel-policy fact is itself a broadcast ("Hi all, forwarding the updated travel policy"), so any
content-based screen strict enough to reject hard-negative noise rejects the fact too. No model reading
item text can separate two topically identical broadcasts. The signal that can — who the item was
addressed to — exists in connector data and was being dropped at ingestion; gmail addressing
(to/cc/delivered-to, all hops) now rides in item meta (#814). The discrimination hierarchy this leaves:
direct-addressed personal items separate cleanly by addressing; governing-vs-foreign broadcasts (both
legitimately addressed to everyone) need org/authority context — which team the user belongs to and
which authority governs them — the true irreducible core, now precisely bounded.

## The noise-judgment cascade (evening arc)

The morning's screen became an architecture: noise is judged three times, at rising cost and
accuracy, and every judgment reaches every seating lane as continuous evidence.

**8. Screen-then-extract is a three-layer cascade, not a gate.** The tiny head (mlp32, 264KB over
embeddings the pipeline already computes — microseconds, zero inference) is the *prior*: it gates
extraction cost and populates seating judgments ahead of extraction via a queue-wide sweep (#820,
#832, #862). The extraction reader is the *posterior*: anything the screen admits gets read, and a
reader is far harder to fool — its noise verdicts re-report through the same judgment channel at
0.02 (#867). Score-ordered extraction reads likely facts first and likely noise last (#872), so the
posterior concentrates where the prior is weakest.

**9. Continuous evidence, never bands, never bans.** The seating weight is the screen's own
posterior odds — `weight = (p/(1-p))^0.75`, floored at 0.05 — because the fusion algebra is
logit-based: `ln(weight)` is exactly the judgment's evidence added to the score (#878). Two cliffs
died with the bands: near-identical items no longer split across a boundary, and the store keeps
every judgment below 0.5 — the point where the weight is exactly 1, mathematically seamless.
Admission never reads the weight anywhere: ordering carries the judgment, eligibility reads the raw
evidence. A broadcast-shaped true fact (the z03 class — genuinely noise-shaped, genuinely governing)
can be demoted but never silenced.

**10. The judgment must reach every lane or it reaches none.** Measured end-to-end: with the dense
math proven correct offline (adversarial noise crushed to 0.03, facts leading), live citations still
seated noise first. The holes, each found by measurement: lexical coverage scored term-dense
imitation unweighted — precisely the attack surface adversarial noise is built for; memory facts —
extraction's own output channel — seated by raw cosine; negative cosines scaled toward zero would
have *promoted* noise (#885). Micro-corpus validation with the chain complete: the fact leads,
adversarial noise absent from citations, on sweep judgments alone before any verdict lands.

**11. Backfill starvation is structural, and pacing is the fix.** One model serving extraction
generation and the embedding backfill both: continuous extraction starves embeddings into timeout —
measured coverage stuck at 0.47 indefinitely. Extraction now yields between batches while a user's
backfill is pending, wall-clock capped, wired only when extraction and embeddings share an endpoint
(#876). Coverage then completed in 8 minutes. The same contention shapes everything below it:
judgment population is sweep-embedding-limited, and interactive asks race batch generation — ordering
under load is timing-dependent, the live frontier.

**12. Adversarial training data generalizes; real spam memorizes.** Template-diverse synthetic
generation scaled what one negative class could do: template-holdout leak 0–1% on never-seen shapes.
Real marketing spam (Enron corpus) leave-one-out: 7/9 generalize; the two false-admits are
image-heavy 2001-era mail whose text is mostly `[IMAGE]` tokens — content-irreducible at the
embedding layer, and exactly what the reader-verdict layer exists to catch. Division of labor by
measurable capability, not preference.
