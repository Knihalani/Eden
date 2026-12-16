"""PoC R: a linker trained from scratch for one job, small enough for any device.

PoC Q: no general model up to 3B tells the fact that changes an action from its look-alike (AUROC 0.67), and a 3B
model costs ~2 s per pair on a CPU. This asks whether a model trained from nothing, for this one decision only, does
better at a thousandth of the size.

Task: score (request, item) -> P(the item changes how the request should be done).

What is specialised:
  - Input is canonicalised before the network sees it. A name that appears in both the request and the item becomes
    the same symbol in both (@1, @2, ...); other capitalised names become @x. Dates and weekdays become their offset
    from the request's day or from the world's "now" (#d0, #d+3, #past). Amounts become $amt. The network learns
    structure ("the same person", "the same day"), not a lexicon of names it will never see again.
  - Tokens are hashed words plus hashed character trigrams (fastText-style): no vocabulary, any language, any name.
  - A small transformer cross-encoder over the pair, with a type embedding for request vs item.

Training data: Eden's own hidden-context worlds, every suite except the five test suites (hidden-funnel --corpus-dump):
  positive        - (request, its planted item) in the hidden variant
  hard negative   - (request, the control variant's look-alike in the same slot)
  cross negative  - (request, another task's planted item in the same world): a real constraint, about something else
  easy negative   - (request, random items of the world)
Templates are split by name: no test template is ever trained on.

Test: the five suites of PoCs M, O, P, Q (heldout, heldout2-4, dev20a): AUROC planted vs decoy and vs random, as PoC Q,
and the planted fact's rank among all ~1,500 items of its world.

Usage: python spec_link.py TRAIN_DUMP.jsonl TEST_DUMP.jsonl OUT.json
Env: DIM (192), LAYERS (4), STEPS (6000), BATCH (64), MAXLEN (192), DEVICE (cpu|cuda), RANKALL (1), LR (5e-4),
     LISTWISE (1.0: weight of the loss that makes each positive outscore its own negatives), GEN (spec_gen.py
     outputs, comma-separated, added to the training groups), INIT (a spec_pretrain.py checkpoint to start from),
     SOFT (1: train on the teacher's P(yes) from spec_gen.py --label), FILTER (1: drop
     generated lines where the teacher ranks the look-alike above the fact; abs: also require yes > 0.5 > no), DIR (0; 1: an ingest-time person -> organisation directory marks a named person's organisation in
     items. Off: in its first run it ranked worse, 66% vs 80% at top 50, as the user's own company links everyone),
     TIME (1: temporal awareness, spec_time.py), AUX (0.3: weight of the diff-supervision loss: on a fact and its
     look-alike, a token head must find the tokens where the two differ), DROP (0.05: item-token dropout),
     PERMUTE (1: shuffle the numbering of shared-name symbols), SAMPLE (group: each positive with its own negatives;
     flat: random positives and negatives), TTA (1: at test time, the mean over this many renumberings of the
     shared-name symbols), EVAL (comma-separated saved .pt files: skip training and score their mean),
     MINED (spec_mine.py output: the recall encoder's top wrong items per training request, as negatives),
     MINED_PER (4: how many of them per request), SEED (7)
"""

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

DIM = int(os.environ.get("DIM", "192"))
LAYERS = int(os.environ.get("LAYERS", "4"))
STEPS = int(os.environ.get("STEPS", "6000"))
BATCH = int(os.environ.get("BATCH", "64"))
MAXLEN = int(os.environ.get("MAXLEN", "192"))
DEVICE = os.environ.get("DEVICE", "cuda" if torch.cuda.is_available() else "cpu")
BUCKETS = 1 << 16
TEST_SUITES = {"heldout", "heldout2", "heldout3", "heldout4", "dev20a"}
random.seed(int(os.environ.get("SEED", "7")))
torch.manual_seed(int(os.environ.get("SEED", "7")))

