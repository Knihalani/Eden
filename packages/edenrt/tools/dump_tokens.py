"""Writes the Python tokenisers' outputs as JSONL, the reference for the TypeScript port (src/tokenize.ts).

For every linker test pair (spec_link.main's: planted, decoy, cross, random), a sample of training pairs, every item
and request of the hidden test worlds, a sample of training items and every training request: one line with the input
and the output of spec_link.encode / spec_recall.tokenize, with TIME off (t0) and on (t1):

  {"k": "link", "set": "test", "req": ..., "item": {title, text, at, meta}, "now": ms,
   "t0": {"r": [request tokens], "b": [item tokens], "bags": [[ids]], "segs": [0|1]}, "t1": {...},
   "kind": planted | decoy | cross | random (test pairs)}
  {"k": "rec", "set": "test", "now": ms, "req": true, "text": ...}          (a request: tokenize(text, now, True))
  {"k": "rec", "set": "test", "now": ms, "req": false, "item": {...}}       (an item: tokenize(item_text(item, now)))
     with "t0" / "t1": [[ids, type, identity key or null]]

DIR stays off (spec_link's default; the TypeScript port has no directory feature).

--fuzz N adds N synthetic pairs (set "fuzz"), each also as a recall request and item: random mixes of dates, ranges
and weekdays in every language spec_time reads, odd letter cases, Unicode digits and spaces, emoji, amounts, mail
addresses and names. A case on which the Python code raises is skipped (counted as "error").

Usage: python -I dump_tokens.py TEST_DUMP.jsonl OUT.jsonl [--train TRAIN_DUMP.jsonl] [--train-pairs 6000]
       [--train-items 4000] [--fuzz N] [--spec DIR] [--seed 11]
"""

import argparse
import json
import os
import random
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from inputs import DEFAULT_SPEC, import_spec  # noqa: E402


def item_of(it):
    return {"title": it["title"], "text": it["text"], "at": it.get("at"), "meta": it.get("meta")}


def both(L, R, fn):
    out = {}
    for flag in (0, 1):
        L.USE_TIME = R.USE_TIME = bool(flag)
        out[f"t{flag}"] = fn()
    return out


def link_line(L, R, set_, req, item, now, kind=None):
    def one():
        r, b = L.pair_tokens(req, item, now)
        bags, segs = L.encode(req, item, now)
        return {"r": r, "b": b, "bags": bags, "segs": segs}
    line = {"k": "link", "set": set_, "req": req, "item": item_of(item), "now": now, **both(L, R, one)}
    return {**line, "kind": kind} if kind else line


def rec_req_line(L, R, set_, text, now):
    return {"k": "rec", "set": set_, "now": now, "req": True, "text": text,
            **both(L, R, lambda: [list(t) for t in R.tokenize(text, now, True)])}


def rec_item_line(L, R, set_, item, now):
    return {"k": "rec", "set": set_, "now": now, "req": False, "item": item_of(item),
            **both(L, R, lambda: [list(t) for t in R.tokenize(R.item_text(item, now), now, False)])}


WORDS = """Book a table for me and Jamie Zoë O'Neill José Ünal Işık İstanbul Ruth Aiko Tanaka Ethan Brooks on at in
until till bis jusqu'au jusqu’au jusqu'à hasta hasta el até fino al tot en met tot back on back returns from to after
not before starting ab dal vanaf by before no later than due deadline vor avant le avant antes de entro il vóór voor
the of de di next this nächsten prochain weekend wochenende week-end fin de semana next weekend nächstes week-end
prochain próximo next week nächste semaine prochaine próxima semana today tonight this evening heute aujourd'hui
ce soir hoy esta noche hoje oggi stasera vandaag 今日 今夜 tomorrow morgen demain mañana amanhã domani 明日 Re: Fwd:
Thanks Please Can you send the invoice Cyberdyne Soylent Foods Aperture Labs Q4 board pack leave away office
— – - , . ! ? ( ) : ; / 😊 🎉 👍 ✅ 𝟐 ２ １１ ٣ ۲ €47,000 $1,250.50 £ 30 120 EUR 45 dollars 1.200,50 euros 3 usd
jamie.fox@gmail.com <ana.silva@aperture-labs.co.uk>, ops@x.io a@b @team #ops $amt [draft] [cls] K ſept ıst
Straße ẞ ǅ ΟΔΟΣ Σ ﬁle the 21st the 3rd the 28th 9am 7pm 24:00 2026 2027 1999""".split()
SPACES = [" "] * 30 + ["  ", "\n", "\n\n", "\t", "\u00a0", "\u2009", "\x85", "\x1c", "\u3000", "\ufeff", ""]


JOINS = ["-", "–", "—", " - ", " to ", " bis ", " au ", " al ", " a ", " até ", " tot "]
LEADS = ["from ", "until ", "bis ", "back on ", "after ", "by ", "not before ", "jusqu’au "]


def _case(rng, w):
    r = rng.random()
    return w.upper() if r < 0.1 else w.title() if r < 0.3 else w


