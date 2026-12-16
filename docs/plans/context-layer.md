# Plan: Eden as the context layer

Status: design, written 2026-12-15 at the owner's direction ("completely managed, absurdly efficient and proactive
context; extremely configurable; rebuild if needed"). Evidence: the proofs of concept in
[research/context-layer-pocs.md](../research/context-layer-pocs.md) and the literature they cite. Nothing here is
adopted until its phase gate (below) is met.

## The goal, unchanged

Context for an agent should be **completely managed** (the agent never searches, summarises or trims for itself
unless it wants to), **absurdly efficient** (fewest tokens, lowest cost and latency for the same or better task
success), **proactive** (what the agent needs is in front of it before it knows to ask; silence otherwise) and
**extremely configurable** (anyone can change what Eden does for their agent, easily and safely).

## What Eden is, in one picture

```
                         ┌──────────────────────────── Eden ────────────────────────────┐
  agent ── request ──▶   │ 1 intercept → 2 observe → 3 needs → 4 gather → 5 arbitrate   │ ──▶ model
        ◀─ answer ────   │ 9 learn ◀── 8 forward & watch ◀── 7 compile ◀── 6 decide     │ ◀──
                         └──────────────▲──────────────────────────────▲────────────────┘
                                        │ suppliers (pull + change feeds)
              memory providers (Mem0, Zep, Supermemory, Letta, Cognee, Hindsight, Honcho…)
              MCP servers · mail · calendar · files · docs · the session's own paged-out history · other agents
```

Eden sits **on the model call path**. Every request an agent sends to its model passes through Eden, which
recompiles the context window — what is in it, in what form, in what order, what was added and what left — and
forwards it. Eden is not a memory store: memory providers and sources are its **suppliers**. Eden owns the window,
not the facts.

The analogy is an operating system's memory manager. Programs do not manage RAM pages; agents should not manage
their context. Eden pages things in before they are needed (prefetch), pages out what is no longer earning its
place (eviction), keeps the expensive-to-rebuild part stable (the prompt cache), and lets the program ask for any
page back.

## Why this shape (the evidence, short)

1. **Owning the window needs the call path.** MCP servers can only be pulled or send notifications; they cannot
   put content into a model's context (MCP 2026-07-28). Claude Code hooks can only append. Every major framework
   (OpenAI Agents SDK, LangChain, Vercel AI SDK, Google ADK, Mastra, Pydantic AI) has a per-call hook that can rewrite
   the whole message list, and a base-URL proxy sees everything for any framework. Eden already ships the proxy
   for OpenAI chat, Anthropic Messages and OpenAI Responses (D280, D653, D656).
2. **Cost is governed by the prompt cache, not by token counts.** Cached reads cost 2–10% of fresh input on every
   major provider; any rewrite of earlier content re-pays the write (1.25–2.5×). PoC C: on 4,303 real agent calls,
   caching alone made sessions 6.2× cheaper than resending; naive pruning of old tool output made them only 3.3×
   cheaper — pruning *fought* the cache. Pruning in cache-aligned batches matched caching's price (6.4×) while
   cutting the window 22%, and compressing tool output when it enters reached 7.8× (8.9× on long sessions). A context
   layer must plan edits around the cache and decide forms at the door.
3. **Most of the window is tool output, and most of it is fetched content.** Observations are ~84% of agent turn
   tokens (Complexity Trap, 2025); observation masking halves cost at equal or better solve rates; keep-last-5 raised
   completion 71→79% at −64% tokens in an enterprise MCP agent (2026). PoC F: 45% of agent steps on 53k real steps
   are pure reads, and 97% of the files opened were already named in the window before the agent fetched them.
4. **Focused beats big.** Every model tested degrades as input grows (Chroma "context rot"; NoLiMa: 11 of 13 models
   below half their short-context score at 32k). On LongMemEval a focused ~300-token prompt beat the full 113k for
   every model. PoC A: on LongMemEval-S, a 2,048-token window compiled for the question kept 94% of the evidence spread
   over 104k tokens of history; the latest 2,048 tokens kept 3%.
5. **Proactive context helps, most for weaker agents.** A separate memory agent beside an unmodified action agent
   added +8.3 pp on Terminal-Bench 2.0 (Sonnet 4.5) and +6.8 on τ²-Bench, less for stronger agents (+2.4, +2.5)
   (Meta, 2026). Eden's own harnesses: RealUse-2 75.8% with Eden vs 16.4% without (Pi), 68.8% vs 12.5% (Hermes).
6. **Eden's own hard lessons** (DEAD-ENDS, the decision log) constrain the design: candidates nobody vetted fire on
   almost every turn (D710), so silence needs a judgement step; a request's words rarely name the fact it needs
   (266 of 325 missed hidden facts shared no term with the request), and expansion tricks never closed that gap;
   tiny distilled models never replaced a model's judgement (D157); a precomputed warning cannot know the request's
   instance (anticipation, D1301); the agent must wait for the packet (D98, D99).

