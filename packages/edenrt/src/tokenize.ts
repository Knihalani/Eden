/**
 * The input pipelines of Eden's two from-scratch models, ported from Python so the runtime can be fed from Bun:
 *
 *  - linkInput / linkInputs: spec_link.encode (packages/sim/lab/context-layer/spec_link.py): a (request, item) pair
 *    canonicalised (names shared by both become @1.., other names @x, dates #d3 / #past, weekdays #wd2, amounts
 *    $amt, mail addresses @mail) and hashed into bags of word and character-trigram ids. The runtime's LinkSeq.
 *  - recallInput / recallItemInput: spec_recall.tokenize and item_text: per token, hash ids, a type and an identity
 *    (names, mail parts, resolved days). The runtime's RecToken, identity seed = crc32 of the identity key.
 *
 * `time` is spec_link's / spec_recall's TIME (spec_time.py's dates, ranges and spans; default on); it must match the
 * model's training. spec_link's DIR (an ingest-time person -> organisation directory, off by default) is not ported.
 * Outputs are identical to the Python code (tools/dump_tokens.py, tokenize.test.ts).
 */
import type { LinkSeq, RecToken } from "./index";
import { alt as trie, AZ_I, bL, bR, cpSlice, d, mod, nonS, pyInt, re, S, s, W, w, firstIsUpper } from "./pyre";
import {
  ageToken,
  annotate,
  dayOfMs,
  eventDay,
  findAll,
  off,
  rel,
  spans,
  targetDays,
  ymdToOrd,
  type Day,
} from "./time";

export const BUCKETS = 1 << 16;
export const LINK_MAXLEN = 192;
export const REC_MAXLEN = 160;
/** spec_recall.SPAN_DAYS: the most day tokens one span becomes. */
const SPAN_DAYS = 14;

// ---------------------------------------------------------------- hashing

const CRC = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

const crcByte = (c: number, x: number) => CRC[(c ^ x) & 0xff]! ^ (c >>> 8);

/** zlib.crc32 of the UTF-8 bytes of a string (a lone surrogate is encoded as U+FFFD; Python would raise). */
export function crc32(str: string): number {
  let c = -1;
  for (let i = 0; i < str.length; i++) {
    const cp = str.charCodeAt(i);
    if (cp < 0x80) c = crcByte(c, cp);
    else if (cp < 0xd800 || cp >= 0xe000) c = crcUtf8(c, cp);
    else {
      const lo = str.charCodeAt(i + 1);
      const pair = cp < 0xdc00 && (lo & 0xfc00) === 0xdc00;
      c = crcUtf8(c, pair ? 0x10000 + ((cp - 0xd800) << 10) + (lo - 0xdc00) : 0xfffd);
      if (pair) i++;
    }
  }
  return (c ^ -1) >>> 0;
}

/** Feeds the UTF-8 bytes of a code point >= 0x80. */
function crcUtf8(c: number, cp: number): number {
  if (cp < 0x800) return crcByte(crcByte(c, 0xc0 | (cp >> 6)), 0x80 | (cp & 63));
  if (cp < 0x10000) return crcByte(crcByte(crcByte(c, 0xe0 | (cp >> 12)), 0x80 | ((cp >> 6) & 63)), 0x80 | (cp & 63));
  c = crcByte(crcByte(c, 0xf0 | (cp >> 18)), 0x80 | ((cp >> 12) & 63));
  return crcByte(crcByte(c, 0x80 | ((cp >> 6) & 63)), 0x80 | (cp & 63));
}

/** spec_link.h: a hash bucket in 1..65535 (0 is the padding row). */
export const h = (str: string): number => (crc32(str) % (BUCKETS - 1)) + 1;

const idsCache = new Map<string, number[]>();

/** spec_link.ids: a symbol's hash, or a word's hash and its first six character trigrams' (code points). */
export function ids(tok: string): number[] {
  let v = idsCache.get(tok);
  if (v) return v;
  if ("@#$".includes(tok[0]!)) v = [h(`S${tok}`)];
  else {
    const cps = [...("<" + tok + ">")];
    v = [h(`W${tok}`)];
    for (let i = 0; i < Math.min(cps.length - 2, 6); i++) v.push(h(`G${cps[i]}${cps[i + 1]}${cps[i + 2]}`));
  }
  if (idsCache.size >= 200_000) idsCache.clear();
  idsCache.set(tok, v);
  return v;
}

// ---------------------------------------------------------------- spec_link canonicalisation

