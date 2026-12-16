"""PoC R2: a recall encoder trained from scratch, with identity tokens.

The linker (spec_link.py) reads a (request, item) pair together, so it cannot scan every item on a device for each
request. Recall has to be a lookup: items encoded once at ingest, the request encoded once, a cheap score per item.
Similarity encoders (bge-small: 49.5% of hidden facts in the top 10, PoC O) match wording; the hidden fact is linked by
a *relation*. This encoder is built for relations:

  - Identity tokens. A name, an email's name and organisation parts, and a resolved calendar day each become a token
    whose vector is a fixed random vector seeded by its value (never trained), plus a learned type vector, and the
    fixed part is added again at the output. Two mentions of the same person or day therefore match by identity,
    whatever the name: the network cannot memorise names, only learn when identity matters.
  - Dates resolve to absolute days on both sides. "Friday" in a request made on Tuesday 3 Nov and "6 Nov" in an item
    become the same day token.
  - Everything else: hashed words and character trigrams (any language, no vocabulary).
  - Late interaction (ColBERT-style MaxSim) over per-token vectors: each request token finds its best item token.
  - Trained contrastively on Eden's training worlds (and GEN triples): the planted item must outscore the control
    world's look-alike, other tasks' facts, and every other item in the batch.

Test: the planted fact's rank among all ~1,500 items of its world (the five test suites), against PoC O's lanes.

Usage: python spec_recall.py TRAIN_DUMP.jsonl TEST_DUMP.jsonl OUT.json
Env: DIM (128), LAYERS (2), STEPS (4000), GROUPS (16), DEVICE, GEN, MAXLEN (160)
"""

import datetime as dt
import json
import os
import random
import re
import sys
import time
import zlib

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spec_link as L  # noqa: E402  (shared parsing: names, dates, hashing)
import spec_time as T  # noqa: E402  (multilingual dates, ranges, spans)

DIM = int(os.environ.get("DIM", "128"))
LAYERS = int(os.environ.get("LAYERS", "2"))
STEPS = int(os.environ.get("STEPS", "4000"))
GROUPS = int(os.environ.get("GROUPS", "16"))
MAXLEN = int(os.environ.get("MAXLEN", "160"))
USE_TIME = os.environ.get("TIME", "1") == "1"  # spec_time's days, ranges and spans; 0 = the first parser
SPAN_DAYS = 14
DEVICE = os.environ.get("DEVICE", "cuda" if torch.cuda.is_available() else "cpu")
BUCKETS = 1 << 16
TYPES = {"word": 0, "name": 1, "org": 2, "day": 3, "amt": 4, "cls": 5}
SEED = int(os.environ.get("SEED", "3"))
random.seed(SEED)
torch.manual_seed(SEED)


def ident_vec(key):
    g = torch.Generator().manual_seed(zlib.crc32(key.encode()))
    v = torch.randn(DIM, generator=g)
    return v / v.norm()


def tokenize(text, now_ms, is_request):
    """[(hash ids, type, identity key or None)]: identities for names, email parts and resolved days."""
    now = dt.datetime.fromtimestamp(now_ms / 1000, dt.timezone.utc).date()
    out = [([L.h("[cls]")], "cls", None)]
    known = L.names(text)

    def day_token(o):
        return ([L.h("S#day")], "day", f"day:{o}")
    spans = []
    if USE_TIME:
        # Every day a date, range or until/by span covers becomes a day identity (up to a fortnight), so "away
        # 4-9 Nov" meets a request about the 6th; a request also gets its implied days (tomorrow, next week).
        n = now.toordinal()
        for a, b, oa, ob, kind in T.spans(text, now):
            if kind == "after":
                ob = oa
            days = list(range(oa, ob + 1))[:SPAN_DAYS] if 0 <= ob - oa else [oa]
            spans.append((a, b, [day_token(o) for o in days]))
        if is_request:
            have = {o for *_, toks in spans for _, _, o in toks}
            for o in sorted(T.target_days(text, now)):
                if f"day:{o}" not in have:
                    out.append(day_token(o))
        return _finish(text, sorted(spans, key=lambda x: x[0]), out, known)
    # Resolve dates to absolute days.
    for m in L.DATE_RE.finditer(text):
        o = L.day_of(m, now.toordinal(), now.year)
        if o is not None:
            spans.append((m.start(), m.end(), day_token(o)))
    for m in L.WD_RE.finditer(text):
        wd = L.WEEKDAYS[m.group(1).lower()]
        ahead = (wd - now.weekday()) % 7
        # In a request a weekday means the next one; in an item, the next one too (items announce what is coming).
        o = now.toordinal() + (ahead if ahead or not is_request else 7)
        spans.append((m.start(), m.end(), day_token(o)))
    spans.sort()
    return _finish(text, [(a, b, [tok]) for a, b, tok in spans], out, known)


