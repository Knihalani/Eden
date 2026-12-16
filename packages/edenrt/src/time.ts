/**
 * Port of packages/sim/lab/context-layer/spec_time.py (temporal awareness of the from-scratch models): the
 * multilingual date, range and weekday parser, a request's target days, date spans, the annotation that replaces
 * them with offset / relation / span tokens, an item's age token and a calendar event's day. Days are proleptic
 * Gregorian ordinals (Python's date.toordinal: 0001-01-01 is 1), "now" is the UTC day of the request.
 */
import { alt as trie, ci, b, bL, bR, cpBack, cpGapAtMost, d, end, esc, mod, pyInt, pyStrip, re, s, w } from "./pyre";

// ---------------------------------------------------------------- calendar

/** A UTC calendar day. `wd`: Monday 0 .. Sunday 6 (date.weekday()). */
export interface Day {
  ord: number;
  year: number;
  month: number;
  day: number;
  wd: number;
}

const DIM = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
const DBM = [0, 0, 31, 59, 90, 120, 151, 181, 212, 243, 273, 304, 334];
const isLeap = (y: number) => y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0);
/** Days in a month (C datetime's days_in_month: month 0 gives 0). */
export const daysInMonth = (y: number, m: number): number => (m === 2 && isLeap(y) ? 29 : (DIM[m] ?? 0));

/** date(y, m, d).toordinal(), or null where Python raises ValueError. */
export function ymdToOrd(y: number, m: number, dd: number): number | null {
  if (y < 1 || y > 9999 || m < 1 || m > 12 || dd < 1 || dd > daysInMonth(y, m)) return null;
  const y1 = y - 1;
  return (
    y1 * 365 +
    Math.floor(y1 / 4) -
    Math.floor(y1 / 100) +
    Math.floor(y1 / 400) +
    DBM[m]! +
    (m > 2 && isLeap(y) ? 1 : 0) +
    dd
  );
}

/** date.fromordinal(o). */
export function dayOfOrd(o: number): Day {
  const z = o - 719163 + 719468; // days since 0000-03-01
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor((doe - Math.floor(doe / 1460) + Math.floor(doe / 36524) - Math.floor(doe / 146096)) / 365);
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  return { ord: o, year: yoe + era * 400 + (month <= 2 ? 1 : 0), month, day, wd: mod(o + 6, 7) };
}

/** datetime.fromtimestamp(ms / 1000, timezone.utc).date(). */
export const dayOfMs = (ms: number): Day => dayOfOrd(Math.floor(ms / 86_400_000) + 719163);

// ---------------------------------------------------------------- words and patterns

const MONTH_WORDS = [
  "january jan januar janvier enero janeiro gennaio januari",
  "february feb februar février fevrier febrero fevereiro febbraio februari",
  "march mar märz maerz mars marzo março marco maart",
  "april apr avril abril aprile",
  "may mai mayo maio maggio mei",
  "june jun juni juin junio junho giugno",
  "july jul juli juillet julio julho luglio",
  "august aug août aout agosto augustus",
  "september sep sept septembre septiembre setembro settembre",
  "october oct oktober octobre octubre outubro ottobre",
  "november nov novembre noviembre novembro",
  "december dec dezember décembre decembre diciembre dezembro dicembre",
];
const WEEKDAY_WORDS = [
  "monday mon montag lundi lunes segunda lunedì lunedi maandag 月曜日 月曜",
  "tuesday tue tues dienstag mardi martes terça terca martedì martedi dinsdag 火曜日 火曜",
  "wednesday wed mittwoch mercredi miércoles miercoles quarta mercoledì mercoledi woensdag 水曜日 水曜",
  "thursday thu thur thurs donnerstag jeudi jueves quinta giovedì giovedi donderdag 木曜日 木曜",
  "friday fri freitag vendredi viernes sexta venerdì venerdi vrijdag 金曜日 金曜",
  "saturday sat samstag samedi sábado sabado sabato zaterdag 土曜日 土曜",
  "sunday sun sonntag dimanche domingo domenica zondag 日曜日 日曜",
];
const table = (rows: string[], base: number) => {
  const m = new Map<string, number>();
  rows.forEach((ws, i) => ws.split(" ").forEach((x) => m.set(x, i + base)));
  return m;
};
const MONTHS = table(MONTH_WORDS, 1);
const WEEKDAYS = table(WEEKDAY_WORDS, 0);
const TODAY = [
  "today",
  "tonight",
  "this evening",
  "this afternoon",
  "this morning",
  "heute",
  "aujourd'hui",
  "ce soir",
  "hoy",
  "esta noche",
  "hoje",
  "oggi",
  "stasera",
  "vandaag",
  "vanavond",
  "今日",
  "今夜",
];
const TOMORROW = "tomorrow morgen demain mañana manana amanhã amanha domani 明日".split(" ");

