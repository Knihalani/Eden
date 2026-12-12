# Demand-path coverage of unindexed mail: the evidence

Measured 2026-12-12 on a real 16k-message Gmail mailbox, for the cold-start arc's third item: whether old mail
stays reachable **without being indexed**, so the recency-bounded initial sync (D2303) does not lose recall. The
demand path is D264/D405's design: a copy the cap or the horizon cut is searched live, so a question whose answer
predates the horizon should still answer. This is the measurement of whether it does.

## Method

The connector is the demand path's recall layer: the engine sends it the request's content words (stopword-stripped
cue text) and re-ranks what returns. Probes here instantiate `GmailSource` directly against the live mailbox with
query shapes faithful to what the engine sends, since the connector's translation is where the coverage is decided.
Gold items are real threads in the mailbox **older than the 30-day horizon** (before 2026-11-12) — exactly what a
shallow-synced copy would not hold. Coverage = the gold item present in the search's hydrated results.

## Measurement

Three realistic questions, each answerable only by pre-horizon mail:

| Question shape (as the engine sends it) | AND-of-words (current) | single best keyword | OR-group `{words}` |
| --- | --- | --- | --- |
| "who did I contact about angel investing" → `contacted angel investing` | 5 hits, **gold absent** | gold present | 10 hits, **gold absent** |
| "what did Sanjay Mehta say about the intro" → `sanjay mehta say intro` | **0 hits** | gold present | 10 hits, **gold absent** |
| "emails mentioning the Poodle model training" → `emails mentioning poodle model training` | **0 hits** | gold present | 10 hits, **gold absent** |
| **gold coverage** | **0/3** | **3/3** | **0/3** |

## What the evidence shows

**The demand path does not currently cover unindexed mail for realistic question shapes.** Shallow sync would lose
recall — not because the mail is unreachable, but because of how the connector translates the query:

1. **AND-of-all-words is too strict.** Gmail's `q` ANDs every term. Two failure modes compound: question-frame
   content words (`contacted`, `say`, `mentioning`, `emails`) rarely appear literally in mail, zeroing the whole
   search; and even perfect boilerplate stripping is not enough — `angel investing` returned hits but not the gold
   thread, because the user's own paraphrase words (`investing`) are not the mail's words. Any single absent word
   zeroes everything.

2. **OR-of-all-words is too loose.** The `{a b c}` group matches any word, so common words (`say`, `intro`,
   `model`) flood the bounded result window with recent noise; the gold item, being old, never reaches the hydrated
   page. 0/3 as well.

3. **Single distinctive words reach everything.** The best keyword found the gold item in all three cases. The
   recall exists in the source; what is missing is a query shape between the extremes — one that asks several
   narrow questions and merges, rather than one question that is either too strict or too loose.

## Consequence for the arc

D2302/D2303 are safe to ship together only with a demand-path fix of this shape: without it, the horizon trades
first-run time-to-value for recall the user will notice the first time they ask about last month's mail. The fix —
a per-term fan-out inside the connector, merged with preference for messages matching more terms — is the next PR,
validated against these same cases. The measurement harness is the three probes above; they are repeatable against
any live mailbox with the shapes written down here.