# ---------------------------------------------------------------- canonicalisation

MONTHS = {m: i + 1 for i, m in enumerate(
    "january february march april may june july august september october november december".split())}
for k, v in list(MONTHS.items()):
    MONTHS[k[:3]] = v
WEEKDAYS = {d: i for i, d in enumerate("monday tuesday wednesday thursday friday saturday sunday".split())}
STOP_CAPS = set("""I The A An And But Or If So To For From On In At By Of With Hi Hey Dear Thanks Thank Can Could
Would Please Let Is It This That We You He She They My Our Your Re Fwd Subject Date Cc Bcc Best Regards Cheers Just
Also Quick Sure Yes No Ok Okay Happy Today Tomorrow Next Last Mon Tue Wed Thu Fri Sat Sun Monday Tuesday Wednesday
Thursday Friday Saturday Sunday January February March April May June July August September October November
December Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec Keep Book Send Email Pay Make Set Add Order Buy Schedule
Reply Ask Tell Get Put Move Cancel Share Sign""".split())
NAME_RE = re.compile(r"\b[A-Z][a-zà-ÿ'’-]+(?:\s+[A-Z][a-zà-ÿ'’-]+)*")
DATE_RE = re.compile(r"\b(\d{1,2})(?:st|nd|rd|th)?\s+(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b"
                     r"|\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\s+(\d{1,2})(?:st|nd|rd|th)?\b"
                     r"|\b(\d{4})-(\d{2})-(\d{2})\b", re.I)
WD_RE = re.compile(r"\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b", re.I)
AMT_RE = re.compile(r"[£$€]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:gbp|usd|eur|dollars|pounds|euros)\b", re.I)


def names(text):
    out = set()
    for m in NAME_RE.finditer(text):
        for part in m.group(0).split():
            if part not in STOP_CAPS and len(part) > 2:
                out.add(part.lower())
    return out


def day_of(m, now_day, year):
    import datetime as dt
    try:
        if m.group(1):
            d = dt.date(year, MONTHS[m.group(2).lower()[:3]], int(m.group(1)))
        elif m.group(3):
            d = dt.date(year, MONTHS[m.group(3).lower()[:3]], int(m.group(4)))
        else:
            d = dt.date(int(m.group(5)), int(m.group(6)), int(m.group(7)))
    except (ValueError, KeyError):
        return None
    return d.toordinal()


def canon(text, shared, now_ord, year, now_wd):
    """Shared names -> @1.., other names -> @x, dates -> offset from now, amounts -> $amt."""
    def date_tok(o):
        if o is None:
            return " #date "
        k = o - now_ord
        if k < 0:
            return " #past "
        return f" #d{min(k, 30)} " if k <= 30 else " #later "
    text = DATE_RE.sub(lambda m: date_tok(day_of(m, now_ord, year)), text)
    text = WD_RE.sub(lambda m: f" #wd{(WEEKDAYS[m.group(1).lower()] - now_wd) % 7} ", text)
    text = AMT_RE.sub(" $amt ", text)
    text = re.sub(r"\S+@\S+", lambda m: " @mail " + (" ".join(f"@{shared[p]}" for p in re.findall(r"[a-z]+", m.group(0).lower()) if p in shared)), text)

    def nm(m):
        toks = []
        for part in m.group(0).split():
            p = part.lower()
            if p in shared:
                toks.append(f"@{shared[p]}")
            elif part in STOP_CAPS or len(part) <= 2:
                toks.append(part)
            else:
                toks.append("@x")
        return " ".join(toks)
    return NAME_RE.sub(nm, text)


PUBLIC_MAIL = {"gmail", "googlemail", "outlook", "hotmail", "yahoo", "icloud", "live", "me", "proton", "aol"}
USE_DIR = os.environ.get("DIR", "0") == "1"
USE_TIME = os.environ.get("TIME", "1") == "1"
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import spec_time as T  # noqa: E402