/** Longest first, ties in insertion order (Python's stable sorted(..., key=len, reverse=True)). */
const byLen = (m: Map<string, number>) => trie([...m.keys()].sort((x, y) => [...y].length - [...x].length));
const alt = (...ws: string[]) => trie(ws);
const MON = byLen(MONTHS);
const WD = byLen(WEEKDAYS);
const DAY = `(${d}{1,2})(?:${alt("st", "nd", "rd", "th", "er", "º", ".")})?`;
const DASH = "[-–—]";
const YEAR = `(?:,?${s}+(${d}{4}))?`;
const RANGE_RE = re(
  `${bL}${DAY}${s}*(?:${DASH}|${alt("to", "bis", "au", "al", "a", "até", "tot")})${s}*${DAY}${s}+(?:${ci("de")}${s}+)?(${MON})${bR}` +
    `|${bL}(${MON})${s}+${DAY}${s}*${DASH}${s}*${DAY}${b}`,
  "gu",
);
const DATE_RE = re(
  `${bL}${DAY}${s}+(?:${ci("of")}${s}+|${ci("de")}${s}+|${ci("di")}${s}+)?(${MON})${bR}${YEAR}` +
    `|${bL}(${MON})${s}+${DAY}${b}${YEAR}|${bL}(${d}{4})-(${d}{2})-(${d}{2})${bR}` +
    `|(?:(${d}{4})年)?(${d}{1,2})月(${d}{1,2})日`,
  "gu",
);
const WD_RE = re(
  `(?<!${w})(${ci("next")}${s}+|${ci("this")}${s}+|${ci("nächsten")}${s}+|${ci("prochain")}${s}+)?(${WD})(?!${w})`,
  "gu",
);
const NTH_RE = re(`${bL}${ci("the")}${s}+(${d}{1,2})(?:${alt("st", "nd", "rd", "th")})${bR}`, "gu");
const tail = (...ws: string[]) => re(`${bL}(?:${ws.join("|")})${s}*${end}`);
const UNTIL_RE = tail(
  ...["until", "till", "til", "through", "thru", "back on", "back"].map(ci),
  `${ci("returns")}?`,
  ...["return on", "bis", "jusqu'au", "jusqu’au", "jusqu'à", "hasta el", "hasta", "até", "ate"].map(ci),
  ...["fino al", "fino a", "tot en met", "tot"].map(ci),
);
const AFTER_RE = tail(
  ...["after", "from", "starting", "ab", "à partir du", "a partir del", "a partir de", "dal", "vanaf"].map(ci),
  ci("not before"),
);
const JOIN_RE = re(
  `^${s}*(?:${alt("to", "until", "till", "through")}|${DASH}|${alt("bis", "au", "al", "a", "até", "tot")})${s}*${end}`,
);
const BY_RE = tail(
  ...["by", "before", "no later than", "due", "deadline", "vor", "avant le", "avant", "antes del"].map(ci),
  ...["antes de", "entro il", "vóór", "voor"].map(ci),
);
const words = (ws: string[]) => re(`(?<!${w})(?:${ws.map(esc).join("|")})(?!${w})`);
const TODAY_RE = words(TODAY);
const TOMORROW_RE = words(TOMORROW);
const WEEKEND_OF_RE = /weekend of|wochenende vom|week-end du|fin de semana del/u;
const WEEKEND_RE = /weekend|wochenende|week-end|fin de semana/u;
const NEXT_WEEKEND_RE = /next weekend|nächstes wochenende|week-end prochain|próximo fin de semana/u;
const NEXT_WEEK_RE = re(`next week${bR}|nächste woche|semaine prochaine|próxima semana`);

