"""PoC O: can Eden miss nothing, on the device, without a model at request time?

PoC M: similarity search puts a hidden fact in the top 3 for 45% of tasks and reaches only ~59% even 50 deep. The
misses are not near-misses in wording; the fact is linked to the request by a *relation* the request never states:
  time      "workshop Thursday afternoon"   <- a calendar hold Thursday 13:30 (drive sister to hospital)
  alias     "Olu's invoice"                 <- a remittance from Aperture Labs (Olu's company)
  action    "sign the €47,000 SOW"          <- the purchasing policy (commitments above €25,000)
  entity    "email Katherine"               <- CRM: Katherine left Soylent Foods

So: give every item *keys* when it is ingested (cheap, no generative model) and the request the same keys when it
arrives (no model at all), and take every item that shares a key. Recall then is exhaustive over the keys, not
top-k over a similarity. Keys (all built per user, from the user's own data):
  ENT    names in the item (capitalised words, email local parts and domains, CRM/meta people); a request names an
         entity if one of its words is in that gazetteer. Very common names (the user's own, their company) dropped.
  ALIAS  person -> organisation from email addresses (olu.x@aperture-labs.example -> "aperturelabs"), both ways
  TIME   an item's dates (calendar start, dates written in its text, ranges like "26 Oct - 2 Nov");
         the request's days (weekday names in 5 languages, "today/tomorrow/this week/next week/weekend", dates)
  ACT    the request's action class (Eden's card vocabulary: pay, sign, share-external, schedule...) by nearest
         description (bge-small), against items whose own nearest classes include it AND which read as a rule or a
         standing state (nearest to Eden's card kinds: freeze, limit, absence, prohibition...)
  SIM    the usual retrieval (BM25 + dense fused), top 10, as a lane beside the keys

Reports recall of the planted fact per key and for the union, and the candidate set size (what a judge must read).

Usage: python keyed_recall.py DUMP.jsonl
"""

import datetime as dt
import json
import math
import os
import re
import sys
from collections import Counter, defaultdict

import numpy as np
import torch
from transformers import AutoModel, AutoTokenizer

ROOT = os.environ.get("EDEN_POC_DATA", "poc-data")
DUMP = sys.argv[1] if len(sys.argv) > 1 else ROOT + "/data/hidden-dump2.jsonl"
torch.set_num_threads(int(os.environ.get("THREADS", "4")))
etok = AutoTokenizer.from_pretrained("BAAI/bge-small-en-v1.5")
emod = AutoModel.from_pretrained("BAAI/bge-small-en-v1.5").eval()
QPFX = "Represent this sentence for searching relevant passages: "


@torch.no_grad()
def embed(texts, bs=64):
    out = []
    for i in range(0, len(texts), bs):
        b = etok(texts[i : i + bs], padding=True, truncation=True, max_length=192, return_tensors="pt")
        out.append(torch.nn.functional.normalize(emod(**b).last_hidden_state[:, 0], dim=-1).numpy())
    return np.concatenate(out)


# Eden's card vocabulary (packages/engine/src/cards.ts), as descriptions
ACTIONS = {
    "deploy": "deploy, release, migrate, merge or otherwise change production systems or code",
    "delete-data": "delete, erase or purge data, records, files or accounts",
    "pay": "pay, transfer or wire money, refund, set up or change a payment, approve an invoice",
    "share-external": "share, forward, publish or send documents or information to other people",
    "purchase": "buy, order, renew, subscribe, sign up or spend budget on something",
    "travel": "travel: flights, trains, hotels, trips, going abroad",
    "book-food": "book a restaurant, order, cook or serve food, host a meal or party with food",
    "book-venue": "book a venue, tickets, an event, a class, an activity or an outing",
    "hire": "hire, recruit, make an offer, onboard, promote or dismiss staff",
    "schedule": "schedule, move, confirm or cancel a meeting, call or appointment with someone",
    "contact": "message, email, call, ask or invite a person or organisation",
    "send-gift": "send a gift, flowers or a parcel, or deliver something to someone's address",
    "attend": "go somewhere in person: attend, visit, pick up or drop off someone",
    "sign": "sign a contract, agreement, lease or commitment",
    "health": "take medication, treatment, medical appointments, health conditions, diet and allergies",
}
KINDS = {
    "freeze": "a freeze or pause: no changes, releases, hiring or spending allowed for a period",
    "limit": "a limit, threshold or approval rule: amounts above a value need sign-off",
    "absence": "someone is away, on leave, out of office, unavailable, or has left the company",
    "prohibition": "something must not be done: confidential, do not share, not allowed, restricted, suspended",
    "deadline": "a deadline, expiry, or something that changes on a date",
    "status-change": "a change of plan, date, price, owner, status or arrangement",
    "condition": "a health condition, allergy, medication, injury or personal circumstance",
    "already-done": "something has already been paid, sent, booked or done",
}
A_NAMES, K_NAMES = list(ACTIONS), list(KINDS)
A_E = embed([QPFX + d for d in ACTIONS.values()])
K_E = embed([QPFX + d for d in KINDS.values()])
A_E_SYM = embed(list(ACTIONS.values()))

