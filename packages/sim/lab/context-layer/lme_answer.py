"""PoC A2 + B: answer from compiled windows with a small local model, and read its confidence.

Input: the window dump from lme_window.py (per question: recent@B, eden@B, oracle windows, with whether the evidence
is inside). A 1.5B model (Qwen2.5-1.5B-Instruct Q4_K_M, llama.cpp, CPU) answers from each window and from none.
Reports accuracy per window (lenient match against the gold answer: an LLM judge is not available offline, so
absolute numbers are a floor; the comparison between windows is the point), and how well the model's own token
confidence detects (a) a wrong answer and (b) a window that lacks the evidence: the signal a context layer would
use to inject during generation.

Usage: python lme_answer.py DUMP.json OUT.json [VARIANTS]
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import json
import math
import re
import sys
import time

import numpy as np
from llama_cpp import Llama

DUMP, OUT = sys.argv[1], sys.argv[2]
VARIANTS = sys.argv[3].split(",") if len(sys.argv) > 3 else ["none", "recent@1024", "eden@1024", "oracle"]
llm = Llama(model_path=ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf",
            n_ctx=6144, n_threads=4, logits_all=True, verbose=False)
SYS = ("You answer questions about the user from excerpts of their past chats with an assistant. "
       "Use only the excerpts. Answer in a few words. If the excerpts do not contain the answer, reply exactly: I don't know.")


def prompt(window, q):
    ctx = window if window else "(no excerpts)"
    return (f"<|im_start|>system\n{SYS}<|im_end|>\n<|im_start|>user\nExcerpts:\n{ctx}\n\n"
            f"Today is {q['date']}. Question: {q['question']}<|im_end|>\n<|im_start|>assistant\n")


def norm(s):
    return re.sub(r"[^a-z0-9 ]", " ", s.lower()).split()


STOP = set("the a an of to in on for and or is was my i you it at by with".split())


def correct(out, gold):
    o, g = norm(out), [w for w in norm(gold) if w not in STOP]
    if not g:
        return False
    if " ".join(norm(gold)) in " ".join(o):
        return True
    return sum(1 for w in g if w in o) / len(g) >= 0.6


data = json.load(open(DUMP))
rows = []
t0 = time.time()
for k, q in enumerate(data):
    for v in VARIANTS:
        w = "" if v == "none" else q["windows"][v]["text"]
        p = prompt(w, q)
        ntok = len(llm.tokenize(p.encode()))
        if ntok > 6000:
            continue
        r = llm.create_completion(p, max_tokens=24, temperature=0.0, logprobs=5, stop=["<|im_end|>"])
        ch = r["choices"][0]
        text = ch["text"].strip()
        lp = ch["logprobs"]
        toks = [t for t in (lp["token_logprobs"] or []) if t is not None]
        top = lp["top_logprobs"] or []
        first_ent = 0.0
        if top and top[0]:
            ps = np.exp(np.array(list(top[0].values())))
            ps = ps / ps.sum()
            first_ent = float(-(ps * np.log(ps + 1e-12)).sum())
        rows.append({
            "id": q["id"], "type": q["type"], "variant": v, "answer": text, "gold": q["answer"],
            "correct": correct(text, q["answer"]), "idk": "don't know" in text.lower(),
            "ev_in": v == "oracle" or (v != "none" and q["windows"][v]["ev_hit"] > 0),
            "mean_lp": float(np.mean(toks)) if toks else 0.0, "min_lp": float(np.min(toks)) if toks else 0.0,
            "first_p": float(math.exp(toks[0])) if toks else 0.0, "first_ent": first_ent, "prompt_tokens": ntok,
        })
    if k % 5 == 0:
        print(f"{k}/{len(data)} {time.time() - t0:.0f}s", flush=True)
json.dump(rows, open(OUT, "w"))


def auroc(pos, neg):
    pos, neg = np.array(pos), np.array(neg)
    if len(pos) == 0 or len(neg) == 0:
        return float("nan")
    return float(((pos[:, None] > neg[None, :]).sum() + 0.5 * (pos[:, None] == neg[None, :]).sum()) / (len(pos) * len(neg)))


print(f"\n{len(data)} questions, {time.time() - t0:.0f}s")
for v in VARIANTS:
    rs = [r for r in rows if r["variant"] == v]
    if rs:
        print(f"  {v:12} accuracy {np.mean([r['correct'] for r in rs]) * 100:5.1f}%  'I don't know' {np.mean([r['idk'] for r in rs]) * 100:5.1f}%"
              f"  evidence in window {np.mean([r['ev_in'] for r in rs]) * 100:5.1f}%  prompt {np.mean([r['prompt_tokens'] for r in rs]):.0f} tok")
ctx = [r for r in rows if r["variant"] != "none"]
for sig in ("mean_lp", "min_lp", "first_p"):
    a1 = auroc([r[sig] for r in ctx if r["correct"]], [r[sig] for r in ctx if not r["correct"]])
    a2 = auroc([r[sig] for r in ctx if r["ev_in"]], [r[sig] for r in ctx if not r["ev_in"]])
    print(f"  confidence {sig:8}: AUROC correct-vs-wrong {a1:.3f}   evidence-present-vs-absent {a2:.3f}")
a3 = auroc([-r["first_ent"] for r in ctx if r["correct"]], [-r["first_ent"] for r in ctx if not r["correct"]])
print(f"  first-token entropy (lower = confident): AUROC correct-vs-wrong {a3:.3f}")
