# Adapter autotrain: live-validation notes (Dec 6)

## What was validated live on the real corpus

The full self-training loop fired in a booted server with no manual artifact:

1. Coverage reached 1; `kickAdapterTrain` fired (state machine: untried → flying → trained in one attempt)
2. 20 query generations via the deployment's small model (qwen3:4b-instruct), ~2s each
3. TS trainer completed 1500 steps; `setAdapter` installed the trained geometry; coverage reset; re-embedding completed
4. Total: about 3 minutes from kick to trained state on a shared T4

## The two defects live validation exposed (both fixed)

**Per-session budget caps silently cut training short.** Training generations reserved against the
session's ordinary call slots (20/session) and never settled, so generation 21+ failed and the
positive set truncated. Worse, unsettled estimates stand forever — a quiet leak. Fixed in #784:
cost-only reservations (`reserveCost` — no call slots), settled with the real cost, so free
endpoints settle to zero and the caps never bite while billing endpoints stay honestly rationed.

**Unscreened positives collapse geometry toward noise.** Random non-boilerplate sampling treats
corporate noise as personal facts; the adapter trained *toward* the noise. Measured post-training:
unrelated queries all returned the same dense business emails — worse than base geometry. Fixed in
#787: a binary small-model screen (0 false positives in 16 corporate noise emails, 12/16 user facts
pass with qwen3:4b-instruct), candidates oversampled 3x.

## Screened vs unscreened margins (real corpus, probe queries)

Fact-minus-noise-max cosine margins, offline replication of the exact live training recipe:

| adapter | office | isa | insurance |
|---|---|---|---|
| base geometry | +0.083 | +0.159 | +0.018 |
| unscreened, 24 pairs | +0.844 | +0.859 | +0.919 |
| screened, 10 pairs | **+0.930** | **+1.163** | **+1.157** |

The screen wins every probe despite training on fewer than half the pairs — and the live collapse
observed pre-screen never reproduces with it. Unscreened training is high-variance: which noise
lands in the positive set decides whether the run helps or actively harms.

## Lessons

- The mechanism validated end-to-end before either fix — the state machine, the budget plumbing,
  the re-embedding cycle all behaved exactly as designed. The failures were in what the design
  fed the trainer, not the trainer.
- Noise on real corpora is shape-diverse: boilerplate signatures catch distribution-list mail but
  not dense business threads. Positive selection is where the real discrimination happens.
- Offline-curated training (v6, 22/22 benchmark) and live self-training differ chiefly in positive
  selection quality — the screen closes most of that gap for a fraction of a cent of local compute.
