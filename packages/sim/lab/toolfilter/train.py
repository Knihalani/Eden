"""Train and evaluate tiny query-focused tool-result selectors.

Architectures are deliberately small enough to export into a hand-written TypeScript forward pass. The first
production candidate is `cba`: a shared hashed-ngram embedding, a low-rank query/line interaction, typed structural
features, and a tiny MLP. Training and evaluation keep the full output as a set of lines, so examples with no useful
evidence can learn a real empty decision.
"""
import argparse
import json
import os
import pickle
import random
import re
import sys
import time
import zlib
from multiprocessing import Pool
from pathlib import Path

import numpy as np
import torch
import torch.nn as nn
import torch.nn.functional as F

torch.set_float32_matmul_precision("high")

WORD = re.compile(r"[a-z0-9_./$:-]+", re.I)
CONTENT_WORD = re.compile(r"[a-z0-9]+")
NUM = re.compile(r"\d")
FEATN = 62
QCAP = 56


def norm_text(s):
    return " ".join(s.lower().replace("_", " ").replace("-", " ").split())


def htxt(kind, text, bits):
    return zlib.crc32(kind + b" " + text.encode("utf-8", "ignore")) & ((1 << bits) - 1)


def ngram_ids(text, bits=16, cap=32, qtokens=None, qtypes=None):
    """Deterministic query-aware priority packing of unique ngram hashes, capped.

    Dense retrieval lines often put sender, citation and date boilerplate before the answer. A fixed prefix cap loses
    exactly the words that matter, so ngrams involving query content words or query-relevant values are promoted.
    The bag itself remains unordered downstream; packing order only decides what survives the cap. Short lines keep
    the original word/bigram/character priority order exactly.
    """
    t = norm_text(text)[:600]
    qtokens = qtokens or set()
    qtypes = qtypes or set()
    # Subject-invariant masking: a query token without evidence-type semantics (a name, project or place) is
    # canonicalized to a per-query placeholder before hashing, in both the query and line streams. Attention and
    # overlap channels still match it exactly, but the embedding table can never memorise or suppress specific
    # subjects — the only thing the model can learn is how a matched subject behaves.
    qsorted = sorted(qtokens)

    def canon(w):
        if w in qtokens and not evidence_types(w):
            return f"qxw{qsorted.index(w)}"
        return w

    raw_words = WORD.findall(t)[:72]
    words = [canon(w) for w in raw_words]
    entries = []
    seen = set()
    numeric_boost = bool(qtypes & {"cost", "deadline", "reference", "version", "threshold"})

    def boost_word(w):
        score = 0
        parts = CONTENT_WORD.findall(w)
        if w in qtokens or any(part in qtokens for part in parts):
            score += 100
        if numeric_boost and (NUM.search(w) or re.fullmatch(r"(?:\$?\d[\d,]*(?:\.\d+)?|\d{1,2}(?::\d{2})?(?:am|pm)?|\d+x)", w)):
            score += 60
        if qtypes and any(re.search(TYPE_PATTERNS.get(k, r"a^"), w) for k in qtypes):
            score += 40
        return score

    def add(x, score):
        if x not in seen:
            seen.add(x)
            entries.append((x, score, len(entries)))

    for wi, w in enumerate(words):
        add(htxt(b"w", w, bits), 100 + boost_word(raw_words[wi]))
    for i in range(1, len(words)):
        add(
            htxt(b"b", words[i - 1] + " " + words[i], bits),
            50 + max(boost_word(raw_words[i - 1]), boost_word(raw_words[i])),
        )
    for wi, w in enumerate(words):
        if len(w) > 4:
            for j in range(0, min(len(w) - 2, 8)):
                add(htxt(b"c", w[j:j + 3], bits), 10 + boost_word(raw_words[wi]))
    if not entries:
        return [1]
    if len(entries) > cap:
        entries = sorted(entries, key=lambda x: (-x[1], x[2]))[:cap]
    return [x[0] for x in entries]


FUNCTION_WORDS = {
    "a", "an", "the", "is", "are", "was", "were", "be", "been", "of", "for", "to", "in", "on", "at",
    "by", "with", "from", "and", "or", "as", "it", "this", "that", "these", "those", "what", "which", "who",
    "when", "where", "why", "how", "does", "do", "did", "i", "we", "you", "they", "he", "she", "me", "us",
    "them", "my", "our", "your", "their", "before", "after", "into", "about", "over", "under",
}


