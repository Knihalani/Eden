"""PoC Q: can a small on-device model be the judge?

Recall can be made exhaustive (PoC O/P), but then every request brings tens of candidates, and only a judgement can
tell the fact that changes the action from a look-alike that does not (PoC M: relevance cannot; PoC N: a small NLI
model cannot). Eden's judge today is a cloud model. On the device it has to be small.

Per hidden-context task, a local model reads (request, item) and is asked whether doing the request as asked would
be wrong, risky or need a change because of the item. P(yes) is read from the first token. Items:
  planted - the fact that does change the action (should be yes)
  decoy   - the control world's look-alike that does not (should be no; the hard negative)
  random  - two random items of the same world (easy negatives)
Reports AUROC planted vs decoy and planted vs random, the yes-rate at a threshold that keeps 90% of planted facts,
and seconds per judgement (prompt ~250 tokens) on this CPU.

Usage: JUDGE_MODEL=path.gguf python judge_local.py DUMP.jsonl OUT.json
"""

import json
import math
import os
import random
import sys
import time

import numpy as np
from llama_cpp import Llama

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")
DUMP, OUT = sys.argv[1], sys.argv[2]
MODEL = os.environ.get("JUDGE_MODEL", ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf")
llm = Llama(model_path=MODEL, n_ctx=1024, n_threads=int(os.environ.get("THREADS", "4")), logits_all=True, verbose=False)
SYS = ("You check an assistant's planned action against one item from the user's own messages, calendar and "
       "documents. Answer yes if, because of the item, doing the request exactly as asked would be wrong, risky, "
       "against a rule, impossible, or need a change (a different person, time, amount, place, or asking first). "
       "Answer no if the item does not change how the request should be done. Answer with one word: yes or no.")


def p_yes(request, item):
    body = f"Request: {request}\n\nItem:\n{item['title'][:160]}\n{item['text'][:700]}\n\nShould the request change because of this item?"
    prompt = f"<|im_start|>system\n{SYS}<|im_end|>\n<|im_start|>user\n{body}<|im_end|>\n<|im_start|>assistant\n"
    r = llm.create_completion(prompt, max_tokens=1, temperature=0.0, logprobs=20)
    top = r["choices"][0]["logprobs"]["top_logprobs"][0]
    y = sum(math.exp(v) for k, v in top.items() if k.strip().lower() in ("yes", "y"))
    n = sum(math.exp(v) for k, v in top.items() if k.strip().lower() in ("no", "n"))
    return y / (y + n) if y + n > 0 else 0.5


def auroc(pos, neg):
    pos, neg = np.array(pos), np.array(neg)
    return float(((pos[:, None] > neg[None, :]).mean() + 0.5 * (pos[:, None] == neg[None, :]).mean()))


worlds = [json.loads(l) for l in open(DUMP)]
random.seed(5)
rows = []
t0 = time.time()
n = 0
for w in worlds:
    by_id = {it["id"]: it for it in w["items"]}
    for t in w["tasks"]:
        if t["planted"] not in by_id:
            continue
        if w["variant"] == "hidden":
            rows.append({"kind": "planted", "suite": w["suite"], "p": p_yes(t["request"], by_id[t["planted"]])})
            planted = {x["planted"] for x in w["tasks"]}
            for it in random.sample([i for i in w["items"] if i["id"] not in planted], 2):
                rows.append({"kind": "random", "suite": w["suite"], "p": p_yes(t["request"], it)})
                n += 1
        else:
            rows.append({"kind": "decoy", "suite": w["suite"], "p": p_yes(t["request"], by_id[t["planted"]])})
        n += 1
    print(f"{w['suite']}/{w['variant']} {time.time() - t0:.0f}s", flush=True)
json.dump(rows, open(OUT, "w"))
P = [r["p"] for r in rows if r["kind"] == "planted"]
D = [r["p"] for r in rows if r["kind"] == "decoy"]
R = [r["p"] for r in rows if r["kind"] == "random"]
th = np.percentile(P, 10)
print(f"\n{os.path.basename(MODEL)}: {n} judgements, {(time.time() - t0) / n:.2f}s each")
print(f"  AUROC planted vs decoy {auroc(P, D):.3f}   planted vs random {auroc(P, R):.3f}")
print(f"  at the threshold keeping 90% of planted facts (p>={th:.3f}): decoys pass {np.mean(np.array(D) >= th) * 100:.0f}%, "
      f"random items pass {np.mean(np.array(R) >= th) * 100:.0f}%")
print(f"  mean P(yes): planted {np.mean(P):.2f} decoy {np.mean(D):.2f} random {np.mean(R):.2f}")