def _finish(text, spans, out, known):
    pos, pieces = 0, []
    for a, b, tok in spans:
        if a < pos:
            continue
        pieces.append((text[pos:a], None))
        pieces.append((None, tok))
        pos = b
    pieces.append((text[pos:], None))
    for chunk, tok in pieces:
        if tok:
            out.extend(tok)
            continue
        for m in re.finditer(r"\S+@\S+|[£$€]\s?\d[\d,.]*|\w+|[^\w\s]", chunk):
            w = m.group(0)
            if "@" in w and "." in w:
                local, _, dom = w.strip("<>,;").partition("@")
                for p in re.findall(r"[a-z]{3,}", local.lower()):
                    out.append(([L.h("S@name")], "name", f"name:{p}"))
                for p in re.findall(r"[a-z]{3,}", dom.lower())[:-1]:
                    if p not in ("gmail", "mail", "outlook", "hotmail", "yahoo", "icloud", "com", "org"):
                        out.append(([L.h("S@org")], "org", f"name:{p}"))
            elif w[0] in "£$€":
                out.append(([L.h("S$amt")], "amt", None))
            elif w[0].isupper() and w.lower() in known:
                out.append(([L.h("S@name")], "name", f"name:{w.lower()}"))
            else:
                out.append((L.ids(w.lower()), "word", None))
            if len(out) >= MAXLEN:
                return out
    return out[:MAXLEN]


class Enc(nn.Module):
    def __init__(self):
        super().__init__()
        self.emb = nn.EmbeddingBag(BUCKETS, DIM, mode="sum", padding_idx=0)
        self.typ = nn.Embedding(len(TYPES), DIM)
        self.pos = nn.Embedding(MAXLEN, DIM)
        self.side = nn.Embedding(2, DIM)
        layer = nn.TransformerEncoderLayer(DIM, 4, DIM * 4, dropout=0.1, batch_first=True, norm_first=True,
                                           activation="gelu")
        self.enc = nn.TransformerEncoder(layer, LAYERS, enable_nested_tensor=False)
        self.out = nn.Linear(DIM, DIM)
        self.id_in = nn.Parameter(torch.tensor(1.0))
        self.id_out = nn.Parameter(torch.tensor(1.0))

    def forward(self, flat, offsets, typ, idv, mask, side):
        B, T = typ.shape
        x = self.emb(flat, offsets).view(B, T, DIM) + self.typ(typ) + self.pos.weight[:T][None] + self.id_in * idv
        x = x + self.side.weight[side][:, None]
        x = self.enc(x, src_key_padding_mask=~mask)
        x = self.out(x) + self.id_out * idv
        return F.normalize(x, dim=-1) * mask[..., None]


def batch(seqs):
    T = max(len(s) for s in seqs)
    flat, off, typ, idv, mask = [], [], [], torch.zeros(len(seqs), T, DIM), []
    for b, s in enumerate(seqs):
        for i in range(T):
            off.append(len(flat))
            flat.extend(s[i][0] if i < len(s) else [0])
            if i < len(s) and s[i][2]:
                idv[b, i] = ident_vec(s[i][2])
        typ.append([TYPES[t[1]] for t in s] + [0] * (T - len(s)))
        mask.append([True] * len(s) + [False] * (T - len(s)))
    t = lambda x, d: torch.tensor(x, dtype=d, device=DEVICE)
    return t(flat, torch.long), t(off, torch.long), t(typ, torch.long), idv.to(DEVICE), t(mask, torch.bool)