def token_set(text):
    # Evidence overlap must use punctuation-insensitive content words: paths, hostnames and colon-delimited
    # operational lines still share their entity tokens with natural-language questions.
    return {x for x in CONTENT_WORD.findall(norm_text(text)) if x not in FUNCTION_WORDS}


def nums(text):
    return set(re.findall(r"(?<![\w])(?:\$?\d[\d,]*(?:\.\d+)?|\d{4}-\d{2}-\d{2}|[A-Z]{2,5}-[A-Z0-9]{4,10})(?![\w])", text))


TYPE_PATTERNS = {
    "error": r"\b(error|fail\w*|fatal|exception|breakage|problem|fault|outage|quota exceeded|escalation required|requires escalation)\b",
    "blocked": r"\b(blocked|blocking|hold|held|frozen|freeze|prevented|stopped|paused|pause|release condition|release decision|signoff|cannot proceed|can t proceed|waiting on|held up)\b",
    "owner": r"\b(owner|maintainer|contact|responsible person|point person|owns|organis\w*|organizer|sent by|reply|waiting on me)\b",
    "deadline": r"\b(deadline|due date|due|expiry|expires|expire|cutoff|lapses|when|date|time|start\w*|begin\w*|appointment|booking|renewal|schedule|runs from|hours?)\b",
    "cost": r"\b(cost|price|fee|charge|amount|pay|paid|payment|monthly cost|rate|premium|discount|per month|financially|total for)\b",
    "config": r"\b(config|configured|setting|configuration|flag|option|timeout|retry count|memory limit|endpoint|port)\b",
    "version": r"\b(version|release|build|revision|deployed build)\b",
    "reference": r"\b(reference|identifier|id|ticket number|booking ref\w*|confirmation|follow up)\b",
    "location": r"\b(where|file|path|implements|wired|startup|located|location|venue|place|logistics|is at)\b",
    "status": r"\b(status|state|active|current|confirmed|cancelled|superseded|complete\w*|pending|outstanding|paid|unpaid)\b",
    "command": r"\b(command|script|verification gate|pre merge|check|run)\b",
    "threshold": r"\b(lower bound|minimum|min|threshold|stops|limit|ceiling|cap|maximum|max)\b",
    "mechanism": r"\b(stage|cascade|called|turn on|enable|trial|mechanism|component|part|step|how)\b",
}


def evidence_types(text):
    low = norm_text(text)
    return {k for k, pat in TYPE_PATTERNS.items() if re.search(pat, low)}


def intent_evidence_types(text):
    types = evidence_types(text)
    low = norm_text(text)
    if re.search(r"\b(accept|accepting|take|commit|book)\b", low) and "cost" in types:
        types.add("deadline")
    if re.search(r"\b(?:pay|paid|payment|transfer|arrange|send)\b", low) and "cost" in types:
        types.add("status")
    return types