def orgkey(s):
    return re.sub(r"[^a-z0-9]", "", s.lower().replace("'s", ""))


def directory(items):
    """Who belongs to which organisation, read at ingest from every item of the world: mail headers (the domain),
    signatures ("Name -- Title | Org"), titles ("Name — Org"), "Name (Org)", and CRM records (Deal / Champion).
    name part (lower) -> {organisation key}."""
    d = {}

    def add(name, org):
        k = orgkey(org)
        if len(k) < 3 or k in PUBLIC_MAIL:
            return
        for part in name.split():
            p = part.lower().strip(",.'\"")
            if len(p) > 2 and part not in STOP_CAPS:
                d.setdefault(p, set()).add(k)
    for it in items:
        text = it["title"] + "\n" + it["text"]
        for m in re.finditer(r"(?:From|To|Cc):\s*([^<\n,]+?)\s*<[^@>\s]+@([^>\s.]+)\.[^>\s]+>", text):
            add(m.group(1), m.group(2))
        for m in re.finditer(r"--\s*([A-Z][\w'’-]+(?:\s+[A-Z][\w'’-]+)+)\s+[^|\n]{0,60}?\|\s*([A-Z][\w&'’ .-]{1,40}?)(?=\s+M:|\n|$)", text):
            add(m.group(1), m.group(2))
        m = re.match(r"^([A-Z][\w'’-]+(?:\s+[A-Z][\w'’-]+)+)\s+[—–]\s+([A-Z][\w&'’ .-]{1,40})$", it["title"].strip())
        if m:
            add(m.group(1), m.group(2))
        for m in re.finditer(r"\b([A-Z][a-z]+ [A-Z][a-z]+) \(([A-Z][\w&'’ ]{1,30})\)", text):
            add(m.group(1), m.group(2))
        deal = re.search(r"Deal:\s*([^—\n]+?)\s+—", text)
        if deal:
            for m in re.finditer(r"(?:Champion|Contact|Decision maker):\s*([A-Z][\w'’-]+ [A-Z][\w'’-]+)", text):
                add(m.group(1), deal.group(1))
    return d


def pair_tokens(request, item, now_ms, dirx=None):
    import datetime as dt
    now = dt.datetime.fromtimestamp(now_ms / 1000, dt.timezone.utc).date()
    req_names = names(request)
    body = (item["title"] + "\n" + item["text"])[:900]
    shared = {}
    for n in sorted(req_names & (names(body) | set(re.findall(r"[a-z]+", body.lower())))):
        shared[n] = str(len(shared) + 1)
    if dirx and USE_DIR:
        # Two hops at ingest's expense: the organisation of a person the request names, wherever the item mentions it.
        orgs = {}
        for n in sorted(req_names):
            for k in sorted(dirx.get(n, ())):
                orgs.setdefault(k, f"o{len(orgs) + 1}")
        if orgs:
            for m in NAME_RE.finditer(body):
                k = orgkey(m.group(0))
                hit = next((v for o, v in orgs.items() if o and (o == k or (len(o) > 4 and o in k))), None)
                if hit:
                    for part in m.group(0).split():
                        if part.lower() not in shared and len(part) > 2:
                            shared[part.lower()] = hit
            for o, v in orgs.items():
                if o in body.lower().replace(" ", "") and o not in shared:
                    shared[o] = v
    if USE_TIME:
        # Temporal awareness (spec_time.py): dates as offsets AND relations to the request's target days, spans as
        # in/out of them, the item's age and a calendar event's own day.
        targets = T.target_days(request, now)
        request = T.annotate(request, now, targets)
        head = T.age_token(item.get("at"), now_ms)
        ev = T.event_day(item, now)
        if ev is not None:
            head += f" #event{T._off(ev, now.toordinal())}{T._rel(ev, targets)}"
        body = head + " " + T.annotate(body, now, targets)
    r = canon(request, shared, now.toordinal(), now.year, now.weekday())
    b = canon(body, shared, now.toordinal(), now.year, now.weekday())
    return toks(r), toks(b)