/** Every match of a global regex, eagerly (finditer). */
export function findAll(rx: RegExp, text: string): RegExpExecArray[] {
  const out: RegExpExecArray[] = [];
  rx.lastIndex = 0;
  for (let m = rx.exec(text); m; m = rx.exec(text)) {
    out.push(m);
    if (m[0] === "") rx.lastIndex++;
  }
  return out;
}

const mEnd = (m: RegExpExecArray) => m.index + m[0].length;
/** MONTHS[word.lower()]; undefined where Python would raise KeyError (a match through an exotic case fold). */
const monthOf = (x: string) => MONTHS.get(x.toLowerCase());

// ---------------------------------------------------------------- dates

function nearYear(now: Day, month: number, day: number): number | null {
  let o = ymdToOrd(now.year, month, day);
  if (o !== null && o < now.ord - 120) o = ymdToOrd(now.year + 1, month, day);
  return o;
}

interface Single {
  o: number | null;
  m: RegExpExecArray;
}

const HAS_DIGIT = re(d);

function singleDates(text: string, now: Day): Single[] {
  if (!HAS_DIGIT.test(text)) return []; // every form has a digit
  return findAll(DATE_RE, text).map((m) => {
    const g = m;
    if (g[7]) return { o: ymdToOrd(pyInt(g[7]), pyInt(g[8]!), pyInt(g[9]!)), m };
    let mo: number | undefined;
    let dd: number;
    let y: string | undefined;
    if (g[1]) [mo, dd, y] = [monthOf(g[2]!), pyInt(g[1]), g[3]];
    else if (g[4]) [mo, dd, y] = [monthOf(g[4]), pyInt(g[5]!), g[6]];
    else [mo, dd, y] = [pyInt(g[11]!), pyInt(g[12]!), g[10]];
    if (mo === undefined) return { o: null, m };
    return { o: y ? ymdToOrd(pyInt(y), mo, dd) : nearYear(now, mo, dd), m };
  });
}

const ranges = (text: string) => (HAS_DIGIT.test(text) ? findAll(RANGE_RE, text) : []);

/** A RANGE_RE match's first and last day (each null if invalid), or undefined (unknown month word). */
function rangeDays(m: RegExpExecArray, now: Day): [number | null, number | null] | undefined {
  const [mw, a, z] = m[3] ? [m[3], m[1]!, m[2]!] : [m[4]!, m[5]!, m[6]!];
  const mo = monthOf(mw);
  if (mo === undefined) return undefined;
  return [nearYear(now, mo, pyInt(a)), nearYear(now, mo, pyInt(z))];
}

const NEXT = new Set(["next", "nächsten", "prochain"]);

/** Days ahead of a weekday in a request: the next one (a week on for today's), "next Friday" one week further. */
function weekdayAhead(m: RegExpExecArray, wd: number, now: Day): number {
  const ahead = mod(wd - now.wd, 7) || 7;
  const next = m[1] !== undefined && NEXT.has(pyStrip(m[1]).toLowerCase());
  return next && ahead < 7 && wd <= now.wd ? ahead + 7 : ahead;
}