const EN_MONTHS = new Map<string, number>();
"january february march april may june july august september october november december"
  .split(" ")
  .forEach((m, i) => EN_MONTHS.set(m, i + 1).set(m.slice(0, 3), i + 1));
const EN_WEEKDAYS = new Map(
  "monday tuesday wednesday thursday friday saturday sunday".split(" ").map((x, i) => [x, i]),
);
const STOP_CAPS = new Set(
  `I The A An And But Or If So To For From On In At By Of With Hi Hey Dear Thanks Thank Can Could
Would Please Let Is It This That We You He She They My Our Your Re Fwd Subject Date Cc Bcc Best Regards Cheers Just
Also Quick Sure Yes No Ok Okay Happy Today Tomorrow Next Last Mon Tue Wed Thu Fri Sat Sun Monday Tuesday Wednesday
Thursday Friday Saturday Sunday January February March April May June July August September October November
December Jan Feb Mar Apr Jun Jul Aug Sep Sept Oct Nov Dec Keep Book Send Email Pay Make Set Add Order Buy Schedule
Reply Ask Tell Get Put Move Cancel Share Sign`.split(/\s+/),
);

const alt = (...ws: string[]) => trie(ws);
const NAME_PART = "[A-Z][a-z\\u00e0-\\u00ff'\\u2019-]+";
const NAME_RE = re(`${bL}${NAME_PART}(?:${s}+${NAME_PART})*`, "gu");
const MON3 = alt("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "sept", "oct", "nov", "dec");
const ORD = `(?:${alt("st", "nd", "rd", "th")})?`;
const DATE_RE = re(
  `${bL}(${d}{1,2})${ORD}${s}+(${MON3})${AZ_I}*${bR}|${bL}(${MON3})${AZ_I}*${s}+(${d}{1,2})${ORD}${bR}` +
    `|${bL}(${d}{4})-(${d}{2})-(${d}{2})${bR}`,
  "gu",
);
const WD_RE = re(`${bL}(${alt(...EN_WEEKDAYS.keys())})${bR}`, "gu");
const AMT_RE = re(
  `[£$€]${s}?${d}[${d},]*(?:\\.${d}+)?|${bL}${d}[${d},]*(?:\\.${d}+)?${s}?(?:${alt("gbp", "usd", "eur", "dollars", "pounds", "euros")})${bR}`,
  "gu",
);
const MAIL_RE = re(`${nonS}+@${nonS}+`, "gu");
const SPLIT_RE = re(`${s}+`, "u");
const AZ_RE = /[a-z]+/g;
const TOK_RE = re(`[@#$][${W}+\\-]+|${w}+|[^${W}${S}]`, "gu");

/** re.sub with a function; `need` is a cheap test every match must pass (text without it is returned as is). */
function sub(rx: RegExp, text: string, fn: (m: RegExpExecArray) => string, need?: RegExp): string {
  if (need && !need.test(text)) return text;
  let out = "";
  let pos = 0;
  for (const m of findAll(rx, text)) {
    out += text.slice(pos, m.index) + fn(m);
    pos = m.index + m[0].length;
  }
  return pos ? out + text.slice(pos) : text;
}

const HAS_SPACE = re(s);
const HAS_DIGIT = re(d);
const HAS_DAY = /[dD][aA][yY]/;
const HAS_AT = /@/;
const HAS_CAP = /[A-Z]/;
const pySplit = (t: string) => (HAS_SPACE.test(t) ? t.split(SPLIT_RE).filter(Boolean) : [t]);
const azWords = (t: string) => t.toLowerCase().match(AZ_RE) ?? [];

/** spec_link.names: the lower-cased parts of capitalised names, stop words and short parts left out. */
export function names(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of findAll(NAME_RE, text))
    for (const part of pySplit(m[0])) if (!STOP_CAPS.has(part) && part.length > 2) out.add(part.toLowerCase());
  return out;
}

const month3 = (x: string) => EN_MONTHS.get([...x.toLowerCase()].slice(0, 3).join(""));

/** spec_link.day_of: a DATE_RE match's day (in `year` when it names none), or null. */
function dayOfLink(m: RegExpExecArray, year: number): number | null {
  if (m[1]) {
    const mo = month3(m[2]!);
    return mo === undefined ? null : ymdToOrd(year, mo, pyInt(m[1]));
  }
  if (m[3]) {
    const mo = month3(m[3]);
    return mo === undefined ? null : ymdToOrd(year, mo, pyInt(m[4]!));
  }
  return ymdToOrd(pyInt(m[5]!), pyInt(m[6]!), pyInt(m[7]!));
}