def toks(text):
    return re.findall(r"[@#$][\w+-]+|\w+|[^\w\s]", text.lower())


def h(s):
    return zlib.crc32(s.encode()) % (BUCKETS - 1) + 1


def ids(tok):
    """A word's hash and its character trigrams' hashes (at most 6), for EmbeddingBag."""
    if tok[0] in "@#$":
        return [h("S" + tok)]
    w = f"<{tok}>"
    grams = [w[i:i + 3] for i in range(len(w) - 2)][:6]
    return [h("W" + tok)] + [h("G" + g) for g in grams]


def encode(request, item, now_ms, dirx=None):
    r, b = pair_tokens(request, item, now_ms, dirx)
    seq = [("[cls]", 0)] + [(t, 0) for t in r[:48]] + [("[sep]", 0)] + [(t, 1) for t in b]
    seq = seq[:MAXLEN]
    return [ids(t) if not t.startswith("[") else [h(t)] for t, _ in seq], [s for _, s in seq]


# ---------------------------------------------------------------- model

class Linker(nn.Module):
    def __init__(self):
        super().__init__()
        self.emb = nn.EmbeddingBag(BUCKETS, DIM, mode="sum", padding_idx=0)
        self.pos = nn.Embedding(MAXLEN, DIM)
        self.seg = nn.Embedding(2, DIM)
        layer = nn.TransformerEncoderLayer(DIM, 4, DIM * 4, dropout=0.1, batch_first=True, norm_first=True,
                                           activation="gelu")
        self.enc = nn.TransformerEncoder(layer, LAYERS)
        self.norm = nn.LayerNorm(DIM)
        self.head = nn.Linear(DIM, 1)

    def hidden(self, flat, offsets, seg, mask):
        B, L = seg.shape
        x = self.emb(flat, offsets).view(B, L, DIM)
        x = x + self.pos.weight[:L][None] + self.seg(seg)
        return self.enc(x, src_key_padding_mask=~mask)

    def forward(self, flat, offsets, seg, mask):
        return self.head(self.norm(self.hidden(flat, offsets, seg, mask)[:, 0])).squeeze(-1)


def batchify(encoded):
    L = max(len(s) for _, s in encoded)
    flat, offsets, segs, masks = [], [], [], []
    for tokids, seg in encoded:
        for i in range(L):
            offsets.append(len(flat))
            flat.extend(tokids[i] if i < len(tokids) else [0])
        segs.append(seg + [0] * (L - len(seg)))
        masks.append([True] * len(seg) + [False] * (L - len(seg)))
    t = lambda x, dt: torch.tensor(x, dtype=dt, device=DEVICE)
    return t(flat, torch.long), t(offsets, torch.long), t(segs, torch.long), t(masks, torch.bool)


# ---------------------------------------------------------------- data

def load(path, keep):
    worlds = [json.loads(l) for l in open(path)]
    return [w for w in worlds if keep(w["suite"])]


def same_item(a, b):
    """A generated look-alike that is the fact word for word (the writer skipped the edit): a contradiction."""
    norm = lambda x: re.sub(r"\s+", " ", (str(x.get("title", "")) + " " + str(x.get("text", ""))).strip().lower())
    return norm(a) == norm(b)


MINED = json.load(open(os.environ["MINED"])) if os.environ.get("MINED") else {}  # spec_mine.py output
MINED_PER = int(os.environ.get("MINED_PER", "4"))  # mined negatives kept per request (best first)