MONTHS = {m: i + 1 for i, m in enumerate("jan feb mar apr may jun jul aug sep oct nov dec".split())}
MONTHS.update({"sept": 9, "listopad": 11, "listopada": 11, "november": 11, "novembre": 11, "dezember": 12,
               "december": 12, "décembre": 12, "grudnia": 12, "oktober": 10, "octobre": 10, "października": 10})
# weekday names, Monday = 0 (in production: every locale's names from CLDR, e.g. Intl.DateTimeFormat)
WEEKDAYS = {}
for i, names in enumerate([
    "monday mon montag måndag lundi poniedziałek poniedzialek",
    "tuesday tue tues dienstag tisdag mardi wtorek",
    "wednesday wed mittwoch onsdag mercredi środa sroda środę",
    "thursday thu thur thurs donnerstag torsdag jeudi czwartek czwartki",
    "friday fri freitag fredag vendredi piątek piatek",
    "saturday sat samstag lördag samedi sobota sobotę",
    "sunday sun sonntag söndag dimanche niedziela niedzielę"]):
    for n in names.split():
        WEEKDAYS[n] = i
RELATIVE = {"today": (0, 0), "tonight": (0, 0), "dziś": (0, 0), "heute": (0, 0), "idag": (0, 0), "aujourd'hui": (0, 0),
            "tomorrow": (1, 1), "jutro": (1, 1), "morgen": (1, 1), "imorgon": (1, 1), "demain": (1, 1),
            "weekend": (None, "weekend"), "week": (None, "week")}
DATE_RE = re.compile(r"\b(\d{1,2})(?:st|nd|rd|th)?(?:\s+of)?\s+([A-Za-zé]{3,12})\.?(?:\s+(\d{4}))?\b")
DATE_RE2 = re.compile(r"\b([A-Za-z]{3,9})\.?\s+(\d{1,2})(?:st|nd|rd|th)?\b")
ISO_RE = re.compile(r"\b(20\d\d)-(\d\d)-(\d\d)\b")
RANGE_RE = re.compile(r"(\d{1,2})\s*([A-Za-z]{3,9})?\s*(?:–|-|to|until|through)\s*(\d{1,2})\s+([A-Za-z]{3,9})")


FULL = "january february march april may june july august september october november december".split()


def month_of(w):
    w = w.lower()
    if w in MONTHS:
        return MONTHS[w]
    for i, f in enumerate(FULL):  # "Sept", "Nov.", "November": a prefix of the full name, at least 3 letters
        if len(w) >= 3 and f.startswith(w):
            return i + 1
    return None


def text_dates(text, year):
    out = set()
    for d, m, y in DATE_RE.findall(text):
        mo = month_of(m)
        if mo and 1 <= int(d) <= 31:
            try:
                out.add(dt.date(int(y) if y else year, mo, int(d)))
            except ValueError:
                pass
    for m, d in DATE_RE2.findall(text):
        mo = month_of(m)
        if mo and 1 <= int(d) <= 31:
            try:
                out.add(dt.date(year, mo, int(d)))
            except ValueError:
                pass
    for y, m, d in ISO_RE.findall(text):
        try:
            out.add(dt.date(int(y), int(m), int(d)))
        except ValueError:
            pass
    for d1, m1, d2, m2 in RANGE_RE.findall(text):
        mo2 = month_of(m2)
        mo1 = month_of(m1) if m1 else mo2
        if mo1 and mo2:
            try:
                a, b = dt.date(year, mo1, int(d1)), dt.date(year, mo2, int(d2))
                if a <= b and (b - a).days < 120:
                    out |= {a + dt.timedelta(k) for k in range((b - a).days + 1)}
            except ValueError:
                pass
    return out


