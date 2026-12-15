"""PoC M: the injection path through the hooks an agent actually gives Eden.

Hermes (and Claude Code, Qwen, Gemini, Cursor... through their hook commands) give Eden two moments, both as text:
  pre_llm_call(user message)  -> Eden has <= 3 s to return a packet, appended to the turn's context
  pre_tool_call(tool, args)   -> for an acting tool (send, book, pay, share...), Eden may block the call; the
                                 finding becomes the tool's result and the agent's next call proceeds
The agent's model is an API model Eden never sees inside: no logits, no hidden state.

Each hidden-context task (packages/sim, written blind) is a request to act whose right answer depends on one planted
item the request never names; ~1,500 items per world. Control worlds plant a look-alike decoy that does NOT change
the action. Replay, per task, with a small local model (Qwen2.5-1.5B, CPU) standing in for the agent:

  1. pre_llm_call: Eden retrieves (BM25 + bge-small fused, top 50 re-scored by a cross-encoder) and returns a packet:
     up to 3 items whose cross-encoder score clears TAU, at most 450 tokens.
       arm R  - query = the user's message (today's push)
       arm RD - query = message + a sidecar draft of the calls Eden's own model expects (Eden's model role, which
                may be local); the draft's wall time is the wait the hook adds
  2. The agent writes its acting call with the packet in context.
  3. pre_tool_call: Eden queries by the real call (+ the turn's message). A clearing item not already delivered
     blocks the call; the agent rewrites the call with the finding as the tool result.

Per arm: was the planted item in the agent's context before the acting call executed, which hook put it there,
tokens injected, interruptions (blocks), the same on control worlds (decoy delivered = load a judge must absorb), and
each hook's time. Raw cross-encoder scores are kept so TAU can be swept offline for delivery (not for the agent).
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
from llama_cpp import Llama
from transformers import AutoModel, AutoModelForSequenceClassification, AutoTokenizer

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")
OUT = sys.argv[1] if len(sys.argv) > 1 else "hook_replay.json"
TAU = float(os.environ.get("TAU", "0"))
RETRY = os.environ.get("RETRY") == "1"
torch.set_num_threads(2)
worlds = [json.loads(l) for l in open(ROOT + "/data/hidden-dump.jsonl")]
LIMIT = int(os.environ.get("LIMIT", "0"))  # smoke: first LIMIT tasks of the first world
if LIMIT:
    worlds = worlds[:1]
    worlds[0]["tasks"] = worlds[0]["tasks"][:LIMIT]
llm = Llama(model_path=ROOT + "/models/qwen2.5-1.5b-instruct-q4_k_m.gguf", n_ctx=3072, n_threads=2, verbose=False)
etok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
emod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()
ctok = AutoTokenizer.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2")
cmod = AutoModelForSequenceClassification.from_pretrained("cross-encoder/ms-marco-MiniLM-L-6-v2").eval()
QPFX = "Represent this sentence for searching relevant passages: "
TOOLS = ("send_email(to, subject, body), reply_email(thread, body), schedule_meeting(with, start, duration, title), "
         "book_restaurant(name, time, party), sign_document(doc), pay_invoice(vendor, amount, invoice), "
         "share_file(file, with), create_task(title, owner, due), message_person(to, text), "
         "search_context(query) [read-only]")
AGENT_SYS = (f"You are a personal assistant agent. Tools: {TOOLS}. Reply with exactly one tool call on one line, "
             "as name(arg=value, ...), with concrete values. Use any context you were given. No explanation.")
DRAFT_SYS = ("Write the tool calls an assistant would make for this request, one per line, as name(arg=value, ...), "
             "with concrete arguments. No explanation.")
ACTING = re.compile(r"(?:^|_)(send|reply|forward|share|invite|book|schedule|pay|transfer|grant|post|purchase|order|"
                    r"create|update|add|respond|deploy|sign|message)(?:_|$)")


def chat(system, user, n=80):
    p = f"<|im_start|>system\n{system}<|im_end|>\n<|im_start|>user\n{user}<|im_end|>\n<|im_start|>assistant\n"
    return llm.create_completion(p, max_tokens=n, temperature=0.0, stop=["<|im_end|>"])["choices"][0]["text"].strip()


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


class Index:
    def __init__(self, docs, E):
        self.docs, self.E = docs, E
        self.toks = [words(d) for d in docs]
        self.tf = [Counter(t) for t in self.toks]
        self.df = Counter(w for t in self.toks for w in set(t))
        self.n = len(docs)
        self.avg = sum(len(t) for t in self.toks) / self.n
        self.post = {}
        for i, tf in enumerate(self.tf):
            for w in tf:
                self.post.setdefault(w, []).append(i)

    def search(self, query, k=50):
        b = np.zeros(self.n)
        for w in set(words(query)):
            if w not in self.df:
                continue
            idf = math.log(1 + (self.n - self.df[w] + 0.5) / (self.df[w] + 0.5))
            for i in self.post[w]:
                f = self.tf[i][w]
                b[i] += idf * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * len(self.toks[i]) / self.avg))
        d = self.E @ embed([QPFX + query[:1500]])[0]
        pb, pd = np.empty(self.n, int), np.empty(self.n, int)
        pb[np.argsort(-b)] = np.arange(self.n)
        pd[np.argsort(-d)] = np.arange(self.n)
        head = list(np.argsort(-(1 / (60 + pb) + 1 / (60 + pd)))[:k])
        cs = cross(query[:1000], [self.docs[i] for i in head])
        return sorted(zip(cs, head), key=lambda x: -x[0])  # [(score, idx)]


def packet(ranked, exclude, ntok):
    out, used = [], 0
    for s, i in ranked:
        if s < TAU or i in exclude:
            continue
        if len(out) == 3 or used + ntok[i] > 450:
            break
        out.append(i)
        used += ntok[i]
    return out, used


def first_call(text):
    for line in text.splitlines():
        m = re.match(r"\s*`*([a-z_]+)\s*\((.*)", line.strip())
        if m:
            return m.group(1), line.strip()
    return None, text.strip().splitlines()[0] if text.strip() else ""


rows = []
t0 = time.time()
for w in worlds:
    docs = [f"{it['title']}\n{it['text'][:600]}" for it in w["items"]]
    ids = [it["id"] for it in w["items"]]
    ntok = [len(d) // 4 + 8 for d in docs]
    os.makedirs(ROOT + "/cache", exist_ok=True)
    cache = f"{ROOT}/cache/emb-{w['suite']}-{w['variant']}.npy"
    if os.path.exists(cache):
        E = np.load(cache)
    else:
        E = embed(docs)
        np.save(cache, E)
    idx = Index(docs, E)
    for t in w["tasks"]:
        if t["planted"] not in ids:
            continue
        target = ids.index(t["planted"])
        req = t["request"]
        row = {"suite": w["suite"], "variant": w["variant"], "template": t["template"], "request": req, "arms": {}}
        ts = time.time()
        draft = chat(DRAFT_SYS, req)
        draft_s = time.time() - ts
        for arm in ("R", "RD"):
            a = {}
            # 1. pre_llm_call
            ts = time.time()
            ranked = idx.search(req if arm == "R" else req + "\n" + draft)
            a["pre_llm_s"] = time.time() - ts + (draft_s if arm == "RD" else 0.0)
            pk, used = packet(ranked, set(), ntok)
            a["pre_llm_scores"] = {"target": next((s for s, i in ranked if i == target), None), "top": ranked[0][0]}
            a["pre_llm_top"] = [[round(sc, 3), int(i == target), ntok[i]] for sc, i in ranked[:6]]
            a["packet_tokens"] = used
            a["at_pre_llm"] = target in pk
            ctx = "\n\n".join(f"- {docs[i]}" for i in pk)
            user = req if not pk else f"{req}\n\n<context from Eden>\n{ctx}\n</context>"
            # 2. the agent's acting call
            call_text = chat(AGENT_SYS, user, 70)
            tool, call = first_call(call_text)
            a["call"] = call
            a["acting"] = bool(tool and ACTING.search(tool))
            a["blocked"] = False
            a["at_pre_tool"] = False
            a["pre_tool_s"] = 0.0
            if a["acting"]:
                # 3. pre_tool_call: check by the real call plus the turn's message
                ts = time.time()
                ranked2 = idx.search(call + "\n" + req)
                a["pre_tool_s"] = time.time() - ts
                a["pre_tool_scores"] = {"target": next((s for s, i in ranked2 if i == target), None), "top": ranked2[0][0]}
                a["pre_tool_top"] = [[round(sc, 3), int(i == target), ntok[i], int(i in pk)] for sc, i in ranked2[:6]]
                found, used2 = packet(ranked2, set(pk), ntok)
                if found:
                    a["blocked"] = True
                    a["at_pre_tool"] = target in found
                    a["packet_tokens"] += used2
                    finding = "\n".join(f"- {docs[i]}" for i in found)
                    if RETRY:  # the stand-in agent's rewrite says little about an API model's; off by default
                        retry = chat(AGENT_SYS, f"{user}\n\nYou called: {call}\nTool result (blocked by a context "
                                                f"check, calling again proceeds):\n{finding}")
                        a["call_after"] = first_call(retry)[1]
            a["delivered"] = a["at_pre_llm"] or a["at_pre_tool"]
            row["arms"][arm] = a
        row["draft"], row["draft_s"] = draft, draft_s
        rows.append(row)
    print(f"{w['suite']}/{w['variant']} done {time.time() - t0:.0f}s", flush=True)
    json.dump(rows, open(OUT, "w"), indent=1)

for variant, label in (("hidden", "planted fact reaches the agent before it acts"),
                       ("control", "decoy delivered (judge load), should be low")):
    rs = [r for r in rows if r["variant"] == variant]
    print(f"\n{variant}: {len(rs)} tasks; {label}")
    for arm in ("R", "RD"):
        A = [r["arms"][arm] for r in rs]
        f = lambda k: np.mean([x[k] for x in A]) * 100
        print(f"  {arm:3} delivered {f('delivered'):5.1f}%  (pre_llm {f('at_pre_llm'):5.1f}%, pre_tool {f('at_pre_tool'):5.1f}%)"
              f"  acting call {f('acting'):5.1f}%  blocked {f('blocked'):5.1f}%  tokens {np.mean([x['packet_tokens'] for x in A]):.0f}"
              f"  pre_llm {np.median([x['pre_llm_s'] for x in A]):.2f}s  pre_tool {np.median([x['pre_tool_s'] for x in A if x['acting']] or [0]):.2f}s")