def line_features(line, qtokens, qnums, pos, count, lines=None, qtypes=None, qgrams=None, linegrams=None):
    t = line.strip()
    low = norm_text(t)
    toks = {x for x in CONTENT_WORD.findall(low) if x not in FUNCTION_WORDS}
    inter = len(toks & qtokens)
    cover = inter / max(1, len(qtokens))
    nnums = nums(t)
    nmatch = len(nnums & qnums)
    ltypes = evidence_types(t)
    qtypes = qtypes or set()
    qgrams = set(qgrams or [])
    linegrams = set(linegrams or [])
    goverlap = len(qgrams & linegrams)
    type_overlap = bool(ltypes & qtypes)
    indent = len(line) - len(line.lstrip(" "))
    punct = sum(c in "{}[](),:;" for c in t) / max(1, len(t))
    # Typed channels first mirror the coarse v1 features, then expose the evidence state machine a line-only bag
    # cannot see: diff add/remove, quoting, structured status keys and status lines just beside a JSON record.
    around = lines or [line]
    tail = " ".join(norm_text(x) for x in around[pos + 1:pos + 4])
    head = " ".join(norm_text(x) for x in around[max(0, pos - 3):pos])
    stale_re = r"\b(historical|archiv\w*|legacy|superseded|old)\b|rolled back"
    structural_current = bool(re.search(r"\b(active|current)\b", low) or re.search(r"\b(?:status|state)\b.{0,48}\b(current|active)\b", tail + " " + head) or (t.startswith("+") and not t.startswith("+++")))
    structural_stale = bool(re.search(stale_re, low) or re.search(r"\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b", tail + " " + head) or (t.startswith("-") and not t.startswith("---")) or (t.startswith(">") and "superseded" in low))
    flags = [
        bool(re.search(r"\b(error|fail|fatal|exception|blocked|hold|deadline|owner|cost|version|reference)\b", low)),
        bool(re.search(r"\b(not|no longer|resolved|cleared|cancelled|inactive|archiv|legacy|superseded|old)\b", low)),
        t.startswith(("#", "##", "diff ", "@@", "Subject:", "From:", "Date:")),
        bool(re.match(r"^[A-Z][A-Z _-]{5,}\s*$", t)),
        bool(re.match(r"^\s*[{}\[\]],?$", t)),
        bool(re.match(r"^\s*['\"][^'\"]+['\"]\s*:", t)),
        "|" in t or ("," in t and len(t.split(",")) >= 4),
        bool(re.match(r"^\d{4}-\d{2}-\d{2}T", t)),
        "/" in t and re.search(r"\.\w{1,5}\b", t) is not None,
        t.startswith((">", "+", "-")),
        bool(re.search(r"\b(true|false|null|none)\b", low)),
        bool(re.search(r"\b(active|current|production|required|must|escalation)\b", low)),
        bool(re.search(r"\b(active|current)\b", low)),
        bool(re.search(r"\b(resolved|cleared|closed)\b", low)),
        bool(re.search(stale_re, low)),
        bool(re.search(r"\b(not|no longer|never)\b", low)),
        bool(re.search(r"escalation required|must be|\brequired\b", low)),
        t.startswith("+") and not t.startswith("+++"),
        t.startswith("-") and not t.startswith("---"),
        t.startswith(">"),
        t.startswith(("diff ", "@@", "---", "+++")),
        bool(re.search(r"['\"]?(?:status|state)['\"]?\s*[:=]", low)),
        bool(re.search(r"\b(?:status|state)\b.{0,48}\b(current|active)\b", tail)),
        bool(re.search(r"\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b", tail)),
        bool(re.search(r"\b(?:status|state)\b.{0,48}\b(current|active)\b", head)),
        bool(re.search(r"\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b", head)),
        bool(re.search(r"\b(blocking issue|deadline|owner|cost|version|reference|config|setting)\b", low)),
        structural_current,
        structural_stale,
        type_overlap,
        bool(ltypes and qtypes and not type_overlap),
        bool(ltypes),
        bool(qtypes),
        type_overlap and structural_current,
        type_overlap and structural_stale,
        bool(ltypes and qtypes and not type_overlap and structural_current),
        bool(ltypes and qtypes and not type_overlap and structural_stale),
        bool(re.match(r"^\s*(\d+[.)]|[-*]\s+\*\*)", t)),
        "**" in t,
        "process.env" in t or t.startswith("export const") or t.startswith("const "),
        bool(re.search(r"(?:packages|src|docs)/[\w./-]+\.(?:ts|tsx|js|md|py|json)\b", t)),
        bool(re.search(r"\b(?:check|verify|test|lint|eval|proxy)[\w:.-]{0,60}\s*[:=]\s*[\"']", t) or "bun run" in t or ".sh" in t),
    ]
    vals = [
        min(1.0, len(t) / 240), pos / max(1, count - 1), min(1.0, indent / 24), min(1.0, len(toks) / 30),
        min(1.0, punct * 3), inter / 8, cover, min(1.0, nmatch / 2), min(1.0, len(nnums) / 4),
        float(bool(NUM.search(t))), float(len(t) < 8), float(len(t) > 180), min(1.0, len(set(t)) / 60),
        float(t == ""), 1.0 if inter == 0 else 0.0, min(1.0, len(qtokens) / 30),
        min(1.0, goverlap / 8), goverlap / max(1, len(linegrams)), goverlap / max(1, len(qgrams)),
    ]
    return np.array(vals + [float(x) for x in flags] + [0.0] * (FEATN - len(vals) - len(flags)), dtype=np.float32)


