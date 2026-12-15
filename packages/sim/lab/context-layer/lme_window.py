"""PoC A: the window compiler on LongMemEval-S (xiaowu0162/longmemeval-cleaned, MIT).

Each question comes with ~115k tokens of chat history; turns holding the answer's evidence are labelled
(`has_answer`). A compiler must fit the history into a budget of B tokens. Measured without an LLM: the share of
evidence turns inside the compiled window (and the share of questions with all their evidence present).

Strategies (selection only; each turn enters truncated to UNIT tokens, dated, in chronological order):
  recent  - the latest turns that fit (what an agent's sliding window does)
  bm25    - lexical top turns for the question
  dense   - bge-small top turns
  eden    - BM25 + dense fused by rank, top 50 re-scored by a cross-encoder, then filled by that order

Usage: python lme_window.py N_QUESTIONS OUT.json
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import json
import math
import random
import re
import sys
import time
from collections import Counter, defaultdict

import numpy as np
import torch
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

torch.set_num_threads(4)
N = int(sys.argv[1]) if len(sys.argv) > 1 else 120
OUT = sys.argv[2] if len(sys.argv) > 2 else "lme_window.json"
UNIT = 256
BUDGETS = [512, 1024, 2048, 4096]

data = json.load(open(ROOT + "/data/lme/longmemeval_s_cleaned.json"))
data = [q for q in data if not q["question_id"].endswith("_abs")]
random.seed(7)
by_type = defaultdict(list)
for q in data:
    by_type[q["question_type"]].append(q)
sample = []
per = max(1, N // len(by_type))
for t, qs in sorted(by_type.items()):
    sample += random.sample(qs, min(per, len(qs)))

qtok = AutoTokenizer.from_pretrained("Qwen/Qwen2.5-1.5B-Instruct")
etok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
emod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()
ctok = AutoTokenizer.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2")
cmod = AutoModelForSequenceClassification.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2").eval()
QPFX = "Represent this sentence for searching relevant passages: "


@torch.no_grad()
def embed(texts, bs=32):
    out = []
    for i in range(0, len(texts), bs):
        b = etok(texts[i : i + bs], padding=True, truncation=True, max_length=256, return_tensors="pt")
        h = emod(**b).last_hidden_state[:, 0]
        out.append(torch.nn.functional.normalize(h, dim=-1).numpy())
    return np.concatenate(out)


@torch.no_grad()
def cross(q, texts, bs=25):
    s = []
    for i in range(0, len(texts), bs):
        b = ctok([q] * len(texts[i : i + bs]), texts[i : i + bs], padding=True, truncation=True, max_length=384, return_tensors="pt")
        s += cmod(**b).logits[:, 0].tolist()
    return s


WORD = re.compile(r"[a-z0-9]+")
STOP = set("the a an and or of to in on for with is are was were be been i you my me it that this what which who when how do did does have has had at as by from".split())


def words(t):
    return [w for w in WORD.findall(t.lower()) if w not in STOP]


def bm25(query, docs, k1=1.2, b=0.75):
    toks = [words(d) for d in docs]
    df = Counter(w for t in toks for w in set(t))
    n = len(docs)
    avg = sum(len(t) for t in toks) / max(n, 1)
    q = words(query)
    sc = []
    for t in toks:
        tf = Counter(t)
        s = 0.0
        for w in q:
            if w in tf:
                idf = math.log(1 + (n - df[w] + 0.5) / (df[w] + 0.5))
                s += idf * tf[w] * (k1 + 1) / (tf[w] + k1 * (1 - b + b * len(t) / avg))
        sc.append(s)
    return sc


def fill(order, units, budget):
    chosen, used = set(), 0
    for i in order:
        c = units[i]["ntok"]
        if used + c > budget:
            continue
        chosen.add(i)
        used += c
    return chosen


DUMP = sys.argv[3] if len(sys.argv) > 3 else None
dump = []


def render(units, chosen):
    lines = []
    for i in sorted(chosen):  # chronological, dated
        u = units[i]
        lines.append(f"[{u['date']}] {u['role']}: {u['text']}")
    return "\n".join(lines)


results = []
t0 = time.time()
for qi, q in enumerate(sample):
    units = []
    for sid, date, sess in zip(q["haystack_session_ids"], q["haystack_dates"], q["haystack_sessions"]):
        for j, turn in enumerate(sess):
            ids = qtok.encode(turn["content"])[:UNIT]
            text = qtok.decode(ids)
            units.append({"ev": bool(turn.get("has_answer")), "text": text, "date": date, "role": turn["role"],
                          "ntok": len(ids) + 12})
    ev = [i for i, u in enumerate(units) if u["ev"]]
    if not ev:
        continue
    full = sum(len(qtok.encode(t["content"])) for s in q["haystack_sessions"] for t in s)
    docs = [f"{u['role']}: {u['text']}" for u in units]
    orders = {}
    orders["recent"] = list(range(len(units) - 1, -1, -1))
    b = bm25(q["question"], docs)
    orders["bm25"] = sorted(range(len(units)), key=lambda i: -b[i])
    E = embed(docs)
    qe = embed([QPFX + q["question"]])[0]
    d = E @ qe
    orders["dense"] = sorted(range(len(units)), key=lambda i: -d[i])
    rb = {i: r for r, i in enumerate(orders["bm25"])}
    rd = {i: r for r, i in enumerate(orders["dense"])}
    fused = sorted(range(len(units)), key=lambda i: -(1 / (60 + rb[i]) + 1 / (60 + rd[i])))
    head = fused[:50]
    cs = cross(q["question"], [docs[i] for i in head])
    reranked = [i for _, i in sorted(zip(cs, head), key=lambda x: -x[0])]
    orders["eden"] = reranked + fused[50:]
    row = {"id": q["question_id"], "type": q["question_type"], "full_tokens": full, "n_ev": len(ev), "units": len(units)}
    for name, order in orders.items():
        for B in BUDGETS:
            ch = fill(order, units, B)
            hit = sum(1 for i in ev if i in ch)
            row[f"{name}@{B}"] = [hit, len(ev)]
    results.append(row)
    if DUMP:
        w = {}
        for name in ("recent", "eden"):
            for B in (1024, 2048):
                ch = fill(orders[name], units, B)
                w[f"{name}@{B}"] = {"text": render(units, ch), "ev_hit": sum(1 for i in ev if i in ch), "ev": len(ev)}
        evs = [i for i in ev]
        # oracle: the evidence turns themselves plus their neighbours, chronological
        och = set()
        for i in evs:
            for j in (i - 1, i, i + 1):
                if 0 <= j < len(units):
                    och.add(j)
        w["oracle"] = {"text": render(units, och), "ev_hit": len(ev), "ev": len(ev)}
        dump.append({"id": q["question_id"], "type": q["question_type"], "question": q["question"],
                     "date": q["question_date"], "answer": str(q["answer"]), "windows": w})
    if qi % 10 == 0:
        print(f"{qi}/{len(sample)} {time.time() - t0:.0f}s", flush=True)
json.dump(results, open(OUT, "w"))
if DUMP:
    json.dump(dump, open(DUMP, "w"))

print(f"\nquestions {len(results)}, mean history {np.mean([r['full_tokens'] for r in results]):.0f} tokens")
for B in BUDGETS:
    line = f"budget {B:5}: "
    for name in ["recent", "bm25", "dense", "eden"]:
        rec = np.mean([r[f"{name}@{B}"][0] / r[f"{name}@{B}"][1] for r in results])
        allp = np.mean([r[f"{name}@{B}"][0] == r[f"{name}@{B}"][1] for r in results])
        line += f"{name} {rec * 100:5.1f}%/{allp * 100:5.1f}%  "
    print(line)
print("\nby type, eden@2048 vs recent@2048 (evidence recall):")
for t in sorted({r["type"] for r in results}):
    rs = [r for r in results if r["type"] == t]
    e = np.mean([r["eden@2048"][0] / r["eden@2048"][1] for r in rs])
    rc = np.mean([r["recent@2048"][0] / r["recent@2048"][1] for r in rs])
    print(f"  {t:28} n={len(rs):3} eden {e * 100:5.1f}%  recent {rc * 100:5.1f}%")