function weekdayTargets(request: string, now: Day, t: Set<number>, dated: [number, number][]) {
  for (const m of findAll(WD_RE, request)) {
    const e = mEnd(m);
    if (dated.some(([a, z]) => cpGapAtMost(request, e, a, 3) || cpGapAtMost(request, z, m.index, 3))) continue;
    const wd = WEEKDAYS.get(m[2]!.toLowerCase());
    if (wd !== undefined) t.add(now.ord + weekdayAhead(m, wd, now));
  }
}

function relativeTargets(request: string, now: Day, t: Set<number>) {
  const low = request.toLowerCase();
  const n = now.ord;
  if (TODAY_RE.test(low)) t.add(n);
  if (TOMORROW_RE.test(low)) t.add(n + 1);
  // "the weekend of the 21st" names its own date: the date decides.
  if (!WEEKEND_OF_RE.test(low) && WEEKEND_RE.test(low)) {
    const sat = n + mod(5 - now.wd, 7) + (NEXT_WEEKEND_RE.test(low) ? 7 : 0);
    t.add(sat).add(sat + 1);
  }
  if (NEXT_WEEK_RE.test(low)) {
    const mon = n + (7 - now.wd);
    for (let o = mon; o < mon + 7; o++) t.add(o);
  }
}

/** "the 28th": this month's, or next month's when this month's is past or does not exist. */
function nthTargets(request: string, now: Day, t: Set<number>) {
  if (!HAS_DIGIT.test(request)) return;
  for (const m of findAll(NTH_RE, request)) {
    const dd = pyInt(m[1]!);
    let o = ymdToOrd(now.year, now.month, dd);
    if (o === null || o < now.ord) o = ymdToOrd(now.year + (now.month === 12 ? 1 : 0), (now.month % 12) + 1, dd);
    if (o) t.add(o);
  }
}

/** target_days: the days a request is about, as ordinals. */
export function targetDays(request: string, now: Day): Set<number> {
  const t = new Set<number>();
  for (const m of ranges(request)) {
    const r = rangeDays(m, now);
    if (!r) continue;
    const [a, z] = r;
    if (a && z && z - a >= 0 && z - a <= 31) for (let o = a; o <= z; o++) t.add(o);
  }
  const singles = singleDates(request, now);
  for (const x of singles) if (x.o) t.add(x.o);
  const dated = singles.map((x): [number, number] => [x.m.index, mEnd(x.m)]);
  weekdayTargets(request, now, t, dated);
  relativeTargets(request, now, t);
  nthTargets(request, now, t);
  return t;
}

// ---------------------------------------------------------------- spans and annotation

export type SpanKind = "range" | "until" | "after" | "by" | "day";
/** [start, end) in UTF-16 units of the text, first and last day, kind. */
export type Span = [a: number, z: number, oa: number, ob: number, kind: SpanKind];

const cmpSpan = (x: Span, y: Span) => {
  for (let i = 0; i < 4; i++) if (x[i] !== y[i]) return (x[i] as number) - (y[i] as number);
  if (x[4] === y[4]) return 0;
  return x[4] < y[4] ? -1 : 1;
};

function before(text: string, i: number): string {
  return text.slice(cpBack(text, i, 24), i);
}

function singleSpans(text: string, now: Day, out: Span[]) {
  const ranges = out.slice();
  const singles = singleDates(text, now).filter(
    (x) => x.o !== null && !ranges.some(([a, z]) => a <= x.m.index && x.m.index < z),
  );
  for (let i = 0; i < singles.length; i++) {
    const { o, m } = singles[i]! as { o: number; m: RegExpExecArray };
    const next = singles[i + 1];
    if (next && JOIN_RE.test(text.slice(mEnd(m), next.m.index))) {
      out.push([m.index, mEnd(next.m), o, next.o!, "range"]); // from X to Y
      i++;
      continue;
    }
    const pre = before(text, m.index);
    if (UNTIL_RE.test(pre)) out.push([m.index, mEnd(m), now.ord, o, "until"]);
    else if (AFTER_RE.test(pre)) out.push([m.index, mEnd(m), o, o + 3650, "after"]);
    else if (BY_RE.test(pre)) out.push([m.index, mEnd(m), now.ord, o, "by"]);
    else out.push([m.index, mEnd(m), o, o, "day"]);
  }
}

