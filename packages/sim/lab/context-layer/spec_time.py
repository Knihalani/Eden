"""Temporal awareness for the from-scratch models (PoC R).

Many look-alikes differ from the fact only in time: the absence ended last week, the freeze is for a different
fortnight, the deadline already passed, the newer message supersedes the older one. A model that sees dates as
opaque tokens cannot compare them. This turns time into relations the network can read directly:

  - The request's target days: explicit dates, weekdays, today/tonight/tomorrow, this weekend, next week, "the 28th",
    in English, German, French, Spanish, Portuguese, Italian, Dutch and Japanese.
  - Every date in an item becomes its offset from now (#d3, #past) AND its relation to the target days:
    #eqt (a target day), #ltt (before all of them), #gtt (after all of them).
  - Spans ("4-9 Nov", "from X to Y", "until X", "back on X", "after X", "by X"): #span plus #span-in when a target day
    falls inside it, #span-out when none does.
  - The item's own age from its timestamp (#age0, #age1, #age7, #age30, #ageold), and for calendar events the
    event's day, related to the target days like any date.

Everything is computed from the request, the item and "now", so it is the same at training and at request time.
"""

import datetime as dt
import re

MONTH_WORDS = {
    1: "january jan januar janvier enero janeiro gennaio januari",
    2: "february feb februar février fevrier febrero fevereiro febbraio februari",
    3: "march mar märz maerz mars marzo março marco maart",
    4: "april apr avril abril aprile",
    5: "may mai mayo maio maggio mei",
    6: "june jun juni juin junio junho giugno",
    7: "july jul juli juillet julio julho luglio",
    8: "august aug août aout agosto augustus",
    9: "september sep sept septembre septiembre setembro settembre",
    10: "october oct oktober octobre octubre outubro ottobre",
    11: "november nov novembre noviembre novembro",
    12: "december dec dezember décembre decembre diciembre dezembro dicembre",
}
MONTHS = {w: m for m, ws in MONTH_WORDS.items() for w in ws.split()}
WEEKDAY_WORDS = {
    0: "monday mon montag lundi lunes segunda lunedì lunedi maandag 月曜日 月曜",
    1: "tuesday tue tues dienstag mardi martes terça terca martedì martedi dinsdag 火曜日 火曜",
    2: "wednesday wed mittwoch mercredi miércoles miercoles quarta mercoledì mercoledi woensdag 水曜日 水曜",
    3: "thursday thu thur thurs donnerstag jeudi jueves quinta giovedì giovedi donderdag 木曜日 木曜",
    4: "friday fri freitag vendredi viernes sexta venerdì venerdi vrijdag 金曜日 金曜",
    5: "saturday sat samstag samedi sábado sabado sabato zaterdag 土曜日 土曜",
    6: "sunday sun sonntag dimanche domingo domenica zondag 日曜日 日曜",
}
WEEKDAYS = {w: d for d, ws in WEEKDAY_WORDS.items() for w in ws.split()}
TODAY = ["today", "tonight", "this evening", "this afternoon", "this morning", "heute", "aujourd'hui", "ce soir",
         "hoy", "esta noche", "hoje", "oggi", "stasera", "vandaag", "vanavond", "今日", "今夜"]
TOMORROW = "tomorrow morgen demain mañana manana amanhã amanha domani 明日".split()

_mon = "|".join(sorted(MONTHS, key=len, reverse=True))
_wd = "|".join(sorted(WEEKDAYS, key=len, reverse=True))
DAY = r"(\d{1,2})(?:st|nd|rd|th|er|º|\.)?"
# Ranges first, then single dates. Groups: (d1, d2, month) | (month, d1, d2) | single forms.
RANGE_RE = re.compile(rf"\b{DAY}\s*(?:[-–—]|to|bis|au|al|a|até|tot)\s*{DAY}\s+(?:de\s+)?({_mon})\b"
                      rf"|\b({_mon})\s+{DAY}\s*[-–—]\s*{DAY}\b", re.I)
YEAR = r"(?:,?\s+(\d{4}))?"
DATE_RE = re.compile(rf"\b{DAY}\s+(?:of\s+|de\s+|di\s+)?({_mon})\b{YEAR}|\b({_mon})\s+{DAY}\b{YEAR}"
                     rf"|\b(\d{{4}})-(\d{{2}})-(\d{{2}})\b|(?:(\d{{4}})年)?(\d{{1,2}})月(\d{{1,2}})日", re.I)
WD_RE = re.compile(rf"(?<![\w])(next\s+|this\s+|nächsten\s+|prochain\s+)?({_wd})(?![\w])", re.I)
NTH_RE = re.compile(r"\bthe\s+(\d{1,2})(?:st|nd|rd|th)\b", re.I)
UNTIL_RE = re.compile(r"\b(until|till|til|through|thru|back on|back|returns?|return on|bis|jusqu'au|jusqu’au|"
                      r"jusqu'à|hasta el|hasta|até|ate|fino al|fino a|tot en met|tot)\s*$", re.I)