function dateTok(o: number | null, n: number): string {
  if (o === null) return " #date ";
  const k = o - n;
  if (k < 0) return " #past ";
  return k <= 30 ? ` #d${k} ` : " #later ";
}

function nameTok(m: RegExpExecArray, shared: Map<string, string>): string {
  return pySplit(m[0])
    .map((part) => {
      const sym = shared.get(part.toLowerCase());
      if (sym !== undefined) return `@${sym}`;
      return STOP_CAPS.has(part) || part.length <= 2 ? part : "@x";
    })
    .join(" ");
}

/** spec_link.canon: shared names -> @1.., other names -> @x, dates -> offset from now, amounts -> $amt. */
export function canon(text: string, shared: Map<string, string>, now: Day): string {
  text = sub(DATE_RE, text, (m) => dateTok(dayOfLink(m, now.year), now.ord), HAS_DIGIT);
  text = sub(
    WD_RE,
    text,
    (m) => {
      const wd = EN_WEEKDAYS.get(m[1]!.toLowerCase());
      return wd === undefined ? m[0] : ` #wd${mod(wd - now.wd, 7)} `;
    },
    HAS_DAY,
  );
  text = sub(AMT_RE, text, () => " $amt ", HAS_DIGIT);
  text = sub(
    MAIL_RE,
    text,
    (m) => {
      const syms = azWords(m[0]).filter((p) => shared.has(p));
      return ` @mail ${syms.map((p) => `@${shared.get(p)}`).join(" ")}`;
    },
    HAS_AT,
  );
  return sub(NAME_RE, text, (m) => nameTok(m, shared), HAS_CAP);
}

/** spec_link.toks. */
export const toks = (text: string): string[] => findAll(TOK_RE, text.toLowerCase()).map((m) => m[0]);

// ---------------------------------------------------------------- linker input

export interface Item {
  title: string;
  text: string;
  /** Timestamp (ms). */
  at?: number | null;
  /** meta.start (ISO 8601) is a calendar event's day. */
  meta?: unknown;
}

export interface TokenizeOptions {
  /** spec_time's temporal awareness (the TIME env of training). Default true. */
  time?: boolean;
  /** Sequence cut. Default 192 (linker), 160 (recall). */
  maxlen?: number;
}

interface LinkRequest {
  request: string;
  annotated: string;
  names: Set<string>;
  sortedNames: string[];
  targets: Set<number>;
  now: Day;
  nowMs: number;
  time: boolean;
  maxlen: number;
}

function prepare(request: string, nowMs: number, opts: TokenizeOptions): LinkRequest {
  const now = dayOfMs(nowMs);
  const time = opts.time ?? true;
  const targets = time ? targetDays(request, now) : new Set<number>();
  const annotated = time ? annotate(request, now, targets) : request;
  const ns = names(request);
  const maxlen = opts.maxlen ?? LINK_MAXLEN;
  return { request, annotated, names: ns, sortedNames: [...ns].sort(), targets, now, nowMs, time, maxlen };
}

const AZ_ONLY = /^[a-z]+$/;
const isAz = (c: number) => c >= 97 && c <= 122;

/** n in set(re.findall("[a-z]+", low)): n occurs in low as a whole run of a-z letters. */
function isAzRun(low: string, n: string): boolean {
  if (!AZ_ONLY.test(n)) return false;
  for (let i = low.indexOf(n); i >= 0; i = low.indexOf(n, i + 1))
    if (!isAz(low.charCodeAt(i - 1)) && !isAz(low.charCodeAt(i + n.length))) return true;
  return false;
}

/** The request's names that the item names too (or has as a word), numbered in sorted order: @1, @2, ... */
function sharedNames(q: LinkRequest, body: string): Map<string, string> {
  const shared = new Map<string, string>();
  if (!q.names.size) return shared;
  const inBody = names(body);
  let low: string | undefined;
  for (const n of q.sortedNames)
    if (inBody.has(n) || isAzRun((low ??= body.toLowerCase()), n)) shared.set(n, String(shared.size + 1));
  return shared;
}

function itemBody(q: LinkRequest, item: Item, body: string): string {
  let head = ageToken(item.at, q.nowMs);
  const ev = eventDay(item);
  if (ev !== null) head += ` #event${off(ev, q.now.ord)}${rel(ev, q.targets)}`;
  return `${head} ${annotate(body, q.now, q.targets)}`;
}

