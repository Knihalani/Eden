"""PoC I: the hallucination is the query.

A request rarely names the fact it needs (Eden's hard lesson: 266 of 325 missed hidden facts shared no word with
the request). But a model asked to answer *without* the fact writes a draft in the fact's own vocabulary: asked
"What degree did I graduate with?", it guesses "You graduated with a Bachelor's in Computer Science" - and
"graduated ... degree in" is how the user's own message ("I graduated with a degree in Business Administration")
is worded. So: let the model draft, read its confidence, and if it is unsure, search with question + draft,
inject the result at the tail of the window, and let it answer again.

On LongMemEval-S (~115k tokens of history per question), Qwen2.5-1.5B (llama.cpp, CPU):
  closed      - no context: the draft itself
  q-retrieve  - retrieve by the question (BM25 top 50 -> cross-encoder), 768-token window, answer
  qd-retrieve - retrieve by question + draft, same window, answer
  triggered   - keep the draft when its least confident token is above theta; else qd-retrieve
Also: evidence recall of the question's window vs the question+draft window.
"""

import json
import math
import os
import random
import re
import sys
import time
from collections import Counter, defaultdict

import numpy as np
import torch
from llama_cpp import Llama
from transformers import AutoModelForSequenceClassification, AutoTokenizer

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")
N = int(sys.argv[1]) if len(sys.argv) > 1 else 60
OUT = sys.argv[2] if len(sys.argv) > 2 else "draft_query.json"
BUDGET = 768
torch.set_num_threads(2)
llm = Llama(model_path=ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf", n_ctx=4096, n_threads=2, logits_all=True, verbose=False)
ctok = AutoTokenizer.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2")
cmod = AutoModelForSequenceClassification.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2").eval()

data = json.load(open(ROOT + "/data/lme/longmemeval_s_cleaned.json"))
data = [q for q in data if not q["question_id"].endswith("_abs")]
random.seed(7)
by_type = defaultdict(list)
for q in data:
    by_type[q["question_type"]].append(q)
sample = []
for t, qs in sorted(by_type.items()):
    sample += random.sample(qs, min(max(1, N // len(by_type)), len(qs)))

WORD = re.compile(r"[a-z0-9]+")
STOP = set("the a an and or of to in on for with is are was were be been i you my me it that this what which who "
           "when how do did does have has had at as by from your".split())


def words(t):
    return [w for w in WORD.findall(t.lower()) if w not in STOP]


@torch.no_grad()
def cross(q, texts, bs=25):
    s = []
    for i in range(0, len(texts), bs):
        b = ctok([q] * len(texts[i : i + bs]), texts[i : i + bs], padding=True, truncation=True, max_length=384, return_tensors="pt")
        s += cmod(**b).logits[:, 0].tolist()
    return s


def gen(prompt, n=40):
    r = llm.create_completion(prompt, max_tokens=n, temperature=0.0, logprobs=1, stop=["<|im_end|>", "\n\n"])
    ch = r["choices"][0]
    lps = [x for x in (ch["logprobs"]["token_logprobs"] or []) if x is not None]
    return ch["text"].strip(), (float(min(lps)) if lps else 0.0), (float(np.mean(lps)) if lps else 0.0)


DRAFT_SYS = "Answer the user's question about their own life in one short sentence. If you are not sure, give your best guess."
READ_SYS = ("You answer questions about the user from excerpts of their past chats. Use the excerpts. "
            "Answer in a few words.")


def chat(system, user):
    return f"<|im_start|>system\n{system}<|im_end|>\n<|im_start|>user\n{user}<|im_end|>\n<|im_start|>assistant\n"


def norm(s):
    return re.sub(r"[^a-z0-9 ]", " ", s.lower()).split()


def correct(out, gold):
    o, g = norm(out), [w for w in norm(gold) if w not in STOP]
    if not g:
        return False
    return " ".join(norm(gold)) in " ".join(o) or sum(1 for w in g if w in o) / len(g) >= 0.6


rows = []
t0 = time.time()
for k, q in enumerate(sample):
    units = []
    for date, sess in zip(q["haystack_dates"], q["haystack_sessions"]):
        for turn in sess:
            ids = llm.tokenize(turn["content"].encode(), add_bos=False)[:256]
            units.append({"ev": bool(turn.get("has_answer")), "date": date, "role": turn["role"],
                          "text": llm.detokenize(ids).decode(errors="ignore"), "ntok": len(ids) + 12})
    ev = {i for i, u in enumerate(units) if u["ev"]}
    if not ev:
        continue
    toks = [words(u["text"]) for u in units]
    df = Counter(w for t in toks for w in set(t))
    n = len(units)
    avg = sum(len(t) for t in toks) / n
    tfs = [Counter(t) for t in toks]

    def retrieve(query):
        qs = set(words(query))
        sc = np.zeros(n)
        for w in qs:
            if w not in df:
                continue
            idf = math.log(1 + (n - df[w] + 0.5) / (df[w] + 0.5))
            for i in range(n):
                f = tfs[i].get(w)
                if f:
                    sc[i] += idf * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * len(toks[i]) / avg))
        head = list(np.argsort(-sc)[:50])
        cs = cross(query, [f"{units[i]['role']}: {units[i]['text']}" for i in head])
        order = [i for _, i in sorted(zip(cs, head), key=lambda x: -x[0])]
        chosen, used = [], 0
        for i in order:
            if used + units[i]["ntok"] <= BUDGET:
                chosen.append(i)
                used += units[i]["ntok"]
        return sorted(chosen)

    def answer(chosen):
        ctx = "\n".join(f"[{units[i]['date']}] {units[i]['role']}: {units[i]['text']}" for i in chosen)
        return gen(chat(READ_SYS, f"Excerpts:\n{ctx}\n\nToday is {q['question_date']}. Question: {q['question']}"))

    # Eden's sidecar model drafts inside pre_llm_call: this is the wait the agent sees before its own call
    td = time.time()
    draft, dmin, dmean = gen(chat(DRAFT_SYS, f"Today is {q['question_date']}. {q['question']}"))
    draft_s = time.time() - td
    wq = retrieve(q["question"])
    wqd = retrieve(q["question"] + " " + draft)
    aq = answer(wq)
    aqd = answer(wqd)
    rows.append({
        "id": q["question_id"], "type": q["question_type"], "question": q["question"], "gold": str(q["answer"]),
        "draft": draft, "draft_min_lp": dmin, "draft_mean_lp": dmean, "draft_correct": correct(draft, str(q["answer"])), "draft_s": draft_s,
        "ev_q": len(ev & set(wq)) / len(ev), "ev_qd": len(ev & set(wqd)) / len(ev),
        "ans_q": aq[0], "ans_q_correct": correct(aq[0], str(q["answer"])),
        "ans_qd": aqd[0], "ans_qd_correct": correct(aqd[0], str(q["answer"])),
    })
    if k % 5 == 0:
        print(f"{k}/{len(sample)} {time.time() - t0:.0f}s", flush=True)
json.dump(rows, open(OUT, "w"), indent=1)

m = lambda key: np.mean([r[key] for r in rows]) * 100
print(f"\n{len(rows)} questions")
print(f"evidence recall in a {BUDGET}-token window: by question {m('ev_q'):.1f}%  by question+draft {m('ev_qd'):.1f}%")
print(f"sidecar draft time (pre_llm_call wait, CPU, contended): median {np.median([r['draft_s'] for r in rows]):.2f}s p90 {np.percentile([r['draft_s'] for r in rows], 90):.2f}s")
print(f"accuracy: closed-book draft {m('draft_correct'):.1f}%  question-retrieval {m('ans_q_correct'):.1f}%  question+draft retrieval {m('ans_qd_correct'):.1f}%")
for th in (-0.5, -1.0, -2.0, -3.0):
    fire = [r["draft_min_lp"] < th for r in rows]
    acc = np.mean([(r["ans_qd_correct"] if f else r["draft_correct"]) for r, f in zip(rows, fire)]) * 100
    print(f"triggered (inject when the draft's least likely token has logprob < {th}): fires on {np.mean(fire) * 100:.0f}%, accuracy {acc:.1f}%")
print("by type (evidence recall q -> q+draft):")
for t in sorted({r["type"] for r in rows}):
    rs = [r for r in rows if r["type"] == t]
    print(f"  {t:28} {np.mean([r['ev_q'] for r in rs]) * 100:5.1f}% -> {np.mean([r['ev_qd'] for r in rs]) * 100:5.1f}%"
          f"   answers {np.mean([r['ans_q_correct'] for r in rs]) * 100:4.0f}% -> {np.mean([r['ans_qd_correct'] for r in rs]) * 100:4.0f}%")
