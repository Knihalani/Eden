"""PoC H: cross-supplier conflict arbitration, model-free.

MemoryAgentBench Conflict_Resolution (FactConsolidation single-hop, 6k and 32k; ai-hyz/MemoryAgentBench, MIT): a
numbered list of facts in which a later fact overrides an earlier one about the same subject; each question has
one current answer. Read the numbering as time (facts arrive from suppliers in that order).

  relevance  - the retriever's top facts (BM25 + bge-small fused, cross-encoder on the head), as a store returns them
  arbitrated - the same candidates; two candidates that say nearly the same thing (embedding cosine >= T) and
               differ are a conflict, and only the later one stays (what a context layer does across suppliers)
Metric: the gold answer in the top-1 fact; a stale fact (same subject, superseded) inside the top-5 window.
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import json
import math
import re
import sys
from collections import Counter

import numpy as np
import pyarrow.parquet as pq
import torch
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

torch.set_num_threads(1)
etok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
emod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()
ctok = AutoTokenizer.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2")
cmod = AutoModelForSequenceClassification.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2").eval()
QPFX = "Represent this sentence for searching relevant passages: "


@torch.no_grad()
def embed(texts, prefix="", bs=128):
    out = []
    for i in range(0, len(texts), bs):
        b = etok([prefix + t for t in texts[i : i + bs]], padding=True, truncation=True, max_length=64, return_tensors="pt")
        out.append(torch.nn.functional.normalize(emod(**b).last_hidden_state[:, 0], dim=-1).numpy())
    return np.concatenate(out)


@torch.no_grad()
def cross(q, texts):
    b = ctok([q] * len(texts), texts, padding=True, truncation=True, max_length=128, return_tensors="pt")
    return cmod(**b).logits[:, 0].numpy()


WORD = re.compile(r"[a-z0-9]+")


def words(t):
    return WORD.findall(t.lower())


t = pq.read_table(ROOT + "/data/mab/cr.parquet").to_pylist()
FACT = re.compile(r"^(\d+)\.\s+(.*)$", re.M)
res = {}
for row in t:
    tag = row["metadata"]["qa_pair_ids"][0]
    if "_sh_" not in tag or not ("_6k_" in tag or "_32k_" in tag):
        continue
    facts = [(int(i), f.strip()) for i, f in FACT.findall(row["context"])]
    texts = [f for _, f in facts]
    E = embed(texts)
    toks = [words(x) for x in texts]
    df = Counter(w for tk in toks for w in set(tk))
    n = len(texts)
    for T in (0.86, 0.90, 0.94):
        res.setdefault((tag.split("_no")[0], T), {"rel_top1": 0, "arb_top1": 0, "rel_stale5": 0, "arb_stale5": 0, "n": 0})
    for q, ans in zip(row["questions"], row["answers"]):
        gold = [a.lower() for a in ans]
        qw = set(words(q))
        bm = np.array([sum(math.log(1 + n / df[w]) for w in set(tk) if w in qw) for tk in toks])
        d = E @ embed([q], QPFX)[0]
        rb = np.argsort(np.argsort(-bm))
        rd = np.argsort(np.argsort(-d))
        fused = np.argsort(-(1 / (60 + rb) + 1 / (60 + rd)))[:30]
        cs = cross(q, [texts[i] for i in fused])
        cand = [i for _, i in sorted(zip(cs, fused), key=lambda x: -x[0])]
        has = lambda i: any(g in texts[i].lower() for g in gold)
        # a stale fact: a candidate in conflict with the fact holding the answer (same subject, older)
        gold_idx = [i for i in cand if has(i)]
        for T in (0.86, 0.90, 0.94):
            r = res[(tag.split("_no")[0], T)]
            r["n"] += 1
            # arbitration: walk candidates by relevance; drop any that conflicts with a later candidate
            keep = []
            for i in cand:
                rivals = [j for j in cand if j != i and float(E[i] @ E[j]) >= T and texts[j] != texts[i]]
                if any(facts[j][0] > facts[i][0] for j in rivals):
                    continue  # superseded by a later fact on the same subject
                keep.append(i)
            stale = set()
            for g in gold_idx:
                for j in cand:
                    if j != g and float(E[g] @ E[j]) >= 0.86 and facts[j][0] < facts[g][0] and not has(j):
                        stale.add(j)
            r["rel_top1"] += has(cand[0])
            r["arb_top1"] += bool(keep) and has(keep[0])
            r["rel_stale5"] += any(j in stale for j in cand[:5])
            r["arb_stale5"] += any(j in stale for j in keep[:5])
    print(tag, "done", flush=True)

for (tag, T), r in sorted(res.items()):
    n = r["n"]
    print(f"{tag:26} T={T:.2f} n={n}: top-1 correct relevance {r['rel_top1'] / n * 100:5.1f}%  arbitrated {r['arb_top1'] / n * 100:5.1f}%"
          f"   stale fact in top-5: relevance {r['rel_stale5'] / n * 100:5.1f}%  arbitrated {r['arb_stale5'] / n * 100:5.1f}%")
