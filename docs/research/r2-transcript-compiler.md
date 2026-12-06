# R2: whole-transcript compilation

R1 compressed tool outputs. Measurement of 505 real captured requests showed how the measured content
and schema bytes divided in that capture set: system prompts 50.6%, tool schemas 22.7%, tool-output role
content 18.2%, user-role content 8.5%, assistant content effectively 0%. The captures therefore
validate the system, schema and tool-output split directly; the assistant-aging measurement below is a synthetic
verbose-agent workload, not a claim that the captured traffic already carried that assistant mass.
R2 attacks the compressible parts of that remainder with the same discipline as R1 — deterministic
guards, fail-open everywhere uncertain, validated on the real captures for the surfaces they contain.

## What shipped

**Assistant aging compaction (D2194 extended, #800; secret-gated in #802/D2205).** The proxy's context
compiler — enabled by default once the prompt estimate passes 16,000 tokens — already compacted bulky old tool text;
assistant messages were the explicit exclusion and the forward-looking compressible mass — verbose reasoning
grows with agent capability while tool text shrinks under the toolfilter. Plain-text assistant content now
compacts through the same head/tail + salient-lines machinery once consumed, past a higher threshold
(reasoning is denser than tool noise). The guards, each test-pinned: any thinking/reasoning/redacted/signature
part excludes the message (those blocks can be provider-signed, and the native adapters now carry compaction
eligibility through normalization so reconstruction can never corrupt ordering or shape); citations and cache
controls disqualify likewise; the conversation's active assistant anchor is never rewritten; once made,
rewrites are stable so later provider prompt-cache prefixes stay intact. Before a rewrite enters that stable
cache, it passes `sanitizeForStore` once: any credential the selection failed to drop is redacted
deterministically, and because redaction happens before caching the replacement stays stable. Measurement
needs care here. The initially reported synthetic 20-turn verbose-agent run (2.42 MB to 0.73 MB, 69.6%)
measured the whole context compiler — pre-existing tool compaction plus the new assistant aging — and its
harness keyed rewrites only by role and content length, over-reusing rewrites across distinct same-length
messages. Re-keying that same probe by content gives 69.2% for the whole compiler and a 45.3% marginal
reduction over tool-only compaction. Giving each turn distinct content and tool-result identity, closer to
ordinary production traffic, drops the whole-compiler saving to 49.2% and assistant aging's marginal saving to
27.0%. The 69.6% figure is therefore a harness artifact, not a production estimate. Salient extraction was
validated against buried critical content: dates, error rates, decisions, negated constraints and paths all
survived the probe. Provider-held Responses histories are outside the compiler's reach because each request
carries only the new items; shadow mode is never rewritten.

**Schema pruning (#801, opt-in; D2206).** In the three captured sessions measured, never-called
tools carried 25%, 45% and 50% of re-billed schema bytes. Past a configurable user-turn depth
(`EDEN_PROXY_SCHEMA_PRUNE_TURNS`), function tools the visible history never calls and the latest
user-authored text never names drop out of the request. Unlike everything else here this is lossy —
a pruned tool cannot be called — so it ships with no default. Usage is re-read from each request's
own history rather than sticky proxy state, so visible evidence on a later request re-admits a tool
and unreadable input fails open with nothing pruned. That does not resurrect a tool merely because
the model would have chosen it: once pruned, the model never sees the schema. Re-admission needs
visible evidence — an existing or externally forced call, a forced `tool_choice` target, or user
text naming the tool. Required-mode validity is preserved and provider-run tools are never pruned.
The cost is prompt-cache stability: tool schemas are part of the cacheable prefix, so the first
pruned request should be expected to miss the prior prefix, and a client whose window makes tools
flap in and out of eligibility can repeatedly invalidate it. That trade-off is why the lever stays explicit.

## Measured dead ends, honestly closed

- **Within-request repeated content:** repeated long-line mass was confined to tool output — 20.6%
  of tool-output bytes, with zero measured in system, user or assistant messages. Those repetitions
  are on the surface R1's exact-result dedup and envelope instruction references already target, so
  no new cross-role mechanism is warranted. The measurement does not by itself prove that every
  individual repeated tool line disappears after R1; it closes the cross-role version of the idea.
- **tool_calls argument mass:** in 2,217 captured calls, arguments totalled 102.7 kB and no call
  exceeded 1 kB — no write-heavy payloads in real traffic. Speculative compression here has nothing
  to validate against.
- **System prompt and core schemas:** identical across turns, needed on every turn, and not redundant
  within any single request. Lossless compression is impossible in-band; provider prompt caching is
  the only mechanism that addresses this mass, and it is the provider's, not the proxy's.

## The architecture that held

R2 reused R1's shape throughout: deterministic guards over statistical judgment, structure-certified
eligibility rather than content guessing, fail-open conversion of every uncertainty into uncompressed
passage, and review-driven hardening. Six review findings across #800 and #801 were fixed at root
cause with regression coverage; because #800 merged before its secret-gate finding was fixed, that
fix landed as follow-up #802 (D2205). Post-review hardening also closed the Anthropic tool-result
user-text masking case and counted Responses `custom_tool_call` items as tool usage.