function weekdaySpans(text: string, now: Day, out: Span[]) {
  for (const m of findAll(WD_RE, text)) {
    const a = m.index;
    const e = mEnd(m);
    if (out.some(([x, z]) => x <= a && a < z)) continue;
    // A weekday printed next to a date ("Wed, 21 Oct", "Friday 13 November") is the date's: the date decides.
    if (out.some(([x, z]) => cpGapAtMost(text, e, x, 3) || cpGapAtMost(text, z, a, 3))) continue;
    const wd = WEEKDAYS.get(m[2]!.toLowerCase());
    if (wd === undefined) continue;
    const o = now.ord + mod(wd - now.wd, 7);
    if (UNTIL_RE.test(before(text, a))) out.push([a, e, now.ord, o, "until"]);
    else out.push([a, e, o, o, "day"]);
  }
}

/** spans: every date, range, weekday and until / by / after span in text, sorted. */
export function spans(text: string, now: Day): Span[] {
  const out: Span[] = [];
  for (const m of ranges(text)) {
    const r = rangeDays(m, now);
    if (r && r[0] && r[1]) out.push([m.index, mEnd(m), r[0], r[1], "range"]);
  }
  singleSpans(text, now, out);
  weekdaySpans(text, now, out);
  return out.sort(cmpSpan);
}

/** _rel: a day's relation to the target days. */
export function rel(o: number, targets: Set<number>): string {
  if (!targets.size) return "";
  if (targets.has(o)) return " #eqt";
  let lo = Infinity;
  for (const x of targets) if (x < lo) lo = x;
  return o < lo ? " #ltt" : " #gtt";
}

/** _off: a day's offset from today. */
export function off(o: number, n: number): string {
  const k = o - n;
  if (k < 0) return " #past";
  return k <= 30 ? ` #d${k}` : " #later";
}

function spanText([, , oa, ob, kind]: Span, n: number, targets: Set<number>): string {
  let inside = "";
  if (targets.size) inside = [...targets].some((x) => oa <= x && x <= ob) ? " #span-in" : " #span-out";
  if (kind === "day") return `${off(oa, n)}${rel(oa, targets)} `;
  if (kind === "after") return ` #after${off(oa, n)}${rel(oa, targets)}${inside} `;
  if (kind === "until" || kind === "by") return ` #${kind}${off(ob, n)}${rel(ob, targets)}${inside} `;
  return ` #from${off(oa, n)}${rel(oa, targets)} #to${off(ob, n)}${rel(ob, targets)}${inside} `;
}

/** annotate: dates, ranges and weekdays replaced by offset, relation and span tokens. */
export function annotate(text: string, now: Day, targets: Set<number>): string {
  let out = "";
  let pos = 0;
  for (const sp of spans(text, now)) {
    if (sp[0] < pos) continue;
    out += text.slice(pos, sp[0]) + spanText(sp, now.ord, targets);
    pos = sp[1];
  }
  return out + text.slice(pos);
}

/** age_token: an item's age from its timestamp. */
export function ageToken(atMs: unknown, nowMs: number): string {
  if (!atMs) return "";
  const days = (nowMs - Number(atMs)) / 86_400_000;
  if (days < -0.5) return "#agefuture";
  if (days < 1) return "#age0";
  if (days < 3) return "#age1";
  if (days < 8) return "#age7";
  if (days < 31) return "#age30";
  return "#ageold";
}

/** event_day: a calendar event's own day (meta.start, ISO 8601), or null. */
export function eventDay(item: { meta?: unknown }): number | null {
  const meta = item.meta;
  if (!meta || typeof meta !== "object" || Array.isArray(meta)) return null;
  const start = (meta as Record<string, unknown>).start;
  if (!start) return null;
  return isoDateOrd(String(start).replaceAll("Z", "+00:00"));
}