def examples(worlds, n_random=3):
    """(request, item, now, label, kind, template) from paired hidden/control worlds."""
    ctrl = {(w["suite"], w["seed"]): w for w in worlds if w["variant"] == "control"}
    out = []
    for w in worlds:
        if w["variant"] != "hidden":
            continue
        by_id = {it["id"]: it for it in w["items"]}
        c = ctrl.get((w["suite"], w["seed"]))
        c_by = {it["id"]: it for it in c["items"]} if c else {}
        planted = {t["planted"] for t in w["tasks"]}
        pool = [it for it in w["items"] if it["id"] not in planted]
        dirx = directory(w["items"])
        cdir = directory(c["items"]) if c else None
        for t in w["tasks"]:
            if t["planted"] not in by_id:
                continue
            base = (t["request"], w["now"], t["template"], w["suite"])
            out.append((*base, by_id[t["planted"]], 1, "planted", dirx))
            if c:
                ct = next((x for x in c["tasks"] if x["template"] == t["template"]), None)
                if ct and ct["planted"] in c_by:
                    out.append((*base, c_by[ct["planted"]], 0, "decoy", cdir))
            for o in random.sample([x for x in w["tasks"] if x["planted"] != t["planted"] and x["planted"] in by_id],
                                   min(2, len(w["tasks"]) - 1)):
                out.append((*base, by_id[o["planted"]], 0, "cross", dirx))
            for mid in MINED.get(f"{w['suite']}|{w['seed']}|{t['template']}", [])[:MINED_PER]:
                if mid in by_id and mid not in planted:
                    out.append((*base, by_id[mid], 0, "mined", dirx))
            for it in random.sample(pool, n_random):
                out.append((*base, it, 0, "random", dirx))
    return out


def auroc(pos, neg):
    pos, neg = np.array(pos), np.array(neg)
    if not len(pos) or not len(neg):
        return float("nan")
    return float((pos[:, None] > neg[None, :]).mean() + 0.5 * (pos[:, None] == neg[None, :]).mean())


