# Context layer: proofs of concept (2026-12-15)

The evidence behind [plans/context-layer.md](../plans/context-layer.md). Every proof of concept here ran on a 4-core
CPU with no GPU and no paid model calls, on public data (licences below) or Eden's own simulated worlds. Scripts:
`packages/sim/lab/context-layer/` (each takes its data directory from `EDEN_POC_DATA`; `fetch.sh` downloads the
public sets). Numbers are what the scripts printed; where a metric is a proxy, it says so.

## Summary

| # | Question | Answer |
|---|---|---|
| C | Does owning the window pay, given prompt caching? | Yes, if edits respect the cache. Naive pruning made sessions *dearer* than caching alone (3.3× vs 6.2× cheaper than resending). Admission control at entry made them 7.8× cheaper (21% below caching alone), 8.9× on long sessions. Through a host's tool-result hook, with every page fault charged as a wasted step, it is still 7.7× |
| F | How much agent work is fetching context, and is the need visible beforehand? | 45% of 53,440 agent steps are pure reads; 97% of opened files and 94% of search terms were already named in the window before the fetch |
| D | What does injection cost on a local model? | With the session's KV reused: 1.4 s to inject 158 tokens vs 14.6 s to rebuild a 2k-token session on CPU; stop–inject–resume mid-answer 1.6 s; restoring a saved session 0.4 s |
| H | Can a context layer resolve conflicts between suppliers without a model? | On FactConsolidation, "the later of two near-identical facts wins" lifted the right top-1 fact from 53→78% (6k) and 58→89% (32k) |
| M | Through real agent hooks (`pre_llm_call` + `pre_tool_call`), does the hidden fact reach the agent before it acts? | Retrieval puts it in the top 3 for 45% of tasks (control decoys 49%). A relevance gate cannot tell them apart: at a threshold firing on 19% of control turns it delivers 10%. The agent's real acting call is a worse query than the message (22% vs 42%). Hooks fit the time budget (0.7–1 s); a sidecar draft does not (p90 3.2 s) |
| N | Can a small NLI model judge "does this item change the action" instead of an LLM? | No. Planted vs decoy AUROC 0.51–0.60 across item→request, request→item, item→acting call and item→premises written by Eden's model; ~90% of control turns would fire. The judge stays a real model call, which fits the hook budget |
| O | Can request-time lookups with no model reach the facts similarity misses? | Partly. Keys built at ingest (names, aliases, dates, action classes) lift reach from 49.5% (similarity top 10) to 71% (87–93% in three of five worlds), at ~115 candidates. The rest needs meaning at ingest |
| P | Can a small on-device model write Eden's implication cards? | Not at 1.5B: it copies the prompt's example into most cards, and 2.1% of planted facts get a card whose actions meet the request's. At 3B with a neutral example: 65% of facts carded; cards plus keys reach 79% of hidden facts (91% on English worlds) with no model on the request path. The action vocabulary must rank, not gate |
| Q | Can a small on-device model be the judge? | It can screen, not judge. At 3B it drops unrelated items (AUROC 0.95; 10% pass at 90% recall) but cannot tell a fact from its look-alike (0.67). 0.5B and 1.5B are near chance. The decision belongs to the agent's own model |
| R | Can models trained from scratch, one per decision, replace the device LLM? | For recall, yes. A 14M linker and an 8.8M recall encoder, trained on Eden's training worlds plus 11.7k lines written by an open 7B, with name/alias/date lookups, hold the hidden fact for **99% of test tasks at 50 candidates per lane (92% at 20; 100% of English-world tasks at 50)**, with no generative model on the device: under 1 ms per pair and 4-18 ms per request to scan every item. For the final pick, not yet: against look-alikes they reach 0.66-0.67 (3B 0.67; open 14B 0.84). Bigger models and longer training overfit; varied data is the lever |
| I | Is a model's closed-book guess a better query than the question? | Slightly better for finding evidence (+2.8 points; preferences +11), worse for answering (47% → 39% with a 1.5B reader), and the guess's confidence cannot time injection. Not on the critical path |
| L | Is injecting the predicted next read worth it? | No. Prefetch on every cue costs 27% more on host hooks (injections are permanent) and 5% more on the proxy. Only a unique `find_file` hit (54% right) pays, and only on the proxy: +0.1%. Prediction should warm Eden's caches, not the window |
| A | How much of a long history's evidence fits a small compiled window? | On LongMemEval-S (104k-token histories), a 2,048-token window compiled for the question holds 94% of the evidence. The latest 2,048 tokens hold 3% |
| A2/B | Does a small local model answer better from it, and does its confidence say when the evidence is missing? | 35% correct from Eden's 1,024-token window vs 0% from the latest 1,024 tokens (oracle evidence 30%). Raw confidence is inverted because abstentions are confident. The abstention itself flags missing evidence (98%), which is visible as text even from API agents. Among real answers, min logprob separates right from wrong at AUROC 0.85 (local only) |
| G | Do model-written queries (the planned action, "what could go wrong") find facts the request cannot? | They lift the ceiling: request-only retrieval plateaus at 59% of planted facts even 50 deep, separate model queries reach 77%. At equal candidate count they tie (59% vs 58%), and decoys surface as often as facts, so a cheap judge is what makes the extra depth usable |

## C. Window economics on real agent sessions

**Data.** `nebius/SWE-agent-trajectories` (CC-BY-4.0), shard 0: 150 sessions with ≥10 agent steps (4,303 model
calls, mean 11.5k tokens per call; Qwen2.5 tokenizer).

**Method.** Replay each session: at every model call the agent sends system + issue + all steps so far. A policy
rewrites that window; a prompt cache prices each call by the longest common message prefix with the previous call
(cache read 0.1×, write 1.25× of the base input price: Anthropic's 5-minute rates; OpenAI's GPT-5.6+ and Gemini 4
from 2027 are similar). **Page fault (proxy):** the agent's next action names a specific token (a path, an
identifier) that only a removed or compressed observation held; the layer then restores that observation for the
rest of the session, and the cost of doing so (the cache re-write) is charged.

| Policy | Cost vs resending everything | Tokens per call | Page faults per call |
|---|---|---|---|
| resend everything, no cache | 1.0× | 11,508 | – |
| prompt cache only | 6.2× | 11,508 | – |
| stub tool output older than 5 steps, every call | 3.3× | 7,236 | 0.9% |
| the same, in batches of 10 steps (cache epochs) | 6.3× | 8,302 | 0.5% |
| batched, keep 3, batch 15, stubs keep names | 6.4× | 9,000 | 0.4% |
| **admission cap: each tool output enters at ≤400 tokens (head + tail + names)** | **7.8×** | 9,337 | 3.3% |
| admission cap 400 + batched stubs | 7.2× | 8,028 | 3.5% |
| admission cap 200 + batched stubs | 7.6× | 7,898 | 4.7% |

By session length (best policy vs cache only): short (<20 steps) 5.5× vs 3.9×; 20–39 steps 7.5× vs 5.5×; 40+
steps 8.9× vs 7.6×.

**What it shows.** (1) Editing earlier context every call breaks the prompt cache and costs more than it saves:
the stub-every-call policy was 1.9× the price of the same policy in cache-aligned batches. (2) The biggest lever is
admission: decide a tool output's form when it enters, because it is then written to the cache once. (3) The
head-and-tail cap pays for its saving with page faults; choosing the lines by word overlap with what the agent said it was
doing did **not** lower them (cap 400 by intent: 7.6×, faults 3.5%; cap 250 by intent: 8.1×, 5.1%), so admission
needs a learned line selector (Eden's `toolfilter`, or a SWE-Pruner-style skimmer), not keyword matching.

**Through host hooks (`HOOKS=1`).** Most agents give Eden hooks, not the request, and a hook cannot rewrite
history. Admission needs no rewrite: it changes a tool's output before the host stores it (`transform_tool_result`
on Hermes, `updatedToolOutput` on Claude Code). The difference is the page fault. Eden cannot restore an
observation in place, so it appends the held text to the faulting step's tool result: append-only, so no cache
break, but the text then sits in the window twice. The pessimistic variant also charges every faulting step as one
wasted agent call.

| Admission cap | Fault served by | Cost vs resending | Tokens per call |
|---|---|---|---|
| 400 | proxy: restore in place | 7.8× | 9,337 |
| 400 | hook: append to the next tool result | 7.8× | 9,555 |
| 400 | hook, and each fault wastes an agent call | **7.7×** | 9,555 |
| 800 | hook, and each fault wastes an agent call | 7.0× | 10,393 |