AFTER_RE = re.compile(r"\b(after|from|starting|ab|à partir du|a partir del|a partir de|dal|vanaf|not before)\s*$", re.I)
JOIN_RE = re.compile(r"^\s*(?:to|until|till|through|[-–—]|bis|au|al|a|até|tot)\s*$", re.I)
BY_RE = re.compile(r"\b(by|before|no later than|due|deadline|vor|avant le|avant|antes del|antes de|entro il|"
                   r"vóór|voor)\s*$", re.I)


def _date(year, month, day):
    try:
        return dt.date(year, month, day).toordinal()
    except ValueError:
        return None


def _near_year(now, month, day):
    """A date with no year: this year's, unless that is more than ~4 months past (then next year's)."""
    o = _date(now.year, month, day)
    if o is not None and o < now.toordinal() - 120:
        o = _date(now.year + 1, month, day)
    return o


def target_days(request, now):
    """The days a request is about, as ordinals."""
    t = set()
    low = request.lower()
    n = now.toordinal()
    for m in RANGE_RE.finditer(request):
        if m.group(3):
            a, b = _near_year(now, MONTHS[m.group(3).lower()], int(m.group(1))), _near_year(now, MONTHS[m.group(3).lower()], int(m.group(2)))
        else:
            a, b = _near_year(now, MONTHS[m.group(4).lower()], int(m.group(5))), _near_year(now, MONTHS[m.group(4).lower()], int(m.group(6)))
        if a and b and 0 <= b - a <= 31:
            t.update(range(a, b + 1))
    for o, _ in _single_dates(request, now):
        if o:
            t.add(o)
    dated = [m2.span() for _, m2 in _single_dates(request, now)]
    for m in WD_RE.finditer(request):
        if any(0 <= s - m.end() <= 3 or 0 <= m.start() - e <= 3 for s, e in dated):
            continue
        wd = WEEKDAYS[m.group(2).lower()]
        ahead = (wd - now.weekday()) % 7 or 7
        if m.group(1) and m.group(1).strip().lower() in ("next", "nächsten", "prochain") and ahead < 7:
            ahead += 7 if wd <= now.weekday() + 0 else 0
        t.add(n + ahead)
    if any(re.search(rf"(?<!\w){re.escape(w)}(?!\w)", low) for w in TODAY):
        t.add(n)
    if any(re.search(rf"(?<!\w){re.escape(w)}(?!\w)", low) for w in TOMORROW):
        t.add(n + 1)
    # "the weekend of the 21st" names its own date: the date decides.
    if re.search(r"weekend of|wochenende vom|week-end du|fin de semana del", low):
        pass
    elif re.search(r"weekend|wochenende|week-end|fin de semana", low):
        sat = n + (5 - now.weekday()) % 7
        if re.search(r"next weekend|nächstes wochenende|week-end prochain|próximo fin de semana", low):
            sat += 7
        t.update({sat, sat + 1})
    if re.search(r"next week\b|nächste woche|semaine prochaine|próxima semana", low):
        mon = n + (7 - now.weekday())
        t.update(range(mon, mon + 7))
    for m in NTH_RE.finditer(request):
        d = int(m.group(1))
        o = _date(now.year, now.month, d)
        if o is None or o < n:
            nm = now.month % 12 + 1
            o = _date(now.year + (now.month == 12), nm, d)
        if o:
            t.add(o)
    return t


def _single_dates(text, now):
    for m in DATE_RE.finditer(text):
        g = m.groups()
        if g[0]:
            mo, d, y = MONTHS[g[1].lower()], int(g[0]), g[2]
        elif g[3]:
            mo, d, y = MONTHS[g[3].lower()], int(g[4]), g[5]
        elif g[6]:
            yield _date(int(g[6]), int(g[7]), int(g[8])), m
            continue
        else:
            mo, d, y = int(g[10]), int(g[11]), g[9]
        # An explicit year wins ("expires 6 Nov 2026" vs "2029"); otherwise the nearest such date.
        yield (_date(int(y), mo, d) if y else _near_year(now, mo, d)), m


def _rel(o, targets):
    if not targets:
        return ""
    if o in targets:
        return " #eqt"
    return " #ltt" if o < min(targets) else " #gtt"


def _off(o, n):
    k = o - n
    if k < 0:
        return " #past"
    return f" #d{k}" if k <= 30 else " #later"