/** spec_link.pair_tokens: the request's and the item's canonical tokens. */
function pairOf(q: LinkRequest, item: Item): [string[], string[]] {
  let body = cpSlice(`${item.title}\n${item.text}`, 900);
  const shared = sharedNames(q, body);
  if (q.time) body = itemBody(q, item, body);
  return [toks(canon(q.annotated, shared, q.now)), toks(canon(body, shared, q.now))];
}

function seqOf(q: LinkRequest, item: Item): LinkSeq {
  const [r, bd] = pairOf(q, item);
  const seq = ["[cls]", ...r.slice(0, 48), "[sep]"];
  const segs = seq.map(() => 0);
  for (const t of bd) {
    if (seq.length >= q.maxlen) break;
    seq.push(t);
    segs.push(1);
  }
  seq.length = Math.min(seq.length, q.maxlen);
  segs.length = seq.length;
  return { bags: seq.map((t) => (t.startsWith("[") ? [h(t)] : ids(t))), segs };
}

/** spec_link.pair_tokens(request, item, nowMs): [request tokens, item tokens] (for inspection). */
export function linkTokens(
  request: string,
  item: Item,
  nowMs: number,
  opts: TokenizeOptions = {},
): [string[], string[]] {
  return pairOf(prepare(request, nowMs, opts), item);
}

/** spec_link.encode(request, item, nowMs): the linker's input for one pair. */
export function linkInput(request: string, item: Item, nowMs: number, opts: TokenizeOptions = {}): LinkSeq {
  return seqOf(prepare(request, nowMs, opts), item);
}

/** linkInput for one request and many items (the request's names, target days and annotation are done once). */
export function linkInputs(
  request: string,
  items: readonly Item[],
  nowMs: number,
  opts: TokenizeOptions = {},
): LinkSeq[] {
  const q = prepare(request, nowMs, opts);
  return items.map((it) => seqOf(q, it));
}

// ---------------------------------------------------------------- recall input

export const REC_TYPES = { word: 0, name: 1, org: 2, day: 3, amt: 4, cls: 5 } as const;

/** A recall token with its identity key (`name:jamie`, `day:739921`), whose crc32 is `ident`. */
export interface RecTokenKeyed extends RecToken {
  key: string | null;
}

const H_CLS = h("[cls]");
const H_NAME = h("S@name");
const H_ORG = h("S@org");
const H_AMT = h("S$amt");
const H_DAY = h("S#day");
const keyed = (bag: number[], type: number, key: string | null): RecTokenKeyed => ({
  ids: bag,
  type,
  ident: key === null ? null : crc32(key),
  key,
});
const dayToken = (o: number) => keyed([H_DAY], REC_TYPES.day, `day:${o}`);

const FIN_RE = re(`${nonS}+@${nonS}+|[£$€]${s}?${d}[${d},.]*|${w}+|[^${W}${S}]`, "gu");
const AZ3_RE = /[a-z]{3,}/g;
const PUBLIC = new Set(["gmail", "mail", "outlook", "hotmail", "yahoo", "icloud", "com", "org"]);
const STRIP_RE = /^[<>,;]+|[<>,;]+$/g;

type Piece = [a: number, z: number, toks: RecTokenKeyed[]];

function mailTokens(word: string, out: RecTokenKeyed[]) {
  const t = word.replace(STRIP_RE, "");
  const at = t.indexOf("@");
  const [local, dom] = at < 0 ? [t, ""] : [t.slice(0, at), t.slice(at + 1)];
  for (const p of local.toLowerCase().match(AZ3_RE) ?? []) out.push(keyed([H_NAME], REC_TYPES.name, `name:${p}`));
  for (const p of (dom.toLowerCase().match(AZ3_RE) ?? []).slice(0, -1))
    if (!PUBLIC.has(p)) out.push(keyed([H_ORG], REC_TYPES.org, `name:${p}`));
}

function wordToken(word: string, known: Set<string>, out: RecTokenKeyed[]) {
  if (word.includes("@") && word.includes(".")) mailTokens(word, out);
  else if ("£$€".includes(word[0]!)) out.push(keyed([H_AMT], REC_TYPES.amt, null));
  else if (firstIsUpper(word) && known.has(word.toLowerCase()))
    out.push(keyed([H_NAME], REC_TYPES.name, `name:${word.toLowerCase()}`));
  else out.push(keyed(ids(word.toLowerCase()), REC_TYPES.word, null));
}