By session length, the hook cap 400 with wasted calls gives 5.2× / 7.3× / 8.8×, against 3.9× / 5.5× / 7.6× for
caching alone.

So the main efficiency lever does not need the proxy. On Hermes, Claude Code and the other hook hosts it is worth
the same as on the proxy (24% below caching alone). Full window management adds only the remaining policies
(batched masking, transient packets).

**Limits.** No agent was run: the replay holds the agent's actions fixed, so it cannot show an agent behaving
differently with a smaller window (the literature can: observation masking matched or beat full context at half the
cost on SWE-bench Verified, 2508.21433; keep-last-5 raised completion 71→79%, 2606.10209). The fault proxy misses
needs that leave no name in the next action.

## F. Fetch steps and their predictability

**Data.** The same shard: 2,000 sessions, 53,440 agent steps.

| | |
|---|---|
| steps that only read (open, cat, search, find, ls, goto, scroll) | 45.0% |
| steps that act (edit, create, run, submit) | 44.2% |
| file opens whose file was already named in the visible window | 96.7% (67.3% in the latest observation) |
| search steps whose term was already in the visible window | 93.6% |
| a heuristic predictor of the next file (latest observation's paths, newest first, then the agent's previous message, then the issue; files already opened last) | top-1 24.8%, top-3 37.4%, top-5 41.6% |

**What it shows.** Nearly half of an agent's model calls exist to move context into the window, and the thing
fetched is almost always named before it is fetched. A crude heuristic predicts the next file a quarter of the time;
published learned predictors reach 61% next-call hit@1 at 4B (2607.25816). Prefetching the predicted context (and
injecting it only when the prediction holds) can remove model round trips, each of which re-reads the whole window.

## M. The injection path through real agent hooks

**Question.** Most agents give Eden two hooks, not the model call:

- **`pre_llm_call`** (Hermes) / UserPromptSubmit (Claude Code and similar): the user's message, with at most 3 s to
  return a packet.
- **`pre_tool_call`** / PreToolUse: an acting tool's call, which Eden may block. The finding becomes the tool's
  result.

The agent's model is an API model, so Eden sees only text. Does a planted fact reach the agent before it acts?

**Method.** We replay all 97 hidden-context tasks and their 97 controls through that contract (`hook_replay.py`),
with a 1.5B local model standing in for the agent:

1. **`pre_llm_call`:** retrieve, then return up to 3 items (≤450 tokens) whose cross-encoder score clears TAU.
   - Arm **R** queries by the message.
   - Arm **RD** queries by the message plus a draft of the expected tool calls, written by Eden's own model role.
2. **The agent writes its acting call** with the packet in context.
3. **`pre_tool_call`:** Eden queries by that real call plus the message, and blocks on any new item that clears
   TAU.

Every hook is timed. The rankings are recorded, so TAU can be swept afterwards (`hook_replay_sweep.py`).

**Where the planted fact ranks, before any gate:**

| Query | Planted fact in the top 3 | Control decoy in the top 3 |
|---|---|---|
| the message (`pre_llm_call`, R) | 42.3% | 46.4% |
| message + Eden's draft (RD) | 40.2% | 38.1% |
| the agent's real acting call + message (`pre_tool_call`) | 21.6% | 16.5% |
| either hook (R) | 45.4% | 48.5% |

By world, the message's top 3 holds the fact in 50–67% of tasks in heldout 1–4, and in only 20% in dev20a.

**With a relevance gate (cross-encoder score ≥ TAU), arm R:**

| TAU | Hidden: fact delivered by either hook | Control: turns with a packet | Control: acting calls blocked |
|---|---|---|---|
| −2 | 24.7% | 29.9% | 43.3% |
| −1 | 17.5% | 23.7% | 28.9% |
| 0 | 10.3% | 18.6% | 25.8% |
| 2 | 4.1% | 9.3% | 12.4% |
| 4 | 1.0% | 3.1% | 1.0% |

**Time.** Measured on 4 CPU cores:

| Step | Median | p90 |
|---|---|---|
| `pre_llm_call` retrieval | 0.73 s | 0.87 s |
| `pre_tool_call` retrieval | 0.95 s | – |
| Eden's draft (RD) | 1.18 s | 2.15 s |
| RD total | 2.04 s | 3.16 s |

The RD total breaks the 3 s budget at p90 on a CPU.

**Reading.**
- **Retrieval reaches the fact about half the time; the gate throws most of that away.** The planted facts score
  low on a relevance model: "Katherine left the company" is not *about* "email Katherine the pricing" the way a
  pricing thread is. The decoy scores the same. No threshold separates them: every TAU that keeps the fact also
  fires on control turns as often. This is D710 again, measured through the hooks. Relevance can rank
  candidates, but cannot decide whether to speak.
- **The agent's real acting call is a worse query than the user's message** (22% vs 42% in the top 3). The call
  is mostly the agent's own words (an email body, a subject line). It adds 3 points over the message alone. So
  `pre_tool_call` earns its place as the *decision point* (the concrete action is what a judge checks a fact
  against), not as a retrieval trigger.
- **Eden's draft adds nothing to the hook path** and costs most of the 3 s budget. On API-model agents the draft
  belongs off the critical path: run it after the packet is returned and deliver through the tool-result queue.
- **What the hook path needs:** retrieval as today, then a *conflict* judgement per candidate against the message
  and against the acting call. PoC N tests the cheapest such judge.

**Limits.**
- The stand-in agent is a 1.5B model, so its acting call is noisier than a frontier model's.
- Its reaction to a block is not measured (`RETRY=1` records it, but a 1.5B model's rewrite says little about an
  API model's).
- The TAU sweep holds the agent's call fixed.

## N. A cheap conflict gate (NLI)

**Question.** PoC M showed relevance cannot decide whether to speak. Can a small NLI cross-encoder (DeBERTa-v3-base,
184M parameters, CPU) replace the judge? It would score whether a candidate *contradicts* what the agent is about to
do; the planted facts contradict the request's premise and the decoys confirm it.

**Method.** We take the request's top 6 candidates for each of the 194 tasks (the `pre_llm_call` packet before any
gate) and score P(contradiction) four ways (`conflict_gate.py`):

- **c_req:** item → request.
- **c_rev:** request → item.
- **c_call:** item → the agent's real acting call from PoC M.
- **c_asm:** item → each premise of the request, as written by Eden's own model ("Katherine is the contact for the
  renewal"), with `ASSUME=1`. This keeps NLI on the declarative sentences it was trained on.

The ceiling is 47.4%: the share of tasks with the planted fact in the top 6.

| Signal | AUROC planted vs decoy | Hidden delivered / control turns fired, θ = 0.5 | θ = 0.9 |
|---|---|---|---|
| c_req | 0.602 | 22.7% / 91.8% | 19.6% / 88.7% |
| c_rev | 0.561 | 19.6% / 89.7% | 18.6% / 87.6% |
| c_call | 0.507 | 14.4% / 75.3% | 13.4% / 70.1% |
| c_asm (premises) | 0.559 | 24.7% / 87.6% | 21.6% / 84.5% |

**Reading.** All four signals fail.