def main():
    TRAIN, TEST, OUT = sys.argv[1], sys.argv[2], sys.argv[3]
    train_w = load(TRAIN, lambda s: s not in TEST_SUITES)
    test_w = load(TEST, lambda s: s in TEST_SUITES)
    test_templates = {t["template"] for w in test_w for t in w["tasks"]}
    tr = [e for e in examples(train_w, n_random=6) if e[2] not in test_templates]
    random.seed(5)
    te = examples(test_w, n_random=2)
    # Groups: one request, its positive, its negatives (hard first). Eden's worlds, then generated triples (GEN).
    groups = {}
    for e in tr:
        g = groups.setdefault((e[0], e[3], e[1]), {"req": e[0], "now": e[1], "pos": [], "neg": []})
        g["dir"] = e[7] if e[5] else g.get("dir")
        (g["pos"] if e[5] else g["neg"]).append((e[4], e[6], e[7], float(e[5])))
    groups = [g for g in groups.values() if g["pos"]]
    pool = [e[4] for e in tr if e[6] == "random"]
    n_eden = len(groups)
    n_same = 0
    for path in [p for p in os.environ.get("GEN", "").split(",") if p]:
        for line in open(path):
            d = json.loads(line)
            item = lambda x: {"title": str(x.get("title", "")), "text": str(x.get("text", ""))}
            if same_item(d["fact"], d["lookalike"]):
                n_same += 1
                continue
            if os.environ.get("FILTER") == "1" and "p_fact" in d and not d["p_fact"] > d["p_lookalike"]:
                continue  # the teacher ranks the look-alike above the fact: drop the line
            if os.environ.get("FILTER") == "abs" and "p_fact" in d and not d["p_fact"] > 0.5 > d["p_lookalike"]:
                continue  # stricter: the teacher must say yes to the fact and no to the look-alike
            soft = os.environ.get("SOFT") == "1" and "p_fact" in d
            negs = [(item(d["lookalike"]), "decoy", None, d["p_lookalike"] if soft else 0.0),
                    (item(d["related"]), "cross", None, d["p_related"] if soft else 0.0)]
            if soft and "cross" in d:
                negs.append((item(d["cross"]), "cross", None, d["p_cross"]))
            negs += [(it, "random", None, 0.0) for it in random.sample(pool, 4)]
            groups.append({"req": d["request"], "now": d.get("now_ms", 1792540800000),
                           "pos": [(item(d["fact"]), "planted", None, d["p_fact"] if soft else 1.0)], "neg": negs})
    if n_same:
        print(f"dropped {n_same} generated lines whose look-alike is the fact word for word", flush=True)
    print(f"train {len(groups)} groups ({n_eden} from Eden worlds, {len(groups) - n_eden} generated), "
          f"{len({e[2] for e in tr})} Eden templates; test {len(te)} pairs", flush=True)
    t0 = time.time()
    for g in groups:
        g["pos"] = [(encode(g["req"], it, g["now"], dx), y) for it, _, dx, y in g["pos"]]
        g["neg"] = [(encode(g["req"], it, g["now"], dx), k, y) for it, k, dx, y in g["neg"]]
    print(f"encoded in {time.time() - t0:.0f}s", flush=True)

    model = Linker().to(DEVICE)
    EVAL = [p for p in os.environ.get("EVAL", "").split(",") if p]
    steps = 0 if EVAL else STEPS
    if os.environ.get("INIT"):
        # A spec_pretrain.py checkpoint: every weight but the decision head.
        state = {k: v for k, v in torch.load(os.environ["INIT"], map_location=DEVICE).items() if not k.startswith("head")}
        print("init from", os.environ["INIT"], model.load_state_dict(state, strict=False), flush=True)
    nparam = sum(p.numel() for p in model.parameters())
    print(f"params {nparam / 1e6:.1f}M ({BUCKETS * DIM / 1e6:.1f}M of them the hash table)", flush=True)
    LR = float(os.environ.get("LR", "5e-4"))
    LW = float(os.environ.get("LISTWISE", "1.0"))
    PER = 6  # pairs per group: the positive and up to 5 negatives, the hard ones always in
    aux = nn.Linear(DIM, 1).to(DEVICE)  # the diff-supervision token head; training only, never saved
    opt = torch.optim.AdamW(list(model.parameters()) + list(aux.parameters()), lr=LR, weight_decay=0.01)
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, max_lr=LR, total_steps=max(1, steps), pct_start=0.06)
    # Diff supervision: on a fact and its look-alike (Eden's control worlds, or minimal pairs written by the teacher),
    # the item tokens where the two differ are the ones that decide. A token head must find them.
    AUX = float(os.environ.get("AUX", "0.3"))
    DROP = float(os.environ.get("DROP", "0.05"))
    PERMUTE = os.environ.get("PERMUTE", "1") == "1"
    SAMPLE = os.environ.get("SAMPLE", "group")
    diff = {}
    if AUX > 0:
        import difflib

        def first_ids(e):
            return [b[0] for b in e[0]]

        n_pairs = 0
        for g in groups:
            decoys = [x for x in g["neg"] if x[1] == "decoy"]
            for p in g["pos"]:
                if not decoys:
                    break
                pa = first_ids(p[0])
                best = max(decoys, key=lambda d: difflib.SequenceMatcher(None, pa, first_ids(d[0]), autojunk=False).ratio())
                db = first_ids(best[0])
                la, lb = [0.0] * len(pa), [0.0] * len(db)
                for op, i1, i2, j1, j2 in difflib.SequenceMatcher(None, pa, db, autojunk=False).get_opcodes():
                    if op != "equal":
                        for i in range(i1, i2):
                            la[i] = 1.0
                        for j in range(j1, j2):
                            lb[j] = 1.0
                # Only item tokens carry a label, and only when the two differ in a few places (a minimal pair).
                sa, sb = p[0][1], best[0][1]
                if 0 < sum(la) <= 0.4 * sum(sa):
                    diff[id(p[0])] = [v if sg == 1 else -1.0 for v, sg in zip(la, sa)]
                    diff[id(best[0])] = [v if sg == 1 else -1.0 for v, sg in zip(lb, sb)]
                    n_pairs += 1
        print(f"diff supervision on {n_pairs} fact/look-alike pairs", flush=True)
    SYM = [h("S@" + str(k)) for k in range(1, 7)]

    def augment(e):
        """Item-token dropout and a random renumbering of the shared-name symbols (robustness)."""
        ids, seg = e
        lab = diff.get(id(e))
        if PERMUTE:
            perm = SYM[:]
            random.shuffle(perm)
            remap = dict(zip(SYM, perm))
            ids = [[remap.get(b[0], b[0])] if len(b) == 1 else b for b in ids]
        if DROP > 0:
            keep = [i for i in range(len(ids)) if seg[i] == 0 or random.random() >= DROP]
            ids, seg = [ids[i] for i in keep], [seg[i] for i in keep]
            lab = [lab[i] for i in keep] if lab else None
        return (ids, seg), lab

    allpos = [p for g in groups for p in g["pos"]]
    allneg = [x for g in groups for x in g["neg"]]
    model.train()
    t0 = time.time()
    for step in range(steps):
        enc, y, gi = [], [], []
        if SAMPLE == "flat":
            # Run A's sampling: a quarter positives, the rest negatives from anywhere; binary loss only.
            for p in random.sample(allpos, BATCH // 4):
                enc.append(p[0]); y.append(p[1]); gi.append(-1)
            for x in random.sample(allneg, BATCH - BATCH // 4):
                enc.append(x[0]); y.append(x[2]); gi.append(-1)
        else:
            for j, g in enumerate(random.sample(groups, max(1, BATCH // PER))):
                hard = [x for x in g["neg"] if x[1] in ("decoy", "cross")]
                mined = [x for x in g["neg"] if x[1] == "mined"]
                soft = [x for x in g["neg"] if x[1] not in ("decoy", "cross", "mined")]
                negs = random.sample(hard, min(len(hard), 3))
                # Mined negatives come on top of the random ones, never instead: without random items the linker
                # sorts the recall encoder's candidates better but loses the far tail (CPU run: top 10 45 -> 58%,
                # top 200 98 -> 93%, with no random negative left in a group).
                n_soft = PER - 1 - len(negs)
                negs += random.sample(mined, min(len(mined), 2))
                negs += random.sample(soft, min(len(soft), n_soft))
                p = random.choice(g["pos"])
                enc += [p[0]] + [x[0] for x in negs]
                y += [p[1]] + [x[2] for x in negs]
                gi += [j] * (1 + len(negs))
        aug = [augment(e) for e in enc]
        flat, off, seg, mask = batchify([a[0] for a in aug])
        hid = model.hidden(flat, off, seg, mask)
        logits = model.head(model.norm(hid[:, 0])).squeeze(-1)
        yt = torch.tensor(y, device=DEVICE)
        loss = F.binary_cross_entropy_with_logits(logits, yt)
        if AUX > 0 and any(a[1] for a in aug):
            Lmax = seg.shape[1]
            lab = torch.tensor([(a[1] or []) + [-1.0] * (Lmax - len(a[1] or [])) for a in aug], device=DEVICE)
            m = lab >= 0
            if m.any():
                tl = aux(model.norm(hid)).squeeze(-1)
                loss = loss + AUX * F.binary_cross_entropy_with_logits(tl[m], lab[m])
        if LW > 0 and SAMPLE != "flat":
            # Listwise: within each group the positive must outscore every one of its own negatives.
            git = torch.tensor(gi, device=DEVICE)
            lw = []
            for j in range(int(git.max()) + 1):
                m = git == j
                lj, yj = logits[m], yt[m]
                if len(lj) > 1:
                    lw.append(torch.logsumexp(lj, 0) - lj[0])  # the group's positive comes first
            loss = loss + LW * torch.stack(lw).mean()
        opt.zero_grad()
        loss.backward()
        nn.utils.clip_grad_norm_(model.parameters(), 1.0)
        opt.step()
        sched.step()
        if step % 500 == 0 or step == steps - 1:
            print(f"step {step} loss {loss.item():.3f} {time.time() - t0:.0f}s", flush=True)

    model.eval()

    TTA = int(os.environ.get("TTA", "1"))
    members = [model]
    if EVAL:
        members = []
        for path in EVAL:
            m = Linker().to(DEVICE)
            m.load_state_dict(torch.load(path, map_location=DEVICE))
            members.append(m.eval())
        print("scoring the mean of", len(members), "checkpoints", flush=True)

    def renumber(e, k):
        if k == 0:
            return e
        rng = random.Random(k)
        perm = SYM[:]
        rng.shuffle(perm)
        remap = dict(zip(SYM, perm))
        ids, seg = e
        return [[remap.get(b[0], b[0])] if len(b) == 1 else b for b in ids], seg

    @torch.no_grad()
    def score(pairs):
        tot = np.zeros(len(pairs))
        for k in range(TTA):
            view = [renumber(e, k) for e in pairs] if k else pairs
            for m in members:
                out = []
                for i in range(0, len(view), 256):
                    out.extend(torch.sigmoid(m(*batchify(view[i:i + 256]))).tolist())
                tot += np.array(out)
        return (tot / (TTA * len(members))).tolist()

    t0 = time.time()
    s = score([encode(e[0], e[4], e[1], e[7]) for e in te])
    per = (time.time() - t0) / len(te)
    by = lambda k: [x for x, e in zip(s, te) if e[6] == k]
    P, D, C, R = by("planted"), by("decoy"), by("cross"), by("random")
    th = np.percentile(P, 10)
    res = {"params": nparam, "ms_per_pair": per * 1000,
           "auroc_decoy": auroc(P, D), "auroc_cross": auroc(P, C), "auroc_random": auroc(P, R),
           "pass90_decoy": float(np.mean(np.array(D) >= th)), "pass90_cross": float(np.mean(np.array(C) >= th)),
           "pass90_random": float(np.mean(np.array(R) >= th))}
    print(json.dumps(res, indent=1), flush=True)
    # Per-suite AUROC vs decoy
    for su in sorted(TEST_SUITES):
        f = lambda k: [x for x, e in zip(s, te) if e[6] == k and e[3] == su]
        print(f"  {su:9} decoy {auroc(f('planted'), f('decoy')):.2f}  random {auroc(f('planted'), f('random')):.2f}")

    if os.environ.get("RANKALL", "1") == "1":
        ranks = []
        t0 = time.time()
        for w in test_w:
            if w["variant"] != "hidden":
                continue
            by_id = {it["id"]: it for it in w["items"]}
            dirx = directory(w["items"])
            for t in w["tasks"]:
                if t["planted"] not in by_id:
                    continue
                sc = score([encode(t["request"], it, w["now"], dirx) for it in w["items"]])
                order = np.argsort(-np.array(sc))
                pos_i = [i for i, it in enumerate(w["items"]) if it["id"] == t["planted"]][0]
                ranks.append({"suite": w["suite"], "template": t["template"],
                              "rank": int(np.where(order == pos_i)[0][0]) + 1, "n": len(w["items"])})
        rk = np.array([r["rank"] for r in ranks])
        res["rank"] = {f"top{k}": float(np.mean(rk <= k)) for k in (1, 3, 10, 50, 100, 200)}
        res["rank"]["median"] = float(np.median(rk))
        res["rank_s_per_world"] = (time.time() - t0) / max(1, len(ranks))
        print("planted rank among all items of its world:", res["rank"], flush=True)
        res["ranks"] = ranks
    json.dump(res, open(OUT, "w"), indent=1)
    torch.save(model.state_dict(), OUT + ".pt")  # the Linker only: the diff head is for training


if __name__ == "__main__":
    main()
