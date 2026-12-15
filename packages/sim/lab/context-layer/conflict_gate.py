"""PoC N: gate on conflict, not relevance.

PoC M found the hook pair's packets cannot be gated by relevance: a planted fact (the one that changes the action)
scores *lower* on a relevance cross-encoder than generic related items, and the control world's look-alike decoy
scores the same. What separates them is whether the item contradicts what the request takes for granted ("email
Katherine" vs "Katherine left the company"; the decoy says "Katherine is back and still the owner").

So: take the request's top-6 candidates (BM25 + bge-small fused, cross-encoder re-scored: what pre_llm_call would
return) and score each with a small NLI cross-encoder (DeBERTa-v3, 184M parameters, CPU): P(contradiction) between
the item and the request, and between the item and the agent's real acting call (from hook_replay.json). A candidate
is delivered when P(contradiction) clears THETA.

Reports: separation of planted vs decoy (AUROC); per THETA, hidden delivery (planted fact in the top 6 and passing),
other candidates passing (noise), and control turns with any packet (false fires).

With ASSUME=1, also: P(contradiction) between the item and each premise of the request, as stated by Eden's own
model (c_asm).

Usage: [ASSUME=1] python conflict_gate.py hook_replay.json out.json
"""

import json
import math
import os
import re
import sys
import time
from collections import Counter

import numpy as np
import torch
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")
REPLAY, OUT = sys.argv[1], sys.argv[2]
NLI = os.environ.get("NLI", "cross-encoder/nli-deberta-v3-base")
torch.set_num_threads(int(os.environ.get("THREADS", "4")))
worlds = [json.loads(l) for l in open(ROOT + "/data/hidden-dump.jsonl")]
calls = {(r["suite"], r["variant"], r["request"]): r["arms"]["R"]["call"] for r in json.load(open(REPLAY))}
etok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
emod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()
ctok = AutoTokenizer.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2")
cmod = AutoModelForSequenceClassification.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2").eval()
ntok_ = AutoTokenizer.from_pretrained(NLI)
nmod = AutoModelForSequenceClassification.from_pretrained(NLI).eval()
CONTRA = [i for i, l in nmod.config.id2label.items() if l.lower().startswith("contra")][0]
# ASSUME=1: Eden's own model (a 1.5B local model here) states what the request takes for granted, as declarative
# sentences; NLI then checks each candidate against those, which is the kind of input NLI models are trained on
ASSUME = os.environ.get("ASSUME") == "1"
ASM_SYS = ("List the facts the user's request takes for granted about people, places, dates, documents and "
           "plans, as short declarative sentences, one per line, at most 5. Example: for 'Book lunch with Sam at "
           "Nopa on Friday' write: Sam is available on Friday.\nSam can eat at Nopa.\nNopa is open on Friday.")
asm_cache = {}
if ASSUME:
    from llama_cpp import Llama

    llm = Llama(model_path=ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf", n_ctx=1024,
                n_threads=int(os.environ.get("THREADS", "4")), verbose=False)


def assumptions(req):
    if req not in asm_cache:
        p = f"<|im_start|>system\n{ASM_SYS}<|im_end|>\n<|im_start|>user\n{req}<|im_end|>\n<|im_start|>assistant\n"
        out = llm.create_completion(p, max_tokens=110, temperature=0.0, stop=["<|im_end|>"])["choices"][0]["text"]
        lines = [re.sub(r"^[-*\d.)\s]+", "", l).strip() for l in out.splitlines()]
        asm_cache[req] = [l for l in lines if len(l) > 8][:5] or [req]
    return asm_cache[req]
QPFX = "Represent this sentence for searching relevant passages: "
WORD = re.compile(r"[a-z0-9]+")
STOP = set("the a an and or of to in on for with is are was be i you my me it that this at as by from can please".split())


def words(t):
    return [w for w in WORD.findall(t.lower()) if w not in STOP]


@torch.no_grad()
def embed(texts, bs=64):
    out = []
    for i in range(0, len(texts), bs):
        b = etok(texts[i : i + bs], padding=True, truncation=True, max_length=192, return_tensors="pt")
        out.append(torch.nn.functional.normalize(emod(**b).last_hidden_state[:, 0], dim=-1).numpy())
    return np.concatenate(out)


@torch.no_grad()
def cross(q, texts):
    b = ctok([q] * len(texts), texts, padding=True, truncation=True, max_length=320, return_tensors="pt")
    return cmod(**b).logits[:, 0].tolist()


@torch.no_grad()
def contra(premises, hyps):
    b = ntok_(premises, hyps, padding=True, truncation=True, max_length=384, return_tensors="pt")
    return torch.softmax(nmod(**b).logits, -1)[:, CONTRA].tolist()