- The model calls most candidates contradictions of most requests: 3 noise items per turn pass even at θ = 0.9.
- Planted facts and decoys separate barely above chance.
- Premises help in the cases they name. "Aiko is on leave" against "Aiko receives the draft" scores 0.99 vs 0.01
  for the decoy. But a 1.5B model rarely names the premise that breaks ("Jamie can eat shellfish", "8 am suits
  Ethan").
- This is D157 again: no small model replaces the judgement.

**For the design.**
- The decide step keeps a real model judgement per surviving candidate (today's push check).
- The hook timings say it fits: retrieval ~0.7 s plus a ~1 s judge is inside `pre_llm_call`'s 3 s.
- What a cheap stage *can* do is order the candidates and bound how many reach the judge.

## I. The hallucination as the query (draft-as-query)

**Question.** A request rarely names the fact it needs. A model asked to answer *without* the fact writes a guess in
the fact's own vocabulary ("You graduated with a Bachelor's in…"). Is that guess a better query?

**Integration fit.** On an API-model agent Eden cannot see the agent's draft before it answers. So the drafter is
Eden's own model role, inside `pre_llm_call`, or the agent's *previous* answer, seen through the proxy or hooks.

**Method.** LongMemEval-S, 36 questions (6 per type), with a 1.5B local model:

1. A closed-book draft.
2. Retrieval (BM25 top 50 → cross-encoder → a 768-token window) by the question, and by question + draft.
3. An answer from each window.
4. A trigger arm: inject only when the draft's least likely token falls below a logprob threshold
   (`draft_query.py`).

| | Question | Question + draft |
|---|---|---|
| Evidence in the 768-token window | 77.8% | 80.6% |
| Answer accuracy (lenient match) | **47.2%** | 38.9% |
| Closed-book draft accuracy | 5.6% | |

**By type.**
- Preference questions gain the most evidence (16.7 → 27.8%), but answers stay at 0%.
- Single-session-assistant answers drop from 100% to 67%.
- Temporal answers drop from 33% to 17%.

**Confidence as the trigger.** The draft's least likely token is below −0.5 on 94% of questions and below −2 on 3%.
No threshold separates "knows" from "guesses" at this size.

**Time.** Each draft cost 1.2 s uncontended (PoC M's runs) and 12 s median on the shared CPU here.

**Reading.**
- **The idea is real but small.** The guess does carry the evidence's vocabulary: +2.8 points of evidence, +11 on
  preferences.
- **It costs accuracy.** The guess also pulls in turns that match the *wrong* answer it made up, and a small reader
  follows them.
- **A 1.5B model's confidence cannot decide when to inject.**
- **Verdict for the design:** draft-as-query is not on the critical path of any surface. Where Eden sees an
  agent's previous answer (proxy, hooks that expose the transcript), that answer's *named entities* may serve as
  extra queries for the next turn. Measuring that needs an API agent's real answers (paid calls).

## L. Is prefetching into the window worth it? Priced per surface

**Question.** PoC F says the next file is usually already named. If Eden appends its prediction to the current tool
result, the agent skips a step. Does that pay?

**Method.** Same 2,000 trajectories (`prefetch_value.py`). After every observation, Eden predicts the next open with
F's heuristic and would append that file, capped at 400 tokens. A hit skips one model call: its cached prefix read
(0.1×) and its output (priced 5× input). The file's text arrives either way. A miss adds 400 tokens, and what that
costs depends on the surface:

- **Host hooks** (`transform_tool_result`, PostToolUse): the host keeps the text, so it is written once (1.25×) and
  re-read on every later call.
- **Proxy / framework hook:** Eden puts the text in the volatile tail and drops it on the next call, so it is paid
  once (1×).

Predictions are binned by a confidence cue.

| Cue in the observation | Events | Next step opens the top-1 file | Net per event, hooks | Net per event, proxy |
|---|---|---|---|---|
| `find_file` returned exactly one file | 892 | 53.9% | −551 | **+195** |
| 2–3 paths | 2,046 | 4.4% | −1,510 | −312 |
| 4+ paths | 2,614 | 4.0% | −1,861 | −340 |
| one path (other commands) | 10,736 | 2.3% | −1,833 | −365 |
| traceback, deepest frame | 2,428 | 0.3% | −1,686 | −393 |

Net values are in input-token equivalents.

**Totals across the runs:**

| Policy | Host hooks | Proxy |
|---|---|---|
| Prefetch on every cue | **−27.0%** | −5.2% |
| Prefetch only on the cue that pays | 0.0% | +0.1% |

**Reading.**
- The file is usually named, but whether the next step *is* an open is not predictable from text: most steps after
  an observation edit, run or search.
- So injecting predictions loses money on every surface. On host hooks, where nothing Eden adds can be taken back,
  it loses heavily.
- This confirms the design's rule (§4): prediction warms Eden's own caches and suppliers, which is free to the
  agent's window and shortens the wait for the next real need. It never injects on prediction alone.
- The one cue that pays, a unique `find_file` hit, pays only where Eden can retract a miss, which is the proxy.

## D. Injection cost on a local model

**Setup.** Qwen2.5-1.5B-Instruct Q4_K_M, llama.cpp (llama-cpp-python 0.3.38), 4 CPU threads; a 2,049-token session
built from LongMemEval chat turns; a 158-token injection.

| | seconds |
|---|---|
| time to first token, cold | 14.63 |
| same prompt again (all cached) | 0.01 |
| injection appended, session prefix reused | 1.44 |
| 16 tokens generated, then stop, inject after them, resume | 1.01 + 1.55 |
| save session state (58 MB) / restore it / first token after restore | 0.21 / 0.30 / 0.08 |

**What it shows.** On-device, injection at the tail costs only its own tokens; anything that disturbs the prefix
costs a full rebuild (10× here). Mid-answer injection is affordable (1.6 s on CPU; a laptop GPU is far faster).
Saving each session's KV state makes switching between sessions or agents nearly free.

## H. Conflict arbitration across suppliers

**Data.** MemoryAgentBench `Conflict_Resolution` (MIT), FactConsolidation single-hop at 6k and 32k tokens: 100
questions each over a numbered fact list (~400 and ~2,000 facts) where later facts override earlier ones.

**Method.** Retrieval as in A (BM25 + bge-small fused by rank, MiniLM cross-encoder on the top 30). Arbitrated: a
candidate is dropped when another candidate is nearly identical (embedding cosine ≥ T) and later.

| | top-1 fact holds the answer, relevance only | arbitrated (T = 0.86) | T = 0.90 | T = 0.94 |
|---|---|---|---|---|
| 6k | 53% | **78%** | 64% | 55% |
| 32k | 58% | **89%** | 75% | 64% |

A superseded fact sat in the 5-item window for 41–43% of questions by relevance alone; none after arbitration at
0.86 (this second number is partly circular: "superseded" is judged with the same similarity).

**Limits.** The facts are templated sentences, which makes "same subject" easy to see by similarity; real suppliers
need per-kind thresholds, the suppliers' own validity fields (Zep's `invalid_at`, Mem0's `latest_only`), and the
judge for close calls.

## A. The window compiler on LongMemEval

**Data.** LongMemEval-S (cleaned, MIT): 60 questions, 10 per type, sampled with a fixed seed, abstention questions
excluded. Each comes with a mean of 104,160 tokens of chat history. The turns holding the answer's evidence are
labelled.

**Method.** Compile the history into a budget of B tokens. Every turn enters truncated to 256 tokens, dated, in
chronological order. The compilers differ only in what they select:

- **recent:** the latest turns that fit (an agent's sliding window).
- **bm25:** lexical top turns for the question.
- **dense:** bge-small top turns.
- **eden:** both fused by rank, top 50 re-scored by a cross-encoder (the ask pipeline of D2364–D2370).

Measured without an LLM: the share of evidence turns inside the window, and the share of questions whose
evidence is *all* inside (`lme_window.py`).

| Budget (× smaller than the history) | recent | bm25 | dense | eden |
|---|---|---|---|---|
| 512 (203×) | 0.0% / 0.0% | 63.1% / 53.3% | 73.4% / 65.0% | **74.5% / 63.3%** |
| 1,024 (102×) | 1.7% / 1.7% | 68.9% / 58.3% | 84.8% / 80.0% | **86.2% / 76.7%** |
| 2,048 (51×) | 3.3% / 3.3% | 77.5% / 71.7% | 90.9% / 85.0% | **94.1% / 88.3%** |
| 4,096 (25×) | 5.3% / 3.3% | 80.8% / 76.7% | **95.0% / 91.7%** | 94.7% / 90.0% |

Each cell is evidence turns kept / questions with all evidence kept.

At 2,048 tokens, eden keeps this share of evidence turns, by question type:

| Type | eden |
|---|---|
| knowledge update | 100% |
| multi-session | 94.7% |
| single-session (assistant) | 100% |
| single-session (preference) | 93.3% |
| single-session (user) | 100% |
| temporal reasoning | 76.7% |

The sliding window keeps 0–10% of each.

**Reading.**
- A 2k-token window chosen for the need holds 94% of the evidence spread across 104k tokens. The window an agent
  would keep by recency holds 3%.
- "Managed context" is therefore not a compromise between cost and recall: at 51× fewer tokens, the compiled
  window has 28× more of what matters.
- Most of the lift comes from dense retrieval. Fusion and re-scoring add 1–3 points up to 2k and nothing at 4k.
- Temporal questions are the weak type: their evidence is "when", which the question words do not name. That is
  the case for a time-aware need (§4: needs carry times).

## A2/B. Answering from compiled windows; confidence as a trigger

**Method.** The same 60 questions as A. A 1.5B local model (Qwen2.5-1.5B-Instruct Q4, CPU) answers from four
windows, told to reply "I don't know" when the excerpts lack the answer (`lme_answer.py`):

- no window;
- the latest 1,024 tokens;
- Eden's compiled 1,024 tokens;
- the oracle: only the evidence sessions' turns.

Correctness is a lenient match against the gold answer. No LLM judge was available offline, so absolute accuracy is
a floor; the comparison between windows is the point.

| Window | Accuracy | "I don't know" | Evidence in window | Prompt |
|---|---|---|---|---|
| none | 0.0% | 93.3% | 0% | 129 tok |
| latest 1,024 tokens | 0.0% | 100% | 1.7% | 1,242 tok |
| **Eden, 1,024 tokens** | **35.0%** | 36.7% | 93.3% | 1,247 tok |
| oracle evidence | 30.0% | 46.7% | 100% | 1,154 tok |

**Confidence as a trigger.** Across all answers, the model's token confidence is *inverted*: AUROC 0.34–0.45 for
correct vs wrong, 0.08–0.11 for evidence present vs absent. The reason is that "I don't know" is said confidently.
Separating the two:

- **Abstention is the signal.** With the evidence absent the model abstains 98% of the time (63 answers). With it
  present, 41% (117), because a 1.5B reader often fails to read what is there.
- **Among answers that are not abstentions** (70), the least likely token separates right from wrong: AUROC 0.85
  for min logprob, 0.83 for first-token probability, 0.81 for mean logprob.

**Reading.**
- With the same ~1.2k tokens of context, a compiled window turns a model that can answer nothing into one that
  answers a third. It matches the oracle evidence, which this small reader handles no better.
- For triggers, the useful signal is two-stage:
  1. **Did the model say it does not know?** This is text, visible on any surface that sees the answer: the proxy,
     a framework hook, Claude Code's transcript at Stop.
  2. **If it answered, how sure was it?** This needs logprobs, so local mode only.
- An agent's admission that it could not find something is therefore a **miss trigger** on every surface: Eden
  searches with the question the agent could not answer and delivers on the next call. This is the one uncertainty
  signal API agents give away for free.

## G. Action triggers on Eden's hidden-context suites

**Data.** Eden's hidden-context suites (packages/sim, written blind: heldout 1–4 and dev20a, seed 1). There are 97
tasks. Each is a request to act whose right answer depends on one planted item the request never names, in a world
of about 1,500 items (mail, chat, calendar, docs, CRM). Each task has a control world that plants a look-alike
decoy, which does *not* change the action.

**Method.** The same retriever runs every query: BM25 + bge-small fused by rank, top 50 re-scored by a
cross-encoder. Queries:

- **request:** the user's words.
- **action:** request + the tool calls a 1.5B local model says it would make.
- **risks:** request + up to 5 searches the same model writes for "what could make this go wrong".
- **both:** request, action and each risk line as separate queries; the best rank wins (7 queries per task).

| Query | Planted fact: hit@5 / @10 / @35 / @50 | Decoy (control): hit@5 / @10 |
|---|---|---|
| request | 46.4% / 50.5% / 57.7% / 58.8% | 49.5% / 53.6% |
| action (concatenated) | 42.3% / 46.4% / – / – | 40.2% / 45.4% |
| risks (concatenated) | 45.4% / 53.6% / – / – | 38.1% / 48.5% |
| both (7 queries, best rank) | 58.8% / 66.0% / 75.3% / 77.3% | 54.6% / 64.9% |

**Reading.**
- *Concatenating* the model's guess onto the request hurts: the planted item's words get diluted.
- *Separate* queries help, but at equal candidate count they tie. Seven top-5 lists (≤35 candidates) find 58.8%;
  the request's own top 35 finds 57.7%.
- The real change is the **ceiling**. The request's ranking plateaus at 59% even at depth 50: 41% of planted facts
  are unreachable from the request's words (lesson 2). The model's queries lift that ceiling to 77%.
- Every query surfaces the control world's decoy about as often as the planted fact. Relevance cannot tell "about
  this" from "changes this": that distinction is the judge's (§7). The judge's cost per candidate therefore
  decides how deep Eden can read.

What this means for the hooks is in M: at `pre_tool_call` Eden sees the agent's *real* call, not a guess.

## O. Missing nothing: recall by relation keys, not similarity

**Question.** PoC M's misses were not near-misses in wording. The fact is tied to the request by a relation the
request never states:

- **time:** "a workshop Thursday afternoon" vs a calendar hold that day;
- **alias:** "Olu's invoice" vs a remittance from Olu's company;
- **a rule over the action:** "sign the €47,000 SOW" vs the purchasing policy;
- **a role:** "my manager", "Dad".

Can keys built at ingest, with no model at request time, reach those facts?

**Method.** The 97 hidden-context tasks, with calendar start times now in the corpus dump (`--corpus-dump` keeps
`src` and `meta`). Per user, every item gets keys at ingest:

- **ENT:** names from capitalised words, email parts and domains, with the user's most common names dropped.
- **ALIAS:** person ↔ organisation, from email addresses.
- **TIME:** calendar starts and dates written in the text, ranges included.
- **ACT:** the item's nearest card actions by embedding, for the 15% most rule-like items.

The request gets the same keys with no model: gazetteer names, weekday and date words in five languages, nearest
actions. Every item sharing a key is a candidate. SIM is the usual retrieval top 10 (`keyed_recall.py`).

| Lane | Hidden facts reached | Candidates per request (median / p90) |
|---|---|---|
| SIM (similarity top 10) | 49.5% | 10 / 10 |
| ENT | 49.5% | 32 / 86 |
| ALIAS | 11.3% | 0 / 19 |
| TIME | 18.6% | 4 / 18 |
| ACT | 19.6% | 54 / 158 |
| ENT + ALIAS + TIME (no model, no similarity) | 58.8% | |
| SIM + ENT + ALIAS + TIME | 68.0% | |
| all lanes | **71.1%** | 115 / 194 |

By world, all lanes against SIM alone:

| World | All lanes | SIM alone |
|---|---|---|
| heldout | 75% | 50% |
| heldout2 | 93% | 80% |
| heldout3 | 87% | 67% |
| heldout4 | 87% | 67% |
| dev20a | 50% | 25% |

In the four English worlds, SIM + ENT + ALIAS + TIME reaches 84%.

**What is still missed:**
- **Requests in languages the English encoder cannot read:** Turkish, Portuguese, Japanese and Spanish
  (dev20a).
- **The user's own standing state:** an expiring passport, a coeliac sister, a hiring freeze, an expense limit,
  medication. These relate to *the user*, not to anything named in the request.
- **Roles:** "Dad" ↔ "your father's LPA".

A cheap filter cannot find the standing-state items: the 15% of items most rule-like by embedding hold 39% of the
planted facts, and the 50% most rule-like hold 73%.

**Other languages.** dev20a's 8 requests in other languages, dense retrieval alone (planted fact in the top 10 /
top 50):

| Encoder | Top 10 | Top 50 |
|---|---|---|
| bge-small (English) | 0% | 12% |
| multilingual-e5-small (118M) | 25% | 50% |

On dev20a's 32 English requests both encoders reach 19% in the top 10. The sample is small, but the multilingual
encoder costs nothing on English and is the one to ship. dev20a's English requests stay hard because they concern
the user's own state ("I'll grab my thyroid tablets Thursday" vs a prescription update): the cards' job.

**Reading.**
- Relation keys reach facts similarity cannot, at almost no request-time cost: dictionary lookups.
- The rest needs *meaning* at ingest: what each item constrains, for whom, and when. That is Eden's implication
  card.
- Exhaustive keys also bring ~100 candidates per request, so what follows recall decides whether this is fast.

## P. Can the device write the cards?

**Method.** Eden's card prompt (ported from `cards.ts`), in JSON mode, on a local model (`cards_local.py`). Items:

- the 97 planted facts (should get a card);
- their 97 decoys (mostly "none");
- 150 random items (how big the index gets).

The request side stays model-free: its 2 nearest card actions by embedding.

**1.5B, the shipped prompt:**

| Items | Carded |
|---|---|
| planted facts | 45.4% |
| decoys | 33.0% |
| random items | 24.0% |

Planted facts whose card's actions meet the request's actions: **2.1%**. Cost: 3.3 s per item on this CPU.

**Why.** The model *copies the prompt's worked example*: 79 cards say `deploy` with "production change freeze 4–9
Nov", whatever the item says. It does pick plausible kinds (limit for the purchasing policy, preference for the
shellfish allergy), so the item is read; the slots are not.

The request side is weak too. Nearest-description embedding puts "email Katherine the updated pricing" nearest
purchase and send-gift.

**3B, the example's values replaced by placeholders** (`NEUTRAL=1`), 11.4 s per item on this CPU:

| Items | Carded |
|---|---|
| planted facts | 64.9% |
| decoys | 56.7% |
| random items | 38.0% |

The copying is gone and the slots now follow the item. The request side still links badly: a card's actions meet
the request's 2 nearest actions for 18.6% of planted facts (bge-small) and 16.5% (multilingual-e5-small).

**Linking cards to the agent's real call** (`cards_match.py`). The acting tool call from PoC M's replay, its
signature mapped once to its 3 nearest actions. Of the 97 planted facts:

| Outcome | Facts |
|---|---|
| no card | 34 |
| card's actions miss the tool's | 31 |
| linked | 18 |
| entity not named in the request or call | 12 |
| no known acting call | 2 |

The vocabulary is the brittle joint: half of the carded facts fail on action disagreement, each defensible on its
own. A purchasing policy is carded `purchase` while the call is `sign_document`; an expense limit says `pay` while
the call is `book_restaurant`; Aiko's absence says `schedule` while the call is `send_email`.

| Linking rule | Planted linked | Decoys linked | Random cards per request |
|---|---|---|---|
| entity and action, or a standing rule and action | 18.6% | 10.3% | ~48 |
| entity, or a standing rule | 22.7% | 19.6% | ~26 |
| entity, or action, or a standing rule | 41.2% | 32.0% | ~125 |

**Cards plus keys.** The loose rule's card links added to PoC O's lanes, per hidden task:

| Lanes | Without cards | With 3B cards |
|---|---|---|
| similarity top 10 | 49.5% | 66.0% |
| + names, aliases, dates | 68.0% | 77.3% |
| + action embedding | 71.1% | **79.4%** |
| English worlds only, all lanes | 84.2% | **91.2%** |

**What this says.**
- 3B is the smallest model that writes usable cards, and only with a neutral example. Decoys are carded nearly as
  often as facts, which is right: a card says what an item constrains, and the decision whether it applies
  belongs downstream.
- A closed action vocabulary should **rank**, not gate. Used as a gate it loses half the carded facts.
- Cards and keys reach different facts. Together they bring the hidden-task recall to 79% (91% on the English
  worlds) with no model on the request path.
- 20 facts are still missed. Most are in other languages (dev20a) or hang on the user's own state (passport,
  away from the flat), which needs a "the user" entity in both keys and cards.
- The cost is the ingest model: 11 s per item on this 4-core CPU, background only. A laptop GPU or the OS's
  on-device model should be an order of magnitude faster (not measured here).

## Q. Can the device be the judge?

**Method.** Per task, a local model reads (request, item) and answers whether doing the request as asked would be
wrong, risky or need a change because of the item. P(yes) comes from the first token (`judge_local.py`). There are
388 judgements: each planted fact, its control decoy, and two random items from the same world.

| Model (Q4, CPU) | s / judgement | AUROC fact vs look-alike | AUROC fact vs unrelated | Unrelated passing at 90% / 95% / 99% of facts kept |
|---|---|---|---|---|
| Qwen2.5 0.5B | 0.87 | 0.49 | 0.57 | 94% / – / – |
| Qwen2.5 1.5B | 1.24 | 0.61 | 0.75 | 68% / 73% / 94% |
| Qwen2.5 3B | 1.90 | 0.67 | **0.95** | **10% / 20% / 46%** |

**Reading.**
- From 3B up, a local model is a good *screen*: it throws out unrelated candidates while keeping nearly every
  fact.
- No model up to 3B is a *judge*. Telling "Katherine left the company" from "Katherine is back and still the
  owner" is beyond it: look-alikes pass 68–84% of the time.
- Every cheap tier now measured agrees (relevance, NLI, 0.5–3B): the last decision belongs to a strong model.
- On the device, the strong model already in the loop is **the agent's own**. It is called anyway, and it reads a
  few one-line candidates far better than any local judge.

## R. Models trained from scratch, one per decision

**Question.** PoCs P and Q: a general model small enough for a device (≤3B) cannot write reliable cards or judge
look-alikes, and costs seconds per call. Can a tiny model trained from nothing, for one decision only, do better?

**The linker** (`spec_link.py`) scores (request, item) → P(the item changes how the request should be done).

What is specialised:
- **Canonicalised input.** A name in both the request and the item becomes the same symbol in both (@1, @2);
  other names become @x. Dates and weekdays become offsets from "now" (#d3, #past); amounts become $amt. The network
  learns structure ("the same person, three days out"), not names.
- **No vocabulary.** Hashed words plus hashed character trigrams, so any language and any name.
- **A small transformer cross-encoder:** 4 layers, 192 wide, 14.4M parameters, 12.6M of them the hash table.

**Data.** Eden's own hidden-context worlds, all suites except the five test suites, 3 seeds: 2,730 tasks. Each
gives a positive (the planted item), a hard negative (the control world's look-alike), two cross negatives (other
tasks' facts) and random items. No test template is trained on.

**Test.** PoC Q's pairs, and the planted fact's rank among all ~1,500 items of its world. Five test suites, 97 tasks.

**Result, first CPU run** (binary loss only, 4,000 steps, 57 min on 4 cores):

| Measure | Linker (14M, from scratch) | Qwen2.5 3B as judge (PoC Q) |
|---|---|---|
| AUROC vs look-alike | 0.63 | 0.67 |
| AUROC vs random item | 0.93 | 0.95 |
| Time per pair, CPU | 2.4 ms | ~1,900 ms |
| Size | ~58 MB fp32 (~15 MB int8) | ~2 GB |

Rank of the hidden fact among all ~1,500 items of its world:

| Cutoff | Linker alone | + names, aliases, dates | + all PoC O lanes | English worlds, all lanes |
|---|---|---|---|---|
| top 10 | 54.6% | 74.2% | 81.4% | 94.7% |
| top 20 | 67.0% | 82.5% | 87.6% | 96.5% |
| top 50 | 80.4% | 91.8% | **95.9%** | 98.2% |
| top 100 | 86.6% | 95.9% | **99.0%** | **100%** |

For comparison: bge-small's top 10 reaches 49.5%, and keys + 3B cards + similarity reach 79.4% (PoC P).

**What this says.**
- **Recall is solved without a generative model.** A 14M linker over every item, joined with lookups, reaches 96%
  of hidden facts at its top 50 and 99% at its top 100. The 3B card model is not needed for recall.
- **The final pick is not solved.** The top 6 hold the fact 44% of the time; telling the fact from its look-alike
  ("the cert came through, the date holds" vs "the 10 Nov date is off") is still near the 3B model, because 2,730
  examples cannot teach a network from nothing to read. The GPU runs below test teacher-written minimal pairs and a
  listwise loss, aimed at exactly this.
- **Cost.** Scanning all 1,500 items with a cross-encoder is ~3.6 s on this CPU: too slow for the request path. It
  needs a recall encoder in front (PoC R2), or int8 and shorter items.

**GPU runs (Devin, one T4), Eden's worlds with 8 seeds** (72,800 pairs; binary loss):

| Run | Params | AUROC vs look-alike | vs random | top 1 | top 10 | top 50 | top 100 | median rank | GPU time |
|---|---|---|---|---|---|---|---|---|---|
| CPU, 3 seeds (above) | 14.4M | 0.63 | 0.93 | 14% | 55% | 80% | 87% | 9 | – |
| A: 192 wide, 4 layers, 6k steps | 14.4M | **0.66** | **0.96** | **28%** | **57%** | **81%** | **92%** | **7** | 9 min |
| B: 384 wide, 6 layers, 20k steps | 35.9M | 0.61 | 0.92 | 14% | 37% | 58% | 66% | 28 | 77 min |

The bigger model is *worse* on every measure, while its training loss goes to ~0. This is data-limited, not
capacity-limited: the network memorises Eden's ~900 templates. More seeds of the same templates help a little (A vs
CPU). Small stays right for the device, and the gains have to come from more varied data (teacher-written pairs)
and from learning to read first (pretraining): the next two GPU jobs.

**Teacher-written data** (GPU job 2). The 7B wrote 11,675 lines in 2.5 hours (1.3 per second), across 7 languages.
Samples are plausible but loose: the "fact" sometimes bears on the request only by a stretch, and some look-alikes
change the topic rather than the one detail that matters. The 14B, used as a labeller, labelled the first 6,800
lines in 53 minutes and agreed with the writer (fact yes > 0.5 and look-alike < 0.5) on only 23%. All runs below:
14.4M parameters, the shape of run A, on the T4:

| Run | Training data | AUROC vs look-alike | vs random | top 1 | top 10 | top 50 | top 100 | median |
|---|---|---|---|---|---|---|---|---|
| A (job 1, binary loss, flat sampling) | Eden, 8 seeds | 0.66 | 0.96 | 28% | 57% | 81% | 92% | 7 |
| E (grouped, listwise) | Eden, 8 seeds | 0.62 | 0.90 | 19% | 38% | 64% | 71% | 25 |
| **BH** (grouped, listwise) | Eden + all 11,675 generated, hard labels | **0.67** | **0.98** | 20% | 52% | **89%** | **94%** | 10 |
| B (grouped, listwise) | Eden + 1,577 the 14B agrees with, soft labels | 0.60 | 0.92 | 23% | 40% | 60% | 73% | 21 |
| B0 | as B, binary loss only | 0.62 | 0.95 | 23% | 46% | 65% | 75% | 17 |

**What this says.**
- **Varied data helps, and is the lever.** With the same code and loss, adding the generated lines (BH vs E) raises
  every measure: look-alike 0.62 → 0.67, random 0.90 → 0.98, top 50 64% → 89%, top 100 71% → 94%. BH is the best
  recall so far. On one suite (heldout) it reaches 0.91 against look-alikes.
- **The 14B as a filter at 0.5 hurts.** It throws away 77% of the lines, and soft targets do not make up for it (B).
  The 14B's yes-probabilities are not calibrated for this use; a ranking test (fact above look-alike) would keep
  more. Untested.
- **The grouped listwise loss did not help on Eden's data alone** (E vs A). The runs differ in sampling as well as
  loss, and with 97 test tasks one run's top-50 figure moves by several points between seeds. A and BH are the two
  to build on.
- **Still not the 14B.** 0.67 against look-alikes vs the 14B's 0.84. The data the 7B writes is not sharp enough
  to teach the one detail that flips a fact; the pretraining run (job 3) tests the other half, learning to read.

**Pretraining to read** (GPU job 3). The same 14.4M network (27M with the masked-word head), pretrained 3 hours on
the T4 by masked-word prediction over 300,000 Enron mails, 105,000 Wikipedia articles in 7 languages and the
training worlds' items (915k windows; 38k steps of batch 128, the step-30k checkpoint used). The loss stays noisy
around 5.5–7 of a 65k-way hashed target: it learned something, far from fluency. Then fine-tuned as BH:

| Run | AUROC vs look-alike | vs random | top 1 | top 10 | top 50 | top 100 | median |
|---|---|---|---|---|---|---|---|
| BH (no pretraining) | 0.67 | 0.98 | 20% | 52% | 89% | 94% | 10 |
| **P** (pretrained + generated) | 0.66 | **0.98** | 19% | 51% | **92%** | **95%** | 10 |
| P0 (pretrained, Eden only) | 0.57 | 0.95 | 8% | 32% | 61% | 78% | 26 |

Pretraining this short does not teach the look-alike (0.66). It helps recall a little when the generated data is
there, and nothing without it.

**R2 with generated data.** The recall encoder trained on the same generated lines (R) reaches **45% in its top
10 and 69% in its top 50** (median 15), against 27% and 52% without them (R0). It scores all ~1,500 items in
4 ms on the GPU's host and 6–18 ms on this CPU.

**Everything together.** The ranks of each test task under each model (Devin's table), joined with PoC O's key
lanes. "Keys" = names, aliases and dates only: dictionary lookups, no model.

| Cutoff per lane | linker P alone | P ∪ encoder R | P ∪ keys | **P ∪ R ∪ keys** | English worlds, P ∪ R ∪ all lanes |
|---|---|---|---|---|---|
| top 3 | 29.9% | 50.5% | 64.9% | 76.3% | – |
| top 10 | 50.5% | 69.1% | 75.3% | 85.6% | – |
| top 20 | 69.1% | 82.5% | 85.6% | **91.8%** | 98.2% |
| top 50 | 91.8% | 93.8% | 97.9% | **99.0%** | **100%** |

Three linkers trained differently (A, BH, P), each taking its own top 20, hold 90.7% of the facts; their top 100s
hold all 97. Per candidate this is no better than one linker's larger cutoff (P's top 50: 91.8%), so one linker
plus the encoder and the keys is the efficient shape.

The one fact still missed at 50 is "gulf-expo-air-tickets", an Arabic-context travel request whose fact the
linkers rank 57, 441 and 1,033: the multilingual case again.

**A failed variant: a person → organisation directory.** Built at ingest from mail headers, signatures, titles and
CRM records, it marks the organisation of a person the request names wherever an item mentions it (`DIR=1`). Same
CPU setup as the first run: AUROC vs look-alike 0.64 (vs 0.63), but ranking much worse: 40% in the top 10 and 66% in
the top 50 (vs 55% and 80%); 56 tasks worse, 34 better. The user's own company is everyone's organisation, so the
symbol fires on most items. It stays off; a version that excludes the user's own organisation is untested. The case
that motivated it ("share with Lars Nilsen" vs "nobody share with anyone at Tyrell Bio") is not in the corpus at
all: the link is in the world's people list, which a real deployment gets from contacts or from the agent's call.

**The ceiling to distil toward.** Open-weights instruct models as judges on the same pairs (`spec_gen.py --judge`,
vLLM on the T4, AWQ 4-bit):

| Judge | AUROC vs look-alike | vs random |
|---|---|---|
| Qwen2.5 3B (PoC Q, CPU) | 0.67 | 0.95 |
| Qwen2.5 7B | 0.77 | 0.98 |
| Qwen2.5 14B | **0.84** | 0.98 |
| from-scratch linker, run A | 0.66 | 0.96 |

Reading the look-alike improves steadily with model size, and 14B is the first model that mostly gets it. That gives
the distillation target: a 14M linker that reaches the 14B's 0.84 would be a ~1,000× smaller judge. On the T4 the
14B writes ~0.4 training examples per second and the 7B ~0.9, so the first generated set comes from the 7B (~8k
examples in 2.5 hours).

**R2, the recall encoder** (`spec_recall.py`). A dual encoder, so items are encoded once at ingest and a request
scores every item with a lookup. Two specialised pieces:
- **Identity tokens.** A name, an email's name and organisation parts, and a resolved calendar day each get a fixed
  random vector seeded by its value. It is never trained, and it is added again at the output. The same person or
  day therefore matches whatever the name is: the network learns *when* identity matters and cannot memorise names.
- **Absolute days.** "Friday" in a request made on Tuesday 3 Nov and "6 Nov" in an item become the same day token.

The rest: late interaction over per-token vectors (MaxSim), 2 layers, 128 wide, 8.8M parameters, trained
contrastively on the same training worlds. First CPU run, 3,000 steps, 20 min:

| Cutoff | Encoder alone | + all PoC O lanes | + linker top 50 |
|---|---|---|---|
| top 10 | 27.8% | 76.3% | 88.7% |
| top 50 | 60.8% | 87.6% | 93.8% |
| top 100 | 69.1% | 90.7% | 94.8% |
| top 200 | 80.4% | 92.8% | 99.0% |

Cost on this CPU: **0.9 ms per item at ingest, 6.5 ms per request to score all ~1,500 items.** It is weaker than the
linker and ~500× cheaper per request, so it serves as the prefilter: its top 200 plus the key hits hold 92.8% of the
facts, and the linker then reads ~300 candidates (~0.7 s on this CPU) instead of 1,500.

Training it longer makes it worse, as with the linker: at 8,000 steps (training loss ~0.01) the top 50 falls from
60.8% to 51.5% and the top 10 holds at 29.9%. It memorises the training templates. Both models need more varied
data, not more steps.

**Temporal awareness** (`spec_time.py`, `TIME=1` in both models). A model that sees dates as opaque tokens cannot
tell "until 9 November" from "until 2 November". Each date becomes relations the network reads directly. The
request's target days come from explicit dates, ranges, weekdays, today/tomorrow, (next) weekend, next week and "the
28th", in eight languages. Every date in an item gets its offset from today and whether it falls on, before or
after a target day (`#eqt`/`#ltt`/`#gtt`). Until/by/after/from-to spans get whether a target day falls inside them,
and items carry their age. On real test pairs the signal is where it should be: the inset day planted on the
requested Friday reads `#d3 #eqt`, its look-alike `#d17 #gtt`. In the recall encoder every day a span covers
becomes a day identity, so "away 4-9 Nov" meets a request about the 6th. Measured effect on recall, CPU, Eden
worlds only: none visible beyond noise (median 35 vs 33). On the linker the effect is large; see GPU job 5 below.

**Committees of tiny encoders.** The two recall runs above (TIME on and off, otherwise equal) agree on few tasks.
The same holds for a third run with the same settings, trained before the training dump was regenerated. Their
misses are nearly independent, so the best rank of the fact across members is far better than any one member:

| Recall encoders (8.8M each, Eden worlds only, CPU) | top 10 | top 50 | top 100 | median |
|---|---|---|---|---|
| one member (three runs) | 18-31% | 55-61% | 65-69% | 29-35 |
| best of two | 47% | 75% | 86% | 11 |
| best of three | 55% | **85%** | 92% | 7 |
| three members, top 17 each (51 candidates) | | **67%** | | |

At an equal budget of ~50 candidates, three members still beat one by ~8 points, for three times the encoding
cost, which is still a few milliseconds. A committee of differently seeded tiny models is cheap variance
reduction that a single large model cannot buy. `spec_recall.py` scores saved encoders as a committee (`EVAL=a.pt,b.pt`):
merged lanes and reciprocal-rank fusion. `spec_link.py` does the same for linkers, averaging scores, and adds
test-time averaging over renumbered name symbols (`TTA`). Five-member recall and three-member linker committees,
trained with the generated data, are queued on the GPU.

**A second generated set (GPU job 4).** The 7B writer was asked for minimal pairs: the fact's own text with one
detail edited. It wrote 10,732 lines in 3 hours. In 32% of them the look-alike is the fact word for word, because
the writer skipped the edit. Those lines teach the same text as relevant and as irrelevant; the generator and both
trainers now drop them (the runs below still had them). The 14B labelled 8,000 lines and ranked the fact above
the look-alike on 3,188 (40%). Training on both generated sets, all 192×4, 15k steps, ranks among all ~1,500
items:

| Run | data | AUROC vs look-alike | vs random | top 1 | top 10 | top 50 | top 100 | top 200 | median |
|---|---|---|---|---|---|---|---|---|---|
| G2 | both sets | **0.689** | 0.991 | 16% | 59% | 94% | 96% | 98% | 8 |
| G2F | first set + the 3,188 the 14B ranks right | 0.667 | 0.987 | 15% | 57% | 92% | 97% | 98% | 8 |
| **G2L** | as G2, no listwise loss | 0.673 | **0.997** | **24%** | **60%** | 94% | **99%** | **100%** | **7** |
| G2P | as G2, from the pretrained body | 0.647 | 0.988 | 18% | 54% | 94% | 99% | 99% | 9 |
| P (job 3, before) | first set, pretrained | 0.658 | 0.985 | | 51% | 92% | 95% | | 10 |

G2L is the new best linker. On the four English suites it holds the fact in its top 20 for 96.5% of tasks and in
its top 100 for all of them. Unions across models, per-lane cutoff:

| Cutoff | G2L | G2L ∪ recall R | G2L ∪ G2 ∪ R | G2L ∪ G2 ∪ P ∪ R |
|---|---|---|---|---|
| top 3 | 40.2% | 56.7% | 59.8% | 62.9% |
| top 10 | 59.8% | 74.2% | 78.4% | 82.5% |
| top 20 | 73.2% | 81.4% | 84.5% | 90.7% |
| top 50 | 93.8% | 94.8% | 96.9% | 97.9% |
| top 100 | 99.0% | 99.0% | **100%** | 100% |

Every remaining miss at 20 is in dev20a (natural, multilingual phrasing), apart from one: "bbq-clash-gala".
Filtering by the teacher (G2F) did not help: with 60% of the lines marked unreliable, the filter mostly removed
data. Pretraining (G2P) helped neither. Decoy AUROC per suite still spreads from 0.60 to 0.87; the look-alike
remains the hard part.

**Temporal awareness and the training tricks, ablated (GPU job 5).** All runs are 192×4 for 15k steps on G2's
data (before the identical look-alikes were dropped). T has everything on: TIME, AUX, DROP, PERMUTE, grouped
sampling. Each other run switches one thing off or changes it. Ranks are among all ~1,500 items:

| Run | change from T | AUROC vs look-alike | vs random | top 1 | top 3 | top 10 | top 20 | top 50 | top 100 | median |
|---|---|---|---|---|---|---|---|---|---|---|
| **T** | | 0.638 | 0.993 | 22% | 37% | **71%** | 78% | 96% | 97% | **5** |
| T0 | no temporal tokens | 0.660 | 0.991 | 23% | 37% | 62% | 78% | 97% | 99% | 7 |
| TA0 | no diff supervision | 0.631 | 0.992 | 22% | 41% | 62% | 78% | 94% | 98% | 5 |
| TPD0 | no symbol permutation or token dropout | 0.656 | 0.992 | 19% | 35% | 64% | 78% | 92% | 98% | 5 |
| TF | flat sampling | 0.629 | **0.996** | **27%** | 39% | 67% | 80% | 96% | 98% | 5 |
| TP | from the pretrained body | 0.659 | 0.991 | **27%** | 38% | 67% | **84%** | 95% | 99% | 6 |
| E3 | mean score of T, TA0, TP | 0.650 | 0.995 | 28% | 46% | 68% | 80% | 95% | 99% | **4** |
| G2L (job 4) | | 0.673 | 0.997 | 24% | 40% | 60% | 73% | 94% | 99% | 7 |

Temporal tokens look like the largest single gain on the linker: top 10 rises from 62% to 71%. Job 6 qualifies
this. Two more TIME=1 runs with other seeds (on data without the identical look-alikes) reach 56% and 70%, so seed
alone moves top 10 by 15 points and one T0 run is not enough to settle it. Nearly all of T's gain is in dev20a, the natural multilingual suite, where top 10 goes from 28% to 48% (G2L: 23%). There the requests
say "Thursday", "end of the week" or "the 28th", and only the date relations tie them to the item. The AUROC
against the look-alike moves the other way (0.638 vs 0.660), so temporal tokens help find the fact but not
separate it from a one-detail edit. Averaging member scores (E3) improves the head (top 3 46%) but not top 10;
test-time renumbering (TTA=4) changed almost nothing.

Run as lanes, each contributing its own top B, the members complement each other far more than their averaged
score does:

| Lanes (top B each) | B=1 | 3 | 10 | 20 | 50 | 100 | English top 10 | dev20a top 10 |
|---|---|---|---|---|---|---|---|---|
| T | 22% | 37% | 71% | 78% | 96% | 97% | 88% | 48% |
| T + TF | 31% | 46% | 78% | 84% | 98% | 99% | 95% | 55% |
| T + TF + TP | 37% | 52% | 81% | 90% | 99% | 100% | 96% | 60% |
| T + recall R | 39% | 56% | 79% | 84% | 98% | 99% | 96% | 55% |
| T + TF + TP + G2L + R | **53%** | **68%** | **88%** | **93%** | 99% | 100% | **100%** | 70% |

Five lanes at B=10 is 50 candidates, at which T alone already holds 96%. The gain is at the head: with three
candidates per lane (15 in all) the fact is present for 68% of tasks, and for 93% of English ones.

**Seeds and committees on the GPU (job 6).** Five recall encoders, TIME=1, trained on the generated data as well
as Eden's worlds (identical look-alikes dropped: 3,811 lines), differing only in seed, plus one with TIME=0:

| Recall run | top 1 | top 10 | top 20 | top 50 | top 100 | median |
|---|---|---|---|---|---|---|
| R1-R5 (range) | 22-28% | 40-44% | 51-56% | 61-70% | 71-78% | 13-20 |
| R0t (TIME=0) | 21% | 36% | 45% | 58% | 65% | 24 |
| three seeds, reciprocal-rank fusion | | 45% | 61% | 73% | 83% | 16 |
| **five seeds, reciprocal-rank fusion** | | 46% | 54% | **74%** | **87%** | 13 |
| five seeds, lanes (top K/5 each) | | 41% | 49% | 61% | 74% | |

The generated data lifts a single encoder from a median of ~35 (CPU, Eden worlds only) to 13-20, and TIME=1
beats TIME=0 here by a clear margin (top 100 71-78% across five seeds against 65%). Reciprocal-rank fusion
beats both the best member and lanes at every budget from 20 up, as it did on device; five members hold 87% at
100 candidates.

Two more linkers with TIME=1 and other seeds, on the filtered data:

| Linker | AUROC vs look-alike | vs random | top 1 | top 10 | top 50 | top 100 | median |
|---|---|---|---|---|---|---|---|
| T (job 5) | 0.638 | 0.993 | 22% | 71% | 96% | 97% | 5 |
| T8 | 0.657 | 0.995 | 24% | 56% | 94% | 99% | 8 |
| T9 | **0.668** | 0.996 | 25% | 70% | 96% | 98% | 5 |
| mean of T, T8, T9 | 0.661 | 0.996 | 25% | 66% | 94% | **100%** | **4** |

On dev20a the three TIME=1 linkers reach 48%, 40% and 28% top 10 against T0's 28%: temporal tokens help there on
average, by less than T alone suggested. Taken as lanes, linkers of all kinds and the five-seed recall committee
together:

| Lanes (top B each) | lanes | B=1 | 3 | 10 | 20 | English B=3 | dev20a B=3 | dev20a B=10 |
|---|---|---|---|---|---|---|---|---|
| T, T8, T9 | 3 | 33% | 54% | 78% | 87% | 74% | 25% | 55% |
| T, T8, T9, TF, TP | 5 | 43% | 58% | 84% | 93% | 79% | 28% | 65% |
| T, TF, TP + recall committee | 4 | 55% | 67% | 84% | 90% | 93% | 30% | 60% |
| T, T9, TF, TP, G2L + recall committee | 6 | **59%** | **71%** | **86%** | **92%** | **95%** | 38% | 65% |

With 18 candidates (six lanes of three) the fact is present for 71% of all tasks and 95% of English ones; with
60, for 86% and 100%. The recall committee is the lane that adds most at the head, because it is the most
different from the linkers. dev20a remains the gap: phrasing in eight languages that the training worlds,
written in English, do not cover.

**Hard negatives mined by the recall encoder.** `spec_mine.py` runs a trained recall encoder over the training
worlds and keeps, per request, its top 10 wrong items: the items the first stage would actually hand the linker.
`spec_link.py` (`MINED=`) adds two of them per group on top of the usual look-alikes and random items. The first
attempt put them in place of the random items; the linker then never saw an ordinary unrelated item and its tail
fell apart (top 200 from 98% to 93%). With both, CPU, 3k steps, ranks among all ~1,500 items:

| Linker (192×4, 3k steps, no generated data) | AUROC vs look-alike | vs random | top 1 | top 3 | top 10 | top 20 | top 50 | top 100 | top 200 | median |
|---|---|---|---|---|---|---|---|---|---|---|
| base | 0.617 | 0.982 | 23% | 30% | 45% | 65% | 82% | 92% | **98%** | 12 |
| mined, replacing random | 0.608 | 0.945 | 28% | **39%** | **58%** | 66% | 78% | 85% | 93% | 6 |
| **mined, on top of random** | 0.615 | 0.978 | **30%** | 36% | 57% | **76%** | **90%** | **95%** | 96% | **6** |
| best of base and mined | | | 34% | 43% | 66% | 79% | 94% | 99% | 99% | |

Mining moves the fact to the front without hurting the AUROCs, which is the point: the linker's job is to
separate the candidates recall hands it, not random items. Base and mined still miss different facts, so the
pair is another two-member committee.

On the GPU with the generated data (job 7: mined with recall seed R1, two linker seeds, 15k steps), the effect
shrinks to the edges of the noise. Against the three unmined TIME=1 linkers of jobs 5-6:

| Linkers (TIME=1, generated data) | top 1 | top 3 | top 10 | top 20 | top 50 | top 100 | median |
|---|---|---|---|---|---|---|---|
| unmined: T, T8, T9 | 22-25% | 35-43% | 56-71% | 74-78% | 94-96% | 97-99% | 5-8 |
| mined: TM, TM8 | 27% | 43-47% | 64-66% | 80-81% | 96-98% | 98-100% | 4-5 |

Mined linkers are a little better at every cutoff but top 10, where the spread between seeds is wider than any
difference. As a lane beside the others they add nothing: six lanes hold the fact at three each for 70-72% with
or without them. Mining is kept as an option (`MINED=`), not made a default.

**The runtime** (`packages/edenrt`, details and tables in its README). A dependency-free Rust library with a Bun
binding and a wasm build: int8 weights and per-token int8 activations, int8×int8→i32 kernels for avx512-vnni,
avx-vnni, avx2 and sse4.1 chosen at runtime, fused LayerNorm/quantise/GEMM, a CLS-only last layer, and mmap'd
`.edrt` files. On this 4-vCPU Xeon, with nothing else running (re-checked independently):

| | edenrt, 1 core | edenrt, 4 cores | PyTorch fp32, best |
|---|---|---|---|
| Linker, ms per pair (81 tokens) | 1.37 | 0.38 | 5.1 / 2.1 |
| Recall, ms per item at ingest | 0.64 | 0.17 | 2.0 / 1.0 |
| Recall, ms per request over 1,507 items | 3.1 | 1.2 | 27 / 11 |
| Resident memory | 19 MB (linker) | 21 MB | 420 MB |
| Load | 0.1 ms | | ~150 ms |

Parity: on the test pairs, logit Pearson 0.99999 and AUROC within 0.001 of fp32. On a recall encoder trained with
the current code (TIME=1), top 10 is 31% vs 32% and top 50 is equal, with the planted fact's rank moving by 3.4 on
average. The AVX2 path, the floor on any x86 laptop of the last decade, runs at 3.9 ms per pair. The scalar
fallback is 55 ms per pair, and NEON is compile-checked but has not run on ARM hardware.

**The whole path on device** (`tools/pipeline-bench.ts`, Bun, 4 cores, avx512-vnni). Every item is tokenised,
encoded and stored as centroid codes at ingest (0.13 KB per item). Each request is encoded and scored by MaxSim
against every item. The recall encoder's top K then go to the linker (the mined one above, CPU-trained), and the
linker's order is final. All 97 test requests over 7,627 items:

| K | recall holds the fact | final top 1 | top 3 | top 10 | top 20 | median | ms per request | of which linker |
|---|---|---|---|---|---|---|---|---|
| 50 | 56% | 14% | 25% | 39% | 46% | 25 | 35 | 33 |
| 100 | 74% | 21% | 33% | 47% | 61% | 12 | 60 | 59 |

Ingest costs 0.46 ms per item. Recall over all items costs 1.5 ms per request, and the linker everything else, a
fifth of that in tokenising the pairs. Both stages are separately good. The end-to-end result is held back by one
recall encoder handing over only 74% of facts at K=100. The linker alone ranks 57% into its top 10, against 47%
here. The recall committee is the fix this points to. Run in the same bench with the CPU encoders at hand, a
committee helps but at an equal candidate budget less than the best-of-members figures above suggested. Those
counted the fact's best rank in each member, whereas a real committee splits K between them:

| Recall at K=100 | merge | recall holds the fact | final top 1 | top 10 | top 20 | median | ms per request |
|---|---|---|---|---|---|---|---|
| one encoder (TIME=1, codes) | | 74% | 21% | 47% | 61% | 12 | 60 |
| two (+ TIME=0) | in turns | 79% | 21% | 54% | 65% | 8 | 60 |
| two | reciprocal rank | **81%** | 21% | **55%** | **67%** | 9 | 58 |
| three (+ an older run) | reciprocal rank | 79% | 22% | 54% | 66% | 10 | 66 |

Recall for a second member costs about 1.5 ms per request. A second member is worth it; a third, not trained
for this, was not. The members here were never trained to differ: the GPU job trains five seeds on the
generated data and scores them as a committee.

## Not run here, and why

Two mechanisms were left for phase 5 (local mode) instead of being run here. Both need the agent's own model
running behind Eden, so they say nothing about the API-model agents most users run behind hooks or the proxy.

- **J. Hidden-state probe** ("does the model need context it lacks?", read from its activations): published probes
  reach AUROC 0.85–0.97 at 8B, with weak evidence below 3B. A 1.5B CPU model is the wrong place to measure it.
  Where the agent's model is an API model, the nearest equivalent is Eden's own model scoring the request (PoC I).
- **K. Precompiled KV blocks for supplier text** (CacheBlend/APE-style non-prefix reuse): llama.cpp only reuses
  KV by prefix, so a fair test needs vLLM/LMCache on a GPU. PoC D already measures the prefix reuse local mode
  would ship first.

## Data and licences

LongMemEval (`xiaowu0162/longmemeval-cleaned`, MIT); SWE-agent trajectories (`nebius/SWE-agent-trajectories`,
CC-BY-4.0); MemoryAgentBench (`ai-hyz/MemoryAgentBench`, MIT); models: Qwen2.5-1.5B-Instruct GGUF (Apache-2.0),
BAAI/bge-small-en-v1.5 (MIT), cross-encoder/ms-marco-MiniLM-L-6-v2 (Apache-2.0). Eden's hidden-context suites are
generated by `packages/sim` (`hidden-funnel --corpus-dump`).