def prepare_row(row, bits=16, cap=32):
    qtext = row["intent"] + "\n" + row["tool"] + " " + row["args"]
    qtokens = token_set(row["intent"] + " " + row["args"])
    qtypes = intent_evidence_types(row["intent"])
    qids = ngram_ids(qtext, bits, QCAP, qtokens, qtypes)
    qnums = nums(row["intent"] + " " + row["args"])
    lines = row["output"].splitlines()
    n = len(lines)
    ids = np.zeros((n, cap), dtype=np.int32)
    mask = np.zeros((n, cap), dtype=np.bool_)
    feats = np.zeros((n, FEATN), dtype=np.float32)
    for i, line in enumerate(lines):
        xs = ngram_ids(line, bits, cap, qtokens, qtypes)
        ids[i, :len(xs)] = xs
        mask[i, :len(xs)] = True
        feats[i] = line_features(line, qtokens, qnums, i, n, lines, qtypes, qids, xs)
    labels = np.zeros(n, dtype=np.float32)
    supp = np.zeros(n, dtype=np.float32)
    hard = np.zeros(n, dtype=np.float32)
    for i in row["positive"]:
        if i < n: labels[i] = 1
    for i in row["support"]:
        if i < n: supp[i] = 1
    for i in row["hard_negative"]:
        if i < n: hard[i] = 1
    return {
        "id": row["id"], "family": row["family"], "tool": row["tool"], "intent": row["intent"], "args": row["args"], "none": bool(row["none"]),
        "qids": np.array(qids + [0] * (QCAP - len(qids)), dtype=np.int32),
        "qmask": np.array([1] * len(qids) + [0] * (QCAP - len(qids)), dtype=np.bool_),
        "ids": ids, "mask": mask, "feats": feats, "labels": labels, "supp": supp, "hard": hard,
        "positive": row["positive"], "support": row["support"], "hard_negative": row["hard_negative"],
        "bytes": len(row["output"].encode()), "output": row["output"],
    }


def prep_one(args):
    row, bits, cap = args
    try:
        return prepare_row(row, bits, cap)
    except Exception as e:
        raise RuntimeError(f"prepare failed for {row.get('id')}: {e}")


def load_rows(path, limit=0):
    rows = [json.loads(l) for l in open(path)]
    random.Random(991).shuffle(rows)
    return rows[:limit] if limit else rows


def cache_path(data, name, limit, bits, cap):
    st = Path(data).stat()
    stamp = f"{st.st_mtime_ns}-{st.st_size}"
    return Path(data).parent / f"cache21-{name}-{limit or 'all'}-b{bits}-c{cap}-q{QCAP}-{stamp}.pkl"


def prepare_file(data, name, limit=0, bits=16, cap=32, jobs=8, force=False):
    cp = cache_path(data, name, limit, bits, cap)
    if cp.exists() and not force:
        with open(cp, "rb") as f:
            return pickle.load(f)
    rows = load_rows(data, limit)
    t = time.time()
    with Pool(jobs) as p:
        out = p.map(prep_one, [(r, bits, cap) for r in rows], chunksize=8)
    with open(cp, "wb") as f:
        pickle.dump(out, f, protocol=4)
    print(f"prepared {name}: {len(out)} rows in {time.time()-t:.1f}s", flush=True)
    return out


def collate(batch):
    B = len(batch)
    L = max(x["ids"].shape[0] for x in batch)
    C = batch[0]["ids"].shape[1]
    Q = batch[0]["qids"].shape[0]
    ids = torch.zeros(B, L, C, dtype=torch.long)
    mask = torch.zeros(B, L, C, dtype=torch.bool)
    feats = torch.zeros(B, L, FEATN)
    labels = torch.zeros(B, L)
    supp = torch.zeros(B, L)
    hard = torch.zeros(B, L)
    lm = torch.zeros(B, L, dtype=torch.bool)
    qids = torch.zeros(B, Q, dtype=torch.long)
    qmask = torch.zeros(B, Q, dtype=torch.bool)
    none = torch.zeros(B)
    for b, x in enumerate(batch):
        n = x["ids"].shape[0]
        ids[b, :n] = torch.from_numpy(x["ids"]).long()
        mask[b, :n] = torch.from_numpy(x["mask"])
        feats[b, :n] = torch.from_numpy(x["feats"])
        labels[b, :n] = torch.from_numpy(x["labels"])
        supp[b, :n] = torch.from_numpy(x["supp"])
        hard[b, :n] = torch.from_numpy(x["hard"])
        lm[b, :n] = True
        qids[b] = torch.from_numpy(x["qids"]).long()
        qmask[b] = torch.from_numpy(x["qmask"])
        none[b] = float(x["none"])
    return {"ids": ids, "mask": mask, "feats": feats, "labels": labels, "supp": supp, "hard": hard,
            "lm": lm, "qids": qids, "qmask": qmask, "none": none, "rows": batch}


