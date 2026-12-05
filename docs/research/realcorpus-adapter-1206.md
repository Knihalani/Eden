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

## Self-supervised training: the production path (v6)

The decisive production question: can the adapter train without benchmark labels or query-relative
mining? v6 answers yes. Negatives chosen purely by mass-distribution signatures — no-reply senders,
unsubscribe footers, confidentiality/distribution boilerplate, automated-notification phrasing (the
detection class already present in the engine's conflict.ts) — plus shape-diverse augmentation.
Positives are the user's own personal items. No benchmark knowledge anywhere in the pipeline.

Result (office query, full 1,223-item corpus): **v6 beats the query-mined adapter** — y04 .87 vs
best Enron noise .27 (margin +.60, vs v5ho's +.37), cross-shape noise max −.42. Query-mined hard
negatives are topically dense noise that partially overlaps fact content, so training hard against
them suppresses legitimate signal; signature negatives are the pure noise class, yielding a cleaner
fact-vs-broadcast direction.

Production shape: when a user connects sources, the engine already embeds the corpus; the marginal
cost is minutes of CPU for training. Mass-distribution detection needs no labels and no user input.
The adapter is per-user, trained on their own noise distribution — which is exactly what "works at
scale with many connectors" requires, since each user's noise is shaped by their connectors.

## End-to-end regression sweep: wave-1 16/16 with the adapter (v3)

Full wave-1 sweep with the adapter live, inkling agent, real Enron corpus: **16/16 PASS, zero
regressions** against the pre-adapter best. Mean retrieval calls per task 0.88; six tasks answered
with zero retrieval calls purely from proactive injection. Every prior noise-flooding failure
(broadband-contract 1 call) converts. Wave-2 hard tasks in progress at this writing; office-location
already confirmed PASS (9 calls) in the earlier spot run.

## Cross-fact contrastive negative result (v8)

Adding other positives to the InfoNCE negative set — intended to sharpen cross-fact discrimination —
hurt both ordering and noise suppression. Synthetic queries are item-centric, so a different fact
answering a similar question (the Bristol-move announcement for "why was the move cancelled") becomes
a false negative and the adapter learns to suppress topically-adjacent truth. The within-fact
compression of item-centric training is acceptable instead: facts dominate noise by wide margins and
downstream layers own ordering.