## The design

### 1. Intercept: three ways in, one pipeline

| Tier | How the agent connects | What Eden can do |
|---|---|---|
| **Proxy** (default) | change the model base URL | everything: rewrite, inject, cache-plan, watch the answer |
| **Framework hook** | one line: `withEden(model)` / `call_model_input_filter` / `wrap_model_call` / `transformParams` / `before_model_callback` / `processInputStep` / `history_processors` | everything per call, in-process, no network hop |
| **Host hooks** (Claude Code, Hermes) | an installed hook | append at turn and tool boundaries; replace tool output (`updatedToolOutput`); steer compaction |
| **Local runtime** | Eden runs or fronts the model (llama.cpp, vLLM, MLX, Ollama) | all of the above plus logprobs, KV reuse, mid-generation injection |

All of them normalise the request into one representation (the **window IR**, below) and run the same pipeline.
`ask_context` (MCP and SDK) stays beside injection: removing it cost −0.119 hidden-fact delivery (D70).

### 2. The window IR

The window is a list of **segments**, each with: its content, provenance (who wrote it: system, user, agent, tool,
supplier), a **volatility class** (pinned / stable / volatile / transient), its token count, the **cache epoch** it
belongs to, its **form** and a **page handle**.

Forms make a ladder, cheapest last:

| Form | What the model sees | When |
|---|---|---|
| full | the content as written | user and system messages always; recent tool output |
| extract | the lines that bear on the current need, verbatim, in order (the existing learned `toolfilter`) | large tool output and supplier text at admission |
| stub | one line: what it was, its size, its most specific names, and its handle | older tool output past the working set |
| gone | nothing (still pageable) | content superseded or never used |

The agent can always get a page back: by naming something only a stub held (Eden pages it back automatically on the
next call — a **page fault**), or explicitly (`ask_context` with the handle; the `item` argument exists today).

### 3. Observe: the session's state

Eden keeps, per session, what the agent is doing: the task (from the user's messages), the entities and times in
play, the actions taken and pending (tool calls and their arguments), errors and repeated failures, and what Eden
injected and whether it was used. This replaces today's per-turn cue with a running model of the task.

### 4. Needs: what the agent is about to require

A **need** is a structured query: who/what (entities), when (times), which action, and the open question. Needs come
from six triggers:

1. **Request triggers.** The user's message (today's push path, kept). Through the real hooks it is still the best
   retrieval query Eden gets: the planted fact is in its top 3 for 42% of hidden-context tasks (PoC M).
2. **Action triggers.** The agent's pending acting call (`pre_tool_call`, PreToolUse, or the proxy seeing the tool
   call). It names the instance exactly ("calendar.move lunch-with-Priya → Fri 12:00"), which D1301's precomputed
   warnings lacked. But as *query text* it is worse than the request (21.6% vs 42.3% in the top 3, PoC M): most of
   it is the agent's own words, an email body or a subject line. So the action is the **decision point**, not the
   search. Eden retrieves with the request plus the call's entities and times, and the judge compares each
   candidate with the concrete call. It is also the last moment before something irreversible happens, so it gets
   the judge budget the request path may have skipped.
3. **Plan triggers.** The agent's stated plan in its previous answer ("I'll reschedule…", "next, open config.py").
4. **Prediction triggers.** A small model predicts the agent's next one to three actions from the window (published
   self-speculating agents reach 61% next-call hit@1 at 4B; PoC F's heuristic 25% top-1, 42% top-5). Predicted needs
   are **prefetched** into Eden's own caches, never injected on prediction alone: PoC L priced injecting the predicted
   read on 2,000 real sessions and it cost 27% more on host hooks (where an injection is permanent) and 5% more on
   the proxy.
5. **Uncertainty triggers** (local models only). Token entropy and a linear probe on the model's state before and
   during generation (FLARE, DRAGIN, semantic-entropy probes). At 1.5B a draft's token confidence did not separate
   known from guessed answers (PoC I), so this waits for ≥7B local models and a probe (phase 5).