def encode(model, seqs, side):
    out = []
    for i in range(0, len(seqs), 128):
        b = batch(seqs[i:i + 128])
        out.append(model(*b, torch.full((len(seqs[i:i + 128]),), side, device=DEVICE)))
    return out


def maxsim(q, d):
    """q [Tq, D], d [N, Td, D] -> [N]: per request token, its best item token, summed."""
    return torch.einsum("qd,ntd->nqt", q, d).max(-1).values.sum(-1)


def item_text(it, now_ms=None):
    age = T.age_token(it.get("at"), now_ms) + " " if USE_TIME and now_ms else ""
    return (age + it["title"] + "\n" + it["text"])[:900]


def committee(paths, test_w, OUT):
    """Score the test worlds with several saved encoders (different seeds or data) and fuse them.

    Tiny encoders trained from different starts miss different facts, so a committee recalls far more than any
    member. Reported per budget B: lanes (each member's top B/M, merged) and rrf (reciprocal-rank fusion's top B).
    """
    models = []
    for p in paths:
        m = Enc().to(DEVICE)
        m.load_state_dict(torch.load(p, map_location=DEVICE))
        models.append(m.eval())
    M = len(models)
    rows = []
    with torch.no_grad():
        for w in test_w:
            if w["variant"] != "hidden":
                continue
            seqs = [tokenize(item_text(it, w["now"]), w["now"], False) for it in w["items"]]
            Ds = [encode(m, seqs, 1) for m in models]
            idx = {it["id"]: i for i, it in enumerate(w["items"])}
            for t in w["tasks"]:
                if t["planted"] not in idx:
                    continue
                q = tokenize(t["request"], w["now"], True)
                pos = []
                for m, D in zip(models, Ds):
                    qq = encode(m, [q], 0)[0][0]
                    s = torch.cat([maxsim(qq, d) for d in D]).cpu().numpy()
                    pos.append(np.argsort(np.argsort(-s, kind="stable"), kind="stable") + 1)  # rank of every item
                f = idx[t["planted"]]
                rrf = sum(1.0 / (60 + r) for r in pos)
                rows.append({"suite": w["suite"], "template": t["template"], "n": len(seqs),
                             "member": [int(r[f]) for r in pos], "rrf": int((rrf > rrf[f]).sum()) + 1})
    res = {"members": M}
    for B in (10, 20, 50, 100):
        per = -(-B // M)
        res[f"lanes@{B}"] = float(np.mean([min(r["member"]) <= per for r in rows]))
        res[f"rrf@{B}"] = float(np.mean([r["rrf"] <= B for r in rows]))
        res[f"member@{B}"] = [float(np.mean([r["member"][k] <= B for r in rows])) for k in range(M)]
    print(json.dumps(res, indent=1), flush=True)
    res["ranks"] = rows
    json.dump(res, open(OUT, "w"), indent=1)


def main():
    TRAIN, TEST, OUT = sys.argv[1:4]
    test_w = L.load(TEST, lambda s: s in L.TEST_SUITES)
    if os.environ.get("EVAL"):
        return committee([p for p in os.environ["EVAL"].split(",") if p], test_w, OUT)
    train_w = L.load(TRAIN, lambda s: s not in L.TEST_SUITES)
    test_templates = {t["template"] for w in test_w for t in w["tasks"]}
    tr = [e for e in L.examples(train_w, n_random=6) if e[2] not in test_templates]
    groups = {}
    for e in tr:
        g = groups.setdefault((e[0], e[3], e[1]), {"req": e[0], "now": e[1], "pos": None, "neg": []})
        if e[5]:
            g["pos"] = e[4]
        else:
            g["neg"].append(e[4])
    groups = [g for g in groups.values() if g["pos"]]
    for path in [p for p in os.environ.get("GEN", "").split(",") if p]:
        for line in open(path):
            d = json.loads(line)
            if L.same_item(d["fact"], d["lookalike"]):
                continue  # the look-alike is the fact word for word: a contradiction
            it = lambda x: {"title": str(x.get("title", "")), "text": str(x.get("text", ""))}
            groups.append({"req": d["request"], "now": d.get("now_ms", 1792540800000), "pos": it(d["fact"]),
                           "neg": [it(d["lookalike"]), it(d["related"])]})
    for g in groups:
        g["q"] = tokenize(g["req"], g["now"], True)
        g["p"] = tokenize(item_text(g["pos"], g["now"]), g["now"], False)
        g["n"] = [tokenize(item_text(x, g["now"]), g["now"], False) for x in g["neg"]]
    print(f"{len(groups)} training groups", flush=True)

    model = Enc().to(DEVICE)
    print(f"params {sum(p.numel() for p in model.parameters()) / 1e6:.1f}M", flush=True)
    opt = torch.optim.AdamW(model.parameters(), lr=5e-4, weight_decay=0.01)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=5e-4, total_steps=STEPS, pct_start=0.06)
    t0 = time.time()
    model.train()
    for step in range(STEPS):
        gs = random.sample(groups, GROUPS)
        docs = [g["p"] for g in gs]
        for g in gs:
            docs += random.sample(g["n"], min(3, len(g["n"])))
        q = model(*batch([g["q"] for g in gs]), torch.zeros(len(gs), dtype=torch.long, device=DEVICE))
        d = model(*batch(docs), torch.ones(len(docs), dtype=torch.long, device=DEVICE))
        sc = torch.stack([maxsim(q[i], d) for i in range(len(gs))]) / 0.05 / 8
        loss = F.cross_entropy(sc, torch.arange(len(gs), device=DEVICE))
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        sched.step()
        if step % 250 == 0 or step == STEPS - 1:
            print(f"step {step} loss {loss.item():.3f} {time.time() - t0:.0f}s", flush=True)

    model.eval()
    ranks = []
    t_enc = t_q = 0.0
    n_items = 0
    with torch.no_grad():
        for w in test_w:
            if w["variant"] != "hidden":
                continue
            t0 = time.time()
            seqs = [tokenize(item_text(it, w["now"]), w["now"], False) for it in w["items"]]
            D = encode(model, seqs, 1)
            t_enc += time.time() - t0
            n_items += len(seqs)
            idx = {it["id"]: i for i, it in enumerate(w["items"])}
            for t in w["tasks"]:
                if t["planted"] not in idx:
                    continue
                t0 = time.time()
                q = encode(model, [tokenize(t["request"], w["now"], True)], 0)[0][0]
                s = torch.cat([maxsim(q, d) for d in D]).cpu().numpy()
                t_q += time.time() - t0
                rank = int((s > s[idx[t["planted"]]]).sum()) + 1
                ranks.append({"suite": w["suite"], "template": t["template"], "rank": rank, "n": len(seqs)})
    rk = np.array([r["rank"] for r in ranks])
    res = {"top": {k: float(np.mean(rk <= k)) for k in (1, 3, 10, 20, 50, 100)}, "median": float(np.median(rk)),
           "ms_per_item_ingest": t_enc / n_items * 1000, "ms_per_request_all_items": t_q / len(ranks) * 1000}
    for su in sorted(L.TEST_SUITES):
        r = np.array([x["rank"] for x in ranks if x["suite"] == su])
        res[su] = {"top10": float(np.mean(r <= 10)), "top50": float(np.mean(r <= 50))}
    print(json.dumps(res, indent=1), flush=True)
    res["ranks"] = ranks
    json.dump(res, open(OUT, "w"), indent=1)
    torch.save(model.state_dict(), OUT + ".pt")


if __name__ == "__main__":
    main()