def embed_mean(ids, mask, table):
    x = table[ids.clamp_min(0)]
    x = (x * mask.unsqueeze(-1)).sum(-2) / mask.sum(-1, keepdim=True).clamp_min(1).float()
    return x


class CBA(nn.Module):
    def __init__(self, bits=16, dim=32, hidden=64, attention=False):
        super().__init__()
        self.attention = attention
        self.semn = 10 if attention else 5
        self.emb = nn.Parameter(torch.randn(1 << bits, dim) * 0.08)
        self.qproj = nn.Sequential(nn.Linear(dim, hidden), nn.Tanh(), nn.Linear(hidden, dim))
        self.inter = nn.Linear(dim, dim, bias=False)
        if attention:
            self.attn = nn.Linear(dim, dim, bias=False)
        self.head = nn.Sequential(nn.Linear(FEATN + self.semn, hidden), nn.ReLU(), nn.Linear(hidden, hidden // 2), nn.ReLU())
        self.util = nn.Linear(hidden // 2, 1)
        self.supp = nn.Linear(hidden // 2, 1)
        self.nullg = nn.Linear(dim + FEATN, 1)

    def forward(self, b):
        table = self.emb
        q = embed_mean(b["qids"], b["qmask"], table)
        q = self.qproj(q)
        xm = embed_mean(b["ids"], b["mask"], table)
        qw = self.inter(q)
        qn = q / (q * q).sum(-1, keepdim=True).add(1e-8).sqrt()

        def sem_for(x):
            dot = (x * qw.unsqueeze(1)).sum(-1) / (x.shape[-1] ** 0.5)
            xn = x / (x * x).sum(-1, keepdim=True).add(1e-8).sqrt()
            cos = (xn * qn.unsqueeze(1)).sum(-1)
            return [dot, cos, dot * cos, dot.abs(), (x * x).sum(-1).add(1e-8).sqrt() / 8]

        if self.attention:
            # Query-conditioned Bloom attention: each hashed line ngram competes for a share of the line
            # representation. Mean pooling alone lets irrelevant explanatory prose swamp a decisive bold head;
            # attention lets the trained comparator concentrate on the few ngrams that answer this query.
            xt = table[b["ids"].clamp_min(0)]
            qa = self.attn(q)
            logits = (xt * qa[:, None, None, :]).sum(-1) / (xt.shape[-1] ** 0.5)
            logits = logits.masked_fill(~b["mask"], -1e4)
            weight = torch.softmax(logits, dim=-1)
            xa = (xt * weight.unsqueeze(-1)).sum(2)
            # The shipped hybrid keeps mean-pooled semantic channels as a fallback. A focused ablation without
            # them sharpened attention but lost too much exact-match evidence on entity/value questions.
            sem = torch.stack(sem_for(xa) + sem_for(xm), -1)
        else:
            sem = torch.stack(sem_for(xm), -1)
        z = torch.cat([sem, b["feats"]], -1)
        h = self.head(z)
        util = self.util(h).squeeze(-1)
        supp = self.supp(h).squeeze(-1)
        # Query-level no-evidence calibration. It is added to every line utility, not used as a separate answer.
        fmean = (b["feats"] * b["lm"].unsqueeze(-1)).sum(1) / b["lm"].sum(1, keepdim=True).clamp_min(1)
        qfeat = torch.cat([q, fmean], -1)
        nulll = self.nullg(qfeat).squeeze(-1)
        util = util - torch.sigmoid(nulll).unsqueeze(-1) * 2.0
        return util, supp, nulll


def move(b, dev):
    out = {k: (v.to(dev, non_blocking=True) if torch.is_tensor(v) else v) for k, v in b.items()}
    return out


def subset_train_row(row, max_lines, rng):
    """Keep all labelled evidence/negatives plus structural context, then sample ordinary filler.

    Production rows often contain hundreds of lines, while inference's cascade exact-scores only a small candidate
    set. Training every filler line wastes most GPU time and over-represents bulk noise; sampled negatives preserve
    the null gate's distribution without changing the stored prepared cache.
    """
    n = row["ids"].shape[0]
    if not max_lines or n <= max_lines:
        return row
    keep = set()
    labelled = set(row["positive"]) | set(row["support"]) | set(row["hard_negative"])
    for i in labelled:
        keep.update(range(max(0, i - 2), min(n, i + 3)))
    keep.update(range(min(2, n)))
    keep.update(range(max(0, n - 2), n))
    rest = [i for i in range(n) if i not in keep]
    rng.shuffle(rest)
    take = sorted(list(keep) + rest[: max(0, max_lines - len(keep))])
    if len(take) < max_lines:
        return row
    out = dict(row)
    for k in ["ids", "mask", "feats", "labels", "supp", "hard"]:
        out[k] = row[k][take]
    return out


def batcher(rows, bs, shuffle=True, seed=0, max_lines=0):
    idx = list(range(len(rows)))
    rng = random.Random(seed)
    if shuffle:
        rng.shuffle(idx)
    for i in range(0, len(idx), bs):
        picked = [rows[j] for j in idx[i:i + bs]]
        if max_lines:
            picked = [subset_train_row(x, max_lines, rng) for x in picked]
        yield collate(picked)


def loss_fn(model, b, hard_w=4.0, pos_w=30.0, null_w=0.35, margin_w=2.0):
    util, supp, nulll = model(b)
    valid = b["lm"]
    y = b["labels"]
    # Class imbalance is extreme; positives and hard negatives matter more than ordinary filler.
    w = torch.ones_like(y) + pos_w * y + hard_w * b["hard"] + 0.25 * b["supp"]
    lmain = F.binary_cross_entropy_with_logits(util, y, weight=w, reduction="none")
    lsupp = F.binary_cross_entropy_with_logits(supp, b["supp"], reduction="none") * 0.15
    loss = ((lmain + lsupp) * valid).sum() / valid.sum().clamp_min(1)
    loss = loss + null_w * F.binary_cross_entropy_with_logits(nulll, b["none"])
    # Hard-twin margin: a labelled positive should outscore the best hard twin in the same output.
    neg_inf = torch.tensor(-1e9, device=util.device, dtype=util.dtype)
    pscore = torch.where(y > 0, util, neg_inf).max(1).values
    hscore = torch.where(b["hard"] > 0, util, neg_inf).max(1).values
    both = (y.sum(1) > 0) & (b["hard"].sum(1) > 0)
    if both.any():
        loss = loss + margin_w * ((hscore - pscore + 0.7).clamp_min(0) * both).sum() / both.sum()
    return loss


@torch.no_grad()
def evaluate(model, rows, dev, bs=8, thr=0.0, support_thr=0.0, max_lines=8, max_bytes=1400, max_support=2, margin=12.0):
    model.eval()
    agg = {"n": 0, "prec": [], "rec": [], "uprec": [], "bytes": [], "hardhit": 0, "hardany": 0, "none": 0, "nonecorrect": 0, "exact": 0, "posrows": 0, "selected": []}
    byfam = {}
    for batch in batcher(rows, bs, False):
        b = move(batch, dev)
        with torch.autocast(dev.type, enabled=dev.type == "cuda", dtype=torch.bfloat16):
            util, supp, _nulll = model(b)
        util = util.float().cpu()
        supp = supp.float().cpu()
        for bi, row in enumerate(batch["rows"]):
            n = row["ids"].shape[0]
            scores = util[bi, :n]
            order = torch.argsort(scores, descending=True)
            chosen, total = [], 0
            lines = row["output"].splitlines()
            best = scores[order[0].item()].item() if len(order) else -1e9
            for j in order.tolist():
                if scores[j].item() < thr or scores[j].item() < best - margin or len(chosen) >= max_lines:
                    continue
                cost = len(lines[j].encode()) + 1
                if chosen and total + cost > max_bytes:
                    continue
                chosen.append(j)
                total += cost
            # Once decisive evidence is present, add its labelled structural support (a heading/header/signature)
            # only when the second head is confident. The final renderer preserves document order.
            if chosen:
                added_support = 0
                sorder = torch.argsort(supp[bi, :n], descending=True)
                for j in sorder.tolist():
                    if j in chosen or supp[bi, j].item() < support_thr or len(chosen) >= max_lines or added_support >= max_support:
                        continue
                    cost = len(lines[j].encode()) + 1
                    if total + cost > max_bytes:
                        continue
                    chosen.append(j)
                    total += cost
                    added_support += 1
            ps, ss, hs = set(row["positive"]), set(row["support"]), set(row["hard_negative"])
            ch = set(chosen)
            agg["n"] += 1
            if ps:
                agg["posrows"] += 1
                agg["rec"].append(len(ch & ps) / len(ps))
                agg["prec"].append(len(ch & ps) / max(1, len(ch)))
                agg["uprec"].append(len(ch & (ps | ss)) / max(1, len(ch)))
                agg["exact"] += int(bool(ch & ps))
            if hs:
                agg["hardany"] += 1
                agg["hardhit"] += int(bool(ch & hs))
            if row["none"]:
                agg["none"] += 1
                agg["nonecorrect"] += int(not ch)
            agg["bytes"].append(total / max(1, row["bytes"]))
            agg["selected"].append(len(chosen))
            f = byfam.setdefault(row["family"], {"n": 0, "rec": [], "prec": [], "hardhit": 0, "hardany": 0, "none": 0, "nonecorrect": 0, "bytes": []})
            f["n"] += 1
            if ps:
                f["rec"].append(len(ch & ps) / len(ps)); f["prec"].append(len(ch & ps) / max(1, len(ch)))
            if hs:
                f["hardany"] += 1; f["hardhit"] += int(bool(ch & hs))
            if row["none"]:
                f["none"] += 1; f["nonecorrect"] += int(not ch)
            f["bytes"].append(total / max(1, row["bytes"]))
    def mean(x): return sum(x) / max(1, len(x))
    out = {
        "rows": agg["n"], "linePrecision": mean(agg["prec"]), "lineRecall": mean(agg["rec"]),
        "usefulPrecision": mean(agg["uprec"]), "rowHit": agg["exact"] / max(1, agg["posrows"]),
        "hardRowRate": agg["hardhit"] / max(1, agg["hardany"]), "nullRows": agg["none"],
        "nullCorrect": agg["nonecorrect"] / max(1, agg["none"]), "byteRatio": mean(agg["bytes"]),
        "selectedLines": mean(agg["selected"]),
        "families": {k: {"rows": v["n"], "lineRecall": mean(v["rec"]), "linePrecision": mean(v["prec"]),
                          "hardRowRate": v["hardhit"] / max(1, v["hardany"]),
                          "nullCorrect": v["nonecorrect"] / max(1, v["none"]), "byteRatio": mean(v["bytes"])}
                      for k, v in sorted(byfam.items())},
    }
    return out


def lexical_eval(rows, max_lines=8, max_bytes=1400):
    """BM25-ish lexical baseline over query tokens."""
    agg = {"n": 0, "prec": [], "rec": [], "bytes": [], "hardhit": 0, "hardany": 0, "none": 0, "nonecorrect": 0, "exact": 0, "posrows": 0}
    for row in rows:
        q = token_set(row["intent"] + " " + row["args"])
        lines = row["output"].splitlines()
        scored = []
        for i, line in enumerate(lines):
            toks = token_set(line)
            rare = sum(1 for t in toks & q if len(t) >= 4)
            score = rare + 0.25 * len(toks & q) + 0.1 * len(nums(line) & nums(row["intent"] + row["args"]))
            scored.append((score, i))
        chosen, total = [], 0
        for score, i in sorted(scored, reverse=True):
            if score <= 0 or len(chosen) >= max_lines: continue
            cost = len(lines[i].encode()) + 1
            if chosen and total + cost > max_bytes: continue
            chosen.append(i); total += cost
        ps, ss, hs = set(row["positive"]), set(row["support"]), set(row["hard_negative"])
        ch = set(chosen)
        agg["n"] += 1
        if ps:
            agg["posrows"] += 1; agg["rec"].append(len(ch & ps) / len(ps)); agg["prec"].append(len(ch & ps) / max(1, len(ch))); agg["exact"] += int(bool(ch & ps))
        if hs: agg["hardany"] += 1; agg["hardhit"] += int(bool(ch & hs))
        if row["none"]: agg["none"] += 1; agg["nonecorrect"] += int(not ch)
        agg["bytes"].append(total / max(1, row["bytes"]))
    mean = lambda x: sum(x) / max(1, len(x))
    return {"rows": agg["n"], "linePrecision": mean(agg["prec"]), "lineRecall": mean(agg["rec"]),
            "rowHit": agg["exact"] / max(1, agg["posrows"]), "hardRowRate": agg["hardhit"] / max(1, agg["hardany"]),
            "nullCorrect": agg["nonecorrect"] / max(1, agg["none"]), "byteRatio": mean(agg["bytes"])}


def train(args):
    random.seed(args.seed)
    torch.manual_seed(args.seed)
    data = Path(args.data)
    train_rows = prepare_file(str(data / "train.jsonl"), "train", args.train_limit, args.bits, args.cap, args.jobs)
    for extra in args.extra_train.split(","):
        if extra.strip():
            path = data / extra.strip()
            train_rows += prepare_file(str(path), path.stem, 0, args.bits, args.cap, args.jobs)
    dev_rows = prepare_file(str(data / "dev.jsonl"), "dev", args.dev_limit, args.bits, args.cap, args.jobs)
    for extra in args.extra_dev.split(","):
        if extra.strip():
            path = data / extra.strip()
            dev_rows += prepare_file(str(path), path.stem, 0, args.bits, args.cap, args.jobs)
    dev = torch.device("cuda" if torch.cuda.is_available() and not args.cpu else "cpu")
    print("device", dev, torch.cuda.get_device_name(0) if dev.type == "cuda" else "", flush=True)
    model = CBA(args.bits, args.dim, args.hidden, attention=args.attention).to(dev)
    if args.init:
        model.load_state_dict(torch.load(args.init, map_location="cpu", weights_only=False)["model"])
        print("initialised", args.init, flush=True)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=1e-4)
    best = -1
    for epoch in range(args.epochs):
        model.train()
        t = time.time(); losses = []
        for b0 in batcher(train_rows, args.batch, True, args.seed + epoch, args.max_train_lines):
            b = move(b0, dev)
            opt.zero_grad(set_to_none=True)
            with torch.autocast(dev.type, enabled=dev.type == "cuda", dtype=torch.bfloat16):
                loss = loss_fn(model, b, pos_w=args.posw, null_w=args.nullw, margin_w=args.marginw)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step()
            losses.append(float(loss.detach().cpu()))
        met = evaluate(model, dev_rows[: args.eval_limit or len(dev_rows)], dev, args.batch)
        score = met["lineRecall"] + met.get("usefulPrecision", met["linePrecision"]) - met["hardRowRate"] + met["nullCorrect"]
        print(json.dumps({"epoch": epoch, "loss": sum(losses) / len(losses), "secs": round(time.time() - t, 1), **{k: v for k, v in met.items() if k != "families"}}), flush=True)
        if score > best:
            best = score
            out = Path(args.out)
            out.parent.mkdir(parents=True, exist_ok=True)
            torch.save({"model": model.state_dict(), "args": vars(args), "metrics": met}, out)
    print("best", best, "saved", args.out, flush=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--data", default=".local/toolfilter/data")
    ap.add_argument("--train-limit", type=int, default=0)
    ap.add_argument("--dev-limit", type=int, default=0)
    ap.add_argument("--eval-limit", type=int, default=0)
    ap.add_argument("--epochs", type=int, default=3)
    ap.add_argument("--batch", type=int, default=8)
    ap.add_argument("--max-train-lines", type=int, default=0)
    ap.add_argument("--bits", type=int, default=16)
    ap.add_argument("--cap", type=int, default=32)
    ap.add_argument("--dim", type=int, default=32)
    ap.add_argument("--hidden", type=int, default=64)
    ap.add_argument("--lr", type=float, default=3e-3)
    ap.add_argument("--posw", type=float, default=30.0)
    ap.add_argument("--nullw", type=float, default=0.35)
    ap.add_argument("--marginw", type=float, default=2.0)
    ap.add_argument("--seed", type=int, default=7)
    ap.add_argument("--jobs", type=int, default=8)
    ap.add_argument("--out", default=".local/toolfilter/cba.pt")
    ap.add_argument("--init", default="")
    ap.add_argument("--extra-train", default="")
    ap.add_argument("--extra-dev", default="")
    ap.add_argument("--cpu", action="store_true")
    ap.add_argument("--attention", action="store_true")
    ap.add_argument("--eval", action="store_true")
    ap.add_argument("--baseline", action="store_true")
    ap.add_argument("--file", default="dev")
    args = ap.parse_args()
    if args.baseline:
        rows = prepare_file(str(Path(args.data) / f"{args.file}.jsonl"), args.file, args.dev_limit, args.bits, args.cap, args.jobs)
        print(json.dumps(lexical_eval(rows), indent=2))
    elif args.eval:
        rows = prepare_file(str(Path(args.data) / f"{args.file}.jsonl"), args.file, args.dev_limit, args.bits, args.cap, args.jobs)
        ck = torch.load(args.out, map_location="cpu", weights_only=False)
        m = CBA(args.bits, args.dim, args.hidden, attention=getattr(args, "attention", False))
        m.load_state_dict(ck["model"])
        print(json.dumps(evaluate(m, rows, torch.device("cpu"), args.batch), indent=2))
    else:
        train(args)


if __name__ == "__main__":
    main()