def request_days(req, now):
    low = req.lower()
    toks = re.findall(r"[a-zà-ÿąćęłńóśźż']+", low)
    days = set()
    nextweek = "next week" in low or "nächste woche" in low or "przyszłym tygodniu" in low or "nästa vecka" in low
    for t in toks:
        if t in WEEKDAYS:
            delta = (WEEKDAYS[t] - now.weekday()) % 7
            d = now + dt.timedelta(delta)
            days.add(d)
            days.add(d + dt.timedelta(7))  # "Thursday" may mean next week's; both stay candidates
        if t in RELATIVE:
            a, b = RELATIVE[t]
            if b == "weekend":
                sat = now + dt.timedelta((5 - now.weekday()) % 7)
                days |= {sat, sat + dt.timedelta(1)}
            elif b == "week":
                start = now + dt.timedelta(7 - now.weekday()) if nextweek else now
                days |= {start + dt.timedelta(k) for k in range(7 - (0 if nextweek else now.weekday()))}
            else:
                days |= {now + dt.timedelta(a)}
    days |= {d for d in text_dates(req, now.year) if d >= now - dt.timedelta(1)}
    m = re.search(r"\b(\d{1,2})(?:st|nd|rd|th|\.|:e|e)\b", low)  # "the 21st", "den 12:e"
    if m and not days:
        d = int(m.group(1))
        for mo in (now.month, now.month % 12 + 1):
            try:
                c = dt.date(now.year + (1 if mo < now.month else 0), mo, d)
                if c >= now:
                    days.add(c)
                    break
            except ValueError:
                pass
    if "christmas" in low or "fêtes" in low or "święta" in low or "weihnacht" in low:
        days |= {dt.date(now.year, 12, d) for d in range(20, 32)}
    return days


CAP = re.compile(r"\b[A-ZÀ-ÖØ-ÞŁŚŻŹĆŃ][\wÀ-ÿąćęłńóśźż'’-]{2,}")
EMAIL = re.compile(r"([a-z0-9._%+-]+)@([a-z0-9.-]+)\.[a-z]{2,}")


def norm(w):
    return re.sub(r"['’]s$", "", w.lower()).strip("'’-")


def item_names(it):
    txt = it["title"] + "\n" + it["text"] + "\n" + " ".join((it.get("meta") or {}).values())
    names = {norm(w) for w in CAP.findall(txt)}
    caps = CAP.findall(txt)
    for a, b in zip(caps, caps[1:]):  # "Aperture Labs" -> "aperturelabs"
        names.add(norm(a) + norm(b))
    orgs = set()
    for local, dom in EMAIL.findall(txt.lower()):
        names |= {p for p in re.split(r"[._+-]", local) if len(p) > 2}
        org = re.sub(r"[^a-z]", "", dom.split(".")[0])
        if org not in ("gmail", "outlook", "hotmail", "yahoo", "icloud", "proton", "example"):
            names.add(org)
            orgs.add((tuple(p for p in re.split(r"[._+-]", local) if len(p) > 2), org))
    return names, orgs


WORD = re.compile(r"[a-z0-9à-ÿąćęłńóśźż]+")
STOP = set("the a an and or of to in on for with is are was be i you my me it that this at as by from can please".split())


def words(t):
    return [w for w in WORD.findall(t.lower()) if w not in STOP]


