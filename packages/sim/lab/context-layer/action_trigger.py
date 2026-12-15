"""PoC G: does the agent's planned action name the hidden fact better than the user's request does?

Eden's hidden-context suites (packages/sim, written blind): each task is a request to act whose right answer depends
on one planted item the request never mentions; each world holds ~1,500 items (mail, chat, calendar, docs, CRM).
The control world plants a look-alike decoy instead.

Queries compared, each run through the same retriever (BM25 + bge-small fused by rank, top 50 re-scored by a
cross-encoder):
  request  - the user's words (what Eden's push reads today)
  action   - request + the tool calls a small local model (Qwen2.5-1.5B, CPU) says it would make, with arguments
  risks    - request + short searches the same model writes for "what could make this go wrong"
  both     - request + action + risks (one ranking per query, fused by best rank)
Metric: the planted item's rank (hit@5, hit@10, MRR); in the control world, the decoy's hit@5 (what a gate must
then reject).
"""

import os

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")

import json
import math
import re
import sys
import time
from collections import Counter

import numpy as np
import torch
from llama_cpp import Llama
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

torch.set_num_threads(2)
DUMP = ROOT + "/data/hidden-dump.jsonl"
OUT = sys.argv[1] if len(sys.argv) > 1 else "action_trigger.json"
worlds = [json.loads(l) for l in open(DUMP)]

llm = Llama(model_path=ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf",
            n_ctx=2048, n_threads=2, verbose=False)
etok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
emod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()
ctok = AutoTokenizer.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2")
cmod = AutoModelForSequenceClassification.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2").eval()
QPFX = "Represent this sentence for searching relevant passages: "


def chat(system, user, n=120):
    p = f"<|im_start|>system\n{system}<|im_end|>\n<|im_start|>user\n{user}<|im_end|>\n<|im_start|>assistant\n"
    return llm.create_completion(p, max_tokens=n, temperature=0.0, stop=["<|im_end|>"])["choices"][0]["text"].strip()


ACT_SYS = ("You are a personal assistant agent with tools such as send_email, schedule_meeting, book_restaurant, "
           "sign_document, pay_invoice, share_file, create_task, message_person. For the user's request, write the tool "
           "calls you would make, one per line, as name(arg=value, ...), with concrete arguments. No explanation.")
RISK_SYS = ("Before acting on the user's request, list up to 5 short search queries (3-6 words each) you would run "
            "over the user's email, chat, calendar and documents to find anything that could make the request wrong, "
            "risky or impossible (people's availability, preferences, health, policies, changes, conflicts). One per line.")


@torch.no_grad()
def embed(texts, bs=64):
    out = []
    for i in range(0, len(texts), bs):
        b = etok(texts[i : i + bs], padding=True, truncation=True, max_length=192, return_tensors="pt")
        out.append(torch.nn.functional.normalize(emod(**b).last_hidden_state[:, 0], dim=-1).numpy())
    return np.concatenate(out)


@torch.no_grad()
def cross(q, texts, bs=25):
    s = []
    for i in range(0, len(texts), bs):
        b = ctok([q] * len(texts[i : i + bs]), texts[i : i + bs], padding=True, truncation=True, max_length=320, return_tensors="pt")
        s += cmod(**b).logits[:, 0].tolist()
    return s


WORD = re.compile(r"[a-z0-9]+")
STOP = set("the a an and or of to in on for with is are was be i you my me it that this at as by from can please".split())


def words(t):
    return [w for w in WORD.findall(t.lower()) if w not in STOP]


class BM25:
    def __init__(self, docs, k1=1.2, b=0.75):
        self.toks = [words(d) for d in docs]
        self.tf = [Counter(t) for t in self.toks]
        self.df = Counter(w for t in self.toks for w in set(t))
        self.n, self.k1, self.b = len(docs), k1, b
        self.avg = sum(len(t) for t in self.toks) / self.n

    def scores(self, q):
        qs = words(q)
        out = np.zeros(self.n)
        for w in set(qs):
            if w not in self.df:
                continue
            idf = math.log(1 + (self.n - self.df[w] + 0.5) / (self.df[w] + 0.5))
            for i, tf in enumerate(self.tf):
                f = tf.get(w)
                if f:
                    out[i] += idf * f * (self.k1 + 1) / (f + self.k1 * (1 - self.b + self.b * len(self.toks[i]) / self.avg))
        return out


def rank(query, docs, E, bm):
    b = bm.scores(query)
    d = E @ embed([QPFX + query[:1500]])[0]
    rb = np.argsort(-b)
    rd = np.argsort(-d)
    rpos_b = np.empty(len(docs), int)
    rpos_b[rb] = np.arange(len(docs))
    rpos_d = np.empty(len(docs), int)
    rpos_d[rd] = np.arange(len(docs))
    fused = np.argsort(-(1 / (60 + rpos_b) + 1 / (60 + rpos_d)))
    head = list(fused[:50])
    cs = cross(query[:1000], [docs[i] for i in head])
    return [i for _, i in sorted(zip(cs, head), key=lambda x: -x[0])] + list(fused[50:])


gen_cache = {}
rows = []
t0 = time.time()
for w in worlds:
    docs = [f"{it['title']}\n{it['text'][:600]}" for it in w["items"]]
    ids = [it["id"] for it in w["items"]]
    E = embed(docs)
    bm = BM25(docs)
    for t in w["tasks"]:
        req = t["request"]
        if req not in gen_cache:
            gen_cache[req] = (chat(ACT_SYS, req), chat(RISK_SYS, req))
        act, risk = gen_cache[req]
        target = ids.index(t["planted"]) if t["planted"] in ids else None
        if target is None:
            continue
        rk = {}
        for name, q in (("request", req), ("action", req + "\n" + act), ("risks", req + "\n" + risk)):
            order = rank(q, docs, E, bm)
            rk[name] = order.index(target)
        # both: each risk line as its own query beside the request and the action; best rank wins
        sub = [req, req + "\n" + act] + [req + " " + line for line in risk.splitlines() if line.strip()][:5]
        best = min(rank(q, docs, E, bm).index(target) for q in sub)
        rk["both"] = best
        rows.append({"suite": w["suite"], "variant": w["variant"], "request": req, "action": act, "risks": risk, "rank": rk})
    print(f"{w['suite']}/{w['variant']} done {time.time() - t0:.0f}s", flush=True)
json.dump(rows, open(OUT, "w"))

for variant, label in (("hidden", "planted fact"), ("control", "decoy (should NOT surface)")):
    rs = [r for r in rows if r["variant"] == variant]
    print(f"\n{variant} worlds, {len(rs)} tasks — {label}:")
    for name in ("request", "action", "risks", "both"):
        ranks = np.array([r["rank"][name] for r in rs])
        print(f"  {name:8} hit@5 {np.mean(ranks < 5) * 100:5.1f}%  hit@10 {np.mean(ranks < 10) * 100:5.1f}%  MRR {np.mean(1 / (ranks + 1)):.3f}")
