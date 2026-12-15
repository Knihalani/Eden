# Context-layer proofs of concept

The scripts behind [docs/research/context-layer-pocs.md](../../../../docs/research/context-layer-pocs.md), which
supports [docs/plans/context-layer.md](../../../../docs/plans/context-layer.md). CPU only, no paid model calls.

```bash
python3 -m venv .venv
.venv/bin/pip install torch --index-url https://download.pytorch.org/whl/cpu
.venv/bin/pip install transformers numpy pyarrow llama-cpp-python
./fetch.sh                                   # public data + a 1.5B GGUF model into ./poc-data
# Eden's hidden-context worlds (for action_trigger.py and hook_replay.py), from the repo root:
env -u OPENROUTER_API_KEY bun packages/sim/src/lab/hidden-funnel.ts \
  --suite heldout,heldout2,heldout3,heldout4,dev20a --seeds 1 \
  --corpus-dump packages/sim/lab/context-layer/poc-data/data/hidden-dump.jsonl
# PoCs O–Q also use a 3B GGUF (CARD_MODEL / JUDGE_MODEL) and multilingual-e5-small from Hugging Face.
```

| Script | PoC | Runtime on 4 cores |
|---|---|---|
| `window_cost.py 150` | C: window policies under prompt-cache pricing, with page faults | ~20 min |
| `prefetch.py 2000` | F: share of read steps; is the next fetch already named? | ~1 min |
| `kv_inject.py` | D: injection latency with KV reuse on a local model | ~2 min |
| `arbitrate.py` | H: newest-wins conflict arbitration on FactConsolidation | ~5 min |
| `lme_window.py 60 out.json dump.json` | A: evidence kept by compiled windows of 0.5–4k tokens | ~1 h |
| `lme_answer.py dump.json out.json` | A2/B: a local model answering from each window; confidence as a trigger | ~1 h |
| `action_trigger.py out.json` | G: request vs planned action vs risk queries for hidden facts | ~1.5 h |
| `hook_replay.py out.json` | M: hidden-context tasks replayed through the hook contract (`pre_llm_call` packet, `pre_tool_call` check); `TAU`, `LIMIT`, `RETRY=1` | ~2 h |
| `draft_query.py 36 out.json` | I: Eden's own model drafts an answer; the draft becomes the retrieval query | ~1 h |
| `prefetch_value.py` | L: does injecting a predicted read pay for itself on hooks and on the proxy? | ~1 min |
| `conflict_gate.py out.json` | N: an NLI model as the conflict gate; `ASSUME=1` checks premises written by Eden's model | ~1 h |
| `keyed_recall.py out.json` | O: recall by relation keys (names, aliases, dates, action embedding) vs similarity | ~10 min |
| `cards_local.py out.json` | P: implication cards from a local GGUF model; `CARD_MODEL`, `NEUTRAL=1`, `OTHERS` | 3B: ~1 h |
| `cards_match.py cards.json hook_replay.json` | P: links cards to the agent's real acting call | ~1 min |
| `judge_local.py out.json` | Q: a local model as screen or judge (P(yes) from logprobs); `JUDGE_MODEL` | ~10 min |

`poc-data/` is not committed.