def spans(text, now):
    """[(start, end, first day, last day, kind)] for every date, range, weekday and until/by/after span in text."""
    n = now.toordinal()
    spans = []
    for m in RANGE_RE.finditer(text):
        if m.group(3):
            mo, a, b = MONTHS[m.group(3).lower()], int(m.group(1)), int(m.group(2))
        else:
            mo, a, b = MONTHS[m.group(4).lower()], int(m.group(5)), int(m.group(6))
        oa, ob = _near_year(now, mo, a), _near_year(now, mo, b)
        if oa and ob:
            spans.append((m.start(), m.end(), oa, ob, "range"))
    singles = [(o, m) for o, m in _single_dates(text, now)
               if o is not None and not any(s <= m.start() < e for s, e, *_ in spans)]
    i = 0
    while i < len(singles):
        o, m = singles[i]
        before = text[max(0, m.start() - 24):m.start()]
        if i + 1 < len(singles) and JOIN_RE.match(text[m.end():singles[i + 1][1].start()]):
            o2, m2 = singles[i + 1]
            spans.append((m.start(), m2.end(), o, o2, "range"))  # from X to Y
            i += 2
            continue
        if UNTIL_RE.search(before):
            spans.append((m.start(), m.end(), n, o, "until"))
        elif AFTER_RE.search(before):
            spans.append((m.start(), m.end(), o, o + 3650, "after"))
        elif BY_RE.search(before):
            spans.append((m.start(), m.end(), n, o, "by"))
        else:
            spans.append((m.start(), m.end(), o, o, "day"))
        i += 1
    for m in WD_RE.finditer(text):
        if any(s <= m.start() < e for s, e, *_ in spans):
            continue
        # A weekday printed next to a date ("Wed, 21 Oct", "Friday 13 November") is the date's: the date decides.
        if any(0 <= s - m.end() <= 3 or 0 <= m.start() - e <= 3 for s, e, *_ in spans):
            continue
        wd = WEEKDAYS[m.group(2).lower()]
        o = n + ((wd - now.weekday()) % 7)
        before = text[max(0, m.start() - 24):m.start()]
        if UNTIL_RE.search(before):
            spans.append((m.start(), m.end(), n, o, "until"))
        else:
            spans.append((m.start(), m.end(), o, o, "day"))
    spans.sort()
    return spans


def annotate(text, now, targets):
    """Dates, ranges and weekdays replaced by offset, relation and span tokens."""
    n = now.toordinal()
    out, pos = [], 0
    for a, b, oa, ob, kind in spans(text, now):
        if a < pos:
            continue
        out.append(text[pos:a])
        inside = (" #span-in" if any(oa <= d <= ob for d in targets) else " #span-out") if targets else ""
        if kind == "day":
            out.append(f"{_off(oa, n)}{_rel(oa, targets)} ")
        elif kind == "after":
            out.append(f" #after{_off(oa, n)}{_rel(oa, targets)}{inside} ")
        elif kind in ("until", "by"):
            out.append(f" #{kind}{_off(ob, n)}{_rel(ob, targets)}{inside} ")
        else:
            out.append(f" #from{_off(oa, n)}{_rel(oa, targets)} #to{_off(ob, n)}{_rel(ob, targets)}{inside} ")
        pos = b
    out.append(text[pos:])
    return "".join(out)


def age_token(at_ms, now_ms):
    if not at_ms:
        return ""
    days = (now_ms - at_ms) / 86_400_000
    if days < -0.5:
        return "#agefuture"
    for lim, tok in ((1, "#age0"), (3, "#age1"), (8, "#age7"), (31, "#age30")):
        if days < lim:
            return tok
    return "#ageold"


def event_day(item, now):
    """A calendar event's own day (meta.start), if the item has one."""
    start = (item.get("meta") or {}).get("start") if isinstance(item.get("meta"), dict) else None
    if not start:
        return None
    try:
        return dt.datetime.fromisoformat(str(start).replace("Z", "+00:00")).date().toordinal()
    except ValueError:
        return None


if __name__ == "__main__":
    now = dt.date(2026, 10, 27)  # a Tuesday
    for r in ["Book a table for me and Jamie on Thursday evening", "Schedule the send for next week",
              "Pay the invoice on the 28th", "Book flights to New York for 3-5 Nov",
              "Bitte buche für Freitag einen Tisch", "Réserve pour demain soir",
              "find flights for the weekend of the 21st of november", "Book flights for next weekend"]:
        t = target_days(r, now)
        print(r, "->", sorted(dt.date.fromordinal(x).isoformat() for x in t))
    T = target_days("Book a table on Thursday", now)
    for s in ["I'm on compassionate leave until 9 November.", "Away 4-9 Nov, back on Monday.",
              "The freeze runs from 2 Nov to 6 Nov.", "Release not before 24 Nov.", "Done on 20 October.",
              "Ich bin bis 30. Oktober im Urlaub.", "Submit by 28 Oct please.",
              "Date: Wed, 21 Oct 2026 09:00", "passport expires 6 November 2026", "expires 6 Nov 2029",
              "reminder that Friday 13 November is an inset day", "11月6日は休みです"]:
        print(s, "->", annotate(s, now, T))