/**
 * spec_recall._finish: the text between the date spans as words, names, mail parts and amounts. Always cut to maxlen:
 * Python returns the sequence uncut when the token that reaches maxlen is a mail address (several tokens) or follows
 * a span's day tokens (up to 14), which neither its model (160 positions) nor the runtime can take.
 */
function finish(text: string, pieces: Piece[], out: RecTokenKeyed[], maxlen: number): RecTokenKeyed[] {
  const known = names(text);
  let pos = 0;
  const chunks: (string | RecTokenKeyed[])[] = [];
  for (const [a, z, tk] of pieces) {
    if (a < pos) continue;
    chunks.push(text.slice(pos, a), tk);
    pos = z;
  }
  chunks.push(text.slice(pos));
  for (const c of chunks) {
    if (typeof c !== "string") out.push(...c);
    else if (words(c, known, out, maxlen)) break;
  }
  return out.slice(0, maxlen);
}

/** The tokens of a stretch of text; true once `out` reached maxlen. */
function words(chunk: string, known: Set<string>, out: RecTokenKeyed[], maxlen: number): boolean {
  for (const m of findAll(FIN_RE, chunk)) {
    wordToken(m[0], known, out);
    if (out.length >= maxlen) return true;
  }
  return false;
}

/** The day tokens of a span: every day it covers, up to a fortnight (an "after" span: its first day). */
function spanDays(oa: number, ob: number): RecTokenKeyed[] {
  if (ob < oa) return [dayToken(oa)];
  const days: RecTokenKeyed[] = [];
  for (let o = oa; o <= Math.min(ob, oa + SPAN_DAYS - 1); o++) days.push(dayToken(o));
  return days;
}

function timePieces(text: string, now: Day, isRequest: boolean, out: RecTokenKeyed[]): Piece[] {
  const pieces = spans(text, now).map(([a, z, oa, ob, kind]): Piece => [
    a,
    z,
    spanDays(oa, kind === "after" ? oa : ob),
  ]);
  if (isRequest) {
    // A request also gets its implied days (tomorrow, next week), those its spans do not already name, first.
    const have = new Set(pieces.flatMap((p) => p[2].map((t) => t.key)));
    for (const o of [...targetDays(text, now)].sort((x, y) => x - y)) if (!have.has(`day:${o}`)) out.push(dayToken(o));
  }
  return pieces.sort((x, y) => x[0] - y[0]);
}

function plainPieces(text: string, now: Day, isRequest: boolean): Piece[] {
  const pieces: Piece[] = [];
  for (const m of findAll(DATE_RE, text)) {
    const o = dayOfLink(m, now.year);
    if (o !== null) pieces.push([m.index, m.index + m[0].length, [dayToken(o)]]);
  }
  for (const m of findAll(WD_RE, text)) {
    const wd = EN_WEEKDAYS.get(m[1]!.toLowerCase());
    if (wd === undefined) continue;
    const ahead = mod(wd - now.wd, 7);
    pieces.push([m.index, m.index + m[0].length, [dayToken(now.ord + (ahead || !isRequest ? ahead : 7))]]);
  }
  return pieces.sort((x, y) => x[0] - y[0] || x[1] - y[1]);
}

/** spec_recall.tokenize(text, nowMs, isRequest): the recall encoder's input for a request or an item's text. */
export function recallInput(
  text: string,
  nowMs: number,
  isRequest: boolean,
  opts: TokenizeOptions = {},
): RecTokenKeyed[] {
  const now = dayOfMs(nowMs);
  const out = [keyed([H_CLS], REC_TYPES.cls, null)];
  const pieces = (opts.time ?? true) ? timePieces(text, now, isRequest, out) : plainPieces(text, now, isRequest);
  return finish(text, pieces, out, opts.maxlen ?? REC_MAXLEN);
}

/** spec_recall.item_text: what an item is encoded from (its age token, title and text, 900 code points). */
export function recallItemText(item: Item, nowMs: number, opts: TokenizeOptions = {}): string {
  const age = (opts.time ?? true) && nowMs ? `${ageToken(item.at, nowMs)} ` : "";
  return cpSlice(`${age}${item.title}\n${item.text}`, 900);
}

/** spec_recall.tokenize(item_text(item, nowMs), nowMs, False): the recall encoder's input for an item. */
export function recallItemInput(item: Item, nowMs: number, opts: TokenizeOptions = {}): RecTokenKeyed[] {
  return recallInput(recallItemText(item, nowMs, opts), nowMs, false, opts);
}