def _date(rng, T):
    months = list(T.MONTHS)
    wds = list(T.WEEKDAYS)
    d = lambda: str(rng.randint(0, 35)) + rng.choice(["", "", "", "st", "nd", "rd", "th", "er", "º", "."])
    mon = lambda: _case(rng, rng.choice(months))
    sp = lambda: rng.choice([" ", " ", "  ", "\u00a0", "", "\n"])
    forms = [
        lambda: d() + sp() + mon(),
        lambda: mon() + sp() + d(),
        lambda: d() + " " + rng.choice(["of", "de", "di"]) + " " + mon(),
        lambda: d() + rng.choice(JOINS) + d() + " " + mon(),
        lambda: mon() + " " + d() + rng.choice(["-", "–", " - "]) + d(),
        lambda: f"{rng.randint(1990, 2031)}-{rng.randint(0, 13):02d}-{rng.randint(0, 32):02d}",
        lambda: f"{rng.randint(1, 13)}月{rng.randint(1, 32)}日",
        lambda: f"{rng.randint(2024, 2028)}年{rng.randint(1, 12)}月{rng.randint(1, 31)}日",
        lambda: d() + " " + mon() + rng.choice([", ", " ", ","]) + str(rng.randint(2024, 2030)),
        lambda: _case(rng, rng.choice(wds)) + rng.choice([", ", " ", " the "]) + d() + " " + mon(),
        lambda: rng.choice(["", "next ", "this ", "Next ", "nächsten ", "prochain "]) + _case(rng, rng.choice(wds)),
        lambda: rng.choice(LEADS) + d() + " " + mon(),
        lambda: "from " + d() + " " + mon() + rng.choice([" to ", " until ", " - ", " bis "]) + d() + " " + mon(),
    ]
    return rng.choice(forms)()


def _text(rng, T, n):
    parts = []
    for _ in range(n):
        parts.append(_date(rng, T) if rng.random() < 0.25 else _case(rng, rng.choice(WORDS)))
        parts.append(rng.choice(SPACES))
    return "".join(parts)


STARTS = ["2026-11-06T09:00:00.000Z", "2026-11-06T09:00:00Z", "2026-11-06", "2026-11-06 09:00", "2026-11-06T24:00",
          "2026-11-30T24:00:00", "2026-12-31T24:00", "2026-11-06T25:00", "2026-02-30T09:00", "20261106T0900",
          "2026-W45-5", "2026W455", "2026-W53", "2026-11-06T09:00+05:30", "2026-11-06T09:00-23:59",
          "2026-11-06T09:00+24:00", "2026-11-06T09:00:00,5", "2026-11-06T09:00:00.1234567Z", "2026-11-06T",
          "2026-11-06x", "06/11/2026", "", None, 20261106, "2026-11-06T09:60", "2026-11-06T09:00:61", "2026-1106",
          "2026-11-06T0900", "2026-11-06T09:0000", "2026-11-06T09"]


def fuzz_cases(rng, T, n):
    for _ in range(n):
        now = rng.randint(1735689600000, 1830297600000)  # 2025-01-01 .. 2027-12-31
        if rng.random() < 0.1:
            now = rng.choice([1767139200000, 1798675200000, 1767225599999, 1772236800000])  # around new year / Feb
        at = rng.choice([None, 0, now - rng.randint(-3 * 86400000, 90 * 86400000)])
        meta = rng.choice([None, {"people": "x"}, {"start": rng.choice(STARTS)}])
        item = {"title": _text(rng, T, rng.randint(1, 8)), "text": _text(rng, T, rng.randint(5, 120)), "at": at,
                "meta": meta}
        yield _text(rng, T, rng.randint(2, 20)), item, now


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("test")
    ap.add_argument("out")
    ap.add_argument("--train")
    ap.add_argument("--train-pairs", type=int, default=6000)
    ap.add_argument("--train-items", type=int, default=4000)
    ap.add_argument("--spec", default=DEFAULT_SPEC)
    ap.add_argument("--seed", type=int, default=11)
    ap.add_argument("--fuzz", type=int, default=0)
    a = ap.parse_args()
    L, R = import_spec(a.spec)
    L.USE_DIR = False
    n = {}
    with open(a.out, "w") as f:
        def put(line):
            f.write(json.dumps(line, ensure_ascii=False) + "\n")
            key = f"{line['k']}:{line['set']}"
            n[key] = n.get(key, 0) + 1

        # The linker's test pairs, exactly as inputs.link_pairs / spec_link.main draw them.
        test_w = L.load(a.test, lambda s: s in L.TEST_SUITES)
        random.seed(5)
        for e in L.examples(test_w, n_random=2):
            put(link_line(L, R, "test", e[0], e[4], e[1], e[6]))
        for w in test_w:
            if w["variant"] != "hidden":
                continue
            for it in w["items"]:
                put(rec_item_line(L, R, "test", it, w["now"]))
            for t in w["tasks"]:
                put(rec_req_line(L, R, "test", t["request"], w["now"]))
        if a.train:
            train_w = L.load(a.train, lambda s: s not in L.TEST_SUITES)
            random.seed(a.seed)
            ex = L.examples(train_w, n_random=6)
            rng = random.Random(a.seed)
            for e in rng.sample(ex, min(a.train_pairs, len(ex))):
                put(link_line(L, R, "train", e[0], e[4], e[1]))
            items = [(it, w["now"]) for w in train_w if w["variant"] == "hidden" for it in w["items"]]
            for it, now in rng.sample(items, min(a.train_items, len(items))):
                put(rec_item_line(L, R, "train", it, now))
            for req, now in sorted({(t["request"], w["now"]) for w in train_w for t in w["tasks"]}):
                put(rec_req_line(L, R, "train", req, now))
        if a.fuzz:
            import spec_time as T  # noqa: E402  (on sys.path since import_spec)
            for req, item, now in fuzz_cases(random.Random(a.seed), T, a.fuzz):
                for make in (lambda: link_line(L, R, "fuzz", req, item, now),
                             lambda: rec_req_line(L, R, "fuzz", req, now),
                             lambda: rec_item_line(L, R, "fuzz", item, now)):
                    try:
                        put(make())
                    except Exception:  # noqa: BLE001  (the Python code raised: no reference to compare with)
                        n["error"] = n.get("error", 0) + 1
    print(json.dumps(n))


if __name__ == "__main__":
    main()