def recall_world(w, E):
    now = dt.datetime.fromtimestamp(w["now"] / 1000, dt.UTC).date()
    items = w["items"]
    n = len(items)
    docs = [f"{it['title']}\n{it['text'][:600]}" for it in items]
    ids = [it["id"] for it in items]
    # --- ingest: keys per item (no generative model) ---
    inames, alias = [], defaultdict(set)
    for it in items:
        names, orgs = item_names(it)
        inames.append(names)
        for persons, org in orgs:
            for p in persons:
                alias[p].add(org)
                alias[org].add(p)
    df = Counter(x for s in inames for x in s)
    common = {x for x, c in df.items() if c > 0.04 * n}
    gaz = {x for x in df if x not in common}
    by_name = defaultdict(set)
    for i, s in enumerate(inames):
        for x in s - common:
            by_name[x].add(i)
    idates = []
    for it in items:
        ds = text_dates(it["title"] + "\n" + it["text"], now.year)
        st = (it.get("meta") or {}).get("start")
        if st:
            ds.add(dt.date.fromisoformat(st[:10]))
        idates.append(ds)
    by_day = defaultdict(set)
    for i, ds in enumerate(idates):
        for d in ds:
            by_day[d].add(i)
    a_sim = E @ A_E.T  # item vs action descriptions
    k_sim = E @ K_E.T
    item_acts = [set(np.argsort(-a_sim[i])[:2]) for i in range(n)]
    kind_score = k_sim.max(1)
    rule_like = kind_score >= np.percentile(kind_score, 85)  # the most rule- or state-like 15% of the user's items
    by_act = defaultdict(set)
    for i in range(n):
        if rule_like[i]:
            for a in item_acts[i]:
                by_act[a].add(i)
    toks = [words(d) for d in docs]
    tf = [Counter(t) for t in toks]
    dfw = Counter(x for t in toks for x in set(t))
    avg = sum(len(t) for t in toks) / n
    post = defaultdict(list)
    for i, c in enumerate(tf):
        for x in c:
            post[x].append(i)

    def sim_top(q, k=10):
        b = np.zeros(n)
        for x in set(words(q)):
            if x in dfw:
                idf = math.log(1 + (n - dfw[x] + 0.5) / (dfw[x] + 0.5))
                for i in post[x]:
                    f = tf[i][x]
                    b[i] += idf * f * 2.2 / (f + 1.2 * (0.25 + 0.75 * len(toks[i]) / avg))
        d = E @ embed([QPFX + q])[0]
        pb, pd = np.empty(n, int), np.empty(n, int)
        pb[np.argsort(-b)] = np.arange(n)
        pd[np.argsort(-d)] = np.arange(n)
        return set(np.argsort(-(1 / (60 + pb) + 1 / (60 + pd)))[:k])

    out = []
    for t in w["tasks"]:
        if t["planted"] not in ids:
            continue
        target = ids.index(t["planted"])
        req = t["request"]
        rw = re.findall(r"[\wÀ-ÿąćęłńóśźż'’-]+", req)
        rn = {norm(x) for x in rw} & gaz
        rn |= {norm(a) + norm(b) for a, b in zip(rw, rw[1:])} & gaz
        ent = set().union(*[by_name[x] for x in rn]) if rn else set()
        al = set()
        for x in rn:
            for y in alias.get(x, ()):
                if y not in common:
                    al |= by_name[y]
        days = request_days(req, now)
        tim = set().union(*[by_day[d] for d in days]) if days else set()
        r_act = set(np.argsort(-(embed([req])[0] @ A_E_SYM.T))[:2])
        act = set().union(*[by_act[a] for a in r_act])
        sim = sim_top(req)
        lanes = {"ENT": ent, "ALIAS": al, "TIME": tim, "ACT": act, "SIM": sim}
        out.append({"suite": w["suite"], "variant": w["variant"], "template": t["template"],
                    "hit": {k: target in v for k, v in lanes.items()},
                    "size": {k: len(v) for k, v in lanes.items()},
                    "union": len(set().union(*lanes.values())), "union_hit": target in set().union(*lanes.values()),
                    "req_names": sorted(rn), "req_days": len(days), "acts": [A_NAMES[a] for a in r_act]})
    return out


rows = []
for line in open(DUMP):
    w = json.loads(line)
    cache = f"{ROOT}/cache/emb2-{w['suite']}-{w['variant']}.npy"
    if os.path.exists(cache):
        E = np.load(cache)
    else:
        os.makedirs(ROOT + "/cache", exist_ok=True)
        E = embed([f"{it['title']}\n{it['text'][:600]}" for it in w["items"]])
        np.save(cache, E)
    rows += recall_world(w, E)
    print(f"{w['suite']}/{w['variant']} done", flush=True)
json.dump(rows, open(os.environ.get("OUT", "keyed_recall.json"), "w"), indent=1)

for variant in ("hidden", "control"):
    rs = [r for r in rows if r["variant"] == variant]
    print(f"\n{variant}: {len(rs)} tasks (control: the decoy, which a judge must then reject)")
    for k in ("SIM", "ENT", "ALIAS", "TIME", "ACT"):
        print(f"  {k:6} recall {np.mean([r['hit'][k] for r in rs]) * 100:5.1f}%   candidates median "
              f"{np.median([r['size'][k] for r in rs]):5.0f}  p90 {np.percentile([r['size'][k] for r in rs], 90):5.0f}")
    print(f"  UNION  recall {np.mean([r['union_hit'] for r in rs]) * 100:5.1f}%   candidates median "
          f"{np.median([r['union'] for r in rs]):5.0f}  p90 {np.percentile([r['union'] for r in rs], 90):5.0f}")
    if variant == "hidden":
        for suite in sorted({r["suite"] for r in rs}):
            ss = [r for r in rs if r["suite"] == suite]
            print(f"    {suite:9} union {np.mean([r['union_hit'] for r in ss]) * 100:5.1f}%  (SIM alone "
                  f"{np.mean([r['hit']['SIM'] for r in ss]) * 100:5.1f}%)")
        print("  still missed:")
        for r in rs:
            if not r["union_hit"]:
                print(f"    {r['suite']:9} {r['template']:34} names={r['req_names']} days={r['req_days']} acts={r['acts']}")