// ---------------------------------------------------------------- datetime.fromisoformat (CPython 3.13's C code)

/** The ordinal of datetime.fromisoformat(str).date(), or null where it raises ValueError. */
export function isoDateOrd(str: string): number | null {
  if ([...str].length < 7) return null;
  const buf = new TextEncoder().encode(str);
  const at = (i: number) => (i >= 0 && i < buf.length ? buf[i]! : 0);
  const sep = isoSeparator(at, buf.length);
  const date = sep < 0 ? null : isoDate(at, sep);
  if (!date) return null;
  // The separator is any one character: its UTF-8 bytes are skipped (counted from the lead byte, as CPython does).
  if (buf.length > sep && !isoTime(at, sep + utf8Width(at(sep)), buf.length)) return null;
  return ymdToOrd(...date);
}

function utf8Width(lead: number): number {
  if (lead < 0x80) return 1;
  if ((lead & 0xf0) === 0xe0) return 3;
  return (lead & 0xf0) === 0xf0 ? 4 : 2;
}

type At = (i: number) => number;
const DIG = (c: number) => c >= 48 && c <= 57;
const DASH_B = 45;
const W_B = 87;

/** _find_isoformat_datetime_separator: where the date part ends (-1: invalid). */
function isoSeparator(at: At, len: number): number {
  if (len === 7) return 7;
  if (at(4) === DASH_B) return at(5) === W_B ? dashedWeekSeparator(at, len) : 10;
  if (at(4) !== W_B) return 8;
  let idx = 7;
  while (idx < len && DIG(at(idx))) idx++;
  if (idx < 9) return idx;
  return idx % 2 === 0 ? 7 : 8;
}

/** YYYY-Www (8), YYYY-Www-D (10), or YYYY-Www followed by a time (8). */
function dashedWeekSeparator(at: At, len: number): number {
  if (len < 8) return -1;
  if (len <= 8 || at(8) !== DASH_B) return 8;
  if (len === 9) return -1;
  return len > 10 && DIG(at(10)) ? 8 : 10;
}

/** parse_digits: [new position, value] or null. */
function digits(at: At, p: number, n: number): [number, number] | null {
  let v = 0;
  for (let i = 0; i < n; i++, p++) {
    const c = at(p) - 48;
    if (c < 0 || c > 9) return null;
    v = v * 10 + c;
  }
  return [p, v];
}

/** parse_isoformat_date: [year, month, day] (unchecked) or null. */
function isoDate(at: At, len: number): [number, number, number] | null {
  const yr = digits(at, 0, 4);
  if (!yr) return null;
  let p = yr[0];
  const useSep = at(p) === DASH_B;
  if (useSep) p++;
  if (at(p) === W_B) {
    const wd = isoWeekAndDay(at, p + 1, len, useSep);
    return wd && isoToYmd(yr[1], wd[0], wd[1]);
  }
  const mo = digits(at, p, 2);
  if (!mo) return null;
  p = mo[0];
  if (useSep && at(p++) !== DASH_B) return null;
  const dd = digits(at, p, 2);
  return dd ? [yr[1], mo[1], dd[1]] : null;
}

function isoWeekAndDay(at: At, p: number, len: number, useSep: boolean): [number, number] | null {
  const wk = digits(at, p, 2);
  if (!wk) return null;
  p = wk[0];
  if (p >= len) return [wk[1], 1];
  if (useSep && at(p++) !== DASH_B) return null;
  const dd = digits(at, p, 1);
  return dd ? [wk[1], dd[1]] : null;
}

