# R2: whole-transcript compilation

R1 compressed tool outputs. Measurement of 505 real captured requests showed where the rest of the
bytes live: system-role messages 50.6%, tool schemas 22.7%, tool outputs 18.2%, user messages 8.5%.
R2 attacks the compressible parts of that remainder with the same discipline as R1 — deterministic
guards, fail-open everywhere uncertain, validated on real traffic.

## What shipped

**Assistant aging compaction (D2194 extended, #800).** The context compiler already compacted bulky
old tool text; assistant messages were the explicit exclusion and the untapped mass — verbose
reasoning grows with agent capability while tool text shrinks under the toolfilter. Plain-text
assistant content now compacts through the same head/tail + salient-lines machinery once consumed,
past a higher threshold (reasoning is denser than tool noise). The guards, each test-pinned: any
thinking/reasoning/redacted/signature part excludes the message (those blocks can be provider-signed,
and the native adapters now carry compaction eligibility through normalization so reconstruction can
never corrupt ordering or shape); citations and cache controls disqualify likewise; the conversation's
active assistant anchor is never rewritten; rewrite stability keeps provider prompt-cache prefixes
intact. Measured: a 20-turn session with realistic verbose assistant reasoning bills 69.6% fewer
content bytes. Salient extraction was validated against buried critical content: dates, error rates,
decisions, negated constraints and paths all survive.

**Schema pruning (#801, opt-in).** 25–50% of re-billed schema bytes in captured sessions belong to
tools the session never calls. Past a configurable user-turn depth (`EDEN_PROXY_SCHEMA_PRUNE_TURNS`),
function tools the visible history never calls and the latest user message never names drop out of
the request. Unlike everything else here this is lossy — a pruned tool cannot be called — so it ships
with no default. The failure direction is always re-inclusion: usage is re-read from each request's
own history, so a tool returns the moment it is called again or its evidence slides out of the
window; forced `tool_choice` targets and required-mode validity are preserved; provider-run tools are
never pruned.

## Measured dead ends, honestly closed

- **Within-request repeated content:** every repeated long line in captured traffic is tool output,
  already collapsed by R1's dedup. Nothing else repeats.
- **tool_calls argument mass:** zero evidence in 2,217 captured calls — no write-heavy payloads in
  real traffic. Speculative compression here has nothing to validate against.
- **System prompt and core schemas:** identical across turns, needed on every turn, and not redundant
  within any single request. Lossless compression is impossible in-band; provider prompt caching is
  the only mechanism that addresses this mass, and it is the provider's, not the proxy's.

## The architecture that held

R2 reused R1's shape throughout: deterministic guards over statistical judgment, structure-certified
eligibility rather than content guessing, fail-open conversion of every uncertainty into uncompressed
passage, and review-driven hardening (five findings across two PRs, each fixed at root cause with
regression tests, converging in two rounds each).
