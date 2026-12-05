# Real-corpus validation: Eden vs naive vector RAG with a real agent (2026-12-05)

Status: measurements complete. The first end-to-end validation of Eden against real-world data: 1,216 Enron emails
plus 23 planted user-life facts, an inkling-iq3 agent in a live tool-use loop, eden-local in the production
integration pattern versus a proper vector-RAG baseline (same embedder, cosine top-5, full-content reads).

## Headline numbers

| arm | wave 1 (16 lookups) | wave 2 (conflict/absence/multihop/distractor) | total |
|---|---|---|---|
| baseline vector RAG | 16/16 | 6/6 | 22/22 |
| eden warm, model-free (lexical only) | 16/16 | 5/6 | 21/22 |

The model-free number is the surprise: BM25 plus the dense-primary ordering machinery (PR #764) sweeps simple
lookups with no embeddings, no extraction, no reader at all — measured after a harness bug was found to have run
every agent-arm measurement against model-free servers (the harness never exported the model env; the python
client's passthrough itself is correct, verified in isolation and by `/proc/<pid>/environ`).

## What the failures measured, layer by layer

1. **Resource-contention fragility (the deep one).** The ingest → extract → embed chain serially degrades under GPU
   contention: a single embedding call measured at 2+ minutes while extraction and agent inference ran, versus 0.7
   seconds for a full 16-item batch on a free GPU — every dense query blows its deadline and the lane silently never
   fires. Loud degradation and write-time embedding guarantees are the queued fixes.
2. **Lexical-dominance fusion (fixed, PR #764).** Dense recall was only a weight inside the lexical algebra: raw
   cosine ranked the planted fact #1 of 1,223 for the exact verbose query the agent issued while `/v1/ask` returned
   pure noise. Dense hits within a leader-relative cosine band now lead the ask pool. Validated live: router-model
   went from an 8-call failure spiral to a 1-call pass.
3. **Margin, not rank, is the robustness metric.** Facts that rank #1 by raw cosine still flip pass/fail with tiny
   phrasing changes when the margin over noise is thin (+0.016 for the failing case). Embedder quality is the lever,
   not training: qwen3-embedding:0.6b widens the same margin to +0.091 and qwen3-embedding:4b to +0.070. The
   sim-trained adapter measurably *amplifies* real noise in half the failure cases — real noise is long
   topically-dense documents, nothing like sim filler noise.
4. **Frustration spirals.** When answers are noisy or truncated the agent re-asks rephrased until the step cap.

## Dense-enabled validation results

The dense lane is confirmed working end-to-end on a real-Enron server: the ISA fact surfaces as the first citation
for a zero-lexical-overlap query — semantic bridging no lexical system can do. Three launch-layer bugs were found
and fixed on the way: harness-side model env never set (benchmark infra), `EDEN_ENGINE_CONFIG` scrubbed from local
launches, and local mode ignoring it even when passed (PR #770, with mtime+size share fingerprinting).

The remaining gap is ordering, not wiring: noise outranks facts in production-phrasing geometry (the office fact
seated last of five citations, its newer sibling cut off entirely). Embedding-margin quality — better embedders, or
an adapter trained with real-shaped hard negatives — is the correct next layer.

## Methodology notes for future benchmarks

- Verify model env in `/proc/<server-pid>/environ` before trusting any agent-arm measurement; the share mechanism
  means a mis-configured server can win the share file and silently invalidate a comparison.
- Verify the build under test actually contains the change being validated (a stale worktree branch cost hours here).
- Warmup state dominates results: cold vs warm was 10/16 vs 16/16 on identical tasks. Always report which.
- Sim-trained learned components do not transfer to real corpora without real-shaped hard negatives; pre-register
  margin measurements, not rank measurements, before building on them.

## Open

- The temporal-semantics design cluster on PR #764 (4 review findings): how supersession interacts with dense
  seating; newest-first-within-band with conflict-evidence preservation is the proposed unified rule.