/** iso_to_ymd: an ISO year, week and weekday as a calendar date, or null. */
function isoToYmd(year: number, week: number, day: number): [number, number, number] | null {
  if (year < 1 || year > 9999 || day <= 0 || day >= 8) return null;
  const jan1 = ymdToOrd(year, 1, 1)!;
  const fwd = mod(jan1 + 6, 7);
  if (week <= 0 || week > weeksIn(year, fwd)) return null;
  const monday = jan1 - fwd + (fwd > 3 ? 7 : 0);
  const r = dayOfOrd(monday + (week - 1) * 7 + day - 1);
  return [r.year, r.month, r.day];
}

/** ISO weeks in a year whose 1 January is weekday fwd: 53 if that is a Thursday (or a Wednesday in a leap year). */
const weeksIn = (year: number, fwd: number) => (fwd === 3 || (fwd === 2 && isLeap(year)) ? 53 : 52);

/** [rv, position, h, m, s]: rv < 0 is an error, rv >= 0 a return value already decided. */
type Hms = [rv: number | null, p: number, h: number, m: number, s: number];

/** The HH[:MM[:SS]] (or HHMMSS) loop of parse_hh_mm_ss_ff, as CPython 3.13 behaves. */
function hmsPart(at: At, p: number, pEnd: number): Hms {
  const v = [0, 0, 0];
  let hasSep = true;
  for (let i = 0; i < 3; i++) {
    const r = digits(at, p, 2);
    if (!r) return [-3, p, 0, 0, 0];
    [p, v[i]] = r;
    const c = at(p++);
    if (i === 0) hasSep = c === 58;
    const next = afterComponent(c, p >= pEnd, hasSep);
    if (next === "fraction") break;
    if (next !== "next") return [next, p, v[0]!, v[1]!, v[2]!];
    if (!hasSep) p--;
  }
  return [null, p, v[0]!, v[1]!, v[2]!];
}

/** What follows a time component: its fraction, the next component, or a return value (< 0: an error). */
function afterComponent(c: number, atEnd: boolean, hasSep: boolean): "fraction" | "next" | number {
  if (c === 46 || c === 44) return "fraction";
  if (atEnd) return c !== 0 ? 1 : 0;
  return hasSep && c !== 58 ? -4 : "next";
}

/**
 * parse_hh_mm_ss_ff: [rv, h, m, s]; rv < 0 is an error, 1 means characters remain. A decimal mark may follow any
 * component and needs at least one digit; a ':' after the seconds starts the fraction.
 */
function hhmmss(at: At, p0: number, pEnd: number): [number, number, number, number] {
  const [rv, p, h, m, sec] = hmsPart(at, p0, pEnd);
  if (rv !== null) return [rv, h, m, sec];
  const n = Math.min(pEnd - p, 6);
  const f = n > 0 ? digits(at, p, n) : null;
  if (!f) return [-3, 0, 0, 0];
  let q = f[0];
  while (DIG(at(q))) q++;
  return [at(q) !== 0 ? 1 : 0, h, m, sec];
}

/** parse_isoformat_time plus the constructor's range checks: whether the time part is valid. */
function isoTime(at: At, p: number, pEnd: number): boolean {
  let tz = p;
  do {
    const c = at(tz);
    if (c === 90 || c === 43 || c === DASH_B) break;
  } while (++tz < pEnd);
  const [rv, h, m, sec] = hhmmss(at, p, tz);
  if (rv < 0 || h > 23 || m > 59 || sec > 59) return false;
  if (tz === pEnd) return rv !== 1;
  return tzOk(at, tz, pEnd);
}

/** The UTC offset at tz: "Z", or +/-HH[:MM[:SS[.ffffff]]] strictly within a day. */
function tzOk(at: At, tz: number, pEnd: number): boolean {
  if (at(tz) === 90) return at(tz + 1) === 0;
  const [rz, th, tm, ts] = hhmmss(at, tz + 1, pEnd);
  // Its fraction cannot carry it past a day: th, tm, ts < 100.
  return rz === 0 && th * 3600 + tm * 60 + ts < 86_400;
}