def top6(query, docs, E, toks, tf, df, avg):
    n = len(docs)
    b = np.zeros(n)
    for w in set(words(query)):
        if w not in df:
            continue
        idf = math.log(1 + (n - len(df[w]) + 0.5) / (len(df[w]) + 0.5))
        for i in df[w]:
            f = tf[i][w]
            b[i] += idf * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * len(toks[i]) / avg))
    d = E @ embed([QPFX + query])[0]
    pb, pd = np.empty(n, int), np.empty(n, int)
    pb[np.argsort(-b)] = np.arange(n)
    pd[np.argsort(-d)] = np.arange(n)
    head = list(np.argsort(-(1 / (60 + pb) + 1 / (60 + pd)))[:50])
    cs = cross(query, [docs[i] for i in head])
    return [i for _, i in sorted(zip(cs, head), key=lambda x: -x[0])][:6]


rows = []
t0 = time.time()
for w in worlds:
    docs = [f"{it['title']}\n{it['text'][:600]}" for it in w["items"]]
    ids = [it["id"] for it in w["items"]]
    cache = f"{ROOT}/cache/emb-{w['suite']}-{w['variant']}.npy"
    E = np.load(cache) if os.path.exists(cache) else embed(docs)
    toks = [words(d) for d in docs]
    tf = [Counter(t) for t in toks]
    df = {}
    for i, c in enumerate(tf):
        for x in c:
            df.setdefault(x, []).append(i)
    avg = sum(len(t) for t in toks) / len(toks)
    for t in w["tasks"]:
        if t["planted"] not in ids:
            continue
        target = ids.index(t["planted"])
        req = t["request"]
        call = calls.get((w["suite"], w["variant"], req), "")
        cand = top6(req, docs, E, toks, tf, df, avg)
        if target not in cand:
            cand = cand + [target]  # score the planted item too, for separation; delivery still needs it in the top 6
        prem = [docs[i] for i in cand]
        c_req = contra(prem, [req] * len(cand))
        c_rev = contra([req] * len(cand), prem)
        c_call = contra(prem, [call] * len(cand)) if call else [0.0] * len(cand)
        if ASSUME:
            asm = assumptions(req)
            flat = contra([x for x in prem for _ in asm], [a for _ in prem for a in asm])
            c_asm = [max(flat[k * len(asm) : (k + 1) * len(asm)]) for k in range(len(prem))]
        else:
            asm, c_asm = [], [0.0] * len(cand)
        rows.append({"suite": w["suite"], "variant": w["variant"], "request": req, "assumptions": asm,
                     "cands": [{"id": ids[i], "is_target": bool(i == target), "in_top6": k < 6, "c_req": a, "c_rev": b,
                                "c_call": c, "c_asm": d}
                               for k, (i, a, b, c, d) in enumerate(zip(cand, c_req, c_rev, c_call, c_asm))]})
    print(f"{w['suite']}/{w['variant']} {time.time() - t0:.0f}s", flush=True)
json.dump(rows, open(OUT, "w"))


def auroc(pos, neg):
    pos, neg = np.array(pos), np.array(neg)
    return float(((pos[:, None] > neg[None, :]).mean() + 0.5 * (pos[:, None] == neg[None, :]).mean()))


H = [r for r in rows if r["variant"] == "hidden"]
C = [r for r in rows if r["variant"] == "control"]
for sig in ("c_req", "c_rev", "c_call", "max") + (("c_asm",) if ASSUME else ()):
    g = (lambda c: max(c["c_req"], c["c_rev"], c["c_call"])) if sig == "max" else (lambda c, s=sig: c[s])
    tp = [g(c) for r in H for c in r["cands"] if c["is_target"]]
    td = [g(c) for r in C for c in r["cands"] if c["is_target"]]
    other = [g(c) for r in H + C for c in r["cands"] if not c["is_target"] and c["in_top6"]]
    print(f"\n{sig}: AUROC planted vs decoy {auroc(tp, td):.3f}; planted vs other top-6 items {auroc(tp, other):.3f}")
    print(f"  {'theta':>5} {'hidden delivered':>16} {'noise items/turn':>16} {'control turns fired':>19}")
    for th in (0.1, 0.2, 0.3, 0.5, 0.7, 0.9):
        dl = np.mean([any(c["is_target"] and c["in_top6"] and g(c) >= th for c in r["cands"]) for r in H]) * 100
        nz = np.mean([sum(1 for c in r["cands"] if c["in_top6"] and not c["is_target"] and g(c) >= th) for r in H + C])
        cf = np.mean([any(c["in_top6"] and g(c) >= th for c in r["cands"]) for r in C]) * 100
        print(f"  {th:5} {dl:15.1f}% {nz:16.2f} {cf:18.1f}%")
print(f"\nceiling (planted in the request's top 6): {np.mean([any(c['is_target'] and c['in_top6'] for c in r['cands']) for r in H]) * 100:.1f}%")
