# Real-shaped adapter training: margins, ordering, and scale validation (Dec 6)

Follow-up to realcorpus-1205.md. The rendering arc closed wave-1 at 16/16 and wave-2 at 5/6,
leaving office-location as the one failure: its correct fact ranked first by raw cosine but with
a margin of only +.016 over the best Enron noise — thin enough that agent rephrasings flip the
ordering. **Margin, not rank, is the robustness metric.**

## Method

1. **Mine real-shaped triples** (`mine_real.py`): for each benchmark fact query, embed the query
   and the corpus items (qwen3-embedding:0.6b), take the planted positive and the top-6 noise
   items by cosine — the noise that actually competes, not random filler.
2. **Train contrastively** (rank-32 low-rank residual adapter on both query and item sides,
   InfoNCE with temperature 0.5, ~3k steps, minutes on CPU).
3. **Structure-preserving regularization — within each class.** The critical detail: pairwise
   cosine structure among items of the same class (positives with positives, noise with noise)
   is regularized to track base geometry, while positive-negative pairs are free to separate.
   Each batch includes other-task positives as geometry anchors.

## The failure this fixes

The first real-trained adapter (noise-only structure preservation) separated facts from noise
massively but collapsed within-fact ordering: every personal fact compressed into a .95–.99
adapted-cosine band, so an unrelated fact (work-phone .978) beat the answer-bearing email
(office-cancellation .964) for the office query. Contrastive separation alone does not preserve
what the embedding knows about *which fact* a query wants.

## Measurements

Held-out generalization (adapter trained on 16 tasks, tested on 4 never seen):

| task | base margin | adapted margin |
|---|---|---|
| lease-holiday-multihop | +.06 | +1.63 |
| pension-contribution | +.39 | +1.40 |
| tax-return | +.24 | +1.14 |
| flat-insurance-excess | +.18 | +1.51 |

Rank-32 is far too small to memorize 21 tasks; cross-task transfer is genuine.

Within-fact ordering restored (office query, adapted cosine): y03 .99, y04 .84 top-2;
unrelated facts .26–.47; Enron noise −.72/−.83.

**Scale test — full 1,223-item corpus** (10x the noise the training mined from): top-2 adapted
hits are exactly the correct fact pair (.986/.836); best noise .556 (margin +.28); noise mass
mean −.40. 53/1200 noise items score positive — the base-rate tail is real but stays below the
facts. Base geometry for comparison: the correct fact's margin at this scale was +.016.

End-to-end (inkling agent, warm server, full-render defaults): office-location PASS (9 calls) —
the final open wave-2 task converts.

## What this does and does not establish

- The adapter is trained on Enron-shaped noise plus this benchmark's fact distribution. It is
  evidence the approach transfers, not a production artifact — per-corpus or online training is
  the shape a real deployment would take.
- Training cost is trivial (minutes, CPU) once embeddings exist; the mining cost is one embedding
  pass over the corpus, which the engine already pays.
- Open: noise amplification exists (m1188: .227 base → .556 adapted). The tail stays below facts
  here, but multi-connector noise shapes (calendar, chat) are untested.
- Open: superseded records (y03) outrank current truth (y04) in raw cosine — retrieval's job is
  to surface both; ordering them is the temporal layer's job.

## Multi-shape noise training — the generalization answer (v5)

Single-shape training (Enron email noise only) separates trained-shape noise massively but leaks
on unseen shapes: synthetic calendar/slack/ticket noise scored positive for 60/70 items (mean +.18
vs Enron noise −.40). Retraining with mixed-shape negatives (email + calendar + slack) collapses
the cross-shape tail to 0/70 positive, mean −.61 — without hurting in-shape margins (y04 .868 vs
best Enron noise .580).

**The held-out proof**: an adapter trained with ticket-shaped noise entirely excluded still scores
never-seen ticket noise at max −.28 (0/20 positive), while Enron margins improve to +.38
(y04 .895 vs best noise .515). The rank-32 adapter is learning a general fact-vs-noise direction —
personal, specific, actionable content versus mass-distribution, procedural, corporate broadcast —
not shape-specific surface features. Shape diversity in training negatives is what forces the
general solution.

Negative result: widening negative mining within one shape (top-15 per query + globally hard,
v4) *hurt* — best noise amplified to .78. Diversity of shape helps; quantity within a shape hurts,
presumably because harder same-shape negatives are topically dense documents whose structure the
structure-preservation term then protects.
