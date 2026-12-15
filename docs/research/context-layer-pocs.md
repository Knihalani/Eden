# Context layer: proofs of concept (2026-12-15)

The evidence behind [plans/context-layer.md](../plans/context-layer.md). Every proof of concept here ran on a 4-core
CPU with no GPU and no paid model calls, on public data (licences below) or Eden's own simulated worlds. Scripts:
`packages/sim/lab/context-layer/` (each takes its data directory from `EDEN_POC_DATA`; `fetch.sh` downloads the
public sets). Numbers are what the scripts printed; where a metric is a proxy, it says so.

## Summary

| # | Question | Answer |
|---|---|---|
| C | Does owning the window pay, given prompt caching? | Yes, if edits respect the cache. Naive pruning made sessions *dearer* than caching alone (3.3× vs 6.2× cheaper than resending); admission control at entry made them 7.8× cheaper (21% below caching alone), 8.9× on long sessions |
| F | How much agent work is fetching context, and is the need visible beforehand? | 45% of 53,440 agent steps are pure reads; 97% of opened files and 94% of search terms were already named in the window before the fetch |
| D | What does injection cost on a local model? | With the session's KV reused: 1.4 s to inject 158 tokens vs 14.6 s to rebuild a 2k-token session on CPU; stop–inject–resume mid-answer 1.6 s; restoring a saved session 0.4 s |
| H | Can a context layer resolve conflicts between suppliers without a model? | On FactConsolidation, "the later of two near-identical facts wins" lifted the right top-1 fact from 53→78% (6k) and 58→89% (32k) |
| L | Is injecting the predicted next read worth it? | No. Prefetch on every cue costs 27% more on host hooks (injections are permanent) and 5% more on the proxy. Only a unique `find_file` hit (54% right) pays, and only on the proxy: +0.1%. Prediction should warm Eden's caches, not the window |
| A | How much of a long history's evidence fits a small compiled window? | see below |
| A2/B | Does a small local model answer better from it, and does its confidence say when the evidence is missing? | see below |
| G | Does the agent's planned action name the hidden fact better than the request? | see below |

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

(pending)

## A2/B. Answering from compiled windows; confidence as a trigger

(pending)

## G. Action triggers on Eden's hidden-context suites

(pending)

## Data and licences

LongMemEval (`xiaowu0162/longmemeval-cleaned`, MIT); SWE-agent trajectories (`nebius/SWE-agent-trajectories`,
CC-BY-4.0); MemoryAgentBench (`ai-hyz/MemoryAgentBench`, MIT); models: Qwen2.5-1.5B-Instruct GGUF (Apache-2.0),
BAAI/bge-small-en-v1.5 (MIT), cross-encoder/ms-marco-MiniLM-L-6-v2 (Apache-2.0). Eden's hidden-context suites are
generated by `packages/sim` (`hidden-funnel --corpus-dump`).