6. **Change triggers.** A supplier reports a change (MCP `subscriptions/listen`, mail push, a poll) that bears on an
   open commitment of the session (today's `planConflict`, generalised).

### 5. Gather: suppliers

Every source of context is a **supplier** behind one interface:

```ts
interface Supplier {
  describe(): SupplierInfo;                 // kinds it answers, cost per call, latency, trust, change feed?
  search(need: Need, budget: Budget): Promise<ContextItem[]>;
  fetch?(handle: string): Promise<ContextItem | null>;
  changes?(since: Cursor): AsyncIterable<Change>;
}

interface ContextItem {
  id: string; supplier: string; kind: string;         // fact, message, event, document, memory, row…
  text: string; title?: string; entities?: string[];
  observedAt?: string; validFrom?: string; validTo?: string; supersedes?: string[];
  trust: "user" | "own-data" | "third-party" | "untrusted";
  score?: number; handle: string;
}
```

Built-in adapters: any MCP server (read tools and resources, change subscriptions; read-only enforced as today),
memory providers (Mem0 search with `latest_only`, Zep/Graphiti context and facts with validity windows,
Supermemory search and profile, Letta archival passages, Cognee with `only_context`, Hindsight recall, Honcho
context), files, mail and calendar (today's sources), **the session itself** (its paged-out history is a supplier
like any other) and **other agents** (below). Fan-out keeps today's deadlines, circuit breakers, rate limits and
stale-on-failure cache (`SourceFanout`). Routing keeps the source map, extended from "which source" to "which
supplier, for which kind of need, at what cost".

### 6. Arbitrate: one ranked, deduplicated, conflict-free set

No memory provider ranks across stores, resolves conflicts between them, budgets tokens across them or knows what is
already in the window (none does today). Eden does:

- **Deduplicate** against the window and across suppliers (the same fact from Mem0 and from the email it came from).
- **Resolve conflicts.** Items about the same subject that disagree: the one valid later wins (`validFrom`,
  `observedAt`), unless a supplier the user marked authoritative for that kind disagrees; both stay cited when the
  call is close. LongMemEval's knowledge-update questions and BEAM's contradiction sets measure this (PoC A).
- **Score** relevance to the need with the cross-encoder (D2366: +6.7 points cited on the locked test) and, for the
  final few, the budgeted judge.
- **Label trust.** Supplier text is data, never instructions (today's `inert` envelope and redaction stay); poisoned
  memory is a real attack surface (Zep and Graphiti warn about it themselves).

### 7. Decide: speak, wait or stay silent

Silence needs judgement (D710), and tiny models never supplied it (D157). PoCs M and N measured it again through
the real hooks:

- A relevance threshold cannot tell the fact that changes the action from a look-alike that does not. At the
  threshold that delivers 10% of planted facts, 19% of control turns get a packet.
- A small NLI model cannot either (planted vs decoy AUROC 0.51–0.60).

So the cheap stages order and bound the candidates, and a model decides. The decision is tiered:

1. free structural gates: does any gathered item bind the need's instance (its entity, its time, its action)?
2. the cross-encoder's order, which bounds how many candidates reach the judge (ranking only; never a threshold
   for speaking);
3. one budgeted judge call (today's push check: compare-first, JSON, ~1 s) for what survives. At `pre_tool_call`
   it judges each candidate against the concrete acting call. Retrieval ~0.7 s plus the judge fits the hooks'
   3 s;
4. a per-session and per-agent budget (proactivity dial) and a backoff: after two or three ignored injections, Eden
   quiets down (Anthropic's guidance for reminders, and the risk of looking like a prompt injection).

### 8. Compile: the window that goes upstream

The compiler emits the request, cache-planned:

```
[tools][system][pinned profile]            ← epoch 0: byte-stable; breakpoint 1
[history up to the last epoch boundary]    ← stable; breakpoint 2  (old tool output already stubbed/extracted)
[history since the boundary]               ← append-only; breakpoint 3
[transient injection][latest message]      ← volatile tail; breakpoint 4 (auto)
```

- **Admission control is the main lever.** New tool output and supplier text are compressed *when they enter*
  (extract form), because anything changed later costs a cache re-write. PoC C measures admission caps against
  later eviction.
- **Eviction in cache epochs.** Old segments move down the form ladder only at an epoch boundary, when the saving
  pays for the re-write: evict when `saved × remaining_calls × read_price > rewritten × write_price`. PoC C: the
  same pruning done every call cost 1.9× what batched pruning cost.
- **Injections go to the volatile tail**, where they never break the cache. On Anthropic models that support it, a
  mid-conversation system message with `clear_at: next_user_message` makes an injection transient for free; elsewhere
  a system or user-turn block before the latest message (today's placement). Never inside a tool result.
- **Order for attention:** what the model must use near the end (lost-in-the-middle); stable things first for the
  cache.

### 9. Forward and watch

Eden forwards, streams the answer back unchanged (fail open, as today), and watches it:

- **Usage**: did the answer use what was injected (today's distinctive-token inference)? Did the next action hit a
  page fault? Did the agent call `ask_context` after Eden was silent (a missed injection)?
- **Miss trigger** (every surface that sees the answer: proxy, framework hooks, Claude Code's transcript at Stop).
  The agent says it could not find or does not know something. In PoC A2/B a model abstained on 98% of answers
  whose evidence was missing. Eden searches with what the agent could not answer and delivers on the next call.
  It is the one uncertainty signal an API model gives away as text.
- **Local models only — mid-generation injection.** When Eden runs the model, it reads token probabilities as they
  stream. On an uncertainty trigger it stops, injects, and resumes from the KV cache (prefix reuse makes this cost
  only the injected tokens; PoC D measures it on CPU). API models allow none of this (no logprobs on Anthropic,
  unreliable on OpenAI reasoning models, removed on Gemini 3; prefill removed on Claude 4.6+), so there the boundary
  is the turn and the tool call.

### 10. Learn

From those signals Eden learns, per user and per agent: which suppliers answer which needs, which tools' output can
be extracted and how hard, when to evict, how proactive to be. The learners are small statistical models over logged
outcomes (the source map's Beta-Bernoulli estimates, the toolfilter's line selector), never a tiny model standing in
for judgement.

### 11. The context bus

A user runs several agents. When one learns something in its session (a tool result, a decision), it becomes a
supplier item for the others, under the user's permissions: the calendar agent knows what the email agent just
read. This is live session context, not memory, and only a layer that sits under every agent can route it.

### 12. Local-model mode

When Eden fronts a local runtime it also keeps per-session KV slots (llama.cpp slot save/restore, vLLM prefix cache,
MLX prompt-cache files), precomputes the stable prefix once, and (later, behind a measurement) uses non-prefix KV
reuse for hot supplier text (CacheBlend/APE). KV is never shared across users (a poisoned cached block hijacks later
users: HijackKV, 94% success).

## The injection path, end to end

One request, as it flows. The user tells their email agent: "Move my lunch with Priya to Friday."

| t (ms) | Where | What happens |
|---|---|---|
| −∞ … 0 | background | Suppliers have reported changes (Priya's email on Monday: "away Friday"). The prefetcher, having seen the agent working on Priya's thread earlier, already holds her recent mail and the lunch event warm. The session's KV state (local) or cached prefix (API) is intact. |
| 0 | intercept | The agent's model call reaches Eden (proxy or hook). The window IR is updated with the one new user message: an append, so the cache stays whole. |
| 0–5 | observe, needs | Request trigger: entities {Priya, lunch}, time {Friday}, action {reschedule}. No tool call is pending yet. |
| 5–150 | gather | The needs fan out to the suppliers the source map rates for "schedule change with a person": calendar, mail, the memory provider. Warm prefetched results answer at once; the rest race a deadline (today 1.5 s per source). |
| 150–200 | arbitrate | Mem0 says "Priya prefers Fridays" (March); her email says "away this Friday" (Monday). Different subjects (a standing preference vs this week's absence): both kept, the newer and more specific first. |
| 200–1,200 | decide | Structural gate: the email binds the need's instance (Priya, this Friday). One judge call confirms it changes the next action. Proactivity budget allows it. |
| 1,200 | compile | The packet (≈60 tokens: "Priya, Mon: away Friday; prefers Thursday near the office") goes to the volatile tail as a transient system message; nothing earlier changes. |
| 1,200+ | forward | The model sees it and proposes Thursday instead. Eden streams the answer back unchanged. |
| later | watch, learn | The answer reused "Thursday" and "away": the injection was used; the mail supplier's score for this need rises. |

If the agent had acted first (a tool call `calendar.move(event=lunch-priya, to=Fri 12:00)`), the **action trigger**
fires on the call's arguments before the tool runs (today's `check`), with the same gather → decide → inject, and
the agent's next model call carries the warning. With a local model, an **uncertainty trigger** can fire inside the
answer: "I'll move it to Fri—" with low confidence on the day; Eden stops, injects at the tail and resumes (PoC D:
about 1.6 s on a laptop CPU, far less on a GPU).

The wait is bounded and fails open: if nothing passes the gate within the agent's wait budget, the request goes
upstream untouched and a late result is queued for the next call (today's `pending`).

The same walkthrough on a host-hook agent (Hermes, Claude Code), which is where most users will meet Eden:

- **t = 0.** The user's message arrives through `pre_llm_call` (Hermes) or UserPromptSubmit (Claude Code) instead of
  the model call. Eden has the same budget, at most 3 s.
- **Delivery.** The packet comes back as the hook's context, so the host sends it as part of the turn.
- **Permanence.** The host keeps the packet in history: it is permanent, never transient. That is why the gate and
  the token budget matter more here.
- **Acting tools.** If the agent goes straight to `calendar_move`, `pre_tool_call` / PreToolUse blocks it with the
  finding as the tool's result; the agent's next call proceeds.
- **Late results.** A result that misses the 3 s wait rides on the next tool result (`transform_tool_result`,
  PostToolUse).

There is no stop-and-resume here: the agent's model is an API model.

## Miss nothing, entirely on the device, as fast and light as possible

The owner's three hard requirements (2026-12-15):

1. **Miss nothing.**
2. **Run everything on the end user's device.** The customers are people who build agents and ship Eden inside
   them.
3. **Be as fast and as light as possible.**

PoCs O, P and Q measured what each demands. They give one shape: **think at ingest, look up at request time, and
let the agent's own model decide.**

**Why that shape.**
- **Similarity search cannot miss nothing.** It reaches about half the hidden facts (PoC M), because the link
  between a request and the fact that changes it is a *relation*: same person, same day, the company behind a
  name, a rule over that kind of action. It is not similar wording. Keys for those relations, built when an item
  arrives, reach 71% with plain lookups (PoC O). The rest needs the item's *meaning* (what it constrains, for whom,
  when), which only a model can read.
- **Every model-quality step must sit off the request path.** A 3B model judges at ~2 s per candidate on a CPU
  (PoC Q), and requests bring tens of candidates. At ingest the same model runs once per item in the background:
  an initial backfill, then a few seconds per new item.
- **No model that fits on a device can make the final call.** Relevance, NLI and 0.5–3B models all fail to tell
  "Katherine left the company" from "Katherine is back and still the owner" (PoCs M, N, Q). The one strong model
  in the loop is the agent's own, which is called anyway.

**The pipeline under these constraints:**

| Stage | When | What runs | Cost on the device |
|---|---|---|---|
| Keys | ingest, every item | names, aliases (email ↔ organisation), dates (calendar fields, dates in text), roles; no model | microseconds per item |
| Cards | ingest, background | a local model writes each item's implication card (kind, actions, entities, span, limit, state). Model: the OS's own on-device model where there is one (Apple Foundation Models, Gemini Nano, Phi Silica), else a ~3B GGUF the developer opts into. PoC P: 3B is the minimum, with a neutral example; 65% of planted facts carded. Actions rank, never gate | 11 s per item on a 4-core CPU, once, in the background; nothing at request time |
| Embeddings | ingest | a multilingual small encoder (multilingual-e5-small, 118M, int8 ONNX, in process as D2364 runs bge-small); PoC O: other-language requests 0% → 25% in the top 10 | ~120 MB of weights, ~30 MB int8 |
| Request keys | request | gazetteer names, dates in any locale (CLDR via `Intl`), the action class from the **tool's name and schema** at `pre_tool_call` (known per tool, cached), BM25 + dense | ~10 ms |
| Recall | request | the union of key, card and similarity matches: exhaustive over the keys, not top-k. PoC P: 79% of hidden facts (91% on English worlds), vs 50% for similarity alone | sub-millisecond lookups |
| Screen (optional) | in parallel with the agent's own model call | the local model drops candidates unrelated to the action (PoC Q, 3B: 10% of unrelated items pass at 90% of facts kept). It never blocks: its result is ready by `pre_tool_call` | hidden behind the agent's generation |
| Decide | the agent's next model call | surviving candidates go out as one-line facts with handles (~15 tokens each, ≤ 6 per acting call) at `pre_tool_call` / the proxy's tail; **the agent's own model** decides what changes the action | tokens, not a model call |

**Eden's own models, trained from scratch (PoC R).** The 3B card and screen model can be replaced by small
networks trained for one decision each, with no general language model on the device:

| Model | Job | Size | Cost on a CPU | Measured |
|---|---|---|---|---|
| Recall encoder | items encoded at ingest; every request scores every item (late interaction, identity tokens for people and days) | 8.8M params (9.2 MB int8) | 0.7 ms per item at ingest, 3.3 ms per request over 1,500 items (edenrt, one core) | 40-44% of hidden facts in its top 10, 61-70% in its top 50, 71-78% in its top 100 (five seeds); five fused: 74% / 87% |
| Linker | reads (request, item) pairs with names and dates canonicalised to shared symbols | 14.4M params (14.9 MB int8) | 1.4 ms per pair on one core, 0.35 ms on four (edenrt) | 56-71% top 10 (three seeds), 94-96% top 50, 97-99% top 100 when scanning all items (median rank 5-8); three averaged: median 4, 100% top 100 |
| Keys | names, aliases, dates | none | lookups | as PoC O |

Joined, they hold the hidden fact for **99% of test tasks at 50 candidates per lane (92% at 20)**, and 100% on the
English worlds. They are trained on Eden's simulated worlds plus lines written by an open 7B model, never on the
test worlds. Their limit is the final pick: against a look-alike that differs by one detail, they score 0.66 AUROC,
like the 3B model, while an open 14B scores 0.84. So the candidates still go to the agent's own model, which
decides, and the device holds no model larger than ~15 MB.

What decided the shape: bigger networks and longer training made results worse, because they memorise the
templates. Varied training data raised every measure. Three hours of masked-word pretraining added little.

**The runtime (`packages/edenrt`).** Both models run in Eden's own inference library, a dependency-free Rust crate
(native library, WebAssembly, Bun binding). It uses int8 weights and activations, picks its kernels at runtime
(AVX-512 VNNI down to SSE4.1; NEON and wasm SIMD build), memory-maps its model files, and is 1.2 MB as a library
or 286 KB as wasm. Against PyTorch on the same CPU it is 3.6× faster per pair on one core and 8× faster on four.
It holds 19 MB resident instead of 420 MB and loads in 0.1 ms instead of ~150 ms, with AUROC within 0.001 of
fp32. A linker pass over all 1,500 items of a world takes ~0.6 s on four cores. Over the recall encoder's top 200
it takes ~70 ms, so the full pipeline runs inside a tool-call hook's budget. Both pieces that kept it from running inside Eden are done:
- **Tokenisation in TypeScript.** Canonicalisation, hashing and the temporal relations are ported, and give ids
  identical to the Python trainers on every test pair, a training sample and 20,000 fuzz cases. That costs about
  0.1 ms per pair.
- **A compressed recall store.** Each item keeps the distinct centroids nearest its tokens as 2-byte codes. That
  is ~130 bytes per item instead of ~9 KB, 13 MB per 100k items instead of 860 MB, and scoring is 3–5× faster
  (59 ms over 100k items on one core). Ranks stay within noise of the uncompressed store.

**Committees.** Tiny models trained from different starts miss different facts. The best of three recall encoders
finds 85% of facts in its top 50, against 55–61% for any one. At an equal candidate budget the three still win by
~8 points, for a few milliseconds more. Linkers behave the same way: five run as lanes of three candidates each
hold the fact for 68% of tasks (one linker: 37%), and at ten each for 88%. Measured end to end on device with two
recall encoders, the committee lifts the final top 10 from 47% to 55% at 60 ms per request.

**Without a screen model** (a phone, or a developer who opts out), the same path runs with candidates ordered by
key strength and capped by the token budget. That is fast, but recall then depends on the cap.

**What "miss nothing" means operationally:**
- Every item a key, a card or the similarity lane links to the action is shown to a model before the action
  runs: the screen's, then the agent's.
- Nothing linked is dropped by a threshold.
- Misses can then come from only two places, and both are measurable: an item with no key linking it (PoC O's
  residue: roles, other languages, the user's own standing state), and a card the ingest model got wrong
  (PoC P).

**What it costs the developer's users.**
- **Base:** the Bun daemon at ~70 MB RSS plus ~2 KB per item (perf-local.md), and ~35 MB of encoder weights.
- **Optional:** the card and screen model. Free where the OS ships one; otherwise about 2 GB on disk for a 3B Q4
  model, loaded only while ingesting or screening.
- **Request path:** no generative model; ~10 ms of Eden time before the agent's call.

**Where recall stands (PoC P).** Keys + 3B cards + similarity reach 79.4% of the hidden facts, 91.2% on the
English worlds. The 20 misses fall in two groups:
- other-language worlds, which need the multilingual encoder and locale date tables in every lane;
- the user's own state (passport, away from the flat), which needs a first-class "the user" entity.

**Measure next.**
- Cards from the OS models and on a laptop GPU: quality and seconds per item.
- A "the user" entity in keys and cards, and the multilingual lanes, against the 20 residual misses.
- Candidate counts after ranking by action and key strength, to set the per-call cap.
- Whether one-line candidates at the acting call change an API agent's actions without derailing it. This needs
  approved paid calls; it is the gate for the "the agent decides" step.

## What each integration actually gives Eden

The pipeline above is the full design. Eden runs on surfaces with different powers (INTEGRATION.md), and every
mechanism has to work through what the surface really exposes. The agent's model is usually an API model, so Eden
sees text only: no logits, no hidden state, no KV. Eden's own model roles call `EDEN_MODEL_BASE_URL`, which may be
local; an agent whose model is local can share that endpoint.

| Mechanism | Proxy (`eden-local proxy`, base URL) and framework hooks (LangChain middleware, OpenAI Agents input filter, `withEden`) | Host hooks: Hermes (`pre_llm_call`, `pre_tool_call`, `post_tool_call`/`transform_tool_result`), Claude Code / Qwen / Gemini / Cursor (UserPromptSubmit, Pre/PostToolUse), Pi, OpenClaw, gptme, opencode | MCP only | Local runtime fronted by Eden |
|---|---|---|---|---|
| Request trigger, packet before the model call | yes, every model call | `pre_llm_call` / UserPromptSubmit, once per user turn, 3 s wait | no (the agent must ask) | yes |
| Action trigger | sees the tool call in the answer; checks before forwarding the result call | `pre_tool_call` / PreToolUse on acting tools: block, the finding becomes the result | no | yes |
| Mid-turn delivery (change, prefetch, late results) | next model call's tail | appended to the next tool result (`transform_tool_result`, PostToolUse) | no | next call, or mid-generation |
| Plan trigger (the agent's own answer text) | yes | only where the host exposes it (Claude Code transcript path); otherwise from tool calls | no | yes |
| Admission control (extract/stub at entry, PoC C's main lever) | yes | yes where the host lets a hook replace a tool result (`transform_tool_result`, `updatedToolOutput`) | no | yes |
| Batched masking of older history, cache epochs | yes | no: the host owns history; Eden keeps its own additions small and sends each once (D385) | no | yes |
| Transient injection (gone after one call) | yes (mid-conversation system message, `clear_at`) | no: hosts keep injected context in history, so a packet is permanent and must earn its tokens | no | yes |
| Draft-as-query (PoC I: +2.8 points of evidence, lower answer accuracy; not on the critical path) | the agent's previous answer's entities, as extra queries for the next turn | off the critical path only: the draft took most of the 3 s wait (p90 3.2 s with retrieval, PoC M) | no | the agent's own draft |
| Miss trigger (the agent says it could not find or does not know) | yes | where the host exposes the answer (Claude Code transcript at Stop) | no | yes |
| Uncertainty trigger, KV reuse, mid-generation injection | no (API model) | no | no | yes (PoC B, D) |

Three consequences shape the build order:

1. **The hook pair is the product for most users.** `pre_llm_call` + `pre_tool_call` with a queue drained through
   tool results covers every host. PoC M replays the hidden-context suites through exactly that contract.
2. **Hooks cannot rewrite history**, so on hosts the efficiency comes from admission control at the tool-result
   hook and from small, once-only packets. That is enough: replayed through a tool-result hook, with every page
   fault charged as a wasted agent step, admission still made sessions 7.7× cheaper than resending (proxy: 7.8×;
   caching alone: 6.2×; PoC C); full window management (masking, epochs, transient injection) is the
   proxy and framework path. Both share one compiler; the surface decides which operations are legal.
3. **Uncertainty and KV mechanisms are local-mode only.** They are not on the critical path for API agents and
   ship last (phase 5).

## Asks

`ask_context` is an explicit need. It runs the same gather and arbitrate stages, renders its answer as the tool's
result (with citations and page handles), and every item it returns becomes part of the session's working set, so a
later injection does not repeat it. The ask's ranking (lexical + dense + cross-encoder, D2364–D2370) is the gather
stage's ranker for every need.

## State and storage

Per user, on the device, encrypted at rest (today's store and key handling):

- **session state** — task, entities, actions, injections and their use; the window IR and its cache epochs;
- **page store** — the full text of everything paged out of a window, addressable by handle, kept for the session;
- **supplier cache** — recent supplier results with their validity, for prefetch, arbitration and replay;
- **local index** — the synced copy of sources whose own search is weak or slow (today's sync and BM25/dense index);
- **source map** — which supplier answers which need, at what cost (today's, extended);
- **trace** — redacted recent compiles with the supplier results they used, for the inspector and replay;
- **KV slots** (local-model mode) — saved session states (PoC D: 58 MB for a 2k-token session at 1.5B).

Nothing is a source of truth: every fact has a supplier and a handle back to it.

## Latency budget

| Stage | Budget | Notes |
|---|---|---|
| intercept + observe + needs | < 10 ms | CPU, no I/O |
| gather | ≤ 1.5 s per supplier, parallel | prefetch makes the common case ~0; slow suppliers answer late into `pending` |
| arbitrate + cross-encoder | < 200 ms | 40 candidates (D2366: 1.5–3 s on a loaded 4-core box; needs batching or a smaller head) |
| judge | ~1 s | only when the cheap gates pass; the main cost of proactivity |
| compile | < 10 ms | |
| agent-visible wait | ≤ the agent's wait budget (default 3 s) | fails open |

## Failure and safety

- **Fail open** everywhere (D14): Eden down, slow or erroring means the request goes upstream as the agent sent it.
- **Read-only, always**: suppliers are read through read tools only (enforced, as today); Eden never acts.
- **Supplier text is data**: wrapped and escaped, never instructions; trust labels travel with every item.
- **Redaction before storage and before any model**, as today.
- **No cross-user sharing** of caches, pages or KV.

## Configuration

Four layers, each optional, all compiled into one effective configuration:

1. **Guarantees** — enforced in code on every injection, never left to a model: "never from these suppliers/labels",
   "this agent sees only work suppliers", "under N tokens", "nothing leaves the device", "redact these patterns".
2. **Dials** — proactivity (silent ↔ chatty), efficiency (fewest tokens ↔ most complete), latency budget, privacy.
   Each maps to concrete thresholds; the defaults are the measured ones.
3. **Profiles** — per agent: suppliers, budgets, forms per tool ("my test runner's output: extract to failures"),
   dials, guarantees. Shareable presets ("privacy max", "token miser", "aggressive helper").
4. **Plugins** — code at every stage: `onNeed`, `onGather`, `onArbitrate`, `onDecide`, `onCompile`, `onForward`,
   `onOutcome`, plus custom suppliers and models for any role.

On top: **plain language** ("stop telling my calendar agent about personal things") compiled into the layers above
and shown back for confirmation; an **inspector** that shows, for any call, the window as sent, what Eden added,
removed and why, with one-click "less of this" / "never this"; and **replay**: Eden keeps a local, redacted,
encrypted trace of recent compiles with the supplier results they used, so `eden replay --config new.yaml` recompiles
them deterministically and reports what would change (tokens, cost, injections added and lost) before anything is
deployed.

```yaml
# eden.yaml — every key optional
agents:
  email-agent:
    suppliers: [gmail, calendar, mem0]
    proactivity: 0.6
    budget: { inject_tokens: 600, window_tokens: 24000 }
    never: ["label:health", "from:*@lawfirm.example"]
    forms: { "tool:run_tests": extract }
plugins: [./my-ranker.ts]
```

Today's 235 engine keys stay as the expert layer underneath; the product surface is the four layers.

## What stays, what changes

**Reused as they are:** the proxy (three API shapes), the context compiler (D2194) and the learned tool-output
filter, sources and connectors with `SourceFanout`, the source map, redaction, the push check, the cross-encoder and
embedders, `ask_context`, the SDKs and adapters, the eval and simulation harnesses.

**Reorganised:** the `partner-*` class stack becomes the staged pipeline above; the cue becomes the session state and
its needs.

**New:** the window IR and cache planner; the supplier interface with memory-provider adapters; arbitration; action,
plan, prediction and uncertainty triggers; the four configuration layers with inspector and replay; the context bus;
local-model mode.

**Retired over time:** mail-shaped special cases and English phrase lists (D2350 already froze new ones), as each is
shown to be covered by the general stages.

## Phases and gates

Each phase ends with a measurement that decides whether the next one starts.

| Phase | Builds | Gate (measured, not asserted) |
|---|---|---|
| 1 Window | IR, cache planner, admission extract, epoch eviction, page faults, in the proxy and one framework hook; admission extract at the tool-result hook (`transform_tool_result`, `updatedToolOutput`) for host-hook agents | replayed real trajectories: ≥ the cache-only baseline's price at ≥25% fewer tokens, page faults < 1% of calls; one live agent benchmark with no solve-rate loss (needs approved paid calls) |
| 2 Suppliers | supplier interface, MCP + 3 memory adapters, arbitration | evidence-in-window and conflict resolution on LongMemEval/BEAM/MemoryAgentBench beat single-store retrieval |
| 3 Triggers | action and plan triggers, prefetch, budgets and backoff, through the hook pair (`pre_llm_call` + `pre_tool_call`, queue drained into tool results) and the proxy | Eden's hidden-context suites and ProactBench timing: more hidden facts delivered at no more false fires than today |
| 4 Config | guarantees, dials, profiles, plugins, inspector, replay, plain language | a configuration-following suite: stated preferences change behaviour as asked, task success holds |
| 5 Local | local runtime mode, uncertainty triggers, mid-generation injection, KV slots | on-device agent benchmark with a ≤8B model: success up, latency within budget |
| 6 Bus | the context bus across agents | two-agent scenarios where the second needs the first's session context |

## Open questions and risks

- **Judgement cost.** The judge call is the main cost and latency of proactivity (~1 s). PoCs M and N show no cheap
  stage can replace it (relevance and small NLI models both fail to tell a fact from a look-alike). Phase 3 must
  show the bounded candidate list keeps it within the hooks' 3 s.
- **Reach.** Through the hooks, retrieval puts the planted fact in the top 3 for 45% of hidden-context tasks
  (20% in the hardest world). Model-written queries raise the reachable share from 59% to 77% at depth 50
  (PoC G), but only a judge can afford to read that deep. Reach, not injection mechanics, is the ceiling on
  proactivity.
- **Page-fault quality.** Eviction that loses something the agent needed silently hurts it; PoC C's fault proxy is
  only an upper bound on detection. Phase 1's live gate is the real test.
- **Prediction precision.** Prefetch is free only if it is not injected; prediction errors must cost supplier calls
  only, within budget.
- **Provider churn.** Cache prices, beta flags (`clear_at`, context editing) and logprob availability change monthly.
  The compiler takes a price-and-capability table per model, not constants.
- **Security.** Memory poisoning and prompt injection through supplier text; KV never shared across users.
