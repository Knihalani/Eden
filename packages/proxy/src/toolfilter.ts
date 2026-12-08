/**
 * R1's read-tool filter: a tiny learned selector that reads the agent's intent, tool name/arguments and a tool
 * result, then chooses only the lines worth putting back into the model request. It never generates text: the output
 * is a set of source line indexes, rendered verbatim in document order.
 *
 * The Python twin is packages/sim/lab/toolfilter/train.py. Feature hashing is CRC32 over exactly the same normalised
 * strings; `toolfilter-parity.test.ts` compares exported PyTorch logits with this forward pass.
 */

import { escapeRegExp } from "@eden/primitives";
import { readFileSync } from "node:fs";

const FEATN = 62;
const WORD = /[a-z0-9_./$:-]+/gi;
const NUM = /(?<![\w])(?:\$?\d[\d,]*(?:\.\d+)?|\d{4}-\d{2}-\d{2}|[A-Z]{2,5}-[A-Z0-9]{4,10})(?![\w])/g;
/** Positional fallback row scan for whitespace-aligned tables whose multi-word headers break the
 * split-index frame: the value a column names sits beneath its header span however many words the
 * header carries. */
/** Whitespace-token spans of a row: text plus start/end offsets for positional column overlap. */
function tokenSpans(line: string): { t: string; a: number; b: number }[] {
  return [...line.matchAll(/\S+/g)].map((mm) => ({
    t: mm[0],
    a: mm.index ?? 0,
    b: (mm.index ?? 0) + mm[0].length,
  }));
}

/** Size-suffix multipliers — du and ls print 500M beside 2.1G, and comparing bare mantissas ranks the
 * smaller unit first. */
const SIZE_SUFFIX_MULT: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 };

/** Scaled numeric value of the row cell overlapping the header column span, or null when the row has
 * no usable numeric cell there. "-" is an empty cell; blanks and non-numerics diverge. */
function positionalCellValue(
  rt: { t: string; a: number; b: number }[],
  span: { a: number; b: number },
): number | null | undefined {
  const over = rt.find((c) => c.a < span.b && c.b > span.a);
  const cell = (over?.t ?? "").trim();
  if (!cell || cell === "-") return cell ? null : undefined;
  const suffM = cell.match(/^([\d.,]+)([KMGTP])?B?[%$]?$/i);
  if (!suffM) return undefined;
  const v =
    parseFloat((suffM[1] ?? "").replace(/,/g, "")) * (suffM[2] ? (SIZE_SUFFIX_MULT[suffM[2].toUpperCase()] ?? 1) : 1);
  if (isNaN(v) || !/^[\d.,%]+[KMGTP]?B?[%$]?$/i.test(cell)) return undefined;
  return v;
}

function scanPositionalRows(lines: readonly string[], headerIdx: number, decided: string): Array<[number, number]> {
  const rows: Array<[number, number]> = [];
  const hdr = lines[headerIdx] ?? "";
  const hdrToks = tokenSpans(hdr);
  const target = hdrToks.filter((ht) => ht.t.toLowerCase() === decided);
  if (!target.length) return rows;
  const span = target[0]!;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    if (!raw.trim()) {
      if (rows.length) break;
      continue;
    }
    const rt = tokenSpans(raw);
    if (rt.length < 2) {
      if (rows.length) break;
      continue;
    }
    const v = positionalCellValue(rt, span);
    if (v === undefined) {
      if (rows.length) break;
      continue;
    }
    if (v === null) continue;
    rows.push([v, i]);
  }
  return rows;
}

/** Index-framed row scan for extremum tables: rows beneath the header whose target-column cell parses
 * to a scaled number, stopping at the first divergent line once rows have started. */
function scanIndexedRows(
  lines: readonly string[],
  headerIdx: number,
  cols: readonly string[],
  tc: number,
): Array<[number, number]> {
  const rows: Array<[number, number]> = [];
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const parts = raw.trim().split(/\s{1,}/);
    // Indentation carries no meaning in columnar tables — top space-pads every row — so only
    // the column count and cell shape decide membership, never the leading whitespace.
    if (!raw.trim() || parts.length < cols.length - 1) {
      if (rows.length) break;
      continue;
    }
    const cell = (parts[tc] ?? "").trim();
    // df prints `-` for pseudo filesystems — the row carries no utilization but the table
    // continues beneath it, so skipping must not end the scan or a later winner disappears.
    if (cell === "-") continue;
    // kubectl top suffixes its values — cpu millicores trail `m`, memory trails Ki/Mi/Gi —
    // and the suffix scales the number: 500m is half a core, not five hundred.
    const suffixed = /^([\d.,%]+?)(milli|[kmgt]i?|[mu])?$/i.exec(cell);
    if (!suffixed) {
      if (rows.length) break;
      continue;
    }
    const baseNum = parseFloat((suffixed[1] ?? "").replace(/[%$,]/g, ""));
    if (Number.isNaN(baseNum)) {
      if (rows.length) break;
      continue;
    }
    const sfx = (suffixed[2] ?? "").toLowerCase();
    const scale = UNIT_SCALE[sfx] ?? 1;
    rows.push([baseNum * scale, i]);
  }
  return rows;
}

const EXTREMUM_COLUMN_VOCAB: Array<[RegExp, RegExp]> = [
  [/\b(memory|mem|ram)\b/, /^(%mem|rss|vsz|mem|memory(\(bytes\))?)$/i],
  [/\bcpu\b/, /^(%cpu|cpu(\(cores\))?)$/i],
  [/\b(full|fullest|space|disk|usage|capacity|storage)\b/, /^(i?use%|i?used|capacity|usage|util%?)$/i],
  [/\binode/, /^(iuse%|iused|inodes)$/i],
  [/\b(write|writing|writes)\b/, /^(kb_wrtn\/s|wrtn\/s|w\/s|write\/s|writes)$/i],
  [/\b(read|reading|reads)\b/, /^(kb_read\/s|read\/s|r\/s|reads)$/i],
  [/\b(throughput|io|iops|tps|transactions|busy|busiest|active)\b/, /^(tps|iops|%util|util)$/i],
  [/\b(restart|restarts|restarting|crash|crashes|crashloop)\b/, /^(restarts?|crash(es)?|count)$/i],
];

const EXTREMUM_STOP_WORDS = new Set([
  "which",
  "what",
  "the",
  "most",
  "highest",
  "largest",
  "biggest",
  "fullest",
  "least",
  "lowest",
  "smallest",
  "fewest",
  "uses",
  "using",
  "use",
  "has",
  "have",
  "memory",
  "cpu",
  "disk",
  "space",
  "pod",
  "pods",
  "process",
  "container",
  "filesystem",
  "device",
  "is",
  "are",
  "in",
  "of",
  "a",
  "restarts",
  "restart",
]);

const UNIT_SCALE: Record<string, number> = {
  m: 0.001,
  milli: 0.001,
  u: 0.001,
  k: 1e3,
  ki: 1e3,
  mi: 1e6,
  g: 1e9,
  gi: 1e9,
  t: 1e12,
  ti: 1e12,
};
const DU_SCALE: Record<string, number> = { k: 1e3, m: 1e6, g: 1e9, t: 1e12 };
const encoder = new TextEncoder();

const CRC = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC[i] = c >>> 0;
}
const CRC4 = [CRC];
for (let t = 1; t < 4; t++) {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) table[i] = CRC[CRC4[t - 1]![i]! & 255]! ^ (CRC4[t - 1]![i]! >>> 8);
  CRC4.push(table);
}

function crc32Bytes(bytes: Uint8Array): number {
  let c = 0xffffffff;
  let i = 0;
  while (i + 4 <= bytes.length) {
    c = (c ^ (bytes[i]! | (bytes[i + 1]! << 8) | (bytes[i + 2]! << 16) | (bytes[i + 3]! << 24))) >>> 0;
    c = (CRC4[3]![c & 255]! ^ CRC4[2]![(c >>> 8) & 255]! ^ CRC4[1]![(c >>> 16) & 255]! ^ CRC4[0]![c >>> 24]!) >>> 0;
    i += 4;
  }
  for (; i < bytes.length; i++) c = (CRC[(c ^ bytes[i]!) & 255]! ^ (c >>> 8)) >>> 0;
  return (c ^ 0xffffffff) >>> 0;
}

/** zlib.crc32(kind + b" " + utf8(text)), the training feature hash. */
export function crc32Text(kind: string, text: string): number {
  let ascii = true;
  for (let i = 0; i < text.length; i++)
    if (text.charCodeAt(i) > 127) {
      ascii = false;
      break;
    }
  if (!ascii || kind.charCodeAt(0) > 127) return crc32Bytes(encoder.encode(`${kind} ${text}`));
  if (text.length < 24) {
    let c = 0xffffffff;
    c = (CRC[(c ^ kind.charCodeAt(0)) & 255]! ^ (c >>> 8)) >>> 0;
    c = (CRC[(c ^ 32) & 255]! ^ (c >>> 8)) >>> 0;
    for (let i = 0; i < text.length; i++) c = (CRC[(c ^ text.charCodeAt(i)) & 255]! ^ (c >>> 8)) >>> 0;
    return (c ^ 0xffffffff) >>> 0;
  }
  const bytes = new Uint8Array(text.length + 2);
  bytes[0] = kind.charCodeAt(0);
  bytes[1] = 32;
  for (let i = 0; i < text.length; i++) bytes[i + 2] = text.charCodeAt(i);
  return crc32Bytes(bytes);
}

function normText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[_\s-]+/g, " ")
    .trim();
}

function htxt(kind: string, text: string, bits: number, cache?: Map<string, number>): number {
  if (!cache) return crc32Text(kind, text) & ((1 << bits) - 1);
  const key = `${kind}\u0000${text}`;
  let got = cache.get(key);
  if (got === undefined) {
    got = crc32Text(kind, text) & ((1 << bits) - 1);
    cache.set(key, got);
  }
  return got;
}

function wordsOf(t: string): string[] {
  WORD.lastIndex = 0;
  return t.match(WORD) ?? [];
}

/** train.py's ngram_ids: deterministic query-aware priority packing of unique word, bigram and trigram hashes. */
const NUMERIC_BOOST_TYPES = ["cost", "deadline", "reference", "version", "threshold"];
const NUMERIC_TYPES = new Set(NUMERIC_BOOST_TYPES);
const NUMERIC_WORD_RE = /^(?:\$?\d[\d,]*(?:\.\d+)?|\d{1,2}(?::\d{2})?(?:am|pm)?|\d+x)$/i;

function membershipBoost(w: string, qtokens: ReadonlySet<string> | undefined): number {
  const parts = w.match(/[a-z0-9]+/g) ?? [];
  return qtokens?.has(w) || parts.some((part) => qtokens?.has(part)) ? 100 : 0;
}

function numericWordBoost(w: string, numericBoost: boolean): number {
  return numericBoost && (/\d/.test(w) || NUMERIC_WORD_RE.test(w)) ? 60 : 0;
}

function typeBoost(w: string, qtypes: ReadonlySet<string> | undefined): number {
  if (!qtypes) return 0;
  for (const [kind, re] of TYPE_PATTERNS) {
    if (qtypes.has(kind) && has(re, w)) return 40;
  }
  return 0;
}

// Per-word ngram weight: query membership dominates, numerals matter for numeric questions, and a word
// carrying the asked evidence type scores over one that does not. Memoised per call — words repeat across
// the unigram, bigram and trigram passes.
function makeNgramBoost(
  qtokens: ReadonlySet<string> | undefined,
  qtypes: ReadonlySet<string> | undefined,
): (w: string) => number {
  const numericBoost = !!qtypes && NUMERIC_BOOST_TYPES.some((x) => qtypes.has(x));
  const memo = new Map<string, number>();
  return (w: string): number => {
    const hit = memo.get(w);
    if (hit !== undefined) return hit;
    const score = membershipBoost(w, qtokens) + numericWordBoost(w, numericBoost) + typeBoost(w, qtypes);
    memo.set(w, score);
    return score;
  };
}

interface NgramEntry {
  id: number;
  score: number;
  order: number;
}

// Highest-scoring ngrams survive the cap, ties broken by emission order so the selection is deterministic.
function capNgramEntries(entries: NgramEntry[], cap: number): NgramEntry[] {
  return entries.length > cap ? entries.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, cap) : entries;
}

export interface NgramOptions {
  cap?: number;
  cache?: Map<string, number>;
  qtokens?: ReadonlySet<string>;
  qtypes?: ReadonlySet<string>;
}

export function toolNgrams(text: string, bits: number, options: NgramOptions = {}): number[] {
  const { cap = 32, cache, qtokens, qtypes } = options;
  const t = normText(text).slice(0, 600);
  // Subject-invariant masking, mirrored exactly with train.py: a query token without evidence-type semantics
  // (a name, project or place) is canonicalized to a per-query placeholder before hashing in both the query and
  // line streams, so the embedding table can never memorise or suppress specific subjects.
  const qsorted = qtokens ? [...qtokens].sort() : [];
  const canon = (w: string): string =>
    qtokens?.has(w) && evidenceTypes(w).size === 0 ? `qxw${qsorted.indexOf(w)}` : w;
  const rawWords = wordsOf(t).slice(0, 72);
  const words = rawWords.map(canon);
  const entries: NgramEntry[] = [];
  const seen = new Set<number>();
  const boostWord = makeNgramBoost(qtokens, qtypes);
  const add = (id: number, score: number): void => {
    if (!seen.has(id)) {
      seen.add(id);
      entries.push({ id, score, order: entries.length });
    }
  };
  for (let wi = 0; wi < words.length; wi++) add(htxt("w", words[wi]!, bits, cache), 100 + boostWord(rawWords[wi]!));
  for (let i = 1; i < words.length; i++)
    add(
      htxt("b", `${words[i - 1]} ${words[i]}`, bits, cache),
      50 + Math.max(boostWord(rawWords[i - 1]!), boostWord(rawWords[i]!)),
    );
  for (let wi = 0; wi < words.length; wi++) {
    const w = words[wi]!;
    if (w.length > 4) {
      for (let j = 0; j < Math.min(w.length - 2, 8); j++)
        add(htxt("c", w.slice(j, j + 3), bits, cache), 10 + boostWord(rawWords[wi]!));
    }
  }
  if (!entries.length) return [1];
  return capNgramEntries(entries, cap).map((x) => x.id);
}

function uniqueStrings(xs: readonly string[]): string[] {
  return [...new Set(xs)];
}

/** Punctuation-insensitive tokens for lexical evidence binding; model ngrams keep path/version punctuation. */
function overlapTokenSet(text: string): Set<string> {
  return new Set((normText(text).match(/[a-z0-9]+/g) ?? []).filter((x) => !FUNCTION_WORDS.has(x)));
}

function stemSelectionToken(x: string): string {
  return x.length > 4 && x.endsWith("s") && !x.endsWith("ss") ? x.slice(0, -1) : x;
}

function selectionTokenSetUncached(text: string): Set<string> {
  return new Set([...overlapTokenSet(text)].map(stemSelectionToken));
}

function selectionTokenSet(text: string): Set<string> {
  return selectionTokenSetUncached(text);
}

function numsOf(text: string): Set<string> {
  NUM.lastIndex = 0;
  return new Set(text.match(NUM) ?? []);
}

function has(re: RegExp, text: string): boolean {
  re.lastIndex = 0;
  return re.test(text);
}

const TYPE_PATTERNS: [string, RegExp][] = [
  [
    "error",
    /\b(error|fail\w*|fatal|exception|breakage|problem|fault|outage|quota exceeded|escalation required|requires escalation)\b/,
  ],
  [
    "blocked",
    /\b(blocked|blocking|hold|held|frozen|freeze|prevented|stopped|paused|pause|release condition|release decision|signoff|cannot proceed|can t proceed|waiting on|held up)\b/,
  ],
  [
    "owner",
    /\b(owner|maintainer|contact|responsible person|point person|owns|organis\w*|organizer|sent by|sender|who|reply|waiting on me)\b/,
  ],
  [
    "deadline",
    /\b(deadline|due date|due|expiry|expires|expire|cutoff|lapses|when|date|time|start\w*|begin\w*|appointment|booking|renewal|schedule|runs from|hours?)\b/,
  ],
  [
    "cost",
    /\b(cost|price|fee|charge|amount|pay|paid|payment|monthly cost|rate|premium|discount|per month|financially|total for)\b/,
  ],
  [
    "config",
    /\b(config|configured|setting|configuration|flag|option|timeout|retry count|memory limit|endpoint|port)\b/,
  ],
  ["version", /\b(version|release|build|revision|deployed build)\b/],
  ["reference", /\b(reference|identifier|id|ticket number|booking ref\w*|confirmation|follow up)\b/],
  ["location", /\b(where|file|path|implements|wired|startup|located|location|venue|place|logistics|is at)\b/],
  [
    "status",
    /\b(status|state|active|current|confirmed|cancelled|superseded|complete\w*|pending|outstanding|paid|unpaid)\b|\b(?:payment|transfer)\b[^\n]{0,60}\breceived\b|\breceived\b[^\n]{0,30}\b(?:payment|transfer)\b/,
  ],
  ["command", /\b(command|script|verification gate|pre merge|check|run)\b/],
  ["threshold", /\b(lower bound|minimum|min|threshold|stops|limit|ceiling|cap|maximum|max)\b/],
  ["mechanism", /\b(stage|cascade|called|turn on|enable|trial|mechanism|component|part|step|how)\b/],
];

/** The coarse evidence types a query or line talks about; the comparator learns type agreement, not string overlap. */
const FILE_TLDS = new Set([
  "sh",
  "ts",
  "tsx",
  "js",
  "jsx",
  "json",
  "md",
  "py",
  "yaml",
  "yml",
  "toml",
  "txt",
  "csv",
  "log",
  "xml",
  "html",
  "css",
  "sql",
  "go",
  "rs",
  "java",
  "c",
  "h",
  "cpp",
]);
const HOST_RE = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\b/g;

function hostNameLike(x: string): boolean {
  const tld = x.split(".").pop() ?? "";
  return /^[a-z]{2,}$/.test(tld) && !FILE_TLDS.has(tld) && !/^\d+(?:\.\d+)?x$/.test(x);
}

// Bare one-dot names are usually filenames or code identifiers in operational output. Accept them only when
// their suffix is not a file extension; multi-dot names are host-shaped on their own. Pay-rate multipliers
// like 1.5x only borrow the dotted shape; treating them as hosts makes a rate question mismatch its own answer.
function bareHostAccepted(host: string): boolean {
  if (host === "process.env") return false;
  if (/^\d+(?:\.\d+)?x$/.test(host)) return false;
  return hostNameLike(host) && (host.split(".").length > 2 || !FILE_TLDS.has(host.split(".").pop()!));
}

function extractHosts(text: string): Set<string> {
  const lowered = text.toLowerCase();
  const low = lowered.includes("@") ? lowered.replace(/[\w.+-]{1,64}@[\w-]{1,63}(?:\.[\w-]{1,63})+/g, " ") : lowered;
  const out = new Set<string>();
  for (const match of low.matchAll(/(?:https?:\/\/|www\.)[a-z0-9.-]+/g)) {
    const host = match[0]
      .replace(/^https?:\/\//, "")
      .replace(/^www\./, "")
      .split(/[/?#\s]/)[0]!;
    if (hostNameLike(host)) out.add(host);
  }
  for (const host of low.match(HOST_RE) ?? []) {
    if (bareHostAccepted(host)) out.add(host);
  }
  return out;
}

// The clause preceding position `index`: negation distributes inside a clause but never across a clause
// boundary ("not closed; inactive" leaves inactive asserted).
function clauseBefore(low: string, index: number): string {
  const before = low.slice(0, index);
  const boundary = Math.max(
    before.lastIndexOf(";"),
    before.lastIndexOf("."),
    before.lastIndexOf(","),
    before.lastIndexOf(" but "),
  );
  return boundary < 0 ? before : before.slice(boundary + 1);
}

// Negation applies within its own conjunct and distributes across or/nor, but never across
// and/but: "not closed or inactive" negates both, "not renewed and isn't closed" negates closed
// through the second conjunct's own negation, "not renewed and now closed" leaves closed asserted.
function clauseNegated(clause: string): boolean {
  const neg = /(?:\bnot\b|\bnever\b|\bisn't\b|\bisn\u2019t\b|\bno\s+longer\b)(?!.*\b(?:not|never)\b)/.exec(clause);
  let negated = false;
  if (neg !== null) {
    const afterNeg = clause.slice(neg.index + neg[0].length);
    const coord = /\b(?:and|but)\b/.exec(afterNeg);
    negated = !coord || coord.index + coord[0].length >= afterNeg.length - 1;
  }
  // A conjunct after and/but stands on its own: it negates its stale word only when it carries
  // its own negation.
  const conjunctSplit = /\b(?:and|but)\b/.exec(clause);
  if (conjunctSplit) {
    const own = clause.slice(conjunctSplit.index + conjunctSplit[0].length);
    if (/\b(?:not|never|isn't|isn\u2019t)\b/.test(own) || /\bno\s+longer\b/.test(own)) negated = true;
    else if (conjunctSplit.index < clause.length) negated = false;
  }
  return negated;
}

// A status is stale when any stale word appears non-negated: "not closed" is open, but "still closed"
// is closed, and in "not closed; inactive" the negation of one word must not mask the other.
function staleRecordStatus(status: string): boolean {
  const low = status.toLowerCase();
  for (const m of low.matchAll(/\b(?:historical|inactive|resolved|closed)\b/g)) {
    if (!clauseNegated(clauseBefore(low, m.index))) return true;
  }
  return false;
}

function deadlineEvidence(line: string): boolean {
  const explicitDate =
    /\b\d{4}-\d{2}-\d{2}\b/.test(line) ||
    /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b/i.test(
      line,
    );
  return (
    explicitDate &&
    /\b(?:deadline|due|expiry|expires|expire|cutoff|renewal|lapses?|complete by|finish by|starts?|ends?)\b/i.test(line)
  );
}

const OWNER_WORD = "(?:owner|maintainer|contact|responsible|point person|organis\\w*|organizer|sent by)";
const PERSON_NAME = "[A-Z][a-z]+\\s+[A-Z][a-z]+";
const OWNER_THEN_PERSON = new RegExp(`\\b${OWNER_WORD}\\b[^\\n]{0,60}\\b${PERSON_NAME}\\b`, "i");
const PERSON_THEN_OWNER = new RegExp(`\\b${PERSON_NAME}\\b[^\\n]{0,40}\\b${OWNER_WORD}\\b`, "i");
const OWNER_WORD_RE = /\b(?:owner|maintainer|contact|responsible|point person|organis\w*|organizer|sent by)\b/i;
const EMAIL_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;

function ownerEvidence(text: string): boolean {
  return (
    OWNER_THEN_PERSON.test(text) || PERSON_THEN_OWNER.test(text) || (OWNER_WORD_RE.test(text) && EMAIL_RE.test(text))
  );
}

function responsiveType(type: string, low: string, text: string): boolean {
  if (type === "error" || type === "blocked" || type === "config") return evidenceTypes(text).has(type);
  if (type === "owner") return ownerEvidence(text);
  if (type === "deadline") return deadlineEvidence(text);
  if (type === "cost" || type === "reference") return concreteTypeValue(type, text);
  if (type === "version") return /\b\d+\.\d+\.\d+\b/.test(low);
  return false;
}

interface RecordFields {
  status: string;
  subject: string;
  account: string;
}

interface JsonRanges {
  inner: Int32Array;
  endByStart: Map<number, number>;
  arrayDepth: Map<number, number>;
  textByStart: Map<number, string>;
  fieldsByStart: Map<number, RecordFields>;
}

// One character pass over a string-stripped line updates the object stack: an opening brace pushes its
// line, a closing brace records the object's extent once, and brackets only track array depth.
interface BraceScan {
  stack: number[];
  endByStart: Map<number, number>;
  arrayDepth: Map<number, number>;
  brackets: number;
}

function scanBraceChars(bare: string, li: number, scan: BraceScan): void {
  for (const ch of bare) {
    if (ch === "{") {
      scan.stack.push(li);
      scan.arrayDepth.set(li, scan.brackets);
    } else if (ch === "}" && scan.stack.length) {
      const opened = scan.stack.pop()!;
      if (!scan.endByStart.has(opened)) scan.endByStart.set(opened, li);
    } else if (ch === "[") scan.brackets++;
    else if (ch === "]") scan.brackets = Math.max(0, scan.brackets - 1);
  }
}

// Object extents come from one linear pass over the output with string literals stripped, so braces are
// counted depth-aware and the shared record text is joined once per object rather than once per property.
// Rescanning naively would be quadratic on large JSON results and a forward scan that stops at the first
// closing brace truncates records whose nested objects close before the outer status line.
function computeJsonRanges(lines: string[]): JsonRanges {
  const inner = new Int32Array(lines.length).fill(-1);
  const endByStart = new Map<number, number>();
  const arrayDepth = new Map<number, number>();
  const scan: BraceScan = { stack: [], endByStart, arrayDepth, brackets: 0 };
  for (let li = 0; li < lines.length; li++) {
    inner[li] = scan.stack.length ? scan.stack[scan.stack.length - 1]! : -1;
    const bare = lines[li]!.replace(/"(?:[^"\\]|\\.)*"/g, '""');
    scanBraceChars(bare, li, scan);
  }
  return { inner, endByStart, arrayDepth, textByStart: new Map<number, string>(), fieldsByStart: new Map() };
}

const RECORD_FIELD_RE = /^\s*"(status|subject|account)"\s*:\s*"([^"]+)"/;

// Direct children of an object are exactly the lines whose innermost object is that object, so layout
// variations and values sharing a closing-brace line cannot hide them. The closing line is inclusive:
// compact layouts put a final property on the same line as the brace. Memoised in the ranges, one scan
// per object, keeping large records linear overall.
function directObjectFields(lines: string[], ranges: JsonRanges, start: number, end: number): RecordFields {
  const memo = ranges.fieldsByStart.get(start);
  if (memo) return memo;
  const fields: RecordFields = { status: "", subject: "", account: "" };
  for (let li = start + 1; li <= end; li++) {
    if (ranges.inner[li] !== start) continue;
    const match = RECORD_FIELD_RE.exec(lines[li]!);
    if (match && !fields[match[1] as keyof RecordFields]) fields[match[1] as keyof RecordFields] = match[2]!;
  }
  ranges.fieldsByStart.set(start, fields);
  return fields;
}

// Structural label starts inside a dense line: dash bullets, numbered items and Title-case labels.
// `14 Nov 2026` is one date, not a structural label starting at Nov — never split inside it.
function labelCuts(body: string): number[] {
  const cuts: number[] = [];
  if (body.length < 180) return cuts;
  const boundary =
    /\s+(?=(?:[-–—]\s+|\d{1,2}\.\s+|[A-Z][A-Za-z0-9 /]{1,32}:\s*|(?:Notes?|Status|Owner|Decision needed|Applies to)\b))/g;
  for (const match of body.matchAll(boundary)) {
    let cut = match.index! + 1;
    while (cut < body.length && /\s/.test(body[cut]!)) cut++;
    const before = body.slice(Math.max(0, cut - 12), cut).trim();
    const monthStart = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b/i.test(body.slice(cut));
    if (monthStart && /\b\d{1,2}$/.test(before)) continue;
    if (cut > 0 && cut < body.length) cuts.push(cut);
  }
  return cuts;
}

// Sentence ends: terminal punctuation followed by whitespace. Numbered-list markers are structural
// starts, not sentence ends — "1. Reporting" is one evidence span.
function sentenceEndCuts(body: string): number[] {
  const cuts: number[] = [];
  for (let i = 0; i < body.length - 1; i++) {
    if (!/[.!?]/.test(body[i]!) || !/\s/.test(body[i + 1]!)) continue;
    const before = body.slice(Math.max(0, i - 12), i + 1);
    if (/(?:^|\s)\d+\.$/.test(before)) continue;
    let cut = i + 1;
    while (cut < body.length && /\s/.test(body[cut]!)) cut++;
    if (cut < body.length) cuts.push(cut);
  }
  return cuts;
}

function sliceAtCuts(body: string, cuts: readonly number[]): string[] {
  const raw: string[] = [];
  let cursor = 0;
  for (const cut of cuts) {
    if (cut - cursor >= 2) raw.push(body.slice(cursor, cut).trim());
    cursor = cut;
  }
  if (body.length - cursor >= 2) raw.push(body.slice(cursor).trim());
  return raw;
}

const NON_DEADLINE_DATE_RE = /\b(?:printed|print date|issued|generated|statement date|created)\b/i;
const POLARITY_RE = /\b(superseded|previous|old arrangement|no longer|cancelled|not yet|missing|unsigned|expired)\b/i;
const DEADLINE_CUE_RE = /\b(?:due|deadline|expiry|expires|expire|cutoff|renewal|lapses|starts?|ends?)\b/i;
const QUANTIFIED_CUE_RE = /\b(?:more than|fewer than|or fewer|or less|at least|no more than|exceeding|longer than)\b/i;
const PROHIBITION_CUE_RE = /\b(?:requir\w*|do not|don't|prohibit\w*|not permitted|forbidden)\b/i;

function contentOverlap(span: string, queryContent: ReadonlySet<string>): number {
  const lt = new Set(normText(span).match(/[a-z0-9]+/g) ?? []);
  let n = 0;
  for (const q of queryContent) if (lt.has(q)) n++;
  return n;
}

function spanTypeMatch(span: string, qtypes: ReadonlySet<string>): boolean {
  for (const type of evidenceTypes(span)) if (qtypes.has(type) && concreteTypeValue(type, span)) return true;
  return false;
}

// Boilerplate spans frame a policy rather than answering inside it — unless the question is itself about
// scope, in which case the applies-to clause IS the answer.
function spanBoilerplate(span: string, scopeQuery: boolean): boolean {
  return (
    (/\b(?:applies to)\b/i.test(span) && !scopeQuery) ||
    /\b(?:purpose|scope|introduction|overview)\b/i.test(span) ||
    (/\b(?:policy|procedure|guidance|handbook|tracker|summary)\b/i.test(span) &&
      !/\d/.test(span) &&
      evidenceTypes(span).size === 0)
  );
}

// Among type-responsive spans the decisive one is the most lexical, not the first in scalar utility order.
function bestOverlapping(candidates: number[], overlaps: readonly number[]): number | undefined {
  let pick: number | undefined;
  let bestOv = 0;
  for (const i of candidates) {
    if ((overlaps[i] ?? 0) > bestOv) {
      bestOv = overlaps[i]!;
      pick = i;
    }
  }
  return pick ?? candidates[0];
}

// Casual permission questions ("can I just mark Wed-Fri as sick?") are answered by quantified conditional
// rules, then bare requirement/prohibition spans, then procedural filler.
function casualRankOf(span: string): number {
  if (QUANTIFIED_CUE_RE.test(span)) return 2;
  if (PROHIBITION_CUE_RE.test(span)) return 1;
  return 0;
}

interface TypeCoverage {
  coveredTypes: ReadonlySet<string>;
  multiDeadline: boolean;
}

// A typed value is still evidence when its type is not yet covered — costs repeat freely, deadlines repeat
// when the question asks several, and anything overlapping the query repeats unless it is a document date.
function typeStillEvidence(
  type: string,
  coverage: TypeCoverage,
  overlapPositive: boolean,
  nonDeadlineDate: boolean,
): boolean {
  return (
    !coverage.coveredTypes.has(type) ||
    type === "cost" ||
    (type === "deadline" && coverage.multiDeadline) ||
    (overlapPositive && !(type === "deadline" && nonDeadlineDate))
  );
}

function hasRequestedTypedValue(
  span: string,
  qtypes: ReadonlySet<string>,
  coverage: TypeCoverage,
  overlapPositive: boolean,
): boolean {
  const nonDeadlineDate = NON_DEADLINE_DATE_RE.test(span);
  for (const type of evidenceTypes(span)) {
    if (!qtypes.has(type) || !concreteTypeValue(type, span)) continue;
    if (typeStillEvidence(type, coverage, overlapPositive, nonDeadlineDate)) return true;
  }
  return false;
}

interface FillerScan {
  span: string;
  overlap: number;
  utility: number;
  bestUtility: number;
  qtypes: ReadonlySet<string>;
  coveredTypes: ReadonlySet<string>;
  typedValue: boolean;
  polarity: boolean;
  nonDeadlineDate: boolean;
  positiveOverlapAvailable: boolean;
  maxOverlap: number;
  keepSize: number;
  boilerplate: boolean;
  duplicate: boolean;
}

// The filler rejections, one rule each: document dates once the deadline is covered, zero-signal spans when
// any positive overlap exists, the three-slot cap, flat-distribution noise on casual questions, and spans
// too far below the decisive one in scalar utility.
const FILLER_REJECTIONS: Array<(s: FillerScan) => boolean> = [
  (s) => s.boilerplate,
  (s) => s.duplicate,
  (s) =>
    s.qtypes.has("deadline") && s.coveredTypes.has("deadline") && s.nonDeadlineDate && !DEADLINE_CUE_RE.test(s.span),
  (s) => !s.typedValue && !s.polarity && s.positiveOverlapAvailable && s.overlap === 0,
  (s) => s.keepSize >= 3,
  (s) => s.maxOverlap === 0 && s.qtypes.size === 0 && !s.polarity,
  (s) => !s.typedValue && !s.polarity && s.utility < s.bestUtility - 3.5,
];

const TITLE_PREFIX_RE = /^\s*-\s*\[[^\]]+\]\s*([^:]{3,120}):\s*/;
const TITLE_JSON_RE = /"title"\s*:\s*"([^"]{3,120})"/;
const TITLE_MARKER_RE = /^\s*(?:\d+[.)]|[-*])\s*([^—:|]{3,120})/;
const TITLE_REPEATED_RE =
  /^\s*([A-Z][A-Za-z0-9' -]{3,100}?)(?=\s+(?:Account|Limit|Status|Notes?|Owner|Current|Due|Decision|Applies)\b)/;

// The item title inside a dense retrieval line, in renderer priority: citation prefix, JSON field, pipe
// cell, list marker, or a repeated leading-name shape.
function denseItemTitle(line: string): string {
  const pipeCells = line.split("|").map((x) => x.trim());
  const candidates = [
    TITLE_PREFIX_RE.exec(line)?.[1],
    TITLE_JSON_RE.exec(line)?.[1],
    pipeCells.length > 2 ? pipeCells[1] : undefined,
    TITLE_MARKER_RE.exec(line)?.[1],
    TITLE_REPEATED_RE.exec(line)?.[1],
  ];
  for (const candidate of candidates) if (candidate !== undefined) return candidate;
  return "";
}

// Search arguments mix two kinds of information: title locators ("Family library loans tracker") and
// inferred evidence terms ("Mount Pleasant"). Locator tokens repeat in the item title and crowd out the
// answer-bearing clauses; retain only query terms not already explained by the dense item's title prefix.
function searchScoringArgs(tool: string, args: string, line: string): string {
  try {
    const parsed = JSON.parse(args) as { query?: unknown; q?: unknown; question?: unknown };
    let retrieval = "";
    if (typeof parsed.query === "string") retrieval = parsed.query;
    else if (typeof parsed.q === "string") retrieval = parsed.q;
    if (!/\bsearch\b|search_/.test(tool) || !retrieval) return args;
    const titleTokens = selectionTokenSet(denseItemTitle(line));
    const kept = (retrieval.match(/[A-Za-z0-9]+/g) ?? []).filter((word) => {
      const stems = selectionTokenSet(word);
      return ![...stems].some((stem) => titleTokens.has(stem));
    });
    return JSON.stringify({ query: kept.join(" ") });
  } catch {
    return args;
  }
}

function scopeQueryIntent(intent: string): boolean {
  const low = normText(intent);
  return (
    /\b(?:who|whom|appl(?:y|ies)|eligib\w*|scope)\b/.test(low) ||
    (/\bcover(?:ed|s)?\b/.test(low) && /\b(?:staff|policy|employees?|workers?)\b/.test(low))
  );
}

function casualPermissionQuery(intent: string, qtypes: ReadonlySet<string>): boolean {
  return (
    qtypes.size <= 1 &&
    /\b(?:can i|i can|am i allowed|is it (?:fine|ok|okay)|do i need|may i|is it possible)\b/i.test(intent)
  );
}

const COVERABLE_SPAN_TYPES = ["cost", "deadline", "reference", "version", "location", "owner", "status", "threshold"];

// The span covering a missing evidence type: the most overlapping candidate, deadlines preferring the
// ones carrying a deadline cue.
function pickTypeCandidate(
  type: string,
  candidates: number[],
  spans: readonly string[],
  overlaps: readonly number[],
): number | undefined {
  const candidate = candidates.find((i) => overlaps[i]! > 0) ?? candidates[0];
  if (type !== "deadline") return candidate;
  const cued = candidates.filter((i) => DEADLINE_CUE_RE.test(spans[i]!));
  return cued.find((i) => overlaps[i]! > 0) ?? cued[0] ?? candidate;
}

function coveredTypesOf(spans: readonly string[], keep: ReadonlySet<number>, qtypes: ReadonlySet<string>): Set<string> {
  const covered = new Set<string>();
  for (const i of keep) {
    for (const type of evidenceTypes(spans[i]!)) {
      if (qtypes.has(type) && concreteTypeValue(type, spans[i]!)) covered.add(type);
    }
  }
  return covered;
}

// Stem-level overlap: inflection mismatches ("tenant"/"tenants") cannot strand real constraints.
function stemHit(token: string, pool: ReadonlySet<string>): boolean {
  return [...pool].some((sel) => sel.startsWith(token.slice(0, 5)) || token.startsWith(sel.slice(0, 5)));
}

// A prohibition constrains the agent only when it is about the asked-about action: require a stem-level
// content token shared with the selected evidence or the query itself, so unrelated warnings cannot
// displace the answer.
function attachedProhibitions(
  spans: readonly string[],
  keep: ReadonlySet<number>,
  selectedTokens: ReadonlySet<string>,
  queryTokens: ReadonlySet<string>,
): { i: number; attached: number }[] {
  const prohibitions: { i: number; attached: number }[] = [];
  for (const [i, span] of spans.entries()) {
    if (keep.has(i) || !/\b(?:do not|don't|must not|avoid)\b/i.test(span)) continue;
    const tokens = [...selectionTokenSet(span)].filter((token) => token.length > 3);
    const attached = tokens.filter((token) => stemHit(token, selectedTokens) || stemHit(token, queryTokens)).length;
    prohibitions.push({ i, attached });
  }
  return prohibitions;
}

// A short fragment attaches to the span before it when there is one, or pends for the span it introduces.
function appendShortFragment(spans: string[], pending: string, part: string): string {
  if (spans.length) {
    spans[spans.length - 1] += ` ${part}`;
    return pending;
  }
  return pending ? `${pending} ${part}` : part;
}

// A bare date or time tail belongs to the sentence it ends, and a fragment too short to stand alone
// attaches to the span it introduces rather than scoring as evidence by itself.
function mergeSpanFragments(raw: string[]): string[] {
  const spans: string[] = [];
  let pendingPrefix = "";
  for (let part of raw) {
    const dateTail =
      /^(?:\d{4}|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{4})(?:\s+at\s+\d{1,2}:\d{2})?[.!?]?$/i.test(
        part,
      );
    if (dateTail && spans.length) {
      spans[spans.length - 1] += ` ${part}`;
      continue;
    }
    if (part.length < 24 && !/[.!?…]$/.test(part)) {
      pendingPrefix = appendShortFragment(spans, pendingPrefix, part);
      continue;
    }
    if (pendingPrefix) {
      part = `${pendingPrefix} ${part}`;
      pendingPrefix = "";
    }
    spans.push(part);
  }
  if (pendingPrefix && spans.length) spans[spans.length - 1] += ` ${pendingPrefix}`;
  return spans.length > 1 ? spans : [];
}

function rescueThreshold(threshold: number, type: string, overlap: number, critical: boolean): number {
  if (type === "owner" || type === "status") return threshold - 8;
  if ((type === "error" || type === "blocked") && overlap >= 2) return threshold - (critical ? 20 : 16);
  return threshold;
}

function fillEmptyFields(fields: RecordFields, direct: RecordFields): void {
  if (!fields.status) fields.status = direct.status;
  if (!fields.subject) fields.subject = direct.subject;
  if (!fields.account) fields.account = direct.account;
}

// A candidate nested inside metadata walks the ancestor chain outward, because the enclosing record's
// status, account and subject still govern its eligibility.
function recordFieldsAt(lines: string[], ranges: JsonRanges, range: { start: number; end: number }): RecordFields {
  const fields: RecordFields = { status: "", subject: "", account: "" };
  let obj = range.start;
  for (let depth = 0; obj >= 0 && depth < 8; depth++) {
    const end = ranges.endByStart.get(obj);
    if (end !== undefined) fillEmptyFields(fields, directObjectFields(lines, ranges, obj, end));
    obj = ranges.inner[obj] ?? -1;
  }
  return fields;
}

function evidenceTypesNormalized(low: string): Set<string> {
  return new Set(TYPE_PATTERNS.filter(([, re]) => has(re, low)).map(([k]) => k));
}

export function evidenceTypes(text: string): Set<string> {
  return evidenceTypesNormalized(normText(text));
}

// Ops vocabulary is abbreviated in the shapes that carry it: a database host lives at DB_HOST on prod, not at
// "database_host" on "production". The alias map is deliberately tiny and ops-standard, and widening a match
// through it only ever rescues or protects more evidence — never less.
const TOKEN_ALIASES: Record<string, string> = {
  db: "database",
  database: "db",
  prod: "production",
  production: "prod",
  env: "environment",
  environment: "env",
  cfg: "config",
  config: "cfg",
  err: "error",
  error: "err",
  num: "number",
  cnt: "count",
  msg: "message",
  svc: "service",
  usr: "user",
};

/** Alias-aware membership: the token itself or its canonical alias is in the set. */
function tokenHit(toks: ReadonlySet<string>, q: string): boolean {
  return toks.has(q) || (TOKEN_ALIASES[q] !== undefined && toks.has(TOKEN_ALIASES[q]!));
}

/** Subject-carrying query tokens: rescue tokens minus type vocabulary and the pass's own noise words. */
function contentTermsOf(rescueTokens: ReadonlySet<string>, noise: ReadonlySet<string>): string[] {
  return [...rescueTokens].filter((q) => !TYPE_WORDS.has(q) && q.length > 2 && !noise.has(q));
}

/** How many query tokens hit the set, alias-aware, skipping type vocabulary. */
function countTokenOverlap(toks: ReadonlySet<string>, queries: ReadonlySet<string>): number {
  let n = 0;
  for (const q of queries) {
    if (TYPE_WORDS.has(q)) continue;
    if (tokenHit(toks, q)) n++;
  }
  return n;
}

function compoundTermMatches(text: string, term: string): boolean {
  const escaped = escapeRegExp(term);
  return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, "i").test(text);
}

const NEGATED_FAILURE_CLAUSE_RE =
  /\b(?:no|zero|without)\s+(?:failure|error|issue|incident|outage|problem|exception)s?\b|\b(?:failure|error|issue|incident|outage|problem|exception)s?\s+(?:classification\s+)?(?:was\s+|is\s+|were\s+|are\s+)?(?:not applicable|not detected|absent|none)\b/;
const FAILURE_CONTINUATION_RE = /^(?:or\s+)?(?:failure|error|issue|incident|outage|problem|exception)s?\b$/;

function negatedFailureClause(clause: string): boolean {
  return NEGATED_FAILURE_CLAUSE_RE.test(clause);
}

// One clause of the failure scan: a negated failure enumerates ("no failures, errors or exceptions"),
// continuing across commas but never across a sentence boundary; an unnegated failure word ends the scan.
function failureClauseScan(
  clause: string,
  separator: string,
  negatedList: boolean,
  failureWord: RegExp,
): { negatedList: boolean; failed: boolean } {
  let list = negatedList;
  if (separator === "." || separator === ";") list = false;
  if (negatedFailureClause(clause)) return { negatedList: true, failed: false };
  if (list && FAILURE_CONTINUATION_RE.test(clause)) return { negatedList: list, failed: false };
  return { negatedList: false, failed: failureWord.test(clause) };
}

function negatedFailureText(low: string): boolean {
  const failureWord =
    /\b(?:error|fail\w*|fatal|exception|breakage|problem|fault|outage|quota exceeded|escalation required|requires escalation)\b/;
  if (!failureWord.test(low)) return false;
  const parts = low.split(/([.,;])\s*/);
  let negatedList = false;
  for (let partIndex = 0; partIndex < parts.length; partIndex += 2) {
    const separator = (partIndex > 0 ? parts[partIndex - 1] : "") ?? "";
    const scan = failureClauseScan(parts[partIndex]!, separator, negatedList, failureWord);
    negatedList = scan.negatedList;
    if (scan.failed) return false;
  }
  return true;
}

function intentEvidenceTypes(text: string): Set<string> {
  const types = evidenceTypes(text);
  const low = normText(text);
  if (/\b(accept|accepting|take|commit|book)\b/.test(low) && types.has("cost")) types.add("deadline");
  if (/\b(?:pay|paid|payment|transfer|arrange|send)\b/.test(low) && types.has("cost")) types.add("status");
  return types;
}

// The sentence span around a stale-word hit: extended outward to the nearest sentence boundaries within
// 160 characters each way, so the excision removes the whole claim rather than its middle.
function sentenceSpanAround(low: string, start: number, end: number): [number, number] {
  const before = low.slice(Math.max(0, start - 160), start);
  const beforeBoundary = Math.max(before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?"));
  const outStart = beforeBoundary >= 0 ? Math.max(0, start - 160) + beforeBoundary + 1 : start;
  const after = low.slice(end, Math.min(low.length, end + 160));
  const afterBoundary = after.search(/[.!?]/);
  const outEnd = afterBoundary >= 0 ? end + afterBoundary + 1 : end;
  return [outStart, outEnd];
}

function staleTextIgnoringAncillary(text: string): string {
  const low = normText(text);
  const trigger = /\b(?:booking form|form|attachment|document|copy|file|photo|scan)\b/g;
  const ranges: Array<[number, number]> = [];
  for (let match = trigger.exec(low); match; match = trigger.exec(low)) {
    const windowEnd = Math.min(low.length, match.index + 240);
    const window = low.slice(match.index, windowEnd);
    const stale = /(?:superseded|archived)/.exec(window);
    if (!stale) continue;
    ranges.push(sentenceSpanAround(low, match.index, match.index + stale.index + stale[0].length));
  }
  if (!ranges.length) return low;
  const parts: string[] = [];
  let cursor = 0;
  for (const [start, end] of ranges.sort((a, b) => a[0] - b[0])) {
    if (start < cursor) continue;
    parts.push(low.slice(cursor, start), " ");
    cursor = end;
  }
  parts.push(low.slice(cursor));
  return parts.join("");
}

/** Whether a line carries a concrete value for a type, rather than merely naming the topic. */
const TYPE_VALUE_PATTERNS: Record<string, RegExp> = {
  cost: /[$£€]\d[\d,]*(?:\.\d+)?|\b\d+(?:\.\d+)?x\b|\b(?:double time|time and a half|premium rate|base rate|standard rate|pay rate|hourly rate)\b/gi,
  reference: /\b[A-Z]{1,8}-[A-Z0-9-]{3,}\b|\b[A-Z0-9]{6,}\b/g,
  version: /\b\d+\.\d+\.\d+\b/g,
  deadline:
    /\b\d{4}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}(?:\s+\d{4})?\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*(?:\s+\d{4})?\b/gi,
  owner: /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/g,
};
const CURRENCY_AMOUNT_RE = /[$£€]\d[\d,]*(?:\.\d+)?/g;

/** Whether a line carries a concrete value for a type, rather than merely naming the topic. */
function typeValues(type: string, text: string): string[] {
  const re = TYPE_VALUE_PATTERNS[type];
  if (!re) return [];
  // Version scans strip currency amounts first: £12.99 is a price, not a version number.
  const source = type === "version" ? text.replace(CURRENCY_AMOUNT_RE, " ") : text;
  re.lastIndex = 0;
  return (source.match(re) ?? []).map((x) => x.toLowerCase());
}

function repeatedTypeValues(type: string, text: string): Set<string> {
  const values = typeValues(type, text);
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) repeated.add(value);
    else seen.add(value);
  }
  return repeated;
}

function repeatedTypeValue(type: string, text: string): boolean {
  return repeatedTypeValues(type, text).size > 0;
}

const DEADLINE_TIME_RE =
  /\b\d{1,2}:\d{2}\b|\b\d{1,2}(?:am|pm)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b|\b(today|tomorrow|tonight)\b/;
const COST_VALUE_RE =
  /[$£€]|\b\d+(?:\.\d+)?x\b|\b(?:double time|time and a half|premium rate|base rate|standard rate|pay rate|hourly rate)\b/i;
const REFERENCE_VALUE_RE = /\b[A-Z]{1,8}-[A-Z0-9-]{3,}\b|\b[A-Z0-9]{6,}\b/;
const VERSION_VALUE_RE = /\b\d+(?:\.\d+)+\b/;
const OWNER_NAME_RE = /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/;
const EMAIL_VALUE_RE = /[\w.+-]+@[\w-]+\.[\w.-]+/;
const LOCATION_VALUE_RE = /(?:\b[\w.-]+\/)+[\w.-]+|\b(?:at|in|venue|location)\s+(?:the\s+)?[A-Za-z][A-Za-z0-9'-]+/;
const CONFIG_VALUE_RE =
  /process\.env\.|\bexport const\b|\b[A-Z][A-Z0-9_]{2,}\s*[=:]\s*\S+|\b[a-z][\w.-]*\.(?:ts|tsx|js|json|yaml|yml|toml)\b/;
const STATUS_VALUE_RE =
  /\b(active|current|confirmed|cancelled|paid|unpaid|complete|completed|pending|expired|superseded|resolved|missing|unsigned)\b/i;
const PAYMENT_RECEIVED_RE =
  /\b(?:payment|transfer)\b[^\n]{0,60}\breceived\b|\breceived\b[^\n]{0,30}\b(?:payment|transfer)\b/i;
const PASS_LINE_RE = /^\s*(?:pass\b|✓)|\b(?:completed|passed|finished)\b/;
const PAREN_TIMING_RE = /\(\d+(?:\.\d+)?\s*(?:ms|s|m)\)/g;

function thresholdConcreteValue(low: string): boolean {
  // Parenthesized elapsed timings ("(0 ms)") are test-runner decoration, not configured limits — but only in
  // the pass/completion lines that produce them; "Default: (500 ms)" is a configured value in parentheses.
  const passLike = PASS_LINE_RE.test(low);
  const stripped = passLike ? low.replace(PAREN_TIMING_RE, " ") : low;
  return /\d/.test(stripped);
}

const CONCRETE_TYPE_TESTS: Record<string, (text: string, low: string) => boolean> = {
  deadline: (text, low) => /\b\d{4}-\d{2}-\d{2}\b/.test(text) || DEADLINE_TIME_RE.test(low),
  cost: (text) => COST_VALUE_RE.test(text),
  reference: (text) => REFERENCE_VALUE_RE.test(text),
  version: (_text, low) => VERSION_VALUE_RE.test(low.replace(CURRENCY_AMOUNT_RE, " ")),
  threshold: (_text, low) => thresholdConcreteValue(low),
  owner: (text) => OWNER_NAME_RE.test(text) || (text.includes("@") && EMAIL_VALUE_RE.test(text)),
  location: (text) => LOCATION_VALUE_RE.test(text),
  config: (text) => CONFIG_VALUE_RE.test(text),
  status: (text) => STATUS_VALUE_RE.test(text) || PAYMENT_RECEIVED_RE.test(text),
};

function concreteTypeValue(type: string, text: string): boolean {
  const low = normText(text);
  const test = CONCRETE_TYPE_TESTS[type];
  return test ? test(text, low) : true;
}

const FUNCTION_WORDS = new Set([
  "a",
  "an",
  "the",
  "is",
  "are",
  "was",
  "were",
  "be",
  "been",
  "of",
  "for",
  "to",
  "in",
  "on",
  "at",
  "by",
  "with",
  "from",
  "and",
  "or",
  "as",
  "it",
  "this",
  "that",
  "these",
  "those",
  "what",
  "which",
  "who",
  "when",
  "where",
  "why",
  "how",
  "does",
  "do",
  "did",
  "i",
  "we",
  "you",
  "they",
  "he",
  "she",
  "me",
  "us",
  "them",
  "my",
  "our",
  "your",
  "their",
  "before",
  "after",
  "into",
  "about",
  "over",
  "under",
]);

const PUNCT = new Uint8Array(128);
for (const c of "{}[](),:;") PUNCT[c.charCodeAt(0)] = 1;

/** train.py's line_features, in exactly its order. */
interface FeatureQuery {
  qtokens: ReadonlySet<string>;
  qnums: ReadonlySet<string>;
  qtypes: ReadonlySet<string>;
  qgrams: ReadonlySet<number>;
}

interface OverlapFeatures {
  toks: Set<string>;
  inter: number;
  cover: number;
  nnums: string[];
  nmatch: number;
  ltypes: Set<string>;
  typeOverlap: boolean;
  typeMismatch: boolean;
  goverlap: number;
}

// The query-overlap counts: shared tokens, shared numerals, evidence-type overlap and shared character
// ngrams, each one pass over its own set.
function countOverlap<T>(xs: Iterable<T>, q: ReadonlySet<T>): number {
  let n = 0;
  for (const x of xs) if (q.has(x)) n++;
  return n;
}

function overlapFeatures(low: string, t: string, q: FeatureQuery, linegrams: readonly number[]): OverlapFeatures {
  const toks = overlapTokenSet(low);
  const inter = countOverlap(toks, q.qtokens);
  const cover = inter / Math.max(1, q.qtokens.size);
  NUM.lastIndex = 0;
  const nnums = uniqueStrings(t.match(NUM) ?? []);
  const nmatch = countOverlap(nnums, q.qnums);
  const ltypes = evidenceTypesNormalized(low);
  const typeOverlap = [...ltypes].some((x) => q.qtypes.has(x));
  const goverlap = countOverlap(linegrams, q.qgrams);
  const typeMismatch = ltypes.size > 0 && q.qtypes.size > 0 && !typeOverlap;
  return { toks, inter, cover, nnums, nmatch, ltypes, typeOverlap, typeMismatch, goverlap };
}

interface ContextWindows {
  tail: string;
  head: string;
  tailHasStatus: boolean;
  headHasStatus: boolean;
  tailCurrent: boolean;
  tailStale: boolean;
  headCurrent: boolean;
  headStale: boolean;
  aroundCurrent: boolean;
  aroundStale: boolean;
}

interface StatusDirection {
  hasStatus: boolean;
  current: boolean;
  stale: boolean;
}

function statusDirection(text: string): StatusDirection {
  const hasStatus = text.includes("status") || text.includes("state");
  return {
    hasStatus,
    current: hasStatus && has(/\b(?:status|state)\b.{0,48}\b(current|active)\b/, text),
    stale: hasStatus && has(/\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b/, text),
  };
}

// The three-line window on each side, joined for status-direction scans: a status word in the window with
// a current or stale value nearby colours the line even when the line itself says neither.
function contextWindows(
  lines: readonly string[],
  pos: number,
  normLines: readonly string[] | undefined,
): ContextWindows {
  const tail = normLines
    ? normLines.slice(pos + 1, pos + 4).join(" ")
    : lines
        .slice(pos + 1, pos + 4)
        .map((x) => normText(x))
        .join(" ");
  const head = normLines
    ? normLines.slice(Math.max(0, pos - 3), pos).join(" ")
    : lines
        .slice(Math.max(0, pos - 3), pos)
        .map((x) => normText(x))
        .join(" ");
  const tailDir = statusDirection(tail);
  const headDir = statusDirection(head);
  return {
    tail,
    head,
    tailHasStatus: tailDir.hasStatus,
    headHasStatus: headDir.hasStatus,
    tailCurrent: tailDir.current,
    tailStale: tailDir.stale,
    headCurrent: headDir.current,
    headStale: headDir.stale,
    aroundCurrent: tailDir.current || headDir.current,
    aroundStale: tailDir.stale || headDir.stale,
  };
}

interface LinePrefixes {
  plus: boolean;
  minus: boolean;
  quote: boolean;
  diffish: boolean;
}

function linePrefixes(t: string): LinePrefixes {
  return {
    plus: t.startsWith("+") && !t.startsWith("+++"),
    minus: t.startsWith("-") && !t.startsWith("---"),
    quote: t.startsWith(">"),
    diffish: t.startsWith("diff ") || t.startsWith("@@") || t.startsWith("---") || t.startsWith("+++"),
  };
}

interface StatusSignals {
  activeCurrent: boolean;
  resolvedClosed: boolean;
  stale: boolean;
  negated: boolean;
  required: boolean;
  structuralCurrent: boolean;
  structuralStale: boolean;
}

// Diff and quote prefixes are structural evidence of direction: an added line is current, a removed or
// quoted-superseded one stale, whatever the vocabulary says.
function statusSignals(low: string, prefixes: LinePrefixes, windows: ContextWindows): StatusSignals {
  const activeCurrent = has(/\b(active|current)\b/, low);
  const stale = has(/\b(historical|archiv\w*|legacy|superseded|old)\b|rolled back/, low);
  const structuralCurrent = activeCurrent || windows.aroundCurrent || prefixes.plus;
  const structuralStale =
    stale || windows.aroundStale || prefixes.minus || (prefixes.quote && low.includes("superseded"));
  return {
    activeCurrent,
    resolvedClosed: has(/\b(resolved|cleared|closed)\b/, low),
    stale,
    negated: has(/\b(not|no longer|never)\b/, low),
    required: has(/escalation required|must be|\brequired\b/, low),
    structuralCurrent,
    structuralStale,
  };
}

// Header-shaped lines: comment or mail/diff headers, all-caps headings, bare braces, JSON properties.
function headerShapeFlags(t: string): boolean[] {
  return [
    t.startsWith("#") ||
      t.startsWith("diff ") ||
      t.startsWith("@@") ||
      t.startsWith("Subject:") ||
      t.startsWith("From:") ||
      t.startsWith("Date:"),
    has(/^[A-Z][A-Z _-]{5,}\s*$/, t),
    has(/^\s*[{}\[\]],?$/, t),
    has(/^\s*['"][^'"]+['"]\s*:/, t),
  ];
}

// Table-shaped lines: pipe or comma records, ISO timestamps, file paths, diff/quote prefixes.
function tableShapeFlags(t: string): boolean[] {
  return [
    t.includes("|") || (t.includes(",") && t.split(",").length >= 4),
    has(/^\d{4}-\d{2}-\d{2}T/, t),
    t.includes("/") && has(/\.\w{1,5}\b/, t),
    t.startsWith(">") || t.startsWith("+") || t.startsWith("-"),
  ];
}

// Code-shaped lines: environment or constant declarations, package paths, check invocations.
function codeShapeFlags(t: string): boolean[] {
  return [
    t.includes("process.env") || t.startsWith("export const") || t.startsWith("const "),
    has(/(?:packages|src|docs)\/[\w./-]+\.(?:ts|tsx|js|md|py|json)\b/, t),
    has(/\b(?:check|verify|test|lint|eval|proxy)[\w:.-]{0,60}\s*[:=]\s*[\"']/, t) ||
      t.includes("bun run") ||
      t.includes(".sh"),
  ];
}

function typeStructuralFlags(overlap: OverlapFeatures, status: StatusSignals): boolean[] {
  return [
    overlap.typeOverlap && status.structuralCurrent,
    overlap.typeOverlap && status.structuralStale,
    overlap.typeMismatch && status.structuralCurrent,
    overlap.typeMismatch && status.structuralStale,
  ];
}

function charProfile(t: string): { unique: number; punctCount: number } {
  const masks = [0, 0, 0, 0];
  const seenChars: Record<number, 1> = {};
  let unique = 0;
  let punctCount = 0;
  // Iterating a string yields code points, so astral characters count once without manual surrogate pairing.
  for (const ch of t) {
    const cc = ch.codePointAt(0)!;
    if (cc < 128) {
      if (PUNCT[cc]) punctCount++;
      const bit = 1 << (cc & 31);
      const slot = cc >>> 5;
      if (!(masks[slot]! & bit)) {
        masks[slot] = masks[slot]! | bit;
        unique++;
      }
    } else if (!seenChars[cc]) {
      seenChars[cc] = 1;
      unique++;
    }
  }
  return { unique, punctCount };
}

function currentEvidenceAnywhere(t: string, low: string, tailhead: string): boolean {
  return (
    has(/\b(active|current)\b/, low) ||
    has(/\b(?:status|state)\b.{0,48}\b(current|active)\b/, tailhead) ||
    (t.startsWith("+") && !t.startsWith("+++"))
  );
}

function staleEvidenceAnywhere(t: string, low: string, tailhead: string): boolean {
  return (
    has(/\b(historical|archiv\w*|legacy|superseded|old)\b|rolled back/, low) ||
    has(/\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b/, tailhead) ||
    (t.startsWith("-") && !t.startsWith("---")) ||
    (t.startsWith(">") && low.includes("superseded"))
  );
}

export interface LineFeatureInput {
  line: string;
  qtokens: ReadonlySet<string>;
  qnums: ReadonlySet<string>;
  pos: number;
  count: number;
  lines: readonly string[];
  qtypes: ReadonlySet<string>;
  normLines: readonly string[];
  qgrams: ReadonlySet<number>;
  linegrams: readonly number[];
}

interface LineShapeScalars {
  t: string;
  indent: number;
  pos: number;
  count: number;
  unique: number;
  punctCount: number;
}

function numericVals(
  shape: LineShapeScalars,
  overlap: OverlapFeatures,
  q: FeatureQuery,
  linegrams: readonly number[],
): number[] {
  return [
    Math.min(1, shape.t.length / 240),
    shape.pos / Math.max(1, shape.count - 1),
    Math.min(1, shape.indent / 24),
    Math.min(1, overlap.toks.size / 30),
    Math.min(1, (shape.punctCount / Math.max(1, shape.t.length)) * 3),
    overlap.inter / 8,
    overlap.cover,
    Math.min(1, overlap.nmatch / 2),
    Math.min(1, overlap.nnums.length / 4),
    Number(/\d/.test(shape.t)),
    Number(shape.t.length < 8),
    Number(shape.t.length > 180),
    Math.min(1, shape.unique / 60),
    Number(shape.t === ""),
    Number(overlap.inter === 0),
    Math.min(1, q.qtokens.size / 30),
    Math.min(1, overlap.goverlap / 8),
    overlap.goverlap / Math.max(1, linegrams.length),
    overlap.goverlap / Math.max(1, q.qgrams.size),
  ];
}

export function toolLineFeatures(input: LineFeatureInput): Float64Array {
  const { line, qtokens, qnums, pos, count, lines, qtypes, normLines, qgrams, linegrams } = input;
  const t = line.trim();
  const low = normLines?.[pos] ?? normText(t);
  const q: FeatureQuery = { qtokens, qnums, qtypes, qgrams };
  const overlap = overlapFeatures(low, t, q, linegrams);
  const windows = contextWindows(lines, pos, normLines);
  const prefixes = linePrefixes(t);
  const status = statusSignals(low, prefixes, windows);
  const { unique, punctCount } = charProfile(t);
  let indent = 0;
  while (indent < line.length && line.charCodeAt(indent) === 32) indent++;
  const broadNegative = has(
    /\b(not|no longer|resolved|cleared|cancelled|inactive|archiv|legacy|superseded|old)\b/,
    low,
  );
  const statusKey = has(/['"]?(?:status|state)['"]?\s*[:=]/, low);
  const tailhead = `${windows.tail} ${windows.head}`;
  const flags = [
    has(/\b(error|fail|fatal|exception|blocked|hold|deadline|owner|cost|version|reference)\b/, low),
    broadNegative,
    ...headerShapeFlags(t),
    ...tableShapeFlags(t),
    has(/\b(true|false|null|none)\b/, low),
    has(/\b(active|current|production|required|must|escalation)\b/, low),
    status.activeCurrent,
    status.resolvedClosed,
    status.stale,
    status.negated,
    status.required,
    prefixes.plus,
    prefixes.minus,
    prefixes.quote,
    prefixes.diffish,
    statusKey,
    windows.tailCurrent,
    windows.tailStale,
    windows.headCurrent,
    windows.headStale,
    has(/\b(blocking issue|deadline|owner|cost|version|reference|config|setting)\b/, low),
    currentEvidenceAnywhere(t, low, tailhead),
    staleEvidenceAnywhere(t, low, tailhead),
    overlap.typeOverlap,
    overlap.typeMismatch,
    overlap.ltypes.size > 0,
    qtypes.size > 0,
    ...typeStructuralFlags(overlap, status),
    has(/^\s*(\d+[.)]|[-*]\s+\*\*)/, t),
    t.includes("**"),
    ...codeShapeFlags(t),
  ];
  const vals = numericVals({ t, indent, pos, count, unique, punctCount }, overlap, q, linegrams);
  const out = new Float64Array(FEATN);
  for (let i = 0; i < vals.length; i++) out[i] = vals[i]!;
  for (let i = 0; i < flags.length; i++) out[vals.length + i] = Number(flags[i]);
  return out;
}

interface Header {
  v: number;
  arch: "cba";
  bits: number;
  dim: number;
  hidden: number;
  cap: number;
  qcap?: number;
  featn: number;
  semn?: number;
  attnTemp?: number;
  quant: "int8" | "int4";
  threshold: number;
  margin?: number;
  spans?: boolean;
  maxLines: number;
  maxBytes: number;
  arrays: { name: string; dtype: "int8" | "int4" | "float32"; shape: number[]; offset: number }[];
}

export interface ToolFilterVerdict {
  /** Selected source line indexes, sorted in document order. */
  lines: number[];
  /** The selected lines verbatim, joined with newlines. */
  text: string;
  utility: Float64Array;
  support: Float64Array;
  inputBytes: number;
  outputBytes: number;
  /** True only when every line is far below the evidence threshold; used by the proxy for safe null compression. */
  confidentNull?: boolean;
  nullPenalty?: number;
}

function sigmoid(x: number): number {
  return 1 / (1 + Math.exp(-x));
}

function intentWithoutContextBlocks(intent: string): string {
  return intent
    .replace(/<context\b[^>]*>[\s\S]*?<\/context>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/** Output lines with terminal colour/control sequences stripped within each line, so indexes are unchanged. */
function outputLines(output: string): string[] {
  return output
    .split("\n")
    .map((l) => (l.includes("\x1b") ? l.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "") : l));
}

/** The normalized lowercase form of each line, computed at most once. */
function memoizedNorms(lines: readonly string[]): (i: number) => string {
  const memo: (string | null)[] = new Array(lines.length).fill(null);
  return (i) => {
    let v = memo[i];
    if (v === null || v === undefined) {
      v = normText(lines[i]!);
      memo[i] = v;
    }
    return v;
  };
}

const ACTIVATIONS: Record<"relu" | "tanh" | "none", (x: number) => number> = {
  relu: (x) => Math.max(0, x),
  tanh: Math.tanh,
  none: (x) => x,
};

/** The inputs of one output's explicit-stale scan, computed once rather than per line. */
interface StaleScan {
  lines: readonly string[];
  diffRemoved: ReadonlySet<number>;
  wantsHistorical: boolean;
  wantsResolution: boolean;
  wantsBackup: boolean;
}

/** Whether an ancillary-cleared line states outright that its arrangement is superseded or no longer current. */
function staleArrangementStatement(ancillaryCleared: string, wantsResolution: boolean): boolean {
  return (
    /\b(this (?:was|is) the (?:previous|old) arrangement|(?:was|is|has been) superseded|has since been superseded|superseded by|no longer applies|no longer current)\b|\(?:superseded\)|\barchived fixture\b/.test(
      ancillaryCleared,
    ) ||
    (!wantsResolution && /\bno longer affects\b/.test(ancillaryCleared))
  );
}

/** Whether a lowercased line's bullet or heading title is worded as the stale one of its set ("old", "previous"). */
function staleItemTitle(quickLow: string): boolean {
  const itemTitle =
    /^\s*-\s*\[[^\]]+\]\s*(.{0,160})/.exec(quickLow)?.[1]?.split(":", 1)[0] ??
    /^\s*(?:[-*]\s+|#{1,3}\s+|\d+[.)]\s+)\s*(.{0,160})/.exec(quickLow)?.[1]?.split(":", 1)[0] ??
    "";
  const ageWording = /\b\d+\s+(?:years?|months?|weeks?|days?)\s+old\b/.test(itemTitle);
  return ageWording
    ? /\b(older|previous|alternative|archived)\b/.test(itemTitle)
    : /\b(older|old|previous|alternative|archived)\b/.test(itemTitle);
}

/** Whether a line carries a typed value worded as the old one ("old rate", "previous deadline", "OLD-12"). */
function staleTypedValue(ancillaryCleared: string, line: string): boolean {
  return (
    /\b(?:old|previous)(?: premium)? (?:rate|price|cost|date|time|deadline)\b/.test(ancillaryCleared) ||
    /\bOLD-\d/.test(line)
  );
}

/** Whether a line's `backup/x` path is shadowed: another line names x outside any backup path, and the question
 * is not about backups — the live answer exists elsewhere, so the backup's copy is stale evidence. */
function backupShadowedAmong(lines: readonly string[], i: number, trimmed: string, wantsBackup: boolean): boolean {
  const backupMatch = /\bbackup\/([a-z0-9_./-]+)/.exec(trimmed);
  if (!backupMatch || wantsBackup) return false;
  const suffix = backupMatch[1]!.split(/\s|:/)[0]!;
  for (let j = 0; j < lines.length; j++) {
    if (j === i) continue;
    const other = lines[j]!.trim().toLowerCase();
    if (!/\bbackup\//.test(other) && other.includes(suffix)) return true;
  }
  return false;
}

/**
 * Whether a line's only answer is explicitly stale — a superseded arrangement, an archived or backup copy, an
 * old typed value, a diff removal — so it must be dropped rather than cover the question. A correction line can
 * mention the superseded arrangement and the replacement in one item; those are kept. `low` is the line's
 * normalized text (`memoizedNorms`).
 */
function explicitStaleLine(scan: StaleScan, i: number, low: string): boolean {
  if (scan.wantsHistorical) return false;
  const line = scan.lines[i]!;
  const quickLow = line.toLowerCase();
  if (
    !scan.diffRemoved.has(i) &&
    !/(old|previous|alternative|archiv|superseded|no[ _-]+longer|deprecated|backup\/)/.test(quickLow)
  )
    return false;
  const ancillaryCleared = staleTextIgnoringAncillary(line);
  const trimmed = line.trim().toLowerCase();
  const signals = [
    staleArrangementStatement(ancillaryCleared, scan.wantsResolution),
    staleItemTitle(quickLow),
    /^(?:\.\/|~\/|(?:[a-z0-9_.-]+\/)*)(?:archive|archived|old|deprecated)(?:\/|-)/.test(trimmed),
    backupShadowedAmong(scan.lines, i, trimmed, scan.wantsBackup),
    staleTypedValue(ancillaryCleared, line),
    scan.diffRemoved.has(i),
  ];
  if (!signals.some(Boolean)) return false;
  // A correction line can mention the superseded arrangement and the replacement in one item. Keep those; drop
  // lines whose only answer is explicitly stale.
  return !/\b(now|currently|instead|replacement|new arrangement)\b/.test(low);
}

/** Operational failure vocabulary, cased per token as the tools print it (see the pass below). */
const STRONG_FAIL =
  /\b(CrashLoopBackOff|ImagePullBackOff|ErrImagePull|OOMKilled|Evicted|BackOff|Failed\w*|FAILED|FAILURE|Error|ERROR|ERR|FAIL|Exited\s*\([1-9]\d*|exited\s*\([1-9]\d*|unhealthy|dead|fatal|FATAL)\b|\[(?:emerg|crit|alert)\]|\b[Pp]ermission denied\b|\btimed out\b|\bConnection refused\b|"level"\s*:\s*"(?:error|fatal|critical|panic)"|\blevel=(?:error|fatal|critical|panic)\b|^\s*[✕✗×]\s|^\s*●\s/;
/** A line that counts its failures as none ("no errors", "0 failures"): prose-level suppression, never shape-level. */
const NEGATED_FAILURES =
  /\b(no|zero|without|resolved|fixed|cleared)\s+(errors?|failures?|crashes?)\b|^\s*0\s+(errors?|failures?)\b/i;
/** A level word that is itself a failure severity. */
const ERROR_LEVEL = /^(?:error|fatal|critical|panic)$/;

/** Whether a line opens an error whose stack follows it (a status row quoting FATAL with no frames is not one). */
function logErrorLine(l: string): boolean {
  return (
    /\b(FATAL|CRITICAL|panic:|panic\b|Exception|Traceback|crashed)\b/.test(l) ||
    /\bERROR\b.*\b(exception|failed|fatal|crash)/i.test(l)
  );
}

/** Whether the lines after `idx` are a stack trace: frames within four lines, nothing unindented meanwhile. */
function logFrameAhead(lines: readonly string[], idx: number): boolean {
  for (let j = idx + 1; j < lines.length && j <= idx + 4; j++) {
    const t = lines[j] ?? "";
    if (!t.trim()) return false;
    if (/^\s*(at |File "|\.\.\.|Caused by|During handling|Traceback|Suppressed:)/.test(t)) return true;
    if (!/^\s/.test(t)) return false;
  }
  return false;
}

/**
 * A row's own severity: its SHALLOWEST unescaped level field (payload quoted inside a message is
 * backslash-escaped, which never certifies, and a nested field loses to the shallower one; first wins among
 * equals). "" when the row declares none.
 */
function ownLogLevel(l: string): string {
  let best = "";
  let bestDepth = Infinity;
  for (const m of l.matchAll(/(?<!\\)"level"\s*:\s*"(\w+)"|\blevel=(\w+)\b/g)) {
    const before = l.slice(0, m.index ?? 0);
    const depth = (before.match(/[{[]/g) ?? []).length - (before.match(/[}\]]/g) ?? []).length;
    if (depth < bestDepth) {
      bestDepth = depth;
      best = (m[1] ?? m[2] ?? "").toLowerCase();
    }
  }
  return best;
}

/**
 * Whether a row is failure-certified by shape alone: a jsonl level field, a unicode failure mark or a bracketed
 * severity — whatever its message text says, so message-level negation can never void it.
 */
function shapeCertifiedFailure(l: string): boolean {
  return ERROR_LEVEL.test(ownLogLevel(l)) || /^\s*[✕✗×]\s|^\s*●\s|\[(?:emerg|crit|alert)\]/.test(l);
}

/**
 * Whether a line is failure evidence for a sparse-failure question: its own level decides where it declares
 * one (certifying either way), strong operational vocabulary otherwise, joined by the lifecycle states a
 * not-running question asks about. A negated failure count suppresses it unless shape certifies it, and a line
 * the backtrace pass owns (an error whose frames follow) is never this pass's row.
 */
function failureVocabularyRow(l: string, nonRunning: RegExp | null): boolean {
  const level = ownLogLevel(l);
  const owned = level !== "" ? ERROR_LEVEL.test(level) : STRONG_FAIL.test(l) || /^\s*[✕✗×]\s|^\s*●\s/.test(l);
  return owned || (nonRunning?.test(l) ?? false);
}

/** A sparse failure row: failure vocabulary that prose negation does not void and the backtrace pass does not own. */
function sparseFailureRow(l: string, nonRunning: RegExp | null, backtraceOwned: boolean): boolean {
  if (!failureVocabularyRow(l, nonRunning)) return false;
  if (NEGATED_FAILURES.test(l) && !shapeCertifiedFailure(l)) return false;
  return !backtraceOwned;
}

// Everything refineDenseLine's phases need, computed once per dense line: the spans, their scalar utility
// order, lexical overlaps with the query, the requested evidence types, and the boilerplate-filtered order.
interface DenseLineScan {
  spans: string[];
  utility: Float64Array;
  order: number[];
  qtypes: Set<string>;
  overlaps: number[];
  maxOverlap: number;
  queryContent: Set<string>;
  evidenceOrder: number[];
  casualPermission: boolean;
  multiDeadline: boolean;
  typedValueQuery: boolean;
  scopeQuery: boolean;
  queryActionTokens: Set<string>;
}

function denseScanOf(
  intent: string,
  scoringArgs: string,
  base: { spans: string[]; utility: Float64Array; order: number[] },
): DenseLineScan {
  const qtypes = intentEvidenceTypes(intent);
  const queryContent = new Set(
    (normText(`${intent} ${scoringArgs}`).match(/[a-z0-9]+/g) ?? []).filter(
      (x) => x.length > 3 && !FUNCTION_WORDS.has(x),
    ),
  );
  const overlaps = base.spans.map((span) => contentOverlap(span, queryContent));
  const scopeQuery = scopeQueryIntent(intent);
  return {
    spans: base.spans,
    utility: base.utility,
    order: base.order,
    qtypes,
    overlaps,
    maxOverlap: Math.max(0, ...overlaps),
    queryContent,
    evidenceOrder: base.order.filter((i) => !spanBoilerplate(base.spans[i]!, scopeQuery)),
    casualPermission: casualPermissionQuery(intent, qtypes),
    multiDeadline: qtypes.has("deadline") && /\b(?:both|first|second|installments?|dates|schedules?)\b/i.test(intent),
    typedValueQuery: ["cost", "deadline", "reference", "version", "threshold"].some((x) => qtypes.has(x)),
    scopeQuery,
    queryActionTokens: new Set(
      (normText(intent).match(/[a-z0-9]+/g) ?? []).filter((x) => x.length > 3 && !FUNCTION_WORDS.has(x)),
    ),
  };
}

// The decisive span: the most overlapping type-responsive one — deadline questions preferring spans carrying
// an actual deadline cue — then the lexical best, the first type-matching span, or scalar order. Casual
// permission questions rank quantified-condition spans first inside the evidence order.
function selectBestSpan(scan: DenseLineScan): number {
  const { spans, overlaps, evidenceOrder, qtypes } = scan;
  if (scan.casualPermission) {
    evidenceOrder.sort(
      (a, b) => casualRankOf(spans[b]!) - casualRankOf(spans[a]!) || scan.utility[b]! - scan.utility[a]!,
    );
  }
  const overlappingTyped = evidenceOrder.filter((i) => overlaps[i]! !== 0 && spanTypeMatch(spans[i]!, qtypes));
  let requestedBest = bestOverlapping(overlappingTyped, overlaps);
  if (qtypes.has("deadline")) {
    const cuedDeadlines = evidenceOrder.filter(
      (i) => concreteTypeValue("deadline", spans[i]!) && DEADLINE_CUE_RE.test(spans[i]!) && overlaps[i]! > 0,
    );
    requestedBest = bestOverlapping(cuedDeadlines, overlaps) ?? requestedBest;
  }
  const typedBest = evidenceOrder.find((i) => spanTypeMatch(spans[i]!, qtypes));
  const lexicalBest = evidenceOrder.find((i) => overlaps[i]! === scan.maxOverlap);
  return (
    requestedBest ??
    (scan.maxOverlap >= 2 && lexicalBest !== undefined
      ? lexicalBest
      : (typedBest ?? evidenceOrder[0] ?? scan.order[0]!))
  );
}

// Cover distinct requested evidence types before filling the small span budget by scalar utility. Dense
// semistructured records often put the amount, payment state, and deadline in separate clauses; utility order
// otherwise lets three lexically strong opening clauses crowd out the decisive payment/status clause.
function coverTypeSpans(scan: DenseLineScan, best: number, keep: Set<number>): void {
  const { spans, overlaps, evidenceOrder, qtypes } = scan;
  for (const type of COVERABLE_SPAN_TYPES) {
    if (!qtypes.has(type) || concreteTypeValue(type, spans[best]!)) continue;
    const candidates = evidenceOrder.filter((i) => !keep.has(i) && concreteTypeValue(type, spans[i]!));
    const candidate = pickTypeCandidate(type, candidates, spans, overlaps);
    if (candidate !== undefined && keep.size < 3) keep.add(candidate);
  }
}

const TERSE_STATUS_END_RE =
  /\b(?:status|state)\s*:\s*(?:paid|unpaid|pending|confirmed|cancelled|active|inactive|complete|completed|superseded|expired)\s*$/i;
const DASH_FRAGMENT_RE = /^[-–—]\s+/;

// A dash fragment immediately after a terse status/value clause is usually the value's continuation in
// punctuation-less dense text (`Status: PAID - direct debit...`), not an independent bullet.
function continuationSpans(scan: DenseLineScan, keep: Set<number>): void {
  for (const i of [...keep]) {
    if (
      TERSE_STATUS_END_RE.test(scan.spans[i]!) &&
      i + 1 < scan.spans.length &&
      DASH_FRAGMENT_RE.test(scan.spans[i + 1]!) &&
      keep.size < 4
    )
      keep.add(i + 1);
  }
}

// Fill the remaining slots in scalar utility order, skipping boilerplate, duplicates, document dates once the
// deadline is covered, zero-signal spans, and filler too far below the decisive span in utility. Inside a
// relevant item, typed values are evidence rather than filler.
function fillEvidenceSpans(scan: DenseLineScan, best: number, keep: Set<number>): void {
  const { spans, overlaps, qtypes } = scan;
  const positiveOverlapAvailable = scan.evidenceOrder.some((i) => overlaps[i]! > 0);
  const seenSpanText = new Set<string>([normText(spans[best]!).replace(/\s+/g, " ")]);
  const coveredTypes = coveredTypesOf(spans, keep, qtypes);
  const coverage: TypeCoverage = { coveredTypes, multiDeadline: scan.multiDeadline };
  for (const i of scan.order.filter((x) => x !== best)) {
    const span = spans[i]!;
    const overlapPositive = overlaps[i]! > 0;
    const requestedType = hasRequestedTypedValue(span, qtypes, coverage, overlapPositive);
    const filler: FillerScan = {
      span,
      overlap: overlaps[i]!,
      utility: scan.utility[i]!,
      bestUtility: scan.utility[best]!,
      qtypes,
      coveredTypes,
      typedValue: requestedType || (scan.typedValueQuery && /\d/.test(span) && overlapPositive),
      polarity: POLARITY_RE.test(span),
      nonDeadlineDate: NON_DEADLINE_DATE_RE.test(span),
      positiveOverlapAvailable,
      maxOverlap: scan.maxOverlap,
      keepSize: keep.size,
      boilerplate: spanBoilerplate(span, scan.scopeQuery),
      duplicate: seenSpanText.has(normText(span).replace(/\s+/g, " ")),
    };
    if (FILLER_REJECTIONS.some((reject) => reject(filler))) continue;
    seenSpanText.add(normText(span).replace(/\s+/g, " "));
    keep.add(i);
  }
}

// Explicit prohibitions attached to already-selected evidence are decisive action constraints, not boilerplate.
// They are added only after typed/polarity evidence has had the core slots, then may use one extra slot.
// Inclusion is unconditional: with the permission-cap protection below, warnings can no longer displace answer
// evidence, so a context-only restriction is safe to keep — token overlap only orders priority.
function attachProhibitionSpans(scan: DenseLineScan, best: number, keep: Set<number>): void {
  const { spans } = scan;
  const selectedTokens = new Set<string>();
  for (const i of keep)
    for (const token of selectionTokenSet(spans[i]!)) if (token.length > 3) selectedTokens.add(token);
  const prohibitions = attachedProhibitions(spans, keep, selectedTokens, scan.queryActionTokens);
  prohibitions.sort((a, b) => b.attached - a.attached || scan.utility[b.i]! - scan.utility[a.i]! || a.i - b.i);
  for (const prohibition of prohibitions) {
    if (keep.size >= 4) break;
    keep.add(prohibition.i);
  }
  if (!scan.casualPermission || keep.size <= 3) return;
  // The decisive answer span is untouchable on a capped permission question: cue-based ranking cannot
  // distinguish answer-requirements from warning-requirements, so no syntactic class may displace the span
  // the evidence logic actually chose. The remaining slots go to the best-ranked survivors — permission
  // answers genuinely need three spans when the rules disagree: the grant, the requirement and the denial.
  const ranked = [...keep]
    .filter((x) => x !== best)
    .sort((a, b) => casualRankOf(spans[b]!) - casualRankOf(spans[a]!) || scan.utility[b]! - scan.utility[a]!);
  keep.clear();
  keep.add(best);
  for (const x of ranked.slice(0, 2)) keep.add(x);
}

const CITATION_PREFIX_RE = /^(\s*-\s*\[[^\]]+\]\s*[^:]{3,120}:\s*)/;

function assembleDenseBody(line: string, spans: readonly string[], keep: ReadonlySet<number>): string {
  const body = [...keep]
    .sort((a, b) => a - b)
    .map((i) => spans[i]!)
    .join(" ");
  if (body.length < 24 || body.length > line.length * 0.78) return line;
  const prefix = CITATION_PREFIX_RE.exec(line)?.[1] ?? "";
  return prefix && !body.startsWith(line.slice(0, Math.min(30, line.length))) ? prefix + body : body;
}

const CHEAP_TYPE_PROBE: Record<string, string> = {
  error: "error|fail|fatal|exception|breakage|problem|fault|outage|quota exceeded|escalation",
  blocked:
    "blocked|blocking|hold|held|frozen|freeze|prevented|stopped|paused|release condition|release decision|signoff|cannot proceed|waiting on",
  owner: "owner|maintainer|contact|responsible|point person|owns|organis|organizer|sent by",
  deadline:
    "deadline|due date|due|expiry|expires|expire|cutoff|lapses|when|date|time|start|begin|appointment|booking|renewal",
  cost: "cost|price|fee|charge|amount|pay|paid|payment|rate|premium|discount|per month",
  config: "config|setting|flag|option|timeout|retry|memory limit|endpoint|port",
  version: "version|release|build|revision",
  reference: "reference|identifier|ticket|booking ref|confirmation",
  location: "file|path|implements|wired|located|location|venue|place",
  status: "status|state|active|current|confirmed|cancelled|superseded|complete|pending",
  command: "command|script|verification|gate|check|run",
  threshold: "lower bound|minimum|threshold|stops|limit",
  mechanism: "stage|cascade|called|enable|trial|mechanism|component|part|step",
};

const CASCADE_STOP_WORDS = new Set([
  "what",
  "which",
  "current",
  "check",
  "find",
  "look",
  "applies",
  "before",
  "continue",
  "need",
  "does",
  "operator",
]);

interface CascadeProfile {
  qwords: string[];
  qnums: string[];
  qtypes: Set<string>;
  cheapType: RegExp | null;
}

function cascadeQueryProfile(intent: string, args: string): CascadeProfile {
  const qwords = uniqueStrings(wordsOf(normText(intent)))
    .filter((x) => x.length >= 4 && !CASCADE_STOP_WORDS.has(x))
    .slice(0, 16);
  const qtypes = intentEvidenceTypes(intent);
  // Cascade-only query-type completion: these broad retrieval words are too noisy for the exact feature extractor,
  // but they are useful when combined with structural line shapes here.
  if (/\b(component|part|step|how)\b/.test(normText(intent))) qtypes.add("mechanism");
  const cheapParts = [...qtypes].map((x) => CHEAP_TYPE_PROBE[x]).filter(Boolean);
  return {
    qwords,
    qnums: [...numsOf(`${intent} ${args}`)].map((x) => x.toLowerCase()),
    qtypes,
    cheapType: cheapParts.length ? new RegExp(`\\b(?:${cheapParts.join("|")})\\b`) : null,
  };
}

const CASCADE_ENUMERATED_RE = /^\s*(\d+[.)]|[-*]\s+\*\*)/;
const CASCADE_MECHANISM_WORD_RE = /\b(trial|component|selector)\b/;
const CASCADE_BLOCKED_RE = /\b(cannot proceed|can t proceed|waiting on|held up)\b/;
const CASCADE_REFERENCE_RE = /\b[A-Z]{2,5}-[A-Z0-9]{4,10}\b/;
const CASCADE_PATH_RE = /(?:packages|src|docs)\/[\w./-]+\.(?:ts|tsx|js|md|py|json)\b/;
const CASCADE_SCRIPT_RE = /\b(?:check|verify|test|lint|eval|proxy)[\w:.-]{0,60}\s*[:=]\s*[\"']/;
const CASCADE_STRUCTURAL_PREFIXES = ["#", "diff ", "@@", "Subject:", "From:", "Date:"];

function envOrConstLine(line: string): boolean {
  const trimmed = line.trimStart();
  return line.includes("process.env") || trimmed.startsWith("export const") || trimmed.startsWith("const ");
}

function scriptCommandLine(line: string): boolean {
  return CASCADE_SCRIPT_RE.test(line) || line.includes("bun run") || line.includes(".sh");
}

function structuralHeaderLine(line: string): boolean {
  return CASCADE_STRUCTURAL_PREFIXES.some((prefix) => line.startsWith(prefix));
}

// Query-type-conditional line boosts as data: each rule fires only when the intent asks for its evidence type.
const CASCADE_TYPE_BOOSTS: Array<{ type: string; points: number; test: (line: string, low: string) => boolean }> = [
  {
    type: "mechanism",
    points: 3,
    test: (line, low) =>
      CASCADE_ENUMERATED_RE.test(line) ||
      line.includes("**") ||
      envOrConstLine(line) ||
      CASCADE_MECHANISM_WORD_RE.test(low),
  },
  { type: "blocked", points: 4, test: (_line, low) => CASCADE_BLOCKED_RE.test(low) },
  { type: "reference", points: 3, test: (line) => CASCADE_REFERENCE_RE.test(line) },
  { type: "location", points: 3, test: (line) => CASCADE_PATH_RE.test(line) },
  { type: "command", points: 3, test: (line) => scriptCommandLine(line) },
  { type: "threshold", points: 3, test: (line) => envOrConstLine(line) },
];

function cascadeTokenScore(low: string, profile: CascadeProfile): number {
  let score = 0;
  for (const q of profile.qwords) if (q && low.includes(q)) score += 2 + Math.min(1, q.length / 8);
  for (const q of profile.qnums) if (q && low.includes(q)) score += 5;
  if (profile.cheapType?.test(low)) score += 4;
  return score;
}

function cascadeLineScore(line: string, low: string, profile: CascadeProfile): number {
  let score = cascadeTokenScore(low, profile);
  for (const boost of CASCADE_TYPE_BOOSTS) {
    if (profile.qtypes.has(boost.type) && boost.test(line, low)) score += boost.points;
  }
  if (structuralHeaderLine(line)) score += 0.2;
  return score;
}

// Only the strongest candidates pay for adjacent structural context; otherwise the radius expansion triples
// exact-comparator work without improving direct-evidence recall. Stratified sampling gives even a
// paraphrase-invisible decisive line a bounded chance to be scored exactly.
function pickCascadeCandidates(
  lineCount: number,
  scores: [number, number][],
  structuralLines: ReadonlySet<number>,
): { candidates: Set<number>; sample: Set<number> } {
  scores.sort((a, b) => b[0] - a[0]);
  const cap = Math.min(320, Math.max(128, Math.floor(lineCount * 0.03)));
  const candidates = new Set<number>();
  for (const i of structuralLines) if (candidates.size < 64) candidates.add(i);
  for (const [rank, [score, i]] of scores.slice(0, cap).entries()) {
    if (score <= 0) break;
    candidates.add(i);
    if (rank < 64) {
      if (i > 0) candidates.add(i - 1);
      if (i + 1 < lineCount) candidates.add(i + 1);
    }
  }
  const stride = Math.max(1, Math.ceil(lineCount / 192));
  const sample = new Set<number>();
  for (let i = 0; i < lineCount; i += stride) {
    sample.add(i);
    candidates.add(i);
  }
  return { candidates, sample };
}

const GENERIC_RESCUE_WORDS = new Set([
  "details",
  "detail",
  "message",
  "useful",
  "exactly",
  "important",
  "quote",
  "item",
  "read",
  "extract",
  "actionable",
  "everything",
  "dates",
  "date",
  "hours",
  "hour",
  "pay",
  "rate",
  "rates",
  "where",
  "requesting",
  "what",
  "does",
  "say",
  "says",
  "cost",
  "time",
  "when",
  "who",
  "contact",
  "changes",
  "change",
  "full",
  "text",
]);

const TYPE_WORDS = new Set([
  "deadline",
  "renewal",
  "renewals",
  "due",
  "expiry",
  "expires",
  "expiring",
  "cutoff",
  "version",
  "release",
  "owner",
  "owns",
  "contact",
  "maintainer",
  "status",
  "state",
  "error",
  "failure",
  "outage",
  "memory",
  "retry",
  "limit",
  "setting",
  "config",
  "configuration",
  "reference",
  "amount",
  "price",
  "threshold",
  "escalation",
  "payment",
  "schedule",
  "installment",
  "installments",
  "reason",
  "blocked",
  "paused",
]);

const TEMPORAL_WORDS = new Set([
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
  "january",
  "february",
  "march",
  "april",
  "may",
  "june",
  "july",
  "august",
  "september",
  "october",
  "november",
  "december",
  "today",
  "tomorrow",
  "morning",
  "afternoon",
  "evening",
  "daily",
  "weekly",
  "monthly",
  "annual",
  "annually",
  "yearly",
]);

const ARG_SCAFFOLD = new Set([
  "sql",
  "select",
  "from",
  "where",
  "limit",
  "insert",
  "update",
  "delete",
  "set",
  "values",
  "into",
  "sh",
  "bash",
  "zsh",
  "echo",
  "cat",
  "cd",
  "ls",
  "in",
  "on",
  "as",
  "by",
  "or",
  "an",
  "if",
  "e",
]);

const CADENCE_TEMPORAL = new Set(["daily", "weekly", "monthly", "annual"]);

const canonicalTemporal = (x: string): string => (x === "yearly" || x === "annually" ? "annual" : x);

const ENV_ALIASES: Array<[string, string[]]> = [
  ["production", ["production", "prod"]],
  ["staging", ["staging", "stage"]],
  ["development", ["development", "dev"]],
  ["qa", ["qa", "test"]],
];

/** Word-boundary regexes for the alias table, compiled once instead of per detection call. */
const ENV_ALIAS_RES: Array<[string, RegExp[]]> = ENV_ALIASES.map(([canon, aliases]) => [
  canon,
  aliases.map((a) => new RegExp(`\\b${a}\\b`)),
]);

/** Canonical environments a line names, per the alias table. */
function lineEnvsOf(low: string): Set<string> {
  const out = new Set<string>();
  for (const [canon, res] of ENV_ALIAS_RES) {
    if (res.some((re) => re.test(low))) out.add(canon);
  }
  return out;
}

/** The environment a text names, canonicalised through the usual aliases — null when it names none.
 *  Test filenames (proxy.test.ts, foo_test.go) are not the qa/test environment; strip them before scanning. */
function envOf(text: string): string | null {
  const low = ` ${normText(text.replace(/[\w.-]*[._]test\.[a-z0-9]+/gi, " "))} `;
  for (const [canon, res] of ENV_ALIAS_RES) {
    if (res.some((re) => re.test(low))) return canon;
  }
  return null;
}

/** One cached evaluation per key: `compute` runs at most once a key, in first-use order. */
function memo1<K, T>(compute: (k: K) => T): (k: K) => T {
  const cache = new Map<K, T>();
  return (k) => {
    let v = cache.get(k);
    if (v === undefined) {
      v = compute(k);
      cache.set(k, v);
    }
    return v;
  };
}

/** Each line's parent: the nearest earlier line with no leading whitespace (-1 for top-level lines). */
function parentIndexOf(lines: readonly string[]): number[] {
  const parent = new Array<number>(lines.length).fill(-1);
  let lastUnindented = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^\s+\S/.test(lines[i]!)) parent[i] = lastUnindented;
    else lastUnindented = i;
  }
  return parent;
}

/** Per-line staleness flags from retrieval-heading wording: "older"/"archived" heads mark their section stale,
 *  correction wording ("now", "updated") clears it, and age wording ("3 years old") alone does not mark it. */
function staleRetrievalTitlesOf(lines: readonly string[]): boolean[] {
  const flags = new Array<boolean>(lines.length).fill(false);
  for (let i = 0; i < lines.length; i++) {
    if (!/^\s*(?:-\s*\[[^\]]+\]|[-*]\s+|#{1,3}\s+|\d+[.)]\s+)/.test(lines[i]!)) continue;
    const title = lines[i]!.toLowerCase();
    const ageWording = /\b\d+\s+(?:years?|months?|weeks?|days?)\s+old\b/.test(title);
    const correctionWording = /\b(?:now|new|updated|latest)\b/.test(title);
    flags[i] = /\b(older|old|alternative|previous|archived)\b/.test(title);
    if (correctionWording) flags[i] = false;
    else if (ageWording) flags[i] = /\b(older|alternative|previous|archived)\b/.test(title);
  }
  return flags;
}

/** Lines that a unified-diff hunk scan certifies as removed (- lines within their hunk's declared old count). */
/** A hunk body line's kind: what it does to the hunk's old/new line counters (`diffRemovedLinesOf`). */
type HunkLine = { kind: "removed" } | { kind: "added" } | { kind: "context" } | { kind: "meta" } | { kind: "break" };

function hunkLine(line: string): HunkLine {
  if (line.startsWith("-") && !line.startsWith("---")) return { kind: "removed" };
  if (line.startsWith("+") && !line.startsWith("+++")) return { kind: "added" };
  if (line.startsWith(" ")) return { kind: "context" };
  // "\ No newline at end of file" rides with the hunk without touching either counter; anything else — including
  // an empty line — ends it.
  if (line.startsWith("\\")) return { kind: "meta" };
  return { kind: "break" };
}

function diffRemovedLinesOf(lines: readonly string[]): Set<number> {
  const removed = new Set<number>();
  let oldLeft = 0;
  let newLeft = 0;
  let inHunk = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^diff --git\b/.test(line)) {
      inHunk = false;
      oldLeft = 0;
      newLeft = 0;
      continue;
    }
    const hunk = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
    if (hunk) {
      oldLeft = Number(hunk[2] ?? 1);
      newLeft = Number(hunk[4] ?? 1);
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    const k = hunkLine(line);
    if (k.kind === "break") {
      inHunk = false;
      continue;
    }
    if (k.kind === "meta") continue;
    if (k.kind === "removed") {
      if (oldLeft > 0) {
        removed.add(i);
        oldLeft--;
      } else inHunk = false;
      continue;
    }
    if (k.kind === "added") {
      if (newLeft > 0) newLeft--;
      else inHunk = false;
      continue;
    }
    if (oldLeft > 0) oldLeft--;
    if (newLeft > 0) newLeft--;
  }
  return removed;
}

/** A line shaped like a structured record: JSON text, or enough comma/pipe/aligned columns to read as a row. */
function structuredRecordShape(line: string, recordText: string): boolean {
  return (
    recordText.length > 0 ||
    (line.match(/,/g)?.length ?? 0) >= 4 ||
    (line.match(/\|/g)?.length ?? 0) >= 3 ||
    (line.match(/\S\s{2,}\S/g)?.length ?? 0) >= 3
  );
}

/** The record fields of a line's JSON range, empty when the line sits outside one. */
function recordFieldsOf(ctx: RescueCtx, i: number, range: { start: number; end: number } | null): RecordFields {
  return range ? recordFieldsAt(ctx.lines, ctx.ranges()!, range) : { status: "", subject: "", account: "" };
}

/** `compoundScan`'s per-line test: a responsive structured-record line for the compound's types. */
function compoundResponsiveLine(
  ctx: RescueCtx,
  i: number,
  low: string,
  matchesCompoundSubject: (line: string) => boolean,
): boolean {
  const range = ctx.jsonRecordRange(i);
  const recordText = range?.text ?? "";
  const recordFields = recordFieldsOf(ctx, i, range);
  if (ctx.requiredAccount && recordFields.account && recordFields.account.toLowerCase() !== ctx.requiredAccount)
    return false;
  const lineOverlap = ctx.rescueOverlapCount(ctx.lines[i]!) >= 1;
  const subjectMatched = recordText ? lineOverlap || ctx.rescueOverlapCount(recordFields.subject) >= 1 : lineOverlap;
  if (
    !subjectMatched ||
    !matchesCompoundSubject(recordText || ctx.lines[i]!) ||
    !ctx.lineEligible(i, low) ||
    (!ctx.wantsResolution && staleRecordStatus(recordFields.status.toLowerCase()))
  )
    return false;
  return (
    structuredRecordShape(ctx.lines[i]!, recordText) &&
    ctx.statusTypes.some((type) => responsiveType(type, low, ctx.lines[i]!))
  );
}

/** `compoundCompleteness`'s scan: the responsive structured-record lines, then the model's own valid selections. */
function compoundScan(
  ctx: RescueCtx,
  compoundActive: boolean,
  matchesCompoundSubject: (line: string) => boolean,
): number[] {
  const matches: number[] = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    if (!compoundActive) break;
    if (compoundResponsiveLine(ctx, i, ctx.normOf(i), matchesCompoundSubject)) matches.push(i);
  }
  // Uniqueness binds at record granularity, not line granularity: a compound JSON answer naturally matches
  // both its contact and its deadline line, and those are one answer, not competing evidence. Competing
  // records still cancel the rescue exactly as competing rows do for CSV and aligned tables.
  // Partial selections seed the grouping directly: the model may have picked a responsive line whose
  // scan filters (subject overlap, host or temporal cues) differ from the rescue's, but it still belongs
  // to the record its completeness is judged against.
  if (compoundActive)
    for (const c of ctx.chosen) {
      if (matches.includes(c)) continue;
      if (ctx.statusTypes.some((type) => ctx.validCover(c, type))) matches.push(c);
    }
  return matches;
}

/** One demanded type's cover line inside a group record's span, or -1 when the record cannot cover it. */
function findCoverLine(
  ctx: RescueCtx,
  type: string,
  range: { text: string; start: number; end: number },
  groupKey: number,
): number {
  for (let li = range.start + 1; li < range.end; li++) {
    const coverLow = normText(ctx.lines[li]!);
    if (!responsiveType(type, coverLow, ctx.lines[li]!) || !ctx.lineEligible(li, coverLow)) continue;
    const coverRange = ctx.jsonRecordRange(li);
    if (!coverRange) continue;
    // The scan range spans nested arrays too, but a deadline inside an arrayed sub-record belongs
    // to that sub-record, not to the group record — apply the same array-boundary rule as grouping.
    if (groupKey >= 0 && mergeKeyOf(ctx.ranges(), coverRange.start, groupKey) < 0) continue;
    const coverFields = recordFieldsAt(ctx.lines, ctx.ranges()!, coverRange);
    if (!ctx.wantsResolution && staleRecordStatus(coverFields.status)) continue;
    if (ctx.requiredAccount && coverFields.account && coverFields.account.toLowerCase() !== ctx.requiredAccount)
      continue;
    return li;
  }
  return -1;
}

/**
 * `compoundCompleteness`'s completion of one record group: emit every demanded type's line, or drop the partial
 * selection when the record cannot answer the whole question.
 */
function completeCompoundGroup(
  ctx: RescueCtx,
  groupKey: number,
  groupMatches: number[],
  range: { text: string; start: number; end: number } | null,
  compoundActive: boolean,
): void {
  // Compound questions need every requested type in the output, not just somewhere in the record: a contact
  // line whose record also holds the deadline elsewhere must emit that deadline line or fail open rather
  // than answer half the question.
  const emit = new Set(groupMatches);
  let complete = true;
  for (const type of ctx.statusTypes) {
    if ([...emit].some((li) => ctx.validCover(li, type))) continue;
    const cover = range ? findCoverLine(ctx, type, range, groupKey) : -1;
    if (cover < 0) {
      complete = false;
      break;
    }
    emit.add(cover);
  }
  if (complete) {
    for (const x of emit) ctx.add(x);
    return;
  }
  if (!ctx.chosen.size || !compoundActive || groupKey < 0) return;
  // An incompletable record-anchored compound must not answer half the question: drop the partial
  // lines the model selected from this record and let the fail-open/null machinery decide.
  for (const x of [...ctx.chosen]) {
    if (groupMatches.includes(x) || (range && x > range.start && x < range.end)) {
      ctx.remove(x);
      ctx.suppressed.add(x);
    }
  }
}

/** `compoundCompleteness`'s grouping: matches merged into one answer at their nearest common record ancestor. */
function groupByRecord(ctx: RescueCtx, matches: number[]): Map<number, number[]> {
  const mergeKey = (a: number, b: number): number => mergeKeyOf(ctx.ranges(), a, b);
  const groups = new Map<number, number[]>();
  for (const m of matches) {
    let key = ctx.jsonRecordRange(m)?.start ?? -(m + 1);
    if (key >= 0) {
      for (const existing of [...groups.keys()]) {
        if (existing < 0) continue;
        const mergedKey = mergeKey(existing, key);
        if (mergedKey >= 0) {
          const merged = groups.get(existing)!;
          groups.delete(existing);
          groups.set(mergedKey, merged);
          key = mergedKey;
          break;
        }
      }
    }
    const group = groups.get(key);
    if (group) group.push(m);
    else groups.set(key, [m]);
  }
  return groups;
}

/** The chain of JSON object ancestors of a line, bounded at depth 8 (see `filter`'s grouping). */
function objectChainOf(ranges: JsonRanges, obj: number): number[] {
  const chain: number[] = [];
  for (let depth = 0; obj >= 0 && depth < 8; depth++) {
    chain.push(obj);
    obj = ranges.inner[obj] ?? -1;
  }
  return chain;
}

/**
 * The nearest common ancestor two record keys merge at, or -1 when the merge would cross an array boundary
 * (see `filter`'s grouping rule).
 */
function mergeKeyOf(ranges: JsonRanges | null, a: number, b: number): number {
  if (a < 0 || b < 0 || !ranges) return -1;
  const chainA = objectChainOf(ranges, a);
  const chainB = new Set(objectChainOf(ranges, b));
  const shared = chainA.find((x) => chainB.has(x));
  if (shared === undefined) return -1;
  const depth = ranges.arrayDepth.get(shared) ?? -1;
  if ((ranges.arrayDepth.get(a) ?? -1) !== depth || (ranges.arrayDepth.get(b) ?? -1) !== depth) return -1;
  return shared;
}

/** A record key's full text span, cached on the ranges object the scan already memoizes through. */
function recordRangeOf(
  lines: string[],
  ranges: JsonRanges | null,
  key: number,
): { text: string; start: number; end: number } | null {
  if (key < 0 || !ranges) return null;
  const end = ranges.endByStart.get(key);
  if (end === undefined || end <= key) return null;
  let text = ranges.textByStart.get(key);
  if (text === undefined) {
    text = lines.slice(key, end + 1).join("\n");
    ranges.textByStart.set(key, text);
  }
  return { text, start: key, end };
}

/** `filter`'s compound-completeness pass: type-incomplete selections enter record-bound completion. */
function compoundCompleteness(ctx: RescueCtx): void {
  if (!ctx.statusTypes.length || (ctx.chosen.size && ctx.statusTypes.length < 2)) return;
  {
    const compoundSubjects = new Set(
      (ctx.intent.toLowerCase().match(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b/g) ?? []).filter((x) => x.length > 4),
    );
    const matchesCompoundSubject = (line: string): boolean => {
      if (!compoundSubjects.size) return true;
      const rawLow = line.toLowerCase();
      const normalized = normText(line);
      for (const subject of compoundSubjects) {
        if (compoundTermMatches(rawLow, subject) || compoundTermMatches(normalized, subject.replaceAll("-", " ")))
          return true;
      }
      return false;
    };
    // Type coverage counts only valid answers: a stale or rejected line the model trusted does not satisfy
    // its part of a compound question, so the completion machinery still engages.
    const chosenTypeCover = new Set<string>();
    for (const c of ctx.chosen)
      for (const type of ctx.statusTypes) if (ctx.validCover(c, type)) chosenTypeCover.add(type);
    const compoundActive =
      !ctx.chosen.size || (ctx.statusTypes.length >= 2 && ctx.statusTypes.some((type) => !chosenTypeCover.has(type)));
    const matches: number[] = compoundScan(ctx, compoundActive, matchesCompoundSubject);
    // Matches merge into one answer at their nearest common ancestor, provided the merge never crosses an
    // array boundary: a contact in metadata and a deadline in a dates object of the same record share the
    // record at one array level, while sibling records only meet above the array that separates them — even
    // when a response wrapper carries its own status field.
    const recordRangeAt = (key: number): { text: string; start: number; end: number } | null =>
      recordRangeOf(ctx.lines, ctx.ranges(), key);
    const groups = groupByRecord(ctx, matches);
    if (groups.size === 1) {
      const groupKey = groups.keys().next().value!;
      const groupMatches = groups.values().next().value!;
      const rescued = groupMatches[0]!;
      const range = groupKey >= 0 ? recordRangeAt(groupKey) : ctx.jsonRecordRange(rescued);
      // Compound questions need every requested type in the output, not just somewhere in the record: a contact
      // line whose record also holds the deadline elsewhere must emit that deadline line or fail open rather
      // than answer half the question.
      completeCompoundGroup(ctx, groupKey, groupMatches, range, compoundActive);
    }
    // Independently of grouping, a model-selected line that is responsive to a demanded type but invalid as
    // coverage — a closed renewal, another subject's nested record, an arrayed sub-record — is not evidence for
    // this query. It only survives typechecking because cue types look alike in isolation, so veto it here.
    if (compoundActive) {
      for (const x of [...ctx.chosen]) {
        const xlow = ctx.normOf(x);
        if (
          ctx.statusTypes.some((type) => responsiveType(type, xlow, ctx.lines[x]!)) &&
          !ctx.statusTypes.some((type) => ctx.validCover(x, type))
        ) {
          ctx.remove(x);
          ctx.suppressed.add(x);
        }
      }
    }
  }
}

/** `filter`'s repetition rescue: a unique row echoing the same reference/date/amount in metadata and prose. */
function repetitionRescue(ctx: RescueCtx): void {
  if (ctx.chosen.size) return;
  const answerTypes = ["reference", "deadline", "cost", "version", "owner"].filter((x) => ctx.qtypes.has(x));
  if (!answerTypes.length) return;
  const matches: number[] = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    if (ctx.rescueOverlapCount(ctx.lines[i]!) < 1 || ctx.wrongContextOrTime(i)) continue;
    if (answerTypes.some((type) => repeatedTypeValue(type, ctx.lines[i]!))) matches.push(i);
  }
  if (matches.length === 1) ctx.add(matches[0]!);
}

/** `filter`'s ownership rescue: a unique role-bearing answer to a who/owner question. */
function ownershipRescue(ctx: RescueCtx): void {
  const personQuery = /\b(who|contact|owner|organis\w*|reply to|chase)\b/.test(ctx.queryNorm);
  const ownerRe =
    /\b(?:[A-Z][A-Za-z'-]+\s+){1,3}(?:owns|leads|manages|is responsible for)\b|\b(?:owner|contact|maintainer)\s+(?:is|:)\s+(?:[A-Z][A-Za-z'-]+\s+){1,3}\b/;
  if (!personQuery || [...ctx.chosen].some((i) => ownerRe.test(ctx.lines[i]!))) return;
  const owners: number[] = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    if (
      ownerRe.test(ctx.lines[i]!) &&
      (ctx.hasQueryBigram(ctx.lines[i]!) || ctx.rescueOverlapCount(ctx.lines[i]!) >= 2) &&
      !ctx.wrongContext(i) &&
      !ctx.envMismatchText(ctx.lines[i]!)
    )
      owners.push(i);
  }
  if (owners.length === 1) ctx.add(owners[0]!);
}

/** `filter`'s resolution rescue: a unique resolved/fixed line for an error query that wants resolution. */
function resolutionRescue(ctx: RescueCtx): void {
  if (ctx.chosen.size || !ctx.wantsResolution || !ctx.qtypes.has("error")) return;
  const matches: number[] = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    if (
      ctx.rescueOverlapCount(ctx.lines[i]!) >= 1 &&
      /\b(resolved|fixed|cleared)\b|no longer affects/.test(ctx.normOf(i)) &&
      !ctx.wrongContext(i)
    )
      matches.push(i);
  }
  if (matches.length === 1) ctx.add(matches[0]!);
}

/** `filter`'s dominant-evidence rescue: a strongly dominant line carrying exact lexical evidence. */
/** Whether the best evidence line carries a concrete answer of the type the question asks for:
 * a numeric value, a typed value, or — for person questions — a capitalized full name. */
function carriesTypedAnswer(ctx: RescueCtx, best: number): boolean {
  const personQuery = /\b(who|contact|owner|organis\w*|reply to|chase)\b/.test(ctx.queryNorm);
  NUM.lastIndex = 0;
  if (ctx.numericTypeQuery && NUM.test(ctx.lines[best]!)) return true;
  for (const type of ctx.lineTypes(best)) {
    if (ctx.qtypes.has(type) && concreteTypeValue(type, ctx.lines[best]!)) return true;
  }
  return personQuery && /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/.test(ctx.lines[best]!);
}

/** Hyphenated compound subjects of the question, length five or more. */
function lexicalCompoundsOf(ctx: RescueCtx): Set<string> {
  return new Set(
    (`${ctx.intent} ${ctx.args}`.toLowerCase().match(new RegExp("[a-z0-9]+(?:-[a-z0-9]+)+", "g")) ?? []).filter(
      (x) => x.length > 4,
    ),
  );
}

/** Alias-widened renderings of a compound's words: ops compounds hide behind their abbreviations —
 * the database host lives at DB_HOST, so "database host" must also try "db host". Same-direction
 * widening only — more evidence passes the subject gate, never less. */
function compoundVariants(words: string[]): string[] {
  const variants = (prefix: string, rest: string[]): string[] => {
    if (!rest.length) return [prefix.trim()];
    const w = rest[0]!;
    const out: string[] = [];
    for (const form of new Set([w, TOKEN_ALIASES[w] ?? w])) {
      for (const tail of variants(`${prefix} ${form}`, rest.slice(1))) out.push(tail);
    }
    return out;
  };
  return variants("", words);
}

/** Whether a line binds the question's compound subjects whole: a line matching only one part of
 * "search-api" is about a different service, however many other query terms it repeats. */
function compoundSubjectOk(line: string, lexicalCompounds: ReadonlySet<string>): boolean {
  if (!lexicalCompounds.size) return true;
  const rawLow = line.toLowerCase();
  const normalized = normText(line);
  for (const subject of lexicalCompounds) {
    if (compoundTermMatches(rawLow, subject) || compoundTermMatches(normalized, subject.replaceAll("-", " ")))
      return true;
    for (const variant of compoundVariants(subject.replaceAll("-", " ").split(" "))) {
      if (variant !== subject && compoundTermMatches(normalized, variant)) return true;
    }
  }
  return false;
}

function dominantEvidenceRescue(ctx: RescueCtx): void {
  if (!(!ctx.chosen.size && ctx.evidenceOrder.length)) return;
  const best = ctx.evidenceOrder[0]!;
  const second = ctx.evidenceOrder.length > 1 ? ctx.utility[ctx.evidenceOrder[1]!]! : -1e9;
  const responsiveAnswer = carriesTypedAnswer(ctx, best);
  const calibratedShift = ctx.utility[best]! > ctx.threshold - 8 && ctx.utility[best]! - second > 4;
  const rendererShift =
    responsiveAnswer &&
    ctx.hasQueryBigram(ctx.lines[best]!) &&
    ctx.utility[best]! > ctx.threshold - 16 &&
    ctx.utility[best]! - second > 0.5;
  if (
    (calibratedShift || rendererShift) &&
    (ctx.hasQueryBigram(ctx.lines[best]!) || ctx.rescueOverlapCount(ctx.lines[best]!) >= 2) &&
    !ctx.staleParent(best) &&
    !ctx.explicitStale(best) &&
    !ctx.hostMismatchAt(best) &&
    !ctx.typedEvidenceMissing(best) &&
    !ctx.temporalMismatchAt(best)
  )
    ctx.add(best);
  // Renderer shift can invert the ctx.utility ranking itself: a line carrying the query's exact content bigram or
  // multiple content terms is the answer however the scalar scores order, provided the lexical dominance is
  // unique — ties and competing overlap mean the output genuinely does not resolve the query.
  const lexicalCompounds = lexicalCompoundsOf(ctx);
  const lexicalCandidates = ctx.evidenceOrder.filter(
    (i) =>
      (ctx.hasQueryBigram(ctx.lines[i]!) || ctx.rescueOverlapCount(ctx.lines[i]!) >= 2) &&
      compoundSubjectOk(ctx.lines[i]!, lexicalCompounds) &&
      !ctx.unusableEvidence(i) &&
      ctx.utility[i]! > ctx.threshold - 16,
  );
  if (lexicalCandidates.length !== 1) return;
  const lex = lexicalCandidates[0]!;
  const lexOverlap = ctx.rescueOverlapCount(ctx.lines[lex]!);
  const dominated = ctx.evidenceOrder.every(
    (i) => i === lex || ctx.rescueOverlapCount(ctx.lines[i]!) * 2 <= lexOverlap,
  );
  // Rescue is additive, not last-ditch: when the model's noise lottery elevates config-shaped boilerplate
  // beside a missing answer, the answer must still be force-included — worst case is extra bytes beside the
  // evidence, never its absence.
  if (dominated) ctx.add(lex);
}

/**
 * The shared state of one `filter` evaluation's rescue passes: the scored lines, the selection being built,
 * and the closures that mutate it. Assembled once per call so each pass can live outside `filter`'s body.
 */
interface RescueCtx {
  readonly lines: string[];
  readonly intent: string;
  readonly args: string;
  readonly utility: Float64Array;
  readonly chosen: Set<number>;
  readonly qtypes: ReadonlySet<string>;
  readonly queryNorm: string;
  readonly numericTypeQuery: boolean;
  readonly evidenceOrder: readonly number[];
  readonly threshold: number;
  readonly add: (i: number, required?: boolean) => boolean;
  readonly lineTypes: (i: number) => Set<string>;
  readonly explicitStale: (i: number) => boolean;
  readonly staleParent: (i: number) => boolean;
  readonly hostMismatchAt: (i: number) => boolean;
  readonly temporalMismatchAt: (i: number) => boolean;
  readonly typedEvidenceMissing: (i: number) => boolean;
  readonly unusableEvidence: (i: number) => boolean;
  readonly hasQueryBigram: (line: string) => boolean;
  readonly rescueOverlapCount: (line: string) => number;
  readonly wrongContext: (i: number) => boolean;
  readonly envMismatchText: (line: string) => boolean;
  readonly wantsResolution: boolean;
  readonly normOf: (i: number) => string;
  readonly wrongContextOrTime: (i: number) => boolean;
  readonly statusTypes: readonly string[];
  readonly requiredAccount: string;
  readonly suppressed: Set<number>;
  readonly remove: (i: number) => void;
  readonly validCover: (li: number, type: string) => boolean;
  readonly lineEligible: (i: number, low: string) => boolean;
  readonly jsonRecordRange: (i: number) => { text: string; start: number; end: number } | null;
  readonly ranges: () => JsonRanges | null;
  readonly queryEnv: string | null;
  readonly strictOverlapCount: (line: string) => number;
  readonly denseAll: readonly number[];
  readonly selectionTokenSet: (text: string) => Set<string>;
  readonly relevantTypeValue: (type: string, line: string) => boolean;
  readonly rescueTokens: ReadonlySet<string>;
  readonly order: readonly number[];
  readonly overlapCount: (line: string) => number;
  readonly parentIndex: readonly number[];
  readonly queryEnvs: ReadonlySet<string>;
  readonly citationLine: (i: number) => boolean;
  readonly wantsHistorical: boolean;
  readonly standaloneTok: (x: string) => boolean;
  readonly refinedLine: (i: number) => string;
  readonly structurallyAdded: Set<number>;
  readonly certify: (i: number) => void;
  readonly certifyRows: (rows: Iterable<number>) => void;
  readonly certifyBounded: (rows: readonly number[], max: number, min?: number) => boolean;
  readonly certifyRequired: (i: number) => void;
  readonly scanRows: (test: (line: string, i: number) => boolean, start?: number, end?: number) => number[];
  readonly pathEvidence: readonly { line: string; i: number }[];
  readonly wrongTimeOrHost: (i: number) => boolean;
}

/** A retrieval call's query text: the `query`, `q`, or `question` argument, when it parses as one. */
function retrievalQueryOf(args: string): string {
  try {
    const parsed = JSON.parse(args) as { query?: unknown; q?: unknown; question?: unknown };
    if (typeof parsed.query === "string") return parsed.query;
    if (typeof parsed.q === "string") return parsed.q;
    if (typeof parsed.question === "string") return parsed.question;
  } catch {}
  return "";
}

/** One evidence-bearing continuation of a dense retrieval row, bound without pruning other results. */
function bindContinuation(ctx: RescueCtx, row: number): void {
  for (let j = row + 1; j < ctx.lines.length && j <= row + 4; j++) {
    if (!/^\s+\S/.test(ctx.lines[j]!)) break;
    const typed = [...evidenceTypes(ctx.lines[j]!)].some(
      (type) => ctx.qtypes.has(type) && ctx.relevantTypeValue(type, ctx.lines[j]!),
    );
    if (!ctx.wrongContextOrTime(j) && (ctx.rescueOverlapCount(ctx.lines[j]!) >= 1 || typed)) {
      ctx.add(j);
      break;
    }
  }
}

/** The question-form retrieval rescue: rows covering the query's tokens, each with one continuation bound. */
function questionCoverageRescue(
  ctx: RescueCtx,
  scored: readonly { i: number; coverage: number }[],
  retrievalTokens: ReadonlySet<string>,
): void {
  const uncovered = new Set(retrievalTokens);
  const addedRows: number[] = [];
  for (const row of scored) {
    if (row.coverage < 2 || addedRows.length >= 2) break;
    const lt = ctx.selectionTokenSet(ctx.lines[row.i]!);
    let novel = 0;
    for (const token of uncovered) if (lt.has(token)) novel++;
    if (novel < 2 || ctx.explicitStale(row.i) || ctx.hostMismatchAt(row.i) || ctx.temporalMismatchAt(row.i)) continue;
    ctx.add(row.i);
    addedRows.push(row.i);
    for (const token of uncovered) if (lt.has(token)) uncovered.delete(token);
  }
  // A retrieval result's indented body is part of the same item even when it uses a reference or synonym
  // instead of repeating the title. Bind one evidence-bearing continuation without pruning other results:
  // complementary answers in separate items still survive, unlike a single-item direct read.
  for (const row of addedRows) bindContinuation(ctx, row);
}

/** Add the first indented continuation line beneath `start` that `eligible` accepts, scanning at most
 * four rows. The scan ends at the first unindented line either way — continuation is hierarchical. */
function addFirstContinuation(ctx: RescueCtx, start: number, eligible: (j: number) => boolean): void {
  for (let j = start + 1; j < ctx.lines.length && j <= start + 4; j++) {
    if (!/^\s+\S/.test(ctx.lines[j]!)) break;
    if (eligible(j)) {
      ctx.add(j);
      break;
    }
  }
}

/** A uniquely addressed retrieval result binds its item's evidence and drops the other items' selections. */
function uniqueAddressBinding(
  ctx: RescueCtx,
  denseAll: readonly number[],
  scored: readonly { i: number; coverage: number }[],
  retrievalTokens: ReadonlySet<string>,
): void {
  const best = scored[0]!;
  const second = scored[1]?.coverage ?? 0;
  const uniquelyAddressed =
    best.coverage >= 2 &&
    best.coverage > second &&
    (best.coverage >= second + 2 || best.coverage >= retrievalTokens.size - 1);
  if (!uniquelyAddressed || ctx.explicitStale(best.i) || ctx.hostMismatchAt(best.i)) return;
  const ownerOf = (lineIndex: number): number => {
    for (let j = lineIndex; j >= 0; j--) if (denseAll.includes(j)) return j;
    return -1;
  };
  for (const i of [...ctx.chosen]) {
    const owner = ownerOf(i);
    if (owner >= 0 && owner !== best.i) ctx.remove(i);
  }
  ctx.add(best.i);
  addFirstContinuation(
    ctx,
    best.i,
    (j) =>
      !ctx.staleParent(j) &&
      !ctx.explicitStale(j) &&
      !ctx.hostMismatchAt(j) &&
      (ctx.rescueOverlapCount(ctx.lines[j]!) >= 1 || retrievalTokens.size > 0),
  );
}

/** The single-item direct read: the title row and its first evidence-bearing body continuation. */
function singleDenseRescue(ctx: RescueCtx, i: number): void {
  if (!ctx.chosen.size && !ctx.explicitStale(i) && !ctx.hostMismatchAt(i) && ctx.rescueOverlapCount(ctx.lines[i]!) >= 2)
    ctx.add(i);
  // A retrieval title is only a locator. When it is the sole item and clearly matches the request, its immediate
  // indented body is hierarchical evidence rather than an independent low-overlap line; bind at least the first
  // evidence-bearing continuation so the answer is not reduced to the title alone.
  const firstBodyOverlap =
    i + 1 < ctx.lines.length && /^\s+\S/.test(ctx.lines[i + 1]!) ? ctx.rescueOverlapCount(ctx.lines[i + 1]!) : 0;
  if (
    ctx.explicitStale(i) ||
    (ctx.rescueOverlapCount(ctx.lines[i]!) < 2 && !ctx.hasQueryBigram(ctx.lines[i]!) && firstBodyOverlap < 2)
  )
    return;
  addFirstContinuation(
    ctx,
    i,
    (j) =>
      !ctx.wrongContextOrTime(j) &&
      (ctx.rescueOverlapCount(ctx.lines[j]!) >= 1 || evidenceTypes(ctx.lines[j]!).size > 0 || /\d/.test(ctx.lines[j]!)),
  );
}

const FILENAME_TYPE_PATTERNS: Record<string, RegExp> = {
  blocked: /(?:^|[-_.])(blocked|hold|held|stopped|paused|freeze)(?:[-_.]|$)/i,
  deadline: /(?:^|[-_.])(deadline|due|expiry|expires|date)(?:[-_.]|$)|\b\d{4}[-_.]\d{2}[-_.]\d{2}\b/i,
  cost: /(?:^|[-_.])(cost|fee|price|rate|premium)(?:[-_.]|$)/i,
  version: /(?:^|[-_.])(version|revision|release|build|v\d+)(?:[-_.]|$)/i,
  owner: /(?:^|[-_.])(owner|contact|maintainer)(?:[-_.]|$)/i,
  error: /(?:^|[-_.])(error|bug|issue|incident)(?:[-_.]|$)/i,
  config: /(?:^|[-_.])(config|setting|configuration)(?:[-_.]|$)/i,
  reference: /(?:^|[-_.])(reference|identifier|ticket|ref)(?:[-_.]|$)/i,
};

/** `filter`'s file-tree evidence pass. */
/** Type-vocabulary terms an archived-path mention satisfies, per evidence type. */
const ARCHIVED_TYPE_TERMS: Record<string, string> = {
  blocked: "blocked|hold|held|stopped|paused|freeze",
  deadline: "deadline|due|expiry|expires|date",
  cost: "cost|fee|price|rate|premium",
  version: "version|revision|release|build",
  owner: "owner|contact|maintainer",
  error: "error|bug|issue|incident",
  config: "config|setting|configuration",
  reference: "reference|identifier|ticket|ref",
};

/** Path-shaped lines in archive territory: an archive/old/deprecated path segment or prefix. */
function archivedPath(line: string): boolean {
  return /(?:^|\/)(?:archive|archived|old|deprecated)(?:\/|-)/.test(line.trim().toLowerCase());
}

/** Evidence types the question's archive phrasing covers — `archived deadlines` covers deadline only. */
function archivedTypesOf(queryLow: string): Set<string> {
  const out = new Set<string>();
  for (const [type, terms] of Object.entries(ARCHIVED_TYPE_TERMS)) {
    const re = new RegExp(`\\b(?:archive|archived)\\b[^.\\n]{0,45}\\b(?:${terms})\\b`);
    if (re.test(queryLow)) out.add(type);
  }
  return out;
}

/** Subject-matching filename evidence rows for one type pattern, best first. Archive phrasing gates
 * here: a question asking for archived deadlines accepts archive-path rows only, and one not asking
 * rejects them unless it wants historical evidence. */
function filenameTypeMatches(
  ctx: RescueCtx,
  re: RegExp,
  type: string,
  subjectTokens: ReadonlySet<string>,
): { i: number; subjects: number }[] {
  const queryLow = normText(`${ctx.intent} ${ctx.args}`);
  const wantsArchived = /\b(?:archive|archived)\b/.test(queryLow);
  const archivedTypes = archivedTypesOf(queryLow);
  const archiveRequirement = wantsArchived && (archivedTypes.has(type) || archivedTypes.size === 0);
  const matches: { i: number; subjects: number }[] = [];
  for (const { line, i } of ctx.pathEvidence) {
    if (
      !re.test(line) ||
      (archiveRequirement ? !archivedPath(line) : (wantsArchived || !ctx.wantsHistorical) && archivedPath(line)) ||
      ctx.wrongTimeOrHost(i)
    )
      continue;
    const lt = ctx.selectionTokenSet(line);
    let subjects = 0;
    for (const token of subjectTokens) if (lt.has(token)) subjects++;
    if (subjects) matches.push({ i, subjects });
  }
  matches.sort((a, b) => b.subjects - a.subjects || ctx.utility[b.i]! - ctx.utility[a.i]!);
  return matches;
}

function fileTreeEvidenceRescue(ctx: RescueCtx): void {
  if (!(ctx.pathEvidence.length >= 6)) return;
  const subjectTokens = new Set(
    [...ctx.rescueTokens].filter((x) => !FILETREE_TYPE_VOCABULARY.has(x) && !/^\d+$/.test(x)),
  );
  const filenameWinners = new Set<number>();
  for (const [type, re] of Object.entries(FILENAME_TYPE_PATTERNS)) {
    if (!ctx.qtypes.has(type)) continue;
    const matches = filenameTypeMatches(ctx, re, type, subjectTokens);
    if (!matches.length) return;
    const best = matches[0]!;
    if (best.subjects > (matches[1]?.subjects ?? 0) || matches.length === 1) {
      const pathIndexes = new Set(ctx.pathEvidence.map((x) => x.i));
      for (const i of [...ctx.chosen]) if (i !== best.i && pathIndexes.has(i) && !filenameWinners.has(i)) ctx.remove(i);
      ctx.add(best.i);
      filenameWinners.add(best.i);
    }
  }
}

/** `filter`'s tree-veto pass. */
function treeTypeVeto(ctx: RescueCtx): void {
  if (!(ctx.pathEvidence.length >= 6)) return;
  const requestedFileTypes = Object.entries(FILENAME_TYPE_PATTERNS).filter(([type]) => ctx.qtypes.has(type));
  if (requestedFileTypes.length) {
    const treeLine = (line: string): boolean => /^\s*\/?(?:[\w.-]+\/)+[\w.-]+\/?\s*$/.test(line);
    const configSubjectRequest = requestedFileTypes.length === 1 && requestedFileTypes[0]![0] === "config";
    for (const i of [...ctx.chosen]) {
      if (!treeLine(ctx.lines[i]!)) continue;
      const typed = requestedFileTypes.some(([, re]) => re.test(ctx.lines[i]!));
      const configSubject =
        configSubjectRequest &&
        /\.[a-z0-9]+\s*$/i.test(ctx.lines[i]!.trim()) &&
        ctx.rescueOverlapCount(ctx.lines[i]!) >= 1;
      if (!typed && !configSubject) ctx.remove(i);
    }
  }
}

/** `filter`'s multipart-failure guard. */
/** Whether line `i` is an actionable failure binding one of the question's compound subjects.
 * Actionable means: type-matching, not stale-parented (a mixed current/archived parent excuses), not
 * wrong-context, and not negated or resolved. */
function actionableFailureLine(ctx: RescueCtx, i: number, compoundSubjects: string[]): boolean {
  const low = ctx.normOf(i);
  const parent = ctx.parentIndex[i]!;
  const mixedCurrentArchiveParent =
    parent >= 0 &&
    /\bcurrent\b/.test(ctx.lines[parent]!.toLowerCase()) &&
    /\barchived\b/.test(ctx.lines[parent]!.toLowerCase());
  const typeMatch =
    (ctx.qtypes.has("error") && ctx.lineTypes(i).has("error")) ||
    (ctx.qtypes.has("blocked") && ctx.lineTypes(i).has("blocked"));
  if (!typeMatch || (ctx.staleParent(i) && !mixedCurrentArchiveParent) || ctx.wrongTimeOrHost(i)) return false;
  if (
    (ctx.qtypes.has("error") && negatedFailureText(low)) ||
    (!ctx.wantsResolution && /\b(inactive|resolved|closed)\b|no longer affects/.test(low))
  )
    return false;
  return compoundSubjects.some(
    (subject) => compoundTermMatches(ctx.lines[i]!, subject) || compoundTermMatches(low, subject.replaceAll("-", " ")),
  );
}

/** Whether an actionable failure line binding the question's compound subjects sits outside the
 * current selection. */
function uncoveredActionableFailure(ctx: RescueCtx, compoundSubjects: string[]): boolean {
  let uncovered = false;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (!actionableFailureLine(ctx, i, compoundSubjects)) continue;
    if (ctx.chosen.has(i)) return false;
    uncovered = true;
  }
  return uncovered;
}

function multipartFailureGuard(ctx: RescueCtx): void {
  const multipartFailureQuery =
    (ctx.qtypes.has("error") || ctx.qtypes.has("blocked")) &&
    ["deadline", "cost", "reference", "location", "owner", "version", "threshold", "config", "status"].some((x) =>
      ctx.qtypes.has(x),
    );
  if (!(ctx.chosen.size && multipartFailureQuery)) return;
  const compoundSubjects = ctx.intent.toLowerCase().match(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b/g) ?? [];
  if (uncoveredActionableFailure(ctx, compoundSubjects)) for (const i of [...ctx.chosen]) ctx.remove(i);
}

/** `filter`'s multi-environment coverage guard. */
function envCoverageGuard(ctx: RescueCtx): void {
  if (!(ctx.queryEnvs.size >= 2 && ctx.chosen.size)) return;
  const coveredEnvs = new Set<string>();
  const envLines: number[] = [];
  for (const x of ctx.chosen) {
    const xlow = ` ${normText(ctx.lines[x]!.replace(/[\w.-]*[._]test\.[a-z0-9]+/gi, " "))} `;
    const lineEnvs = lineEnvsOf(xlow);
    if (!lineEnvs.size) continue;
    envLines.push(x);
    for (const le of lineEnvs) if (ctx.queryEnvs.has(le)) coveredEnvs.add(le);
  }
  const incomplete = [...ctx.queryEnvs].some((env) => !coveredEnvs.has(env));
  if (!incomplete) return;
  for (const x of envLines) {
    ctx.remove(x);
    ctx.suppressed.add(x);
  }
}

/** `filter`'s key=value rescue. */
function keyValueRescue(ctx: RescueCtx): void {
  const kv = ctx.lines.map((l) => /^\s*([A-Za-z_][\w.]*)\s*=\s*(\S.*)?$/.exec(l ?? ""));
  const kvCount = kv.filter(Boolean).length;
  const nonEmpty = ctx.lines.filter((l) => (l ?? "").trim()).length;
  if (!(nonEmpty >= 4 && kvCount / nonEmpty >= 0.6)) return;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (!kv[i]) continue;
    const keyTokens = new Set(
      (kv[i]![1] ?? "")
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter(Boolean),
    );
    const keyOverlap = countTokenOverlap(keyTokens, ctx.rescueTokens);
    // Required insertion: the noise lottery otherwise fills the line budget with score-positive junk
    // before the answer key can be added — exactly the failure this pass exists to reverse.
    if (keyOverlap >= 1 && keyTokens.size <= 6) ctx.add(i, true);
  }
}

/** Bracket balance of a line's code, quote-aware: both quote kinds are string delimiters in yaml —
 * a bracket inside either is data, never structure, so a single-quoted `}` miscounted as a closer
 * ends the flow early and exposes its remaining fields as the enclosing mapping's own settings. */
function bracketDelta(t: string): number {
  let d = 0;
  let quote = "";
  for (const ch of t) {
    if (quote) {
      if (ch === quote) quote = "";
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[") d++;
    else if (ch === "}" || ch === "]") d--;
  }
  return d;
}

/** Mutable scan state of the yaml structure walk. */
interface YamlScanState {
  scalarIndent: number;
  flowIndent: number;
  flowDepth: number;
  stack: { ind: number; line: number }[];
}

function yamlScanLine(
  lines: string[],
  i: number,
  yamlKey: (RegExpExecArray | null)[],
  ancestors: number[][],
  st: YamlScanState,
): void {
  const rawInd = /^ */.exec(lines[i]!)![0].length;
  if (st.scalarIndent >= 0) {
    if ((lines[i] ?? "").trim() && rawInd > st.scalarIndent) {
      yamlKey[i] = null;
      return;
    }
    st.scalarIndent = -1;
  }
  if (/^\s*(---|\.\.\.)\s*$/.test(lines[i] ?? "")) {
    st.stack.length = 0;
    yamlKey[i] = null;
    return;
  }
  if (st.flowIndent >= 0) {
    // The closer often shares its line with the final value (`retries: 3}`) — only the bracket
    // balance matters, or the flow state leaks and swallows every mapping key after it.
    const flowCode = (lines[i] ?? "").replace(/\s+#.*$/, "");
    yamlKey[i] = null;
    st.flowDepth += bracketDelta(flowCode);
    if (st.flowDepth <= 0 || !(lines[i] ?? "").trim()) {
      st.flowIndent = -1;
      st.flowDepth = 0;
    }
    return;
  }
  if (!yamlKey[i]) return;
  const ind = rawInd;
  while (st.stack.length && st.stack[st.stack.length - 1]!.ind >= ind) st.stack.pop();
  ancestors[i] = st.stack.map((s) => s.line);
  st.stack.push({ ind, line: i });
  // The scalar opener is syntax, so it is tested on the line's code part only: a trailing comment
  // that itself ends in `: |` ("payment:  # override: |") is prose about the mapping, and reading it
  // as an opener swallows the mapping's real children into pretend scalar text.
  const codePart = (lines[i] ?? "").replace(/\s+#.*$/, "");
  if (/:\s*[|>][+-]?\s*$/.test(codePart)) st.scalarIndent = ind;
  else if (/:\s*[\{\[][^\}\]]*$/.test(codePart)) {
    st.flowIndent = ind;
    st.flowDepth = bracketDelta(codePart);
  }
}

function scanYamlLines(lines: string[], yamlKey: (RegExpExecArray | null)[], ancestors: number[][]): void {
  const st: YamlScanState = { scalarIndent: -1, flowIndent: -1, flowDepth: 0, stack: [] };
  for (let i = 0; i < lines.length; i++) yamlScanLine(lines, i, yamlKey, ancestors, st);
}

/** Yaml key/ancestry structure of a predominantly-yaml document, or null when the document is not
 * yaml-shaped. The scan tracks block scalars, flow collections and document separators so only real
 * mapping keys bind. */
function yamlStructure(lines: string[]): {
  yamlKey: (RegExpExecArray | null)[];
  ancestors: number[][];
} | null {
  const yamlKeyRaw = lines.map((l) => /^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*:/.exec(l ?? ""));
  const yamlKey = yamlKeyRaw.map((m) => {
    if (!m) return null;
    return [m[0], m[1] ?? m[2] ?? m[3] ?? ""] as unknown as RegExpExecArray;
  });
  const nonEmpty = lines.filter((l) => {
    const t = (l ?? "").trim();
    return t && !t.startsWith("#");
  }).length;
  const yamlCount = lines.filter((l, i) => yamlKey[i] && (l ?? "").trim() && !(l ?? "").trim().startsWith("#")).length;
  // Pretty-printed JSON is not yaml however much its quoted properties parse as keys: the JSON passes
  // own record binding and subject filtering there, and yaml pruning inside a JSON document can outrank
  // and discard the answer value. Brace structure is the tell — any line that is only brackets means the
  // document is JSON-shaped and this pass stays out.
  // JSON-shaped means the document IS JSON, not that it contains a brace: a yaml file with a multiline
  // flow mapping (`addrs: {` wrapping to a lone `}` line) is still yaml and still needs its bindings.
  // The precise tell is the document opening on a brace or bracket — pretty-printed JSON always does.
  // Lone brackets, not leading characters: a document opening `[INFO]` line or a wrapped flow mapping's
  // braces are not JSON structure, but HTTP headers in front of a JSON body must not shield the body
  // either. Pretty-printed JSON always has a bracket alone on its line at both ends of the document.
  const loneOpen = lines.some((l) => /^\s*[\{\[]\s*$/.test(l ?? ""));
  const loneClose = lines.some((l) => /^\s*[\}\]]\s*,?\s*$/.test(l ?? ""));
  const jsonShaped = loneOpen && loneClose;
  if (!(nonEmpty >= 4 && yamlCount / nonEmpty >= 0.5 && !jsonShaped)) return null;
  // Ancestor keys by indentation: a key line at indent d is the parent of deeper keys until the indent
  // returns to d or less.
  const ancestors: number[][] = lines.map(() => []);
  scanYamlLines(lines, yamlKey, ancestors);
  return { yamlKey, ancestors };
}

/** `filter`'s YAML-mapping rescue. */
function yamlMappingRescue(ctx: RescueCtx): void {
  // Keys may be quoted ("cache": is the same mapping as cache:) — an unquoted mapping otherwise absorbs
  // the quoted sibling's children into its own ancestry. Document separators reset the ancestry stack:
  // a key in the next document has no parent in this one.
  const ys = yamlStructure(ctx.lines);
  if (!ys) return;
  const { yamlKey, ancestors } = ys;
  // Question-only tokens: ctx.rescueTokens folds the tool arguments in, and a filename naming another
  // mapping (cache-config.yaml) must not credit that mapping with words the question never asked —
  // the filename's subject relevance is real for retrieval, but inside precise key structure it only
  // inflates sibling mappings past the requested one.
  const yamlQuestionTokens = new Set(
    [...ctx.selectionTokenSet(ctx.intent)].filter((x) => x.length > 3 && !GENERIC_RESCUE_WORDS.has(x)),
  );
  // Binding completion: any selected field line keeps its ancestor keys with it, so a bare `timeout: 2s`
  // is never disembodied from the `cache:` mapping it answers inside.
  for (const i of [...ctx.chosen]) {
    if (!yamlKey[i]) continue;
    for (const a of ancestors[i]!) ctx.add(a, true);
  }
  const overlapCount = (i: number): number => {
    const toks = new Set<string>();
    for (const j of [i, ...ancestors[i]!]) {
      for (const tok of (yamlKey[j]![1] ?? "").toLowerCase().split(/[^a-z0-9]+/)) if (tok) toks.add(tok);
    }
    let n = 0;
    for (const q of yamlQuestionTokens) {
      if (tokenHit(toks, q)) n++;
    }
    return n;
  };
  // Path-aware insertion: a leaf key answers through its full path (`payment` + `timeout`), so overlap
  // counts the ancestor keys' tokens too — the exact structural signal the hash lottery cannot see.
  for (let i = 0; i < ctx.lines.length; i++) {
    if (!yamlKey[i]) continue;
    // Type-independent counting, deliberate and scoped to this pass: the question's subject is often
    // itself type vocabulary ("payment" is payment-type), which blinds type-filtered subject matching
    // to exactly the binding that matters. Inside a predominantly-yaml mapping a key path is precise
    // structure, so every question token counts — the noise risk the type filter exists for does not
    // apply to literal key names.
    const overlap = overlapCount(i);
    if (overlap >= 2) {
      ctx.add(i, true);
      for (const a of ancestors[i]!) ctx.add(a, true);
    }
  }
  // Completion made every selected field attributable, so the cross-subject discipline applies exactly
  // as it does for JSON records — with one yaml-specific sharpening. The question's subject is often a
  // type word itself ("payment" is payment-type vocabulary), so type-filtered subject tokens cannot
  // separate `payment: timeout:` from `cache: timeout:`. Key paths are precise structure though: rank
  // every selected leaf by its full-token path overlap, and when the best paths bind strictly more of
  // the question than the rest, the rest are same-type decoys from other mappings. Removal is strictly
  // conditional on a strictly-better positive match surviving, and the keep set closes under ancestry
  // first because a binding key never carries the leaf's type vocabulary itself.
  // Only value-carrying leaves compete as evidence: a bare mapping key (`payment:`) is binding
  // structure, never a decoy, and pruning it away is exactly the disembodiment this pass exists to fix.
  const selectedFields = [...ctx.chosen].filter(
    (i) => yamlKey[i] && ancestors[i]!.length > 0 && /:\s*\S/.test(ctx.lines[i]!),
  );
  if (!(selectedFields.length > 1)) return;
  const counts = new Map(selectedFields.map((i) => [i, overlapCount(i)]));
  const best = Math.max(...counts.values());
  if (!(best >= 2)) return;
  const keep = new Set<number>();
  for (const [i, n] of counts) {
    if (n < best) continue;
    keep.add(i);
    for (const a of ancestors[i]!) keep.add(a);
  }
  for (const [i, n] of counts) {
    if (n >= best) continue;
    ctx.chosen.delete(i);
    for (const a of ancestors[i]!) if (!keep.has(a)) ctx.chosen.delete(a);
  }
}

/** `filter`'s test-run rescue. */
function testRunRescue(ctx: RescueCtx): void {
  const isResult = ctx.lines.map((l) => /::.+\b(PASSED|FAILED|ERROR|XFAIL|XPASS)\b|^\s*(FAILED|ERROR)\s/.test(l ?? ""));
  const resultCount = isResult.filter(Boolean).length;
  const failWords = /\b(fail|failing|failed|failure|error|broke|broken)\b/.test(ctx.queryNorm);
  if (!(resultCount >= 3 && failWords)) return;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (!isResult[i]) continue;
    if (/\b(FAILED|ERROR)\b/.test(ctx.lines[i]!) && !/\b(PASSED|XFAIL|XPASS)\b/.test(ctx.lines[i]!)) ctx.add(i, true);
  }
  for (let i = 0; i < ctx.lines.length; i++) {
    if (/^=+.*\b\d+ failed\b.*=+\s*$/.test(ctx.lines[i]!)) ctx.add(i, true);
  }
}

/** Three real diagnostic shapes: tsc `file(line,col): error`, the `file:line:col: error` family, and
 * eslint's stylish report — indented `line:col  error` rows grouped under a bare file-path line. */
const DIAG_RE =
  /^[\w.@/\\-]+\.(ts|tsx|js|jsx|mjs|py|go|rs|java|scala|c|cc|cpp|h|hpp|cs|rb|php|swift|kt)\(\d+,\d+\):\s*(error|warning)\b|^\s*[\w.@/\\-]+\.(ts|tsx|js|jsx|mjs|py|go|rs|java|c|cc|cpp|h|hpp|cs|rb|php|swift|kt):\d+:\d+:?\s+(error|warning)\b|^\s+\d+:\d+\s+(error|warning)\b/i;

/** Severity of a diagnostic row, positional never lexical: the word "warning" inside a path like
 * `src/warning.ts` is a filename, so only the keyword captured at the row's own location suffix counts. */
function diagSeverityOf(l: string): "error" | "warning" | null {
  const m = DIAG_RE.exec(l ?? "");
  const sev = m ? (m[2] ?? m[4] ?? m[5]) : undefined;
  return sev ? (sev.toLowerCase() as "error" | "warning") : null;
}

/** Group nearby diagnostic rows into contiguous runs. There is no length cutoff: every diagnostic row
 * is an answer the build printed, and dropping one past any cap is information loss. */
function groupDiagSpans(diagIdx: number[]): [number, number][] {
  const spans: [number, number][] = [];
  let scanStart = diagIdx[0]!;
  let prev = diagIdx[0]!;
  for (let d = 1; d <= diagIdx.length; d++) {
    const cur = d < diagIdx.length ? diagIdx[d]! : -1;
    if (cur >= 0 && cur - prev <= 8) {
      prev = cur;
      continue;
    }
    spans.push([scanStart, prev]);
    if (cur >= 0) {
      scanStart = cur;
      prev = cur;
    }
  }
  return spans;
}

/** Certify one diagnostic run's full span: its project-header label above and the compiler's own
 * indented explanation below, minus opposite-severity rows the question did not ask about. */
/** The project-label row above a diagnostic run: a short label-like line — no sentence punctuation,
 * no diagnostic of its own — is the project header the group belongs to; rows extracted without it
 * answer "which package" with nothing. Bounded so longer noise above the run stays out. */
function diagLabelStart(ctx: RescueCtx, isDiag: boolean[], wantedDiag: boolean[], rowStart: number): number {
  let start = rowStart;
  for (let k = rowStart - 1; k >= 0 && k >= rowStart - 3; k--) {
    const t = (ctx.lines[k] ?? "").trim();
    if (!t || /[.!?;]$/.test(t)) break;
    // An opposite-severity row in between is part of the same report block, not noise — scan past it
    // or the first wanted row of an eslint file block could never reach its path.
    if (isDiag[k] && wantedDiag[k]) break;
    // The length cap keeps prose noise out, but a whitespace-free line is a path — and real build
    // paths are longer than any prose label. Neither shape is a sentence.
    const cap = /\s/.test(t) ? 90 : 200;
    if (t.length > cap) break;
    if (!isDiag[k]) start = k;
  }
  return start;
}

/** The continuation end of a diagnostic run: indented lines beneath the last row are the compiler's
 * own explanation of that error. Bounded; a fresh diagnostic or margin record ends the continuation. */
function diagContinuationEnd(ctx: RescueCtx, isDiag: boolean[], rowEnd: number): number {
  let end = rowEnd;
  for (let k = rowEnd + 1; k < ctx.lines.length && k <= rowEnd + 6; k++) {
    const t = ctx.lines[k] ?? "";
    if (!t.trim() || isDiag[k] || !/^\s+\S/.test(t)) break;
    end = k;
  }
  return end;
}

/** Certify one diagnostic run's full span: its project-header label above and the compiler's own
 * indented explanation below, minus opposite-severity rows the question did not ask about. */
function certifyDiagSpan(
  ctx: RescueCtx,
  isDiag: boolean[],
  wantedDiag: boolean[],
  rowStart: number,
  rowEnd: number,
): void {
  const start = diagLabelStart(ctx, isDiag, wantedDiag, rowStart);
  const end = diagContinuationEnd(ctx, isDiag, rowEnd);
  for (let k = start; k <= end; k++) {
    // Inside the span, an opposite-severity diagnostic is never a label or a continuation: it is a row
    // the question did not ask about, and run inclusion must not smuggle it past the severity gate.
    if (isDiag[k] && !wantedDiag[k]) continue;
    ctx.certifyRequired(k);
  }
}

/** `filter`'s compiler/linter diagnostic rescue. */
function compilerDiagnosticRescue(ctx: RescueCtx): void {
  // Three real diagnostic shapes: tsc `file(line,col): error`, the `file:line:col: error` family, and
  // eslint's stylish report — indented `line:col  error` rows grouped under a bare file-path line (the
  // path itself travels as the run's label through the scan-back below).
  const isDiag = ctx.lines.map((l) => DIAG_RE.test(l ?? ""));
  const intentNorm = ctx.queryNorm;
  const diagWords =
    /\b(error|errors|warning|warnings|fail|failing|failed|failure|broke|broken|compile|compiling|typecheck|lint|diagnostic|problem|problems|issue|issues)\b/.test(
      intentNorm,
    );
  // Severity is part of the question: a warnings question is not answered by error rows, and extraction
  // must never deliver the wrong severity as if it were the answer — an exclusive question with no rows of
  // its severity abstains entirely, leaving the fail-open path to carry whatever the build printed.
  const warnsAsked = /\bwarning(s)?\b/.test(intentNorm);
  const errsAsked = /\b(error|errors|fail|failing|failed|failure|broke|broken|problem|problems|issue|issues)\b/.test(
    intentNorm,
  );
  // Severity is positional, never lexical: the word "warning" inside a path like `src/warning.ts` is a
  // filename, so only the severity keyword captured at the diagnostic's own location suffix counts.
  const severityMatch = (i: number): boolean => {
    const sev = diagSeverityOf(ctx.lines[i] ?? "");
    if (!sev) return false;
    if (warnsAsked && !errsAsked) return sev === "warning";
    if (errsAsked && !warnsAsked) return sev === "error";
    return true;
  };
  const wantedDiag = ctx.lines.map((l, i): boolean => Boolean(isDiag[i] && severityMatch(i)));
  // The output's shape is severity-independent — three diagnostics shape it however they split between
  // errors and warnings. Counting only severity-matching rows toward the shape gate would let a build with
  // two errors and one warning skip extraction and fall to the confident-null lottery on the error rows.
  const shapeCount = isDiag.filter(Boolean).length;
  const wantedCount = wantedDiag.filter(Boolean).length;
  if (!(shapeCount >= 3 && diagWords && wantedCount > 0)) return;
  // Diagnostics output is uniform evidence: every row is an error or warning the question asks about,
  // so extraction keeps them all. File-specific narrowing is deliberately absent — a pathological token
  // collision ("ts" matches every ".ts" path) makes per-file binding unreliable, and the full diagnostic
  // list is always a correct answer to an error question about the run.
  // Rows are extracted as contiguous runs rather than isolated ctx.lines: workspace builds print project
  // headers between the groups they label, and TypeScript explains one error across indented follow-up
  // ctx.lines — both are ctx.lines in between two diagnostics, so a bounded run span carries the labels and the
  // details with the rows and never strands a disembodied fragment.
  const diagIdx = ctx.lines.map((l, i) => (wantedDiag[i] ? i : -1)).filter((i) => i >= 0);
  // Group nearby rows into runs, then extract each run's full span directly. There is no length cutoff:
  // every diagnostic row is an answer the build printed, and dropping one past any cap is information
  // loss — the cost of a large run is bytes only, and extraction is still smaller than the noise around
  // it. Abstaining wholesale would be worse than either: an empty verdict can read as confident-empty
  // and replace every diagnostic with "no relevant ctx.lines found".
  const spans = groupDiagSpans(diagIdx);
  for (const [rowStart, rowEnd] of spans) certifyDiagSpan(ctx, isDiag, wantedDiag, rowStart, rowEnd);
}

/** `filter`'s numeric-identifier rescue. */
function numericIdentifierRescue(ctx: RescueCtx): void {
  // Linux pids reach seven digits; years stay excluded. A question naming several identifiers is
  // all-or-nothing like every other extraction: extracting the four-digit pid's row while the six-digit
  // one goes unseen would deliver a partial process table as if whole.
  const nums = [...new Set(ctx.queryNorm.match(/\b\d{3,7}\b/g) ?? [])].filter((x) => !/^(19|20)\d{2}$/.test(x));
  if (!nums.length) return;
  const headerish = (l: string): boolean =>
    /\b(PID|PORT|COMMAND|Process|Netid|State|Proto)\b/.test(l ?? "") && !/\d{3,5}/.test(l ?? "");
  // Listening questions are answered by listeners: a client connection carries the same number in
  // its peer column, and returning it as the local listener inverts the answer.
  // Listening is the question's mode only when the word stands un-negated and no client-side
  // vocabulary shares the question: "connected to 8080, not listening" asks for the connections,
  // and "server and client on 8080" asks for both. UDP sockets never carry a LISTEN state — they
  // are stateless — so ownership of a udp row is its presence, not a flag it cannot have.
  const listenWord = /\b(listen|listening|owns?)\b/.test(ctx.queryNorm);
  const listenNegated = /\b(not|no|without|besides)\s+(listen|listening)\b/.test(ctx.queryNorm);
  const clientSide = /\b(client|clients|connect|connects|connected|connections|established|outbound)\b/.test(
    ctx.queryNorm,
  );
  const listenish = listenWord && !listenNegated && !clientSide;
  const wanted = (l: string, num: string): boolean => {
    if (!new RegExp(`[:\\s=]${num}\\b`).test(l)) return false;
    if (!listenish) return true;
    return /\bLISTEN(ING)?\b/.test(l) || /^\s*(udp|udp6)\b/.test(l);
  };
  const perNum = nums.map((num) => ctx.lines.map((l, i) => (wanted(l ?? "", num) ? i : -1)).filter((i) => i >= 0));
  const vocab = /\b(port|pid|listening|listen|owns?|using|process|connect)\b/.test(ctx.queryNorm);
  const allBound = perNum.every((hits) => hits.length >= 1 && hits.length <= 4);
  if (!(vocab && allBound)) return;
  for (const i of perNum.flat()) ctx.certifyRequired(i);
  const hdrIdx = ctx.lines.findIndex((l) => headerish(l ?? ""));
  if (hdrIdx >= 0) ctx.certifyRequired(hdrIdx);
}

/** Access-log query words that never name an endpoint. */
const ACCESS_NOISE_WORDS = new Set([
  "error",
  "errors",
  "fail",
  "failed",
  "failure",
  "request",
  "requests",
  "log",
  "logs",
  "endpoint",
  "api",
]);

/** ANSI color sequences stripped — access logs are often colorized by the hosting framework. */
function stripAnsi(l: string): string {
  return l.replace(/\x1b\[[0-9;]*m/g, "");
}

/** The status is the first numeric field after the request's closing quote — byte counts and durations
 * sit later in the row, and a quoted user agent never precedes the request itself in the combined
 * format, so positional parsing never reads a 521-byte length as a 5xx error. */
function accessStatusOf(l: string): number {
  const m = /"[^"]*"\s+(\d{3})\s/.exec(stripAnsi(l ?? ""));
  return m ? parseInt(m[1]!, 10) : 0;
}

/** Error classes the question requests, parsed with tight-negation discipline: an immediately
 * preceding negator excludes the class rather than requesting it ("show 4xx errors, not 5xx" never
 * receives server-error rows), while absence questions ("were there no 4xx errors?") stay positive. */
function askedErrorClasses(queryNorm: string): Set<number> {
  const askedClasses = new Set<number>();
  // A negated mention excludes the class rather than requesting it: "show 4xx errors, not 5xx" never
  // receives server-error rows.
  for (const m of queryNorm.matchAll(/\b([45])xx\b/g)) {
    const before = queryNorm.slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0);
    // Negation must bind tightly to the class: "no more than ten 4xx errors" requests them, where
    // "4xx errors, not 5xx" excludes. Only an immediately preceding negator excludes.
    // "no" before a class is exclusion in directives ("no 4xx errors, just server errors", "show
    // 4xx, no 5xx") but the subject itself in absence checks ("were there no 4xx errors?"). The
    // absence structure is `there/any` immediately before the "no" — polite imperatives ("could you
    // show") still negate because no there/any precedes it, and preambles ("in these logs, were
    // there no...") still read as absence. "no more than ten" stays positive because the words
    // between break adjacency. The other negators tolerate a the/any/all gap.
    const absence = /\b(?:there|any)\s+no\s*$/.test(before);
    const negated =
      /\b(?:not|without|excluding|except|hide|skip)(?:\s+(?:the|any|all))?\s*$/.test(before) ||
      (!absence && /\bno\s*$/.test(before));
    if (!negated) askedClasses.add(parseInt(m[1]!, 10));
  }
  return askedClasses;
}

/** `filter`'s access-log rescue. */
function accessLogRescue(ctx: RescueCtx): void {
  const failIntent2 =
    /\b(fail|failing|failed|failure|error|errors|erroring|5xx|500|502|503|504|404|4xx|broke|broken|down|timeout)\b/.test(
      ctx.queryNorm,
    );
  if (!failIntent2) return;
  const accessCount = ctx.lines.filter((l) => accessStatusOf(l ?? "") >= 100).length;
  if (!(accessCount >= 3)) return;
  // The asked codes scope extraction exactly: a 500 question never receives 502s, and a 404 question
  // is answered by 404 rows however non-server-error they look.
  const askedCodes = new Set((ctx.queryNorm.match(/\b[45]\d{2}\b/g) ?? []).map((x) => parseInt(x, 10)));
  // Class phrasing scopes by range: a 4xx question is answered by client errors, and the 5xx default
  // only applies when the question never says which errors it means.
  const askedClasses = askedErrorClasses(ctx.queryNorm);
  const wanted = (i: number): boolean => {
    const st = accessStatusOf(ctx.lines[i] ?? "");
    if (!st) return false;
    if (askedCodes.size) return askedCodes.has(st);
    if (askedClasses.size) return askedClasses.has(Math.floor(st / 100));
    return st >= 500 && st < 600;
  };
  // Endpoint scoping binds like subjects do elsewhere: a question naming a path is answered by that
  // path's rows whatever their status, and other endpoints' failures beside them are noise.
  const pathTerms = contentTermsOf(ctx.rescueTokens, ACCESS_NOISE_WORDS);
  const hit = (i: number): boolean =>
    pathTerms.some((q) => tokenHit(ctx.selectionTokenSet(stripAnsi(ctx.lines[i] ?? "")), q));
  const scoped = pathTerms.length > 0 && ctx.lines.some((_, i) => hit(i) && accessStatusOf(ctx.lines[i] ?? "") >= 100);
  for (let i = 0; i < ctx.lines.length; i++) {
    if (accessStatusOf(ctx.lines[i] ?? "") < 100) continue;
    // Scoped questions extract the endpoint's own rows whatever their status — a row of 200s answers
    // "is /api/pay erroring" honestly, where dropping them would invert the answer. Unscoped questions
    // extract the status-matching rows.
    if ((scoped && hit(i)) || (!scoped && wanted(i))) {
      ctx.certifyRequired(i);
    }
  }
}

/** Certify the indented block beneath a terraform action comment — the `-/+ resource` line and its
 * attributes down to the closing brace; the comment alone is a locator. */
function certifyTerraformBlock(ctx: RescueCtx, plain: string[], actionRe: RegExp, i: number): void {
  const baseInd = (plain[i] ?? "").length - (plain[i] ?? "").trimStart().length;
  for (let j = i + 1; j < ctx.lines.length && j <= i + 40; j++) {
    const t = plain[j] ?? "";
    if (!t.trim()) break;
    const ind = t.length - t.trimStart().length;
    if (actionRe.test(t)) break;
    if (ind <= baseInd && /^\s*[+#\-]/.test(t) === false && t.trim() !== "}") break;
    ctx.certifyRequired(j);
    if (t.trim() === "}") break;
  }
}

/** Certify the indented detail rows beneath an Error: header, within `cap` rows. */
function certifyIndentedDetail(ctx: RescueCtx, plain: string[], i: number, cap: number): void {
  for (let j = i + 1; j < ctx.lines.length && j <= i + cap; j++) {
    const t = plain[j] ?? "";
    if (!t.trim()) break;
    if (!/^\s+\S/.test(t)) break;
    ctx.certifyRequired(j);
  }
}

/** Certify action comments matching the question's create/destroy flavor plus their resource blocks. */
function certifyTerraformActions(
  ctx: RescueCtx,
  plain: string[],
  actionRe: RegExp,
  isComment: (RegExpExecArray | null)[],
): void {
  const wantsDestroy = /\bdestroy/.test(ctx.queryNorm) && !/\b(creat|updat)/.test(ctx.queryNorm);
  const wantsCreate = /\bcreat/.test(ctx.queryNorm) && !/\bdestroy/.test(ctx.queryNorm);
  const actionOf = (m: RegExpExecArray | null): string => (m ? (m[2] ?? m[3] ?? "") : "");
  for (let i = 0; i < ctx.lines.length; i++) {
    const m = isComment[i];
    if (!m) continue;
    const act = actionOf(m);
    if (wantsDestroy && act !== "destroyed" && act !== "replaced") continue;
    if (wantsCreate && act !== "created") continue;
    ctx.certifyRequired(i);
    certifyTerraformBlock(ctx, plain, actionRe, i);
  }
}

/** `filter`'s terraform-plan rescue. */
function terraformPlanRescue(ctx: RescueCtx): void {
  const planWords =
    /\b(destroy|destroyed|create|created|plan|terraform|replace|replaced|update|updated|change|changed)\b/.test(
      ctx.queryNorm,
    );
  if (!planWords) return;
  // Shell captures carry terraform's colors: match on the ansi-stripped text, keep the original ctx.lines.
  const plain = ctx.lines.map((l) => stripAnsi(l ?? ""));
  // Replacement is destruction: terraform counts the delete half in the destroy summary, and "must be
  // replaced" is how a tainted resource says so — both phrasings answer a destroy question.
  const actionRe =
    /^\s*#\s+(\S[\w.-]*).*(?:will be (destroyed|created|updated|replaced|changed|read)|must be (replaced))\b/;
  const isComment = plain.map((l) => actionRe.exec(l));
  const commentCount = isComment.filter(Boolean).length;
  if (!(commentCount >= 1)) return;
  certifyTerraformActions(ctx, plain, actionRe, isComment);
  for (let i = 0; i < ctx.lines.length; i++) {
    if (/^Plan:\s*\d+ to add/.test((plain[i] ?? "").trim())) {
      ctx.certifyRequired(i);
    }
  }
  // A plan that errored prints `Error:` blocks whose diagnostics are the answer to what happened —
  // partial actions beside them never tell the story alone, so the error and its indented detail
  // always travel when present.
  for (let i = 0; i < ctx.lines.length; i++) {
    if (!/^Error:/.test((plain[i] ?? "").trim())) continue;
    ctx.certifyRequired(i);
    certifyIndentedDetail(ctx, plain, i, 12);
  }
}

/** Failure/status vocabulary that never names a subject. */
const FAILURE_NOISE_WORDS = new Set([
  "fail",
  "failing",
  "failed",
  "failure",
  "error",
  "errors",
  "crash",
  "crashing",
  "crashed",
  "broke",
  "broken",
  "down",
  "exited",
  "stopped",
  "unhealthy",
  "restart",
  "restarting",
  "running",
  "starting",
  "healthy",
  "responding",
  "pod",
  "pods",
  "container",
  "containers",
  "service",
  "services",
  "test",
  "tests",
  "build",
  "job",
  "jobs",
  "task",
  "tasks",
]);

/** Causal-connective vocabulary is precise enough to carry wherever it sits: these words are how
 * operational output says why, and a causal question is exactly their owner. */
const CAUSE_VOCAB =
  /\b(because|due to|caused by|root cause|reason:|misconfigur\w+|rejected|denied|timed? ?out|timeout|connection refused|unauthorized|forbidden|signature mismatch|out of memory|disk full|permission)\b/i;

/** Carry up to eight causal-explanation lines for a causal failure question — the cause does not
 * always sit adjacent to the status row. */
function carryCausalLines(ctx: RescueCtx): void {
  let carried = 0;
  for (let i = 0; i < ctx.lines.length && carried < 8; i++) {
    if (!CAUSE_VOCAB.test(ctx.lines[i] ?? "")) continue;
    if (ctx.add(i, true)) {
      ctx.structurallyAdded.add(i);
      carried++;
    }
  }
}

/** Certify failure rows plus subject-scoped rows whatever their status — a subject question ("is
 * search-api failing?") is answered by the subject's own row, Running included. Causal questions
 * carry the adjacent rows: the cause almost always sits next to the failure. */
function certifyFailureRows(
  ctx: RescueCtx,
  failRows: boolean[],
  subjectTerms: string[],
  causalPhrasing: boolean,
): void {
  const subjectHit = (i: number): boolean =>
    subjectTerms.some((q) => tokenHit(ctx.selectionTokenSet(ctx.lines[i] ?? ""), q));
  const anySubjectRow = subjectTerms.length > 0 && ctx.lines.some((_, i) => subjectHit(i));
  for (let i = 0; i < ctx.lines.length; i++) {
    const wanted = failRows[i] || (anySubjectRow && subjectHit(i));
    if (!wanted) continue;
    ctx.certifyRequired(i);
    if (causalPhrasing) certifyAdjacentRows(ctx, i);
  }
}

/** The nonblank rows immediately beside a failure row — the cause almost always sits adjacent. */
function certifyAdjacentRows(ctx: RescueCtx, i: number): void {
  for (const j of [i - 1, i + 1]) {
    if (j < 0 || j >= ctx.lines.length || !(ctx.lines[j] ?? "").trim()) continue;
    ctx.certifyRequired(j);
  }
}

/** `filter`'s failure-status rescue. */
function failureStatusRescue(ctx: RescueCtx): void {
  // "Not running"/"not starting" is how ops questions phrase failure without failure vocabulary: "which
  // pods are not running" asks exactly for the failure rows. Inert infrastructure words stay out — the
  // density gate and subject scoping absorb the rare non-failure use.
  const failIntent =
    /\b(fail|failing|failed|failure|error|errors|crash|crashing|crashed|broke|broken|down|exited|stopped|unhealthy|restart|restarting)\b|\bnot\s+(running|starting|up|healthy|responding)\b/.test(
      ctx.queryNorm,
    );
  // Causal phrasing does not abstain — abstention is strictly worse than partial delivery: the model
  // nulls out on these shapes, and an empty verdict becomes "no relevant ctx.lines found" over output that
  // carries the failures, which is total information loss. Instead the extraction widens for causal
  // questions: the cause in operational output almost always sits in the ctx.lines adjacent to the failure
  // row, so those neighbors travel with it. Identification questions keep the rows alone.
  const causalPhrasing =
    /\b(why|what caused|what causes|what triggers|what triggered|what happened)\b|\bwhat broke\b(?=\s+\S)/.test(
      ctx.queryNorm,
    );
  if (!failIntent) return;
  // Case is meaningful per token: gradle and pytest print FAILED in capitals, docker-compose reports
  // lowercase `exited (1)`, and prose "failed" without operational casing stays out of the vocabulary.
  // Structured log vocabulary binds by shape, not prose: a `"level":"error"` jsonl row or `level=fatal`
  // pair is a failure row however the message reads, and the casing lottery never gets a vote.
  // Lines the backtrace pass owns — an error line that actually carries a stack beneath it — are not
  // this pass's rows. Ownership requires the trace, not the keyword: a bare FATAL status line with no
  // frames following is a status row, and excluding it here while the backtrace gate sleeps on the
  // question's phrasing strands the only fatal error behind "no relevant ctx.lines found".

  // Shape-certified rows — a jsonl level field, a unicode failure mark, a bracketed severity — are
  // failure rows whatever their message text says: `level:error` with a message quoting "no errors"
  // from another operation is still an error row, and message-level negation can never void the level.
  // The FIRST severity field in a row is the row's own level: an info row quoting an error-level
  // payload inside its message keeps its own severity, because the embedded field is never first.
  // Level-flavored vocabulary therefore certifies only through the first field, never any later one.
  // A row's own severity is its SHALLOWEST unescaped level field: payload quoted inside a message is
  // backslash-escaped (`\"level\"`), which never certifies, and metadata nested deeper than the row's
  // own field loses to the shallower one. First-wins among equals.
  const backtraceOwned = ctx.lines.map((l, i) => logErrorLine(l ?? "") && logFrameAhead(ctx.lines, i));
  // When a row declares any level of its own, the level is decisive both ways: an error level certifies
  // however the message reads, and a non-error level suppresses keyword vocabulary in the message — the
  // row's own structure outranks its prose. Rows without level structure match keywords as before.
  // Negated-status questions ask for non-running rows whatever their failure flavor: a Pending or
  // ContainerCreating pod is exactly what "which pods are not running" asks about, though neither is
  // a failure. The lifecycle states join the row vocabulary only under that phrasing.
  const nonRunning = /\bnot\s+(running|up)\b/.test(ctx.queryNorm)
    ? /\b(Pending|ContainerCreating|Terminating|ImagePullBackOff|CrashLoopBackOff|ErrImagePull)\b/
    : null;
  const failRows = ctx.lines.map((l, i) => sparseFailureRow(l ?? "", nonRunning, backtraceOwned[i] === true));
  const count = failRows.filter(Boolean).length;
  // Sparse failure rows in a larger output are exactly the needle a failure question asks for; dense
  // failure output is already uniform evidence the other passes or the model cover.
  if (count >= 1 && count <= Math.max(4, ctx.lines.length / 3)) {
    // A subject-scoped question ("is search-api failing?") is answered by the subject's own row whatever
    // its status — Running included. Other services' failures beside it are noise at best, and without
    // the subject row the delivery inverts the answer. The subject rows join the extraction unconditionally.
    const subjectTerms = contentTermsOf(ctx.rescueTokens, FAILURE_NOISE_WORDS);
    certifyFailureRows(ctx, failRows, subjectTerms, causalPhrasing);
    if (causalPhrasing) carryCausalLines(ctx);
  }
}

/** `filter`'s backtrace rescue. */
function backtraceRescue(ctx: RescueCtx): void {
  const causal =
    /\b(crash|crashed|cause|caused|error|fail|failed|failure|why|fatal|exception|panic|wrong|problem|issue|incident|outage)\b/.test(
      ctx.queryNorm,
    );
  if (!causal) return;
  for (let i = 0; i < ctx.lines.length; i++) {
    const l = ctx.lines[i] ?? "";
    if (
      !/\b(FATAL|CRITICAL|panic:|panic\b|Exception|Traceback|crashed)\b/.test(l) &&
      !/\bERROR\b.*\b(exception|failed|fatal|crash)/i.test(l)
    )
      continue;
    ctx.add(i, true);
    addStackFrames(ctx, i);
  }
}

/** Add the stack frames belonging to an error line — and the cause is usually at the stack's far end:
 * Python prints source lines between its frames and the final `ValueError: msg` at column zero, Java
 * nests `Caused by:` chains. Frames continue while lines stay indented beneath the error, and
 * unindented exception lines (`Caused by`, `During handling`, a bare `\w+Error:`) continue the chain
 * rather than end it — a trace without its cause is precisely the wrong answer compressed.
 * Frame precision matters both ways: too loose and unrelated indented log records pose as frames —
 * a record naming the requested service can then satisfy the subject check and suppress the actual
 * cause. The shapes are exact: java frames start with `at`, python frames with `File "`, and a
 * python source line is admitted only as the single indented line right after its own `File` frame. */
function addStackFrames(ctx: RescueCtx, i: number): void {
  let fileFrameOpen = false;
  for (let j = i + 1; j < ctx.lines.length && j <= i + 30; j++) {
    const t = ctx.lines[j] ?? "";
    if (!t.trim()) break;
    const chainLine =
      /^\s*(at |File "|\.\.\.|Caused by|During handling|Traceback|Suppressed:)/.test(t) ||
      /^\s*[\w.$]*?(Error|Exception|panic)\b/.test(t);
    if (chainLine) {
      ctx.add(j, true);
      fileFrameOpen = /^\s*File "/.test(t);
      continue;
    }
    // python underlines its source line with a marker row of carets and tildes: it belongs to the
    // frame and must neither end the scan nor consume the source line's slot.
    // Marker rows are carets and tildes only — tested on the trimmed line so overlapping whitespace
    // quantifiers never backtrack against caller-supplied tool text.
    if (/^[~^]+$/.test(t.trim())) {
      ctx.add(j, true);
      continue;
    }
    if (fileFrameOpen && /^\s+\S/.test(t)) {
      ctx.add(j, true);
      fileFrameOpen = false;
      continue;
    }
    break;
  }
}

/** Commas outside quoted fields — commas inside quoted fields are data, not delimiters: a row of
 * quoted text otherwise inflates its width past the header's and can match as a spurious extra column. */
function csvCommaCount(l: string): number {
  let n = 0;
  let quoted = false;
  for (let k = 0; k < l.length; k++) {
    const ch = l[k];
    if (quoted) {
      if (ch === '"') {
        if (l[k + 1] === '"') k++;
        else quoted = false;
      }
    } else if (ch === '"') quoted = true;
    else if (ch === ",") n++;
  }
  return n;
}

/** Modal comma-width of a CSV-ish document and how many rows share it. */
function csvShape(lines: string[]): { width: number; count: number } {
  let best = 0;
  let bestCount = 0;
  for (const l of lines) {
    const c = csvCommaCount(l ?? "");
    if (c < 2) continue;
    if (c === best) {
      bestCount++;
      continue;
    }
    if (c > best || bestCount === 0) {
      best = c;
      bestCount = 1;
    }
  }
  return { width: best, count: bestCount };
}

/** Whether a question is causal/diagnostic rather than a factoid cell lookup. Factoid lookups only:
 * a causal question ("why is search-api failing?") is not answered by the row it names — the row is
 * context a compressed view must not pass off as the answer. Value-of-column questions are factoid
 * however the column is flavored, unless causal phrasing itself appears outside quoted title spans. */
function csvCausalQuestion(intent: string): boolean {
  const queryNorm = normText(intent);
  // Factoid lookups only: a causal or diagnostic question ("why is search-api failing?") is not answered
  // by the row it names — the row is context a compressed view must not pass off as the answer, so those
  // questions keep the fail-open contract while "what was the q3 revenue" style lookups extract.
  // Value-of-column questions are factoid however the column is flavored: "what is the failure count"
  // asks for a number in a cell, not an explanation, and treating it as diagnostic returns the header
  // without the requested count. The causal gate otherwise stays broad — missing a diagnostic question
  // compresses away context, while missing a factoid only fails open.
  const factoidValue =
    /\b(count|rate|number|total|amount|size|value|revenue|cost|price|usage|average|mean|median|max|min|sum)\b/.test(
      queryNorm,
    ) && /^\s*(what|which|how much|how many)\b/.test(queryNorm);
  // The factoid bypass yields to causal phrasing itself: "what caused the error rate to spike" names a
  // value column but asks for an explanation, and rows matching the symptom subject are context that must
  // not compress away the rows explaining them.
  // Quoted spans are titles the question names, not the question itself: a lookup for the "Why Search
  // Failed" video is a factoid however diagnostic the title sounds. The strip runs on the raw intent —
  // normalization removes the quote characters themselves, so stripping after it strips nothing.
  // Quote spans open after a non-word character or at the start: an apostrophe inside "what's" or
  // "search-api's" follows a word character and is punctuation inside the word, while a parenthesized
  // title's quote follows the bracket and still delimits the title.
  // Double quotes never appear inside a word, so they delimit spans unconditionally; single quotes are
  // possessive punctuation inside words ("what's", "Café's") and only open spans after a non-letter boundary.
  const intentUnquoted = normText(intent.replace(/"[^"]*"|(?:^|[^\p{L}\p{N}_])'[^']*'/gu, " "));
  const causalPhrasing = /\b(why|what caused|what causes|what triggers|what triggered|what happened|what broke)\b/.test(
    intentUnquoted,
  );
  const causalQuestion =
    !(factoidValue && !causalPhrasing) &&
    /\b(why|cause|caused|causes|reason|failing|failed|failure|broken|wrong|problem|issue|trigger|triggered|outage|incident|down|unavailable|degraded|crash|crashed|alert|timeout|slow)\b/.test(
      intentUnquoted,
    );
  return causalQuestion;
}

/** `filter`'s CSV-table rescue. */
function csvTableRescue(ctx: RescueCtx): void {
  const nonEmpty = ctx.lines.filter((l) => (l ?? "").trim()).length;
  // Commas inside quoted fields are data, not delimiters: a row of quoted text otherwise inflates its
  // width past the header's and can replace the header in detection or match as a spurious extra column.
  const consistent = csvShape(ctx.lines);
  const causalQuestion = csvCausalQuestion(ctx.intent);
  if (!(nonEmpty >= 4 && consistent.width >= 2 && consistent.count / nonEmpty >= 0.7 && !causalQuestion)) return;
  // the header is the first max-width line; rows matching the question's non-type tokens bind through it
  let headerIdx = -1;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (csvCommaCount(ctx.lines[i] ?? "") === consistent.width) {
      headerIdx = i;
      break;
    }
  }
  if (!(headerIdx >= 0)) return;
  const matched: number[] = [];
  for (let i = headerIdx + 1; i < ctx.lines.length; i++) {
    if (csvCommaCount(ctx.lines[i] ?? "") !== consistent.width) continue;
    const lt = ctx.selectionTokenSet(ctx.lines[i]!);
    if (countTokenOverlap(lt, ctx.rescueTokens) >= 1) matched.push(i);
  }
  // all-or-nothing like the SQL pass: a row count past the cap is left for fail-open rather than
  // delivered partial-as-if-whole, and no match at all means the structure is not the answer here.
  if (!(matched.length > 0 && matched.length <= 50)) return;
  ctx.add(headerIdx, true);
  for (const i of matched) ctx.add(i, true);
}

/** `filter`'s SQL-table rescue. */
function sqlTableRescue(ctx: RescueCtx): void {
  for (let i = 1; i < ctx.lines.length - 1; i++) {
    if (!/^\s*-{2,}[-\s|+]*$/.test(ctx.lines[i]!)) continue;
    const header = ctx.lines[i - 1]!;
    if (!/\S/.test(header) || /^\s*-/.test(header)) continue;
    const ht = ctx.selectionTokenSet(header);
    let overlap = 0;
    for (const q of ctx.rescueTokens) {
      if (TYPE_WORDS.has(q)) continue;
      if (tokenHit(ht, q)) overlap++;
    }
    if (!overlap) continue;
    ctx.add(i - 1, true);
    ctx.add(i, true);
    // A silently truncated table is a wrong answer: count the rows before extracting anything, and a
    // table past the cap is left for the fail-open path rather than delivered partial-as-if-whole.
    let rowCount = 0;
    for (let j = i + 1; j < ctx.lines.length; j++) {
      if (!/\S/.test(ctx.lines[j]!) || /^\s*\(\d+ rows?\)/.test(ctx.lines[j]!)) break;
      rowCount++;
    }
    if (rowCount > 200) continue;
    for (let j = i + 1; j < ctx.lines.length; j++) {
      if (!/\S/.test(ctx.lines[j]!) || /^\s*\(\d+ rows?\)/.test(ctx.lines[j]!)) {
        if (/^\s*\(\d+ rows?\)/.test(ctx.lines[j]!)) ctx.add(j, true);
        break;
      }
      ctx.add(j, true);
    }
  }
}

/** `filter`'s JSON-record rescue. */
/** Indent width of a line — spaces only; json records here are space-indented pretty-printing. */
function indentOf(l: string): number {
  return /^ */.exec(l)![0].length;
}

/** The `{` opening the record a field line belongs to: a shallower brace within sixteen rows above. */
function recordOpenAt(lines: string[], isField: boolean[], i: number): number {
  if (!isField[i]) return -1;
  const ind = indentOf(lines[i]!);
  for (let j = i - 1; j >= 0 && j >= i - 16; j--) {
    if (/^\s*\{/.test(lines[j]!) && indentOf(lines[j]!) < ind) return j;
  }
  return -1;
}

/** The record's own closing brace beneath `from`, within the 20-row size bound. -1 when unclosed or oversized. */
function recordCloseAt(lines: string[], open: number, from: number): number {
  const openInd = indentOf(lines[open]!);
  for (let j = from + 1; j < lines.length && j <= open + 24; j++) {
    if (/^\s*\}/.test(lines[j]!) && indentOf(lines[j]!) <= openInd) {
      if (j - open > 20) return -1;
      return j;
    }
  }
  return -1;
}

/** Whether the record opened at `open` declares itself stale in a direct field's status. Scanning the
 * record region itself, not just selected members: an unselected status line still declares the record
 * stale. Only the record's own fields count — a nested attachment's status belongs to the attachment. */
function recordSaysStale(lines: string[], isField: boolean[], open: number): boolean {
  const openInd = indentOf(lines[open]!);
  let fieldInd = -1;
  for (let j = open + 1; j < lines.length && j <= open + 24; j++) {
    const ind = indentOf(lines[j]!);
    if (/^\s*\}/.test(lines[j]!) && ind <= openInd) break;
    if (fieldInd < 0 && isField[j]) fieldInd = ind;
    if (fieldInd >= 0 && ind !== fieldInd) continue;
    const m = /^\s*"status"\s*:\s*"([^"]+)"/i.exec(lines[j]!);
    if (m && staleRecordStatus(m[1]!)) return true;
  }
  return false;
}

/** Complete every selected field fragment to its whole record: a bare `"status": "active"` line is
 * never disembodied from the object it answers inside. */
function completeJsonRecords(ctx: RescueCtx, isField: boolean[]): void {
  for (const i of [...ctx.chosen]) {
    const open = recordOpenAt(ctx.lines, isField, i);
    if (open < 0) continue;
    const close = recordCloseAt(ctx.lines, open, i);
    if (close < 0) continue;
    for (let j = open + 1; j < close; j++) if (isField[j]) ctx.add(j, true);
  }
}

/** Selected field lines grouped by their record's opening row. */
function recordMembers(ctx: RescueCtx, isField: boolean[]): Map<number, number[]> {
  const members = new Map<number, number[]>();
  for (const i of [...ctx.chosen]) {
    const open = recordOpenAt(ctx.lines, isField, i);
    if (open < 0) continue;
    if (!members.has(open)) members.set(open, []);
    members.get(open)!.push(i);
  }
  return members;
}

/** Whether any of a record's selected member lines carries a subject token. */
function recordMatchesSubject(ctx: RescueCtx, idxs: number[], subjectTokens: string[]): boolean {
  for (const i of idxs) {
    const lt = ctx.selectionTokenSet(ctx.lines[i]!);
    for (const q of subjectTokens) {
      if (tokenHit(lt, q)) return true;
    }
  }
  return false;
}

function jsonRecordRescue(ctx: RescueCtx): void {
  const isField = ctx.lines.map((l) => /^\s*"[^"]+"\s*:/.test(l ?? ""));
  if (!isField.some(Boolean)) return;
  completeJsonRecords(ctx, isField);
  // Completion bound every selected fragment to its record — including decoy records the lottery
  // selected beside the answer. Now that attribution exists, the cross-subject discipline can apply:
  // when at least one completed record carries the question's subject, records that carry none of it
  // are noise the model never needed. Removal is strictly conditional on a positive match surviving.
  const subjectTokens = [...ctx.rescueTokens].filter((q) => !TYPE_WORDS.has(q) && q.length > 3);
  if (!subjectTokens.length) return;
  const members = recordMembers(ctx, isField);
  // A record is stale when its status says so, not when it mentions stale things: "archived invoices"
  // in a notes field is content. Each record's scan runs once — the freshness test and the pruning
  // loop share the result.
  const stale = new Map<number, boolean>();
  const staleAt = (open: number): boolean => {
    if (!stale.has(open)) stale.set(open, recordSaysStale(ctx.lines, isField, open));
    return stale.get(open)!;
  };
  const recordMatches = new Map<number, boolean>();
  for (const [open, idxs] of members) recordMatches.set(open, recordMatchesSubject(ctx, idxs, subjectTokens));
  if (![...recordMatches.values()].some(Boolean)) return;
  const freshMatch = [...recordMatches.entries()].some(([open, match]) => match && !staleAt(open));
  for (const [open, match] of recordMatches) {
    // Non-matching records are noise beside a positive match, and stale records must not ride back in
    // through completion when a current record answers — the twin-evidence contracts the completion
    // pass would otherwise void.
    if (!match || (staleAt(open) && freshMatch)) {
      for (const i of members.get(open)!) ctx.remove(i);
    }
  }
}

/** Whether a `diff --git` header's file binds the question: a literal basename-with-extension mention
 * beats every token exclusion — src/main.ts really is a file named main — while a bare git-ref word
 * never matches one. A rename binds both sides: the question names the file it knew, whichever side
 * of the arrow that name is on. */
function diffHeadBinds(ctx: RescueCtx, m: RegExpExecArray | null, fileTerms: string[]): boolean {
  const basenames = m ? [m[1] ?? "", m[2] ?? ""].map((x) => x.split("/").pop() ?? "") : [""];
  return (
    basenames.some(
      (b) =>
        b.length > 4 &&
        // Word characters alone break the literal: sentence punctuation after a filename is normal,
        // while the x of main.tsx is what proves a different file was meant.
        new RegExp(`${escapeRegExp(b.toLowerCase())}(?!\\w)`).test(ctx.queryNorm),
    ) ||
    basenames.some((b) => {
      const basenameToks = ctx.selectionTokenSet(b);
      return fileTerms.some((q) => tokenHit(basenameToks, q));
    })
  );
}

/** `filter`'s diff-output rescue. */
function diffOutputRescue(ctx: RescueCtx): void {
  const diffRe = /^diff --git a\/(\S+) b\/(\S+)/;
  const heads = ctx.lines.map((l, i) => (diffRe.test(l ?? "") ? i : -1)).filter((i) => i >= 0);
  if (!(heads.length >= 1)) return;
  // Binding is by basename token, never directory: naming src/auth.ts is a question about auth.ts, and
  // every sibling in src/ sharing the directory token is noise. Extensions and git-ref words carry no
  // distinguishing force — a file literally named main.ts is not what "git diff main" asks about.
  const fileTerms = [...ctx.rescueTokens].filter(
    (q) =>
      !TYPE_WORDS.has(q) &&
      q.length > 2 &&
      !/^(change|changes|changed|diff|diffs|file|files|code|what|whats|the|line|ctx.lines|ts|tsx|js|jsx|py|json|md|go|rs|java|rb|yaml|yml|toml|css|html|src|lib|app|test|tests|main|master|head|develop|trunk|origin|upstream)$/.test(
        q,
      ),
  );
  for (let h = 0; h < heads.length; h++) {
    const start = heads[h]!;
    const end = h + 1 < heads.length ? heads[h + 1]! : ctx.lines.length;
    if (!diffHeadBinds(ctx, diffRe.exec(ctx.lines[start] ?? ""), fileTerms)) continue;
    // The block extracts whole, blank context ctx.lines included: a hunk's blank ctx.lines are its structure,
    // and a deletion of a horizontal rule is exactly the evidence the question asks for.
    for (let i = start; i < end; i++) {
      ctx.certifyRequired(i);
    }
  }
}

/** `filter`'s git-log rescue. */
function gitLogRescue(ctx: RescueCtx): void {
  const commitRe = /^commit\s+[0-9a-f]{7,40}\b/;
  const headers = ctx.lines.map((l, i) => (commitRe.test(l ?? "") ? i : -1)).filter((i) => i >= 0);
  if (!(headers.length >= 2)) return;
  const headerOf = new Array<number>(ctx.lines.length).fill(-1);
  let cur = -1;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (commitRe.test(ctx.lines[i] ?? "")) cur = i;
    headerOf[i] = cur;
  }
  for (const i of [...ctx.chosen]) {
    const h = headerOf[i]!;
    if (h >= 0 && h !== i && ctx.add(h, true)) ctx.structurallyAdded.add(h);
  }
}

/** Certify a build-error head row plus its detail lines up to the next blank/head, within six rows. */
function certifyBuildErrorBlock(ctx: RescueCtx, h: number): void {
  ctx.certifyRequired(h);
  for (let j = h + 1; j < ctx.lines.length && j < h + 7; j++) {
    const l = ctx.lines[j] ?? "";
    if (!l.trim() || /^ERROR in\s/.test(l) || /^\s*(FAIL|Failed)\s+\S.*\s-\s/.test(l)) break;
    if (l.trim().length > 2) {
      ctx.certifyRequired(j);
    }
  }
}

/** `filter`'s build-output rescue. */
function buildOutputRescue(ctx: RescueCtx): void {
  const errIntent =
    /\b(error|errors|fail|failing|failed|failure|broke|broken|wrong|problem|problems|issue|issues)\b/.test(
      ctx.queryNorm,
    );
  const heads: number[] = [];
  ctx.lines.forEach((l, i) => {
    if (/^ERROR in\s+\S/.test(l ?? "") || /^\s*(FAIL|Failed)\s+\S.*\s-\s/.test(l ?? "")) heads.push(i);
  });
  if (!(errIntent && heads.length >= 1 && heads.length <= 30)) return;
  for (const h of heads) certifyBuildErrorBlock(ctx, h);
  ctx.lines.forEach((l, i) => {
    if (/\bcompiled with\s+\d+\s+errors?\b|\bBUILD FAILED\b|\b\d+\s+errors?\s+and\s+\d+\s+warnings?\b/i.test(l ?? "")) {
      ctx.certifyRequired(i);
    }
  });
}

/** `filter`'s curl-verbose rescue. */
function curlVerboseRescue(ctx: RescueCtx): void {
  const failIntent3 =
    /\b(fail|failing|failed|failure|error|errors|erroring|broke|broken|down|wrong|problem|refused|timeout|denied|rejecting|limited|throttled)\b/.test(
      ctx.queryNorm,
    );
  if (!failIntent3) return;
  ctx.lines.forEach((l, i) => {
    if (/^<\s+HTTP\/[\d.]+\s+[45]\d\d\b/.test(l ?? "")) {
      ctx.certifyRequired(i);
    } else if (
      /^<\s+(retry-after|x-ratelimit-remaining|x-ratelimit-limit|www-authenticate):/i.test(l ?? "") &&
      [...ctx.chosen].some((j) => j < i)
    ) {
      ctx.certifyRequired(i);
    }
  });
}

/** Locate the whitespace-aligned table whose header carries the resource column, and disambiguate
 * which of several resource columns the question ranks by. Null when no table or no single column. */
function extremumTarget(
  lines: string[],
  colRe: RegExp,
  norm: string,
): { headerIdx: number; cols: string[]; tc: number } | null {
  let headerIdx = -1;
  let cols: string[] = [];
  for (let i = 0; i < Math.min(lines.length, 60); i++) {
    // combined captures carry several tables — the asked one may start well past the first
    const l = lines[i] ?? "";
    const parts = l.trim().split(/\s{1,}/);
    // kubectl top tabulates exactly three columns — the resource column certifies the shape,
    // and a fourth column never arrives to rescue it.
    if (parts.length >= 3 && !/^\s*\d/.test(l) && parts.some((c) => colRe.test(c))) {
      headerIdx = i;
      cols = parts;
      break;
    }
  }
  if (!(headerIdx >= 0)) return null;
  let targetCols = cols.map((c, ci) => (colRe.test(c) ? ci : -1)).filter((ci) => ci >= 0);
  // Several columns can carry the resource — ps prints %MEM beside RSS and VSZ, df prints Used
  // beside Use%. The normalized column (a percent or utilization ratio) is the canonical answer
  // to a relative extremum question; absolute raw columns only answer when no ratio exists.
  if (targetCols.length > 1) {
    // A column named exactly by the question is the asked measure — "which filesystem has
    // the most inodes" ranks the Inodes count, not the utilization ratio beside it. The
    // ratio preference is the fallback for relative questions (fullest, running out) that
    // name no column.
    // Relative phrasing ranks ratios however the noun matches — "running out of inodes"
    // is a utilization question even though it names the count column. Only a bare
    // absolute question ("most inodes") ranks the count itself.
    const relativeQ = /\b(running out|full|fullest|usage|utilization|utilised|utilized|capacity|space|consumed)\b/.test(
      norm,
    );
    // Inode-prefixed columns answer inode questions only — in a combined capture carrying
    // both df flavors, a disk-usage question ranks the plain columns and the tiebreak never
    // deadlocks between Use% and IUse%.
    // Follow-up clauses no more make an inode question than they rank columns — only the
    // primary segment decides.
    const inodeQ = /\b(inode|inodes|iused|ifree|iuse)\b/.test(norm.split(/\band\b/)[0] ?? norm);
    if (!inodeQ && targetCols.length > 1) {
      const plainCols = targetCols.filter((ci) => !/^i(use%|used|nodes)/i.test(cols[ci] ?? ""));
      if (plainCols.length >= 1) targetCols = plainCols;
    }
    const named = relativeQ
      ? []
      : targetCols.filter((ci) => {
          const full = (cols[ci] ?? "").toLowerCase().replace(/%/g, "");
          const stripped = full.replace(/^i/, "");
          return [full, stripped].some(
            (cn) =>
              cn.length >= 3 &&
              (new RegExp("\\b" + cn + "s?\\b").test(norm) || (cn === "mem" && /\b(memory|ram)\b/.test(norm))),
          );
        });
    // An explicitly named column outranks the memory alias — "most memory by VSZ" ranks
    // VSZ, and %MEM only answers when memory itself is the whole question.
    // Rank-by phrasing ("most memory by VSZ") and follow-up clauses ("and what is its
    // vsz") both name the column, but only the first ranks by it — the question's primary
    // segment, everything before the conjunction, is what the extremum measures.
    const primaryNorm = norm.split(/\band\b/)[0] ?? norm;
    const exactNamed = named.filter((ci) => {
      const full = (cols[ci] ?? "").toLowerCase().replace(/%/g, "");
      return full.length >= 3 && new RegExp("\\b" + full + "s?\\b").test(primaryNorm);
    });
    if (exactNamed.length >= 1) {
      named.length = 0;
      named.push(...exactNamed);
    }
    if (named.length === 1) targetCols = named;
    else {
      const ratio = targetCols.filter((ci) => /%|util|capacity/i.test(cols[ci] ?? ""));
      if (ratio.length === 1) targetCols = ratio;
      else {
        const exact = targetCols.filter((ci) => /^%(mem|cpu)$/i.test(cols[ci] ?? ""));
        if (exact.length === 1) targetCols = exact;
      }
    }
  }
  if (!(targetCols.length === 1)) return null;
  return { headerIdx, cols, tc: targetCols[0]! };
}

/** `filter`'s extremum-table rescue. */
function extremumTableRescue(ctx: RescueCtx): void {
  const norm = ctx.queryNorm;
  const m = norm.match(
    /\b(most|highest|largest|biggest|fullest|least|lowest|smallest|fewest|running out|eating|hogging|heaviest|using all|consuming)\b/,
  );
  if (!m) return;
  const wantMax =
    /^(most|highest|largest|biggest|fullest|running out|eating|hogging|heaviest|using all|using the|consuming|hogging all)$/.test(
      m[1]!,
    );
  // The extremum's target is the resource the question ranks by — the noun nearest after the
  // extremum word. "Which process uses the most CPU and how much memory" ranks by cpu; memory is
  // only additional information, however the vocabulary array happens to be ordered.
  const extPos = norm.indexOf(m[1]!);
  let hit: [RegExp, RegExp] | undefined;
  let hitPos = Infinity;
  for (const entry of EXTREMUM_COLUMN_VOCAB) {
    const qm = norm.match(entry[0]);
    if (qm && qm.index !== undefined) {
      const pos = qm.index >= extPos ? qm.index - extPos : qm.index + 1000;
      if (pos < hitPos) {
        hitPos = pos;
        hit = entry;
      }
    }
  }
  // Size questions name no resource — "which image is largest" ranks the size column itself.
  if (!hit && /\b(largest|biggest|most space)\b/.test(norm)) hit = [/\bsize\b/, /^(size|used)$/i];
  if (!hit) return;
  const colRe = hit[1];
  const target = extremumTarget(ctx.lines, colRe, norm);
  if (!target) return;
  const { headerIdx, cols, tc } = target;
  // Tables are contiguous blocks: the first line that diverges from the column shape after the
  // rows have started ends the table — otherwise trailing prose noise sharing the column count
  // poisons the parse-ratio guard and the extraction never fires.
  const rows = scanIndexedRows(ctx.lines, headerIdx, cols, tc);
  // Whitespace-aligned tables with multi-word headers — docker stats prints `CPU %` as two
  // tokens — shift every later row token out of the split-index frame, so the count scan
  // finds nothing. Positions never drift: the value a column names sits beneath its header
  // span however many words the header carries. Retried only when the index scan came up
  // empty, so the single-word tables that already parse keep their exact behavior.
  if (rows.length === 0) {
    // The positional scan ranks the SAME column the index scan decided — re-deriving the choice inside
    // the fallback would let a different percentage win just because the parse path changed.
    rows.push(...scanPositionalRows(ctx.lines, headerIdx, (cols[tc] ?? "").toLowerCase()));
  }
  // Namespace- and scope-specific questions rank within the rows that mention their scope —
  // "which pod in production restarts the most" over kubectl -A is not answered by another
  // namespace's winner however high its count.
  const extScope = norm.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !EXTREMUM_STOP_WORDS.has(w));
  if (extScope.length) {
    const scoped = rows.filter(([, i]) => {
      const low = (ctx.lines[i] ?? "").toLowerCase();
      return extScope.some((w) => low.includes(w));
    });
    if (scoped.length) rows.splice(0, rows.length, ...scoped);
  }
  // Small tables still rank: a two-filesystem df answers "fullest" as well as a twenty-row
  // one, and falling through to the model there delivers the bare header as if it were the
  // answer. The header certification above already establishes the table is real.
  if (rows.length >= 2) {
    // Threshold questions — "every filesystem above 90%" — are not extrema: the answer
    // is the set past the line, and keeping only the maximum silently drops members.
    const thM = norm.match(/(?:above|over|at least|more than|exceeding)\s+(\d+)/);
    let winners: number[];
    if (thM) {
      const th = parseFloat(thM[1]!);
      winners = rows.filter(([v]) => v >= th).map(([, i]) => i);
      if (!winners.length) winners = [];
    } else {
      const vals = rows.map(([v]) => v);
      const target = wantMax ? Math.max(...vals) : Math.min(...vals);
      winners = rows.filter(([v]) => v === target).map(([, i]) => i);
    }
    if (winners.length >= 1 && winners.length <= 8) {
      ctx.certifyRequired(headerIdx);
      for (const i of winners) {
        ctx.certifyRequired(i);
      }
    }
  }
}

/** `filter`'s permission-row rescue. */
function permissionRowRescue(ctx: RescueCtx): void {
  const permRows = ctx.lines
    .map((l, i) => (/^[drwxlst-]{10}\s+\d/.test((l ?? "").trim()) || /^[drwxlst-]{10}\s/.test(l ?? "") ? i : -1))
    .filter((i) => i >= 0);
  if (!(permRows.length >= 1)) return;
  // Names match the raw question text — normalizing splits underscored names like api_token.env —
  // and a row qualifies only when the name is its whole final token or ends at a token boundary:
  // secrets.env.bak is never evidence about secrets.env.
  const qfiles = (ctx.intent + " " + ctx.args)
    .toLowerCase()
    .match(/\b[\w.-]+\.(?:env|sh|yaml|yml|json|pem|key|conf|cfg|ini|txt|log|ts|js|py)\b/g);
  for (const f of new Set(qfiles ?? [])) {
    const boundary = new RegExp(` ${escapeRegExp(f)}(\\s|$)`);
    const hits = permRows.filter((i) => {
      const toks = (ctx.lines[i] ?? "").trim().split(/\s+/);
      return (toks[toks.length - 1] ?? "").toLowerCase() === f || boundary.test((ctx.lines[i] ?? "").toLowerCase());
    });
    if (hits.length >= 1 && hits.length <= 3) {
      for (const i of hits) {
        ctx.certifyRequired(i);
      }
    }
  }
}

/** `filter`'s ansible-failure rescue. */
function ansibleFailureRescue(ctx: RescueCtx): void {
  const failIntent4 = /\b(fail|failing|failed|failure|error|errors|broke|broken|wrong)\b/.test(ctx.queryNorm);
  if (!failIntent4) return;
  let anyFail = false;
  ctx.lines.forEach((l, i) => {
    if (/\bfailed\s*:\s*\[\S+\]/.test(l ?? "")) {
      ctx.certifyRequired(i);
      anyFail = true;
    } else if (/\bfailed=[1-9]/.test(l ?? "") && /\bok=\d+/.test(l ?? "")) {
      ctx.certifyRequired(i);
      anyFail = true;
    }
  });
  if (anyFail) {
    ctx.lines.forEach((l, i) => {
      if (/^\s*PLAY RECAP/.test(l ?? "")) {
        ctx.certifyRequired(i);
      }
    });
  }
}

/** `filter`'s systemctl-status rescue: the `Active:` line answers running questions. */
/** Unit-header row of a systemctl status block: a dot-prefixed unit name with its type suffix. */
const SYSTEMCTL_UNIT_RE = /^\s*\S\s+\S+\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)\b/;

/** Header rows of systemctl unit blocks. Under LC_ALL=C systemctl prints `*` for the unit mark,
 * colliding with markdown bullets; the certificate is structural instead — a real unit header is
 * followed within a few lines by the indented Loaded:/Active: status lines no bullet list carries. */
function systemctlUnitHeads(lines: string[]): number[] {
  return lines
    .map((l, i) => {
      if (!SYSTEMCTL_UNIT_RE.test(l ?? "")) return -1;
      for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
        if (/^\s{2,}(Active:|Loaded:|Main PID:)/.test(lines[j] ?? "")) return i;
        if (SYSTEMCTL_UNIT_RE.test(lines[j] ?? "")) break;
      }
      return -1;
    })
    .filter((i) => i >= 0);
}

/** Certify one unit block's header and Active/Main PID/Loaded rows. A short block must not bleed
 * into the next unit: any fresh unit header ends the scan, or the next unit's Active line would
 * arrive orphaned under this service's name with its own header dropped. */
function certifySystemctlBlock(ctx: RescueCtx, dot: number): void {
  for (let i = dot; i < Math.min(ctx.lines.length, dot + 8); i++) {
    if (i > dot && SYSTEMCTL_UNIT_RE.test(ctx.lines[i] ?? "")) break;
    if (SYSTEMCTL_UNIT_RE.test(ctx.lines[i] ?? "") || /^\s+(Active:|Main PID:|Loaded:)/.test(ctx.lines[i] ?? "")) {
      ctx.certifyRequired(i);
    }
  }
}

/** Strip status lines inside OTHER units' blocks when the question names its unit: they are
 * contradiction-risk noise however they were selected — an `Active: active` line belonging to a
 * neighbor reads as the answer under the asked unit's name. */
function stripForeignUnits(ctx: RescueCtx, dots: number[], use: number[]): void {
  const foreign = new Set<number>();
  for (const d of dots) {
    if (use.includes(d)) continue;
    for (let i = d; i < Math.min(ctx.lines.length, d + 8); i++) {
      if (i > d && SYSTEMCTL_UNIT_RE.test(ctx.lines[i] ?? "")) break;
      foreign.add(i);
    }
  }
  for (const i of [...ctx.chosen]) {
    if (foreign.has(i) && /^\s+(Active:|Main PID:|Loaded:)/.test(ctx.lines[i] ?? "") && !ctx.structurallyAdded.has(i)) {
      ctx.chosen.delete(i);
    }
  }
}

/** Unit blocks the question names. Instance units — getty@tty1.service — answer to their base name,
 * and a bare question word can collide across unit types: "getty" matches both getty@tty1.service and
 * getty.target. Match on the base, then prefer the type the question named; a still-ambiguous
 * question keeps every matching block rather than dropping the asked one. */
function systemctlNamedUnits(ctx: RescueCtx, dots: number[]): number[] {
  const qnames = new Set(
    ((ctx.intent + " " + ctx.args).toLowerCase().match(/\b[a-z][\w-]*(?:\.service)?\b/g) ?? []).map((w) =>
      w.replace(/\.service$/, ""),
    ),
  );
  const blockName = (i: number): string =>
    ((ctx.lines[i] ?? "").match(/^\s*\S\s+(\S+)/)?.[1] ?? "")
      .toLowerCase()
      .replace(/\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)$/, "");
  const blockBase = (i: number): string => blockName(i).replace(/@.*$/, "");
  const blockType = (i: number): string =>
    (ctx.lines[i] ?? "").match(
      /\.((service|timer|socket|target|mount|path|slice|scope|device|swap|automount))\b/,
    )?.[1] ?? "";
  let named = dots.filter((i) => qnames.has(blockName(i)) || qnames.has(blockBase(i)));
  if (named.length <= 1) return named;
  const qtype =
    (ctx.intent + " " + ctx.args)
      .toLowerCase()
      .match(/\b(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)s?\b/)?.[1] ?? "";
  if (!qtype) return named;
  const typed = named.filter((i) => blockType(i) === qtype);
  if (typed.length) named = typed;
  return named;
}

function systemctlStatusRescue(ctx: RescueCtx): void {
  // systemctl status answers running questions in the `Active:` line — `failed (Result: exit-code)` is the
  // decisive evidence whatever the unit's name. The dot-header and Main PID rows carry the identity.
  const statusish = /\b(running|up|down|status|state|active|alive|healthy)\b/.test(ctx.queryNorm);
  if (!statusish) return;
  // `systemctl status` can print several unit blocks; the question names the one it asks about.
  // A named service extracts only its own block — the first block's Active line is never evidence
  // for a different unit — and an unnamed question extracts every block.
  const dots = systemctlUnitHeads(ctx.lines);
  if (!dots.length) return;
  const named = systemctlNamedUnits(ctx, dots);
  const use = named.length ? named : dots;
  for (const dot of use) certifySystemctlBlock(ctx, dot);
  if (named.length) stripForeignUnits(ctx, dots, use);
}

/** `filter`'s duration rescue. */
function durationRescue(ctx: RescueCtx): void {
  const norm = ctx.queryNorm;
  if (
    /\b(slowest|fastest|longest|shortest)\b/.test(norm) &&
    /(quer\w*|duration|latency|requests?|operations?|took|time)/.test(norm)
  ) {
    const wantMax = /\b(slowest|longest)\b/.test(norm);
    const allRows: Array<[number, number]> = [];
    ctx.lines.forEach((l, i) => {
      const m = (l ?? "").match(/\bduration:\s*([\d.]+)\s*ms\b/i) ?? (l ?? "").match(/"durationMillis"\s*:\s*([\d.]+)/);
      if (m) allRows.push([parseFloat(m[1]!), i]);
    });
    // "Slowest query against orders" ranks within the rows that mention orders — the overall winner
    // from another table is not the answer, and certifying it omits the real one.
    const scopeWords = norm.split(/[^a-z]+/).filter((w) => w.length >= 4 && !DURATION_SCOPE_STOP.has(w));
    let rows = allRows;
    if (scopeWords.length) {
      const scoped = allRows.filter(([, i]) => {
        const low = (ctx.lines[i] ?? "").toLowerCase();
        return scopeWords.some((w) => low.includes(w));
      });
      if (scoped.length) rows = scoped;
    }
    if (rows.length >= 2 && allRows.length >= 3) {
      const vals = rows.map(([v]) => v);
      const target = wantMax ? Math.max(...vals) : Math.min(...vals);
      const winners = rows.filter(([v]) => v === target).map(([, i]) => i);
      if (winners.length <= 2) {
        for (const i of winners) {
          ctx.certifyRequired(i);
        }
      }
    }
  }
}

/** `filter`'s cert-expiry rescue. */
function certExpiryRescue(ctx: RescueCtx): void {
  // Validity has a direction: expiry questions answer in `Not After`, inception questions in
  // `Not Before` — sending the end date when the start was asked is the wrong fact, not compression.
  if (/\b(expire|expires|expiring|expiry|expiration|valid|validity|renew)\b/.test(ctx.queryNorm)) {
    const startish =
      /\b(become|becomes|became|start|starts|started|begin|begins|began|from|issued|effective|since)\b/.test(
        ctx.queryNorm,
      );
    const endish = /\b(expire|expires|expiring|expiry|expiration|renew|end|ends|until)\b/.test(ctx.queryNorm);
    ctx.lines.forEach((l, i) => {
      const isEnd = /\bNot After\s*:/.test(l ?? "") || /\b(valid until|expires?|expiration)\s*[:=]\s*\S/i.test(l ?? "");
      const isStart =
        /\bNot Before\s*:/.test(l ?? "") || /\b(valid from|issued on|effective)\s*[:=]\s*\S/i.test(l ?? "");
      const want = (isEnd && (endish || !startish)) || (isStart && (startish || !endish));
      if ((isEnd || isStart) && want) {
        ctx.certifyRequired(i);
      }
    });
  }
}

/** `filter`'s dns-answer rescue: ANSWER SECTION rows answer resolution questions. */
function dnsAnswerRescue(ctx: RescueCtx): void {
  // dns resolution questions answer in the ANSWER SECTION — the question section echoes the query, the
  // answer section carries the records. Resolution ctx.intent extracts the answer rows and their header.
  if (/\b(resolve|resolves|resolving|resolution|ip|address|lookup|dns|point)\b/.test(ctx.queryNorm)) {
    const ans = ctx.lines.findIndex((l) => /^\s*;;\s*ANSWER SECTION/.test(l ?? ""));
    if (!(ans >= 0)) return;
    ctx.certifyRequired(ans);
    for (let i = ans + 1; i < Math.min(ctx.lines.length, ans + 12); i++) {
      const l = ctx.lines[i] ?? "";
      if (!l.trim() || /^\s*;;/.test(l)) break;
      if (/\bIN\s+(A|AAAA|CNAME|MX|TXT|NS|SOA|PTR|SRV)\b/.test(l)) {
        ctx.certifyRequired(i);
      }
    }
  }
}

/** `filter`'s severity rescue. */
function severityRescue(ctx: RescueCtx): void {
  const sevQ = ctx.queryNorm.match(/\b(critical|crit|emergency|emerg|fatal|panic|severe|severity)\b/);
  if (!sevQ) return;
  // Criticality is a family, not a literal: a question about critical events binds rows declaring
  // any high-severity level — emergency, fatal, panic — since the word "critical" itself rarely
  // appears in the rows that are its answer.
  const sevRe = /\b(emerg|emergency|crit|critical|fatal|panic|alert)\b/i;
  ctx.lines.forEach((l, i) => {
    if (sevRe.test(l ?? "")) {
      ctx.certifyRequired(i);
    }
  });
}

/** `filter`'s slow-query rescue. */
function slowQueryRescue(ctx: RescueCtx): void {
  // The question must actually be about slow queries or operations — "why is the API slow" names no
  // query family and must not bind these rows, but word ctx.order carries nothing: "why is the invoices
  // query slow" is exactly the question these rows answer. And the mention must not be exculpatory:
  // "queries are fine" clears the queries of suspicion, so the slow rows stop being the answer.
  const qi = ctx.queryNorm;
  const exculpatory =
    /(quer\w*|operations?|statements?)\s+(\w+\s+){0,2}(are|were|look|seem|is)?\s*(fine|healthy|ok|okay|normal|fast|good|performant)\b/.test(
      qi,
    );
  if (!exculpatory && /\bslow\w*\b/.test(qi) && /\bquer\w*|\boperations?\b|\bstatements?\b/.test(qi)) {
    ctx.lines.forEach((l, i) => {
      if (/"msg"\s*:\s*"Slow query"/i.test(l ?? "") || /\bslow query\b/i.test(l ?? "")) {
        ctx.certifyRequired(i);
      }
    });
  }
}

/** `filter`'s diffstat rescue. */
function diffstatRescue(ctx: RescueCtx): void {
  if (
    /\b(files?|changed|changes|modified|touched|edited)\b/.test(ctx.queryNorm) &&
    /\b(commits?|changes?|pr|patch|diff)\b/.test(ctx.queryNorm)
  ) {
    // `git log --stat` carries several commits: a diffstat row without its commit header is evidence
    // with no attribution — which commit touched the file is exactly the question. Rows extract inside
    // their owning commit's block with the header attached; latest-commit questions scope to the first.
    // Git colors commit headers too, so ownership reads the ansi-stripped text like the row shapes do.
    const commitHeads = ctx.lines
      .map((l, i) => (/^commit\s+[0-9a-f]{7,40}\b/.test((l ?? "").replace(/\x1b\[[0-9;]*m/g, "")) ? i : -1))
      .filter((i) => i >= 0);
    const ownerOf = (i: number): number => {
      for (let h = commitHeads.length - 1; h >= 0; h--) {
        if (commitHeads[h]! < i) return commitHeads[h]!;
      }
      return -1;
    };
    // Scoping by phrasing has no correct answer: "latest" reads positionally or by date, reversed
    // output inverts position, cherry-picks invert dates, and compound sentences nest scopes inside
    // framing. The tension is structural, so the pass does not scope at all — every diffstat row
    // extracts with its owning commit header attached, and every summary total likewise. Attribution
    // is the correctness-critical property; which commit the question meant is the agent's reading
    // of complete evidence, never the filter's guess.
    let anyStat = false;
    ctx.lines.forEach((l, i) => {
      // Binary rows carry `Bin` instead of a line count, and one-character paths have no second
      // non-pipe character — both are real file changes the totals alone cannot name. The path portion
      // itself can contain pipes (backtracking binds the delimiter at the LAST pipe that introduces a
      // count), while markdown table rows inside commit messages never qualify: they open with a pipe
      // and their `Bin` is a column word, not the `Bin N -> M` transfer shape git writes.
      const raw = l ?? "";
      // Colors interleave escape sequences through the count and diffchars, so the shape match reads
      // the ansi-stripped text while the original line extracts. Table rows still never qualify: they
      // end in a pipe, while diffstat rows end in digits or diffchars — and a pipe-leading filename
      // keeps its evidence because git does not quote ascii pipes.
      const plain = raw.replace(/\x1b\[[0-9;]*m/g, "");
      if (/^\s+\S.*?\|\s*(?:\d+\s*(?:[+-]\s*)*$|Bin\s+\d+\s*->)/.test(plain) && !/\|\s*$/.test(plain)) {
        ctx.certifyRequired(i);
        anyStat = true;
        const h = ownerOf(i);
        if (h >= 0) {
          ctx.certifyRequired(h);
        }
      }
    });
    if (anyStat) {
      ctx.lines.forEach((l, i) => {
        if (/^\s*\d+ files? changed\b/.test(l ?? "")) {
          ctx.certifyRequired(i);
          const h = ownerOf(i);
          if (h >= 0) {
            ctx.certifyRequired(h);
          }
        }
      });
    }
  }
}

/** Per-line brace depth of a JSON-ish document, ignoring braces inside double-quoted strings. */
function braceDepths(lines: string[]): number[] {
  const depthOf: number[] = [];
  let depth = 0;
  let inStr = false;
  for (let i = 0; i < lines.length; i++) {
    depthOf[i] = depth;
    for (const ch of lines[i] ?? "") {
      if (ch === '"') inStr = !inStr;
      if (inStr) continue;
      if (ch === "{" || ch === "[") depth++;
      if (ch === "}" || ch === "]") depth--;
    }
  }
  return depthOf;
}

/** Top-level objects of a docker-inspect JSON array with their Name fields: `[start, end, name]`. */
function dockerObjects(lines: string[], depthOf: number[]): Array<[number, number, string]> {
  const objEnd = (start: number): number => {
    for (let i = start + 1; i < lines.length; i++) {
      // Object-closing lines still start inside the object — depth one above the array — so the end is
      // the first depth-2 close after the start, not a depth-1 line that would never exist.
      if (depthOf[i] === 2 && /^\s*\},?\s*$/.test(lines[i] ?? "")) return i;
    }
    return lines.length - 1;
  };
  const out: Array<[number, number, string]> = [];
  for (let i = 0; i < lines.length; i++) {
    if (!(depthOf[i] === 1 && /^\s*\{\s*$/.test(lines[i] ?? ""))) continue;
    const en = objEnd(i);
    let name = "";
    for (let j = i; j <= en; j++) {
      const m = (lines[j] ?? "").match(/"Name"\s*:\s*"\/?([\w.-]+)"/);
      if (m) {
        name = m[1]!.toLowerCase();
        break;
      }
    }
    out.push([i, en, name]);
  }
  return out;
}

/** Key-bearing lines inside `[st, en]` whose camelCase/underscore words match the query's content words. */
function dockerKeyLines(lines: string[], st: number, en: number, qw: string[]): number[] {
  const keyLines: number[] = [];
  for (let i = st; i <= en; i++) {
    const keys = [...(lines[i] ?? "").matchAll(/"(\w+)"\s*:/g)].map((m) => m[1]!);
    if (!keys.length) continue;
    const keyWords = keys.flatMap((k) =>
      k
        .replace(/([a-z])([A-Z])/g, "$1 $2")
        .toLowerCase()
        .split(/[\s_]+/),
    );
    if (
      qw.some((w) =>
        keyWords.some((k) => k === w || (w.length >= 4 && k.startsWith(w)) || (k.length >= 4 && w.startsWith(k))),
      )
    ) {
      keyLines.push(i);
    }
  }
  return keyLines;
}

/** Certify the named object's Name row plus each key line, carrying object-valued keys' nested rows. */
function certifyDockerKeys(ctx: RescueCtx, keyLines: number[], depthOf: number[], st: number, en: number): void {
  for (let i = st; i <= en; i++) {
    if (/"Name"\s*:/.test(ctx.lines[i] ?? "")) {
      ctx.certifyRequired(i);
      break;
    }
  }
  for (const i of keyLines) {
    ctx.certifyRequired(i);
    certifyNestedObjectRows(ctx, i, depthOf, en);
  }
}

/** object-valued keys carry their nested values — a policy is its Name inside the braces. */
function certifyNestedObjectRows(ctx: RescueCtx, i: number, depthOf: number[], en: number): void {
  if (!/\{\s*$/.test(ctx.lines[i] ?? "")) return;
  const d0 = depthOf[i] ?? 0;
  for (let j = i + 1; j <= Math.min(en, i + 8); j++) {
    ctx.certifyRequired(j);
    if (depthOf[j] === d0 + 1 && /\}/.test(ctx.lines[j] ?? "")) break;
  }
}

/** `filter`'s docker-inspect rescue: answers live deep inside one object of a JSON array segmented by brace depth. */
function dockerInspectRescue(ctx: RescueCtx): void {
  // docker inspect answers live deep inside one object of a JSON array: the restart policy of the worker
  // container sits under HostConfig in the object whose Name is worker, and the same keys in sibling
  // containers are decoys. Segment the top-level objects by brace depth; when the question names exactly
  // one of them, its key-path ctx.lines bind inside that object's range and nowhere else. Anything ambiguous
  // — no named object, several matches, no matching key — leaves the output untouched.
  const depthOf = braceDepths(ctx.lines);
  const objects = dockerObjects(ctx.lines, depthOf);
  if (!(objects.length >= 1 && objects.length <= 20)) return;
  // Names match the raw question — normalizing strips hyphens, turning worker-1 into worker and
  // binding the wrong sibling container. Hyphenated words carry their own boundaries here.
  const rawQ = (ctx.intent + " " + ctx.args).toLowerCase();
  const named = objects.filter(
    ([, , name]) => name && new RegExp(`(^|[^\\w-])${escapeRegExp(name)}([^\\w-]|$)`).test(rawQ),
  );
  if (named.length !== 1) return;
  const [st, en] = named[0]!;
  const qw = ctx.queryNorm.split(/[^a-z]+/).filter((w) => w.length >= 3 && !DOCKER_INSPECT_STOPWORDS.has(w));
  // Keys hide anywhere in the line — inline objects carry `"HostConfig": { "RestartPolicy": ...`
  // on one row — so every key occurrence in the line is a candidate, not just the leading one.
  const keyLines = dockerKeyLines(ctx.lines, st, en, qw);
  if (!(keyLines.length >= 1 && keyLines.length <= 8)) return;
  certifyDockerKeys(ctx, keyLines, depthOf, st, en);
}

/** `filter`'s vulnerability-report rescue. */
function vulnReportRescue(ctx: RescueCtx): void {
  const vsec = /\b(vulnerab|severity|securit|cve|advisor|exploit)\w*/.test(ctx.queryNorm);
  if (!vsec) return;
  let sevRows = ctx.scanRows((line) => /^\s*Severity:\s*(high|critical)\b/i.test(line));
  // pip-audit tables carry no Severity column — the CVE identifier itself certifies the row.
  if (!sevRows.length) sevRows = ctx.scanRows((line) => /\bCVE-\d{4}-\d{4,7}\b/.test(line));
  if (sevRows.length >= 1 && sevRows.length <= 10) {
    for (const sr of sevRows) {
      for (let j = Math.max(0, sr - 2); j <= Math.min(ctx.lines.length - 1, sr + 2); j++) {
        if ((ctx.lines[j] ?? "").trim().length > 2) {
          ctx.certifyRequired(j);
        }
      }
    }
    for (const i of ctx.scanRows((line) => /^\s*\d+ vulnerabilities?\s*\(/.test(line))) ctx.certifyRequired(i);
  }
}

/** `filter`'s crosstab-table rescue. */
function crosstabTableRescue(ctx: RescueCtx): void {
  const ctHeader = ctx.lines.slice(0, 10).findIndex((l) => {
    const parts = (l ?? "").trim().split(/\s{1,}/);
    return parts.length >= 3 && parts.every((c) => /^[a-z\/_%]+$/i.test(c)) && !/\d/.test(l ?? "");
  });
  if (!(ctHeader >= 0)) return;
  const ctCols = (ctx.lines[ctHeader] ?? "")
    .trim()
    .split(/\s{1,}/)
    .map((c) => c.toLowerCase());
  const rowHits = crosstabRowHits(ctx, ctHeader, ctCols);
  if (!rowHits.length) return;
  ctx.chosen.add(ctHeader);
  for (const ri of rowHits) ctx.chosen.add(ri);
  for (const ri of rowHits) ctx.structurallyAdded.add(ri);
  ctx.structurallyAdded.add(ctHeader);
}

/** Label-and-column rows of a crosstab table answering the question: the row label must appear in the
 * question (mem aliases memory/ram) and at least one column header must too. Rows are contiguous —
 * the first divergent line after hits started ends the table. */
function crosstabRowHits(ctx: RescueCtx, ctHeader: number, ctCols: string[]): number[] {
  const rowHits: number[] = [];
  for (let i = ctHeader + 1; i < ctx.lines.length; i++) {
    const lm = (ctx.lines[i] ?? "").match(/^\s*([A-Za-z]+):\s+\d/);
    if (!lm) {
      if (rowHits.length) break;
      continue;
    }
    const label = lm[1]!.toLowerCase();
    const labelHit = ctx.queryNorm.includes(label) || (label === "mem" && /\b(memory|ram)\b/.test(ctx.queryNorm));
    const colHit = ctCols.some(
      (c) => c.length >= 4 && new RegExp("\\b" + c.replace(/[^a-z]/g, "") + "\\b").test(ctx.queryNorm),
    );
    if (labelHit && colHit) rowHits.push(i);
  }
  return rowHits;
}

/** `filter`'s interface-block rescue. */
function interfaceBlockRescue(ctx: RescueCtx): void {
  const ifHits: number[] = [];
  let curHeader = -1;
  let curNamed = false;
  for (let i = 0; i < ctx.lines.length; i++) {
    const l = ctx.lines[i] ?? "";
    const hm = l.match(/^\d+:\s+([A-Za-z0-9._-]+(?:@if\d+)?):\s+</);
    if (hm) {
      curHeader = i;
      // Peer-linked interfaces print the link index in the header — eth0@if17 — but the question
      // names the interface alone, so the base name is what binds.
      curNamed = ctx.queryNorm.includes(hm[1]!.toLowerCase().split("@")[0]!);
      if (curNamed) ifHits.push(i);
      continue;
    }
    if (curNamed && curHeader >= 0 && /^\s+inet6?\s+\S+/.test(l)) ifHits.push(i);
  }
  if (ifHits.length) {
    ctx.certifyRows(ifHits);
  }
}

/** `filter`'s exit-status rescue. */
function exitStatusRescue(ctx: RescueCtx): void {
  if (/\b(fail|failed|fails|failure|failures|error|errors|crash|crashed)\b/.test(ctx.queryNorm)) {
    const exitHits = ctx.scanRows(
      (line) => /\bexit(ing)?\s+(code|status)?\s*[1-9]\d*\b/.test(line) || /\bexit code [1-9]/.test(line),
    );
    // A question that names its subject — "did the backup fail" — is not answered by another
    // job's nonzero exit: unscoped rows would ctx.certify a failure the evidence does not support
    // while the subject's own outcome stays invisible. Rows must mention a content word or the
    // pass stays silent and the question falls through to the model.
    const scopeWords = ctx.queryNorm.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !EXIT_STATUS_FAIL_STOP.has(w));
    const scopedHits = scopeWords.length
      ? exitHits.filter((i) => {
          const low = (ctx.lines[i] ?? "").toLowerCase();
          return scopeWords.some((w) => low.includes(w));
        })
      : exitHits;
    ctx.certifyBounded(scopedHits, 20);
  }
}

/** `filter`'s process-presence rescue. */
function processPresenceRescue(ctx: RescueCtx): void {
  const pm =
    ctx.intent.match(
      /\b(?:is|are|was|were)\s+(?:there\s+)?(?:a|an|any\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,30})\s+(?:process\s+)?(?:running|up|alive)\b/i,
    ) ?? ctx.intent.match(/\brunning\s+([A-Za-z0-9][A-Za-z0-9._-]{1,30})\s*\??\s*$/i);
  if (pm) {
    const pname = pm[1]!.toLowerCase();
    if (!/^(it|this|that|the|server|service|process|processes|anything|something|now|currently)$/.test(pname)) {
      const re = new RegExp("(^|[^\\w-])" + escapeRegExp(pname) + "([^\\w-]|$)", "i");
      const psHits = ctx.scanRows((line) => /^\s*\d+\s+/.test(line) && re.test(line));
      ctx.certifyBounded(psHits, 10);
    }
  }
}

/** `filter`'s kubectl-events rescue: TYPE/REASON/OBJECT rows answer event questions. */
function kubectlEventRescue(ctx: RescueCtx): void {
  // kubectl events tabulate TYPE/REASON/OBJECT — a question asking for a severity class extracts
  // exactly the rows carrying it with their header. The severity word must come from the question:
  // every-events output carries rows of several classes, and only the asked class is evidence.
  const sevM = ctx.queryNorm.match(/\b(warning|warnings|error|errors|normal)\b/);
  if (!sevM) return;
  const sev = sevM[1]!.replace(/s$/, "");
  let ktHeader = -1;
  for (let i = 0; i < Math.min(ctx.lines.length, 6); i++) {
    if (/^\s*LAST SEEN\s+TYPE\s+/.test(ctx.lines[i] ?? "") || /^\s*TYPE\s+REASON\s+/.test(ctx.lines[i] ?? "")) {
      ktHeader = i;
      break;
    }
  }
  if (ktHeader >= 0) {
    const ktHits = ctx.scanRows((line) => {
      const parts = line.trim().split(/\s{2,}/);
      return parts.length >= 3 && parts.some((c) => c.toLowerCase() === sev);
    }, ktHeader + 1);
    if (ktHits.length >= 1 && ktHits.length <= 30) {
      ctx.certify(ktHeader);
      ctx.certifyRows(ktHits);
    }
  }
}

/** `filter`'s mount-row rescue. */
function mountRowRescue(ctx: RescueCtx): void {
  const queryLower = ctx.intent.toLowerCase();
  const mpM = queryLower.match(/\bmounted\s+(?:at|on)\s+(\/[\w./-]*)|(?:at|on)\s+(\/[\w./-]+)\s+mounted\b/);
  const mp = (mpM?.[1] ?? mpM?.[2] ?? "").replace(/[?.,]+$/, "");
  if (!(mp.length > 1)) return;
  const rows: number[] = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    const l = ctx.lines[i] ?? "";
    if (/^[\w├└─|]/.test(l) && /\S/.test(l) && new RegExp("\\s" + escapeRegExp(mp) + "\\s*$").test(l)) {
      rows.push(i);
      for (let j = i - 1; j >= 0; j--) {
        const pl = ctx.lines[j] ?? "";
        if (/^\S/.test(pl) && /\bdisk\b/.test(pl)) {
          rows.push(j);
          break;
        }
        if (/^\S/.test(pl) && !/\bdisk\b/.test(pl)) break;
      }
    }
  }
  ctx.certifyBounded(rows, 8);
}

/** `filter`'s find-output rescue. */
function findOutputRescue(ctx: RescueCtx): void {
  const wm = ctx.intent.match(/\bwhere\s+(?:is|are|does|do)\b/i);
  if (wm) {
    let pathCount = 0;
    for (let i = 0; i < ctx.lines.length; i++) {
      if (/^\s*(\.|\/|~)/.test(ctx.lines[i] ?? "") && /\/[\w.@-]+$/.test((ctx.lines[i] ?? "").trim())) pathCount++;
    }
    if (pathCount >= 2 && pathCount >= ctx.lines.filter((l) => (l ?? "").trim()).length / 2) {
      const words = (ctx.intent.match(/[A-Za-z][A-Za-z0-9_.-]{2,30}/g) ?? []).filter(
        (w) => !/^(where|is|are|does|the|a|an|do|did|file|files|component|located|live|lives)$/i.test(w),
      );
      const pathRows = ctx.scanRows((line) => {
        const l = line.trim();
        if (!/^\s*(\.|\/|~)/.test(line)) return false;
        return words.some((w) => new RegExp("(^|[/\\w-])" + escapeRegExp(w) + "([/\\w.-]|$)", "i").test(l));
      });
      ctx.certifyBounded(pathRows, 15);
    }
  }
}

/** `filter`'s git-status rescue: answers group under section headers bound by the question's verbs. */
function gitStatusSectionRescue(ctx: RescueCtx): void {
  // git status groups its answers under section headers — the question's vocabulary names the
  // section: modified rows carry their `modified:` prefix, untracked rows are bare paths beneath
  // the untracked header. Only the asked section extracts; the rest of the status is noise.
  const wantModified = /\bmodified\b/.test(ctx.queryNorm);
  const wantUntracked = /\buntracked\b/.test(ctx.queryNorm);
  const wantStaged = /\b(staged|staged)\b/.test(ctx.queryNorm) || /\bto be committed\b/.test(ctx.queryNorm);
  if (!(wantModified || wantUntracked || wantStaged)) return;
  const gsHits: number[] = [];
  let inUntracked = false;
  let inStaged = false;
  for (let i = 0; i < ctx.lines.length; i++) {
    const l = ctx.lines[i] ?? "";
    if (/^Untracked files:/.test(l)) {
      inUntracked = true;
      inStaged = false;
      continue;
    }
    if (/^Changes to be committed:/.test(l)) {
      inStaged = true;
      inUntracked = false;
      continue;
    }
    if (/^Changes not staged/.test(l)) {
      inStaged = false;
      inUntracked = false;
      continue;
    }
    if (/^\S/.test(l)) {
      if (/^\S/.test(l) && !/^(Untracked|Changes)/.test(l)) {
        inUntracked = false;
        inStaged = false;
      }
    }
    if (wantModified && /^\s+(modified|deleted):\s+\S/.test(l) && !inStaged) gsHits.push(i);
    else if (wantStaged && /^\s+(modified|new file|deleted|renamed):\s+\S/.test(l) && inStaged) gsHits.push(i);
    else if (wantUntracked && inUntracked && /^\s+\S/.test(l) && !/^\s*\(/.test(l) && l.trim().length > 1)
      gsHits.push(i);
  }
  ctx.certifyBounded(gsHits, 30);
}

/** `filter`'s ping-statistics rescue. */
function pingStatsRescue(ctx: RescueCtx): void {
  if (!/\b(loss|lost|latency|rtt|ping|roundtrip|round trip)\b/.test(ctx.queryNorm)) return;
  // Multiple ping runs each carry their own trailer — pairing is positional: a run's rtt line
  // is the one within its own statistics block, never a later run's.
  for (let statIdx = 0; statIdx < ctx.lines.length; statIdx++) {
    if (/packets transmitted/.test(ctx.lines[statIdx] ?? "")) certifyPingBlock(ctx, statIdx);
  }
}

/** Certify one ping run's statistics row, its host-naming header, and its rtt trailer. */
function certifyPingBlock(ctx: RescueCtx, statIdx: number): void {
  ctx.certify(statIdx);
  // The statistics header names the host — without it the measurements are unattributed.
  if (statIdx > 0 && /--- .* ping statistics ---/.test(ctx.lines[statIdx - 1] ?? "")) {
    ctx.chosen.add(statIdx - 1);
    ctx.structurallyAdded.add(statIdx - 1);
  }
  for (let j = statIdx + 1; j <= Math.min(statIdx + 3, ctx.lines.length - 1); j++) {
    if (/^(rtt|round-trip)\s/.test((ctx.lines[j] ?? "").trim())) {
      ctx.certify(j);
      break;
    }
    if (/packets transmitted/.test(ctx.lines[j] ?? "")) break;
  }
}

/** `filter`'s terraform-outcome rescue. */
function terraformOutcomeRescue(ctx: RescueCtx): void {
  if (/\b(succeed|succeeded|success|successful|apply|applied|deploy|deployed)\b/.test(ctx.queryNorm)) {
    const tfHits = ctx.scanRows(
      (line) => /^(Apply|Destroy|Plan) complete!/.test(line) || /^Error:/.test(line) || /^Apply failed/.test(line),
    );
    ctx.certifyBounded(tfHits, 12);
  }
}

/** `filter`'s kernel-log rescue. */
function kernelLogRescue(ctx: RescueCtx): void {
  if (/\b(error|errors|fail|failed|failure|failures)\b/.test(ctx.queryNorm)) {
    const kHits = ctx.scanRows(
      (line) =>
        (/^\s*\[[\d\s.]+\]/.test(line) || /^[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d/.test(line.trim())) &&
        /\b(error|err|failed|failure|critical|panic)\b/i.test(line) &&
        // A row whose own severity is informational is never an error row however often its
        // message quotes the word — `INFO retrying after error condition` reports recovery.
        !/[:\]]\s+(INFO|DEBUG|TRACE|NOTICE|WARN|WARNING)\b/.test(line) &&
        // A negated mention is clearance, not evidence — "no error detected" certifies health.
        !/\bno\s+(error|errors|err|failure|failures|critical)\b/i.test(line),
    );
    ctx.certifyBounded(kHits, 25);
  }
}

/** `filter`'s login-listing rescue. */
function loginListingRescue(ctx: RescueCtx): void {
  const lm2 = ctx.intent.match(/\b(?:when did|did)\s+([a-z][a-z0-9_-]{1,31})\s+(?:last\s+)?log\s*in\b/i);
  if (!lm2) return;
  const user = lm2[1]!.toLowerCase();
  const uHits = ctx.scanRows((line) => {
    const first = (line.trim().split(/\s+/)[0] ?? "").toLowerCase();
    return first === user && /\d/.test(line);
  });
  ctx.certifyBounded(uHits, 5);
}

/** `filter`'s outdated-package rescue. */
function outdatedPackageRescue(ctx: RescueCtx): void {
  if (!/\b(outdated|out of date|upgrade|upgradable|updates available)\b/.test(ctx.queryNorm)) return;
  const hdrIdx = ctx.lines.findIndex(
    (l) => /^\s*Package\s+/.test(l ?? "") && /\b(Current|Wanted|Latest)\b/.test(l ?? ""),
  );
  if (!(hdrIdx >= 0)) return;
  ctx.certify(hdrIdx);
  certifyOutdatedRows(ctx, hdrIdx);
}

/** Certify contiguous package rows beneath the outdated header: three columns whose second is a
 * version or "missing"; the first divergent nonblank line ends the table. */
function certifyOutdatedRows(ctx: RescueCtx, hdrIdx: number): void {
  for (let i = hdrIdx + 1; i < ctx.lines.length; i++) {
    const parts = (ctx.lines[i] ?? "").trim().split(/\s+/);
    if (parts.length >= 3 && (/\d/.test(parts[1] ?? "") || /^missing$/i.test(parts[1] ?? ""))) {
      ctx.certify(i);
      continue;
    }
    if ((ctx.lines[i] ?? "").trim()) break;
  }
}

/** `filter`'s systemctl list-units rescue: LOAD/ACTIVE/SUB rows answer failed-services questions. */
function systemctlListUnitsRescue(ctx: RescueCtx): void {
  // systemctl list-units tabulates LOAD/ACTIVE/SUB — a failed-services question binds rows whose
  // active column reads failed, however the unit names are spelled. The table shape certifies:
  // the UNIT header row must be present, so prose mentioning failed never fires.
  if (/\b(fail|failed|failure|error|inactive|dead|broken)\b/.test(ctx.queryNorm)) {
    const hdr = ctx.lines.findIndex((l) => /^UNIT\s+LOAD\s+ACTIVE\s+SUB/.test((l ?? "").trim()));
    if (!(hdr >= 0)) return;
    // Every asked type binds, and negated types subtract — "services and timers" keeps both,
    // "units, excluding services" keeps everything but.
    const typeInc = new Set<string>();
    for (const wm of ctx.queryNorm.matchAll(
      /\b(?:which|what)\s+((?:services?|sockets?|timers?|mounts?)(?:\s+(?:and|or)?\s*(?:services?|sockets?|timers?|mounts?))*)/g,
    )) {
      for (const t of wm[1]!.match(/services?|sockets?|timers?|mounts?/g) ?? []) typeInc.add("." + t.replace(/s$/, ""));
    }
    for (const tm of [...typeInc]) {
      if (new RegExp("(?:not|except|excluding|without)\\s+" + tm.slice(1) + "s?").test(ctx.queryNorm))
        typeInc.delete(tm);
    }
    const typeExc = new Set(
      [...ctx.queryNorm.matchAll(/(?:not|except|excluding|without)\s+(services?|sockets?|timers?|mounts?)\b/g)].map(
        (tm) => "." + tm[1]!.replace(/s$/, ""),
      ),
    );
    const uHits = ctx.scanRows((line) => {
      const parts = line.trim().split(/\s+/);
      const unitName = parts[0] ?? "";
      const typeOk =
        (typeInc.size === 0 || [...typeInc].some((t) => unitName.endsWith(t))) &&
        ![...typeExc].some((t) => unitName.endsWith(t));
      return (
        parts.length >= 4 &&
        typeOk &&
        ((parts[2] === "failed" && /\b(fail|failed|failure|error|broken)\b/.test(ctx.queryNorm)) ||
          (parts[2] === "inactive" && /\b(inactive|dead|stopped)\b/.test(ctx.queryNorm)) ||
          (parts[3] === "dead" && /\b(dead|inactive)\b/.test(ctx.queryNorm)))
      );
    }, hdr + 1);
    if (uHits.length >= 1 && uHits.length <= 25) {
      ctx.certify(hdr);
      ctx.certifyRows(uHits);
    }
  }
}

/** `filter`'s connection-state rescue. */
function connectionStateRescue(ctx: RescueCtx): void {
  const statesAsked = [
    ...new Set(
      (ctx.queryNorm.match(/\b(established|listen|listening|time_wait|close_wait|syn_sent)\b/g) ?? []).map((w) =>
        w.replace("listening", "listen").toUpperCase(),
      ),
    ),
  ];
  // Negation reads structurally — "established, not listen" excludes listeners however
  // strongly the word matches. Absence checks are not exclusions: "are no sockets listening"
  // asks FOR the listeners that would disprove it, so only exclusion connectives subtract.
  for (const nm of ctx.queryNorm.matchAll(
    /\b(?:not|except|excluding|without)\s+(established|listen|listening|time_wait|close_wait|syn_sent)\b|\bno\s+(?:rows?|ctx.lines?\s+)?(established|listen|listening|time_wait|close_wait|syn_sent)\b/g,
  )) {
    const ex = (nm[1] ?? nm[2])!.replace("listening", "listen").toUpperCase();
    const ix = statesAsked.indexOf(ex);
    if (ix >= 0) statesAsked.splice(ix, 1);
  }
  if (statesAsked.length) {
    const cHits = ctx.scanRows((line) => {
      // Socket rows ctx.certify by their numeric address:port columns — a bracket alone is
      // log-level decoration, not evidence of a connection.
      const socketish =
        /\d+\.\d+\.\d+\.\d+(%\S+)?:\d|\*:\d|::1[:\s]|\[[0-9a-f:]+\]:\d|(?:^|\s)[0-9a-f]+(?::[0-9a-f]{0,4})+:%?\d/i.test(
          line,
        );
      return socketish && statesAsked.some((st) => new RegExp("\\b" + st + "\\b").test(line));
    });
    ctx.certifyBounded(cHits, 30);
  }
}

/** `filter`'s certificate-verification rescue. */
function certVerifyRescue(ctx: RescueCtx): void {
  if (/\b(cert|certificate|certificates|valid|validity|expired|expiry|verify|verification)\b/.test(ctx.queryNorm)) {
    const vHits = ctx.scanRows((line) => /^Verify return code:/.test(line.trim()));
    ctx.certifyBounded(vHits, 4);
  }
}

/** `filter`'s warning-row rescue. */
function warningRowRescue(ctx: RescueCtx): void {
  if (/\b(warn|warns|warning|warnings)\b/.test(ctx.queryNorm)) {
    const wHits = ctx.scanRows(
      (line) => /\bWARN(?:ING)?\b/.test(line) || /"level":\s*"warn/.test(line),
      0,
      ctx.lines.length,
    );
    ctx.certifyBounded(wHits, 25);
  }
}

/** `filter`'s status-value rescue. */
function statusValueRescue(ctx: RescueCtx): void {
  const stV = ctx.queryNorm.match(
    /\b(crashloopbackoff|imagepullbackoff|pending|completed|terminating|evicted|oomkilled)\b/,
  );
  if (!stV) return;
  const kubeHdr = ctx.lines.findIndex(
    (l) =>
      (/\bNAMESPACE\b/.test(l ?? "") && /\bSTATUS\b/.test(l ?? "")) || /^NAME\s+READY\s+STATUS/.test((l ?? "").trim()),
  );
  const stWord = stV[1]!.toUpperCase();
  const kHits = ctx.scanRows((line) => {
    const parts = line.trim().split(/\s+/);
    return parts.length >= 4 && parts.some((c) => c.toUpperCase().startsWith(stWord));
  });
  if (kubeHdr >= 0 && kHits.length >= 1 && kHits.length <= 25) {
    ctx.certify(kubeHdr);
    ctx.certifyRows(kHits);
  }
}

/** `filter`'s grep-context rescue: match rows bind with their context lines. */
function grepContextRescue(ctx: RescueCtx): void {
  // grep context output interleaves match rows (file:line:) with context rows (file-line-) — a
  // question asking where something is defined binds every row mentioning the symbol, whichever
  // separator shapes grep printed.
  const wm2 = ctx.intent.match(/\bwhere\s+(?:is|are|does)\b/i);
  if (!wm2) return;
  const words = (ctx.intent.match(/[A-Za-z][A-Za-z0-9_.-]{2,30}/g) ?? []).filter(
    (w) => !/^(where|is|are|does|the|a|an|do|did|defined|definition|declared|used|function|variable|const)$/i.test(w),
  );
  if (words.length) {
    const gHits = ctx.scanRows((line) => /^\S+[:\-]\d+[:\-]/.test(line) && words.some((w) => line.includes(w)));
    ctx.certifyBounded(gHits, 15);
  }
}

/** `filter`'s cli-error rescue. */
function cliErrorRescue(ctx: RescueCtx): void {
  if (/\b(error|errors|wrong|fail|failed|failure|problem|issue)\b/.test(ctx.queryNorm)) {
    const cHits2 = ctx.scanRows(
      (line) =>
        /^(error|fatal|panic)(:|\s)/.test(line.trim()) ||
        /^[a-z][\w-]*:.*\b(error|unexpected|invalid|unrecognized)\b/.test(line.trim()) ||
        /^Verify return code:\s*[1-9]/.test(line.trim()),
    );
    ctx.certifyBounded(cHits2, 20);
  }
}

/** `filter`'s mount-flags rescue. */
function mountFlagsRescue(ctx: RescueCtx): void {
  if (/\b(read.only|readonly|ro\b)/.test(ctx.queryNorm) || /\bread.only\b/.test(ctx.queryNorm)) {
    const mHits = ctx.scanRows((line) => /^\S+ on \S+ type \S+/.test(line.trim()) && /\(ro[,)]/.test(line));
    ctx.certifyBounded(mHits, 20);
  }
}

/** `filter`'s route-row rescue. */
function routeRowRescue(ctx: RescueCtx): void {
  if (/\b(gateway|default route|gw)\b/.test(ctx.queryNorm)) {
    const rHits = ctx.scanRows((line) => /^default (via|dev)/.test(line.trim()));
    ctx.certifyBounded(rHits, 4);
  }
}

/** `filter`'s tls-session rescue. */
function tlsSessionRescue(ctx: RescueCtx): void {
  if (/\b(tls|ssl|protocol version|cipher)\b/.test(ctx.queryNorm)) {
    const tHits = ctx.scanRows((line) => {
      const lt = line.trim();
      return (
        (/^Protocol\s*:/.test(lt) && /\b(tls|ssl|protocol)\b/.test(ctx.queryNorm)) ||
        (/^Cipher\s*:/.test(lt) && /\bcipher\b/.test(ctx.queryNorm))
      );
    });
    ctx.certifyBounded(tHits, 4);
  }
}

/** `filter`'s compiler-warning rescue. */
function compilerWarningRescue(ctx: RescueCtx): void {
  if (/\b(warning|warnings)\b/.test(ctx.queryNorm)) {
    const cwHits = new Set<number>();
    for (const i of ctx.scanRows((line) => /^warning(\[|:)/i.test(line.trim()))) {
      cwHits.add(i);
      for (let j = i + 1; j <= Math.min(i + 3, ctx.lines.length - 1); j++) {
        if (/^\s+(-->|\||\^)/.test(ctx.lines[j] ?? "")) cwHits.add(j);
        else break;
      }
    }
    if (!(cwHits.size >= 1 && cwHits.size <= 40)) return;
    ctx.certifyRows(cwHits);
  }
}

/** `filter`'s tool-error rescue. */
function toolErrorRescue(ctx: RescueCtx): void {
  if (/\b(error|errors|wrong|fail|failed|failure|succeed|success)\b/.test(ctx.queryNorm)) {
    const tHits2 = ctx.scanRows(
      (line) => /^[a-z][\w-]+ (error|fatal):/.test(line.trim()) || /##\[(error|warning)\]/i.test(line),
    );
    ctx.certifyBounded(tHits2, 15);
  }
}

/** `filter`'s grep-count rescue. */
function grepCountRescue(ctx: RescueCtx): void {
  if (/\bhow many\b/.test(ctx.queryNorm)) {
    const cntRows = ctx.scanRows((line) => /^\S+:\d+$/.test(line.trim()));
    if (!(cntRows.length >= 2 && cntRows.length <= 40)) return;
    ctx.certifyRows(cntRows);
  }
}

/** `filter`'s cron-row rescue. */
function cronRowRescue(ctx: RescueCtx): void {
  if (/\bwhen\b/.test(ctx.queryNorm)) {
    const qWords = new Set(
      ctx.queryNorm
        .split(/\s+/)
        .map((w) => w.replace(/[^a-z0-9]/g, ""))
        .filter((w) => w.length > 3),
    );
    qWords.delete("when");
    qWords.delete("does");
    qWords.delete("with");
    qWords.delete("cron");
    qWords.delete("crontab");
    qWords.delete("schedule");
    const qWordList = [...qWords];
    const cronRows = ctx.scanRows((line) => {
      const l = line.trim();
      if (!/^([*\d]|@(reboot|daily|hourly|weekly|monthly|yearly))/.test(l)) return false;
      if (!/^(@\w+|[\d*/,\-]+(\s+[\d*/,\-]+){4})\s/.test(l) && !/^@\w+\s/.test(l)) return false;
      const lw = l.toLowerCase();
      return qWordList.some((w) => lw.includes(w));
    });
    ctx.certifyBounded(cronRows, 10);
  }
}

/** `filter`'s constant-answer rescue. */
function constantAnswerRescue(ctx: RescueCtx): void {
  if (/\b(what|how much|how many)\b/.test(ctx.queryNorm) && !/\bused\b|\bcalled\b|\breferenced\b/.test(ctx.queryNorm)) {
    const stem2 = (w: string) => w.replace(/(ies|ing|es|s)$/, "").replace(/y$/, "");
    const qWords = new Set(
      ctx.queryNorm
        .split(/\s+/)
        .filter((w) => w.length > 3)
        .map((w) => w.replace(/[^a-z0-9]/g, ""))
        .filter((w) => w.length > 3)
        .map(stem2),
    );
    for (const stopW of [
      "what",
      "much",
      "many",
      "with",
      "does",
      "limit",
      "value",
      "current",
      "configured",
      "setting",
      "there",
    ])
      qWords.delete(stopW);
    if (qWords.size > 0) {
      const qWordList = [...qWords];
      const cstHits = ctx.scanRows((line) => {
        const m =
          /^\s*(?:export\s+)?(?:const|let|var|final|static)\s+([A-Za-z_][\w]*)\s*[:=]/.exec(line) ??
          /^\s*#define\s+([A-Za-z_]\w*)/.exec(line) ??
          /^\s*([A-Z][A-Z_]{3,})\s*=/.exec(line);
        if (!m) return false;
        const parts = (m[1] ?? "")
          .toLowerCase()
          .split(/_|(?=[A-Z])/)
          .map((x) => x.toLowerCase())
          .filter(Boolean)
          .map(stem2);
        return qWordList.some((w) =>
          parts.some((pp) => pp === w || (pp.length > 3 && pp.startsWith(w)) || (w.length > 3 && w.startsWith(pp))),
        );
      });
      ctx.certifyBounded(cstHits, 6);
    }
  }
}

/** `filter`'s function-definition rescue. */
function functionDefRescue(ctx: RescueCtx): void {
  if (
    !/\bhow\b/.test(ctx.queryNorm) ||
    !/\b(handle|work|parse|process|implement|compute|calculate|does)\b/.test(ctx.queryNorm)
  )
    return;
  const qWords2 = ctx.queryNorm
    .split(/\s+/)
    .map((w) => w.replace(/[^a-z0-9]/g, ""))
    .filter((w) => w.length > 3);
  const fnHits = new Set<number>();
  for (let i = 0; i < ctx.lines.length; i++) {
    const l = ctx.lines[i] ?? "";
    const fm =
      /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)|^\s*def\s+([A-Za-z_]\w*)|^\s*(?:export\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?(?:\(|\w+\s*=>)/.exec(
        l,
      );
    if (!fm) continue;
    const fname = (fm[1] ?? fm[2] ?? fm[3] ?? "").toLowerCase();
    if (!qWords2.some((w) => fname.includes(w) || w.includes(fname))) continue;
    fnHits.add(i);
    for (const j of /^\s*def\s/.test(l) ? pythonBodyRows(ctx, i) : jsBodyRows(ctx, i)) fnHits.add(j);
  }
  if (fnHits.size >= 1 && fnHits.size <= 80) ctx.certifyRows(fnHits);
}

/** Rows of a python function body: everything more indented than the `def`, blanks included, within
 * sixty lines. */
function pythonBodyRows(ctx: RescueCtx, i: number): number[] {
  const baseIndent = /^\s*/.exec(ctx.lines[i] ?? "")?.[0].length ?? 0;
  const rows: number[] = [];
  for (let j = i + 1; j < ctx.lines.length && j - i <= 60; j++) {
    const lj = ctx.lines[j] ?? "";
    if (lj.trim() === "") {
      rows.push(j);
      continue;
    }
    const ind = /^\s*/.exec(lj)?.[0].length ?? 0;
    if (ind <= baseIndent) break;
    rows.push(j);
  }
  return rows;
}

/** Rows of a brace-delimited function body, quote-aware: quoted braces are string content, never
 * structure — `const suffix = "}"` does not close the function, and counting it truncates the answer
 * mid-body. Quote state carries across lines so a multi-line template literal cannot reopen the count
 * either. Includes the opening row. */
function jsBodyRows(ctx: RescueCtx, i: number): number[] {
  const rows: number[] = [];
  let depth = 0;
  let opened = false;
  let quote: string | null = null;
  for (let j = i; j < ctx.lines.length && j - i <= 60; j++) {
    rows.push(j);
    const lj = ctx.lines[j] ?? "";
    let k = 0;
    while (k < lj.length) {
      const ch = lj[k]!;
      if (quote) {
        if (ch === "\\") k++;
        else if (ch === quote) quote = null;
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "/" && lj[k + 1] === "/") break;
      else if (ch === "{") {
        depth++;
        opened = true;
      } else if (ch === "}") depth--;
      k++;
    }
    if (opened && depth <= 0) break;
  }
  return rows;
}

/** `filter`'s markdown-section rescue. */
function markdownSectionRescue(ctx: RescueCtx): void {
  if (/\b(how|what|when|where|why)\b/.test(ctx.queryNorm)) {
    const qWords3 = ctx.queryNorm
      .split(/\s+/)
      .map((w) => w.replace(/[^a-z0-9]/g, ""))
      .filter((w) => w.length > 3);
    const mdHits = new Set<number>();
    for (let i = 0; i < ctx.lines.length; i++) {
      const l = ctx.lines[i] ?? "";
      const hm = /^(#{1,4})\s+(.+)/.exec(l);
      if (!hm) continue;
      const hw = (hm[2] ?? "").toLowerCase();
      if (!qWords3.some((w) => hw.includes(w))) continue;
      mdHits.add(i);
      const lvl = (hm[1] ?? "").length;
      for (let j = i + 1; j < ctx.lines.length && j - i <= 40; j++) {
        const lj = ctx.lines[j] ?? "";
        const nh = /^(#{1,4})\s/.exec(lj);
        if (nh && (nh[1] ?? "").length <= lvl) break;
        mdHits.add(j);
      }
    }
    if (mdHits.size >= 2 && mdHits.size <= 60) {
      ctx.certifyRows(mdHits);
    }
  }
}

/** `filter`'s kubectl-key-value rescue. */
function kubectlKvRescue(ctx: RescueCtx): void {
  const kvWords = ctx.queryNorm.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const kvHits = ctx.scanRows((line) => {
    const m = /^([A-Za-z][A-Za-z ]{1,30}):\s+(\S.*)$/.exec(line.trim());
    if (!m || (m[1] ?? "").trim().split(/\s+/).length > 3) return false;
    const key = (m[1] ?? "").toLowerCase().replace(/\s+/g, "");
    return kvWords.some(
      (w) =>
        !KUBECTL_KV_STOP.has(w) &&
        (key === w || (key.length > 2 && w.length > 2 && (key.startsWith(w) || w.startsWith(key)))),
    );
  });
  let kvShape = 0;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (/^[A-Za-z][A-Za-z ]{1,30}:\s+\S/.test((ctx.lines[i] ?? "").trim())) kvShape++;
  }
  if (kvShape >= 2 && kvHits.length >= 1 && kvHits.length <= 5) {
    ctx.certifyRows(kvHits);
  }
}

/** Certify the strict extremum of at least three rows: ties certify nothing, since a tied top carries
 * no discrimination. */
function certifyExtremeRow(ctx: RescueCtx, rows: Array<[number, number]>, smallest: boolean): void {
  if (rows.length < 3) return;
  rows.sort((a, b) => (smallest ? a[1] - b[1] : b[1] - a[1]));
  const top = rows[0];
  if (top && top[1] !== rows[1]?.[1]) {
    ctx.chosen.add(top[0]);
    ctx.structurallyAdded.add(top[0]);
  }
}

/** `filter`'s authentication-failure rescue. */
function authFailureRescue(ctx: RescueCtx): void {
  if (/\b(why|fail|failed|failure|cant|cannot|can't|denied|refused|error|problem|issue|unable)\b/.test(ctx.queryNorm)) {
    const aHits = ctx.scanRows((line) =>
      /Permission denied|Authentication failed|authentication failure|Access denied|Connection refused/i.test(line),
    );
    ctx.certifyBounded(aHits, 6);
  }
}

/** `filter`'s ls-size rescue: the fifth whitespace field of a permission-led row answers largest-file questions. */
function lsSizeRescue(ctx: RescueCtx): void {
  // ls -la rows carry no header at all — the size column is the fifth whitespace field of a
  // permission-led row, and a largest-file question extracts exactly the row topping it.
  if (/\b(largest|biggest|smallest)\b/.test(ctx.queryNorm) && /\b(file|files)\b/.test(ctx.queryNorm)) {
    const rows: Array<[number, number]> = [];
    for (let i = 0; i < ctx.lines.length; i++) {
      const l = ctx.lines[i] ?? "";
      const m2 = /^[-dl][-rwx]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s/.exec(l);
      if (m2) rows.push([i, Number(m2[1])]);
    }
    certifyExtremeRow(ctx, rows, /\bsmallest\b/.test(ctx.queryNorm));
  }
}

/** `filter`'s firewall-table rescue. */
function firewallTableRescue(ctx: RescueCtx): void {
  if (!/\b(denied|deny|blocked|dropped|reject|rejected)\b/.test(ctx.queryNorm)) return;
  let fwVerdict = "DENY";
  if (/\bdrop/.test(ctx.queryNorm)) fwVerdict = "DROP";
  else if (/\breject/.test(ctx.queryNorm)) fwVerdict = "REJECT";
  const fwHeader = ctx.lines
    .slice(0, 8)
    .findIndex((l) => /^To\s+Action\s+From/.test((l ?? "").trim()) || /^target\s+prot/i.test((l ?? "").trim()));
  const fwHits = ctx.scanRows((line) => {
    const parts = line.trim().split(/\s+/);
    return parts.length >= 3 && parts.some((c) => c.toUpperCase() === fwVerdict);
  });
  if (!(fwHits.length >= 1 && fwHits.length <= 20)) return;
  if (fwHeader >= 0) ctx.certify(fwHeader);
  ctx.certifyRows(fwHits);
}

/** `filter`'s du-size rescue: biggest-directory questions extract the topping size row. */
function duSizeRescue(ctx: RescueCtx): void {
  // du rows are a size and a path with no header at all — the biggest-directory question ranks
  // the suffixed first column exactly like ls ranks its fifth.
  if (
    !/\b(largest|biggest|most space|smallest)\b/.test(ctx.queryNorm) ||
    !/\b(dir|directory|directories|folder|space)\b/.test(ctx.queryNorm)
  )
    return;
  certifyExtremeRow(ctx, duRows(ctx), /\bsmallest\b/.test(ctx.queryNorm));
}

/** `[line, scaled size]` rows of a du listing — a suffixed first column and a path, no header. */
function duRows(ctx: RescueCtx): Array<[number, number]> {
  const rows: Array<[number, number]> = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    const m3 = /^\s*(\d+(?:\.\d+)?)([KMGT]?)B?\s+\S/.exec((ctx.lines[i] ?? "").trim());
    if (m3 && (m3[2] || /^\s*\d/.test(ctx.lines[i] ?? ""))) {
      const num = parseFloat(m3[1] ?? "0") * (DU_SCALE[(m3[2] ?? "").toLowerCase()] ?? 1);
      rows.push([i, num]);
    }
  }
  return rows;
}

/** `filter`'s lowercase-status-table rescue. */
function lowercaseStatusRescue(ctx: RescueCtx): void {
  if (/\b(fail|failed|failing|failure|error|errors|broken|down)\b/.test(ctx.queryNorm)) {
    let stHeader = -1;
    for (let i = 0; i < Math.min(ctx.lines.length, 8); i++) {
      if (/\bSTATUS\b/.test(ctx.lines[i] ?? "") && !/\d/.test(ctx.lines[i] ?? "")) {
        stHeader = i;
        break;
      }
    }
    if (!(stHeader >= 0)) return;
    const stHits = ctx.scanRows((line) => {
      const parts = line.trim().split(/\s+/);
      return parts.length >= 3 && parts.some((c) => /^(failed|error|uninstalling|pending-install)$/.test(c));
    }, stHeader + 1);
    if (stHits.length >= 1 && stHits.length <= 20) {
      ctx.certify(stHeader);
      ctx.certifyRows(stHits);
    }
  }
}

/** `filter`'s curl-trace rescue. */
function curlTraceRescue(ctx: RescueCtx): void {
  if (/\b(status|status code|response code|http code|response)\b/.test(ctx.queryNorm)) {
    const cvHits = ctx.scanRows((line) => /^<\s*HTTP\/[\d.]+\s+\d{3}/.test(line.trim()));
    ctx.certifyBounded(cvHits, 4);
  }
}

/** `filter`'s resolver-config rescue. */
function resolverConfigRescue(ctx: RescueCtx): void {
  if (/\b(dns|nameserver|nameservers|resolver|resolv)\b/.test(ctx.queryNorm)) {
    const nsHits = ctx.scanRows((line) => /^nameserver\s+\S+/.test(line.trim()));
    ctx.certifyBounded(nsHits, 6);
  }
}

/** `filter`'s json-scalar rescue. */
function jsonScalarRescue(ctx: RescueCtx): void {
  const jqWords = ctx.queryNorm.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
  const byKey = jsonScalarKeys(ctx.lines);
  if (!(byKey.size >= 3)) return;
  const jHits = new Set<number>();
  for (const [key, idxs] of byKey) {
    if (idxs.length === 1 && jsonKeyMatchesQuery(key, jqWords)) jHits.add(idxs[0]!);
  }
  if (jHits.size >= 1 && jHits.size <= 4) ctx.certifyRows(jHits);
}

/** Key positions of scalar `"key": value` rows, grouped by lowercase key. */
function jsonScalarKeys(lines: string[]): Map<string, number[]> {
  const byKey = new Map<string, number[]>();
  for (let i = 0; i < lines.length; i++) {
    const m4 = /^\s*"([A-Za-z_]\w*)"\s*:\s*("?[^{}\[\]"\s][^",]*"?)\s*,?\s*$/.exec(lines[i] ?? "");
    if (!m4) continue;
    const key = (m4[1] ?? "").toLowerCase();
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(i);
  }
  return byKey;
}

/** Whether a json key answers one of the query words: exact, underscore/camel segment, or affix match. */
function jsonKeyMatchesQuery(key: string, jqWords: string[]): boolean {
  const parts = key
    .split(/_|(?=[A-Z])/)
    .map((x) => x.toLowerCase())
    .filter(Boolean);
  for (const w of jqWords) {
    if (JQ_STOP.has(w)) continue;
    if (
      key === w ||
      parts.includes(w) ||
      (w.length > 3 && key.startsWith(w)) ||
      (w.length >= 2 && key.length > w.length + 1 && key.endsWith(w))
    ) {
      return true;
    }
  }
  return false;
}

/** `filter`'s specific-subject verdict rescue. */
function subjectVerdictRescue(ctx: RescueCtx): void {
  const vq = ctx.intent.match(
    /\b(?:did|does|is|was|has)\s+([a-z][a-z0-9._-]{2,30})\s+(?:fail|failed|crash|crashed|break|broke|die|died|stop|succeed|succeeded|complete|restart)/i,
  );
  if (!(vq && ctx.chosen.size > 0)) return;
  const subj = vq[1]!.toLowerCase();
  if (
    !/^(it|this|that|the|they|service|server|process|job|task|test|build|deploy|deployment|pod|container)$/.test(subj)
  ) {
    const mentioned = [...ctx.chosen].some((ri) => (ctx.lines[ri] ?? "").toLowerCase().includes(subj));
    if (!mentioned) {
      ctx.chosen.clear();
      ctx.structurallyAdded.clear();
    }
  }
}

/** `filter`'s stash-listing rescue: the most-recent question binds the lowest-indexed row. */
function stashListingRescue(ctx: RescueCtx): void {
  if (/\b(most recent|latest|last)\b/.test(ctx.queryNorm) && /\bstash\b/.test(ctx.queryNorm)) {
    for (let i = 0; i < ctx.lines.length; i++) {
      if (/^stash@\{0\}/.test((ctx.lines[i] ?? "").trim())) {
        ctx.certify(i);
        break;
      }
    }
  }
}

/** The typed-evidence null-gate scan: plausible evidence is a line carrying the asked type with question
 * overlap; protective evidence is unresolved failure or concrete-typed overlap proofing the output is not
 * confidently empty. The scan only ever widens the veto — never narrows it. */
/** Inflection stem: suffix-stripped with doubled-consonant repair — "stopped" and "stop" share a stem.
 * Inflection must not hide multi-facet evidence: "finished cleanly" is the answer to "finish ... clean"
 * whether or not the suffixes match exactly. */
function stemToken(t: string): string {
  if (t.length <= 5) return t;
  const cut = t.replace(/(?:ing|ed|ly|es|s)$/, "");
  return /(.)\1$/.test(cut) && cut.length > 3 ? cut.slice(0, -1) : cut;
}

/** Alias- and stem-aware overlap count: exact tokens, stems, and either form of each alias all count. */
function stemmedOverlap(lt: ReadonlySet<string>, rescueTokens: ReadonlySet<string>): number {
  const stems = new Set<string>();
  for (const tok of lt) stems.add(stemToken(tok));
  let n = 0;
  for (const q of rescueTokens)
    if (
      lt.has(q) ||
      stems.has(stemToken(q)) ||
      (TOKEN_ALIASES[q] && (lt.has(TOKEN_ALIASES[q]!) || stems.has(stemToken(TOKEN_ALIASES[q]!))))
    )
      n++;
  return n;
}

/** Whether a typed-evidence line vetoes confident-null compression: unresolved failure evidence is
 * action-critical in any renderer, and any line carrying a concrete value of a requested type — a
 * deadline for a when-query, a version for a which-query — is proof the output is not confidently
 * empty: deep-negative scores on such a line mean the shape is alien to the model, and alien shapes
 * are uncertainty, never a certified null. */
function typedEvidenceProtective(ctx: RescueCtx, i: number, x: string, overlap: number): boolean {
  const resolvedEvidence =
    !ctx.wantsResolution && /\b(inactive|resolved|closed)\b|no longer affects/.test(ctx.normOf(i));
  if ((x === "error" || x === "blocked") && !resolvedEvidence) return true;
  return overlap >= 2 && concreteTypeValue(x, ctx.lines[i]!);
}

function typedEvidenceScan(ctx: RescueCtx): { plausible: boolean; protective: boolean } {
  let plausible = false;
  let protective = false;
  if (!ctx.qtypes.size) return { plausible, protective };
  // The scan never exits early: the gate it feeds excludes shell echoes while the exit condition did not, so
  // a dated prompt could end the scan before the protective line, and inflected-only matches must reach the
  // stemmed test rather than the exact-overlap gate. It is linear and cheap next to scoring itself.
  for (let i = 0; i < ctx.lines.length && !(plausible && protective); i++) {
    const hit = typedLineEvidence(ctx, i);
    plausible ||= hit.plausible;
    protective ||= hit.protective;
  }
  return { plausible, protective };
}

/** One line's typed-evidence contribution. Cheap lexical gates run before the expensive freshness
 * checks: the stale/host tests scan the output per call, so applying them to every line of a large
 * log is quadratic, while overlap filtering first means they only run on the rare lines that could
 * possibly matter. */
function typedLineEvidence(ctx: RescueCtx, i: number): { plausible: boolean; protective: boolean } {
  const none = { plausible: false, protective: false };
  const neededOverlap = 1;
  const tokenSet = ctx.selectionTokenSet(ctx.lines[i]!);
  const stemmed = stemmedOverlap(tokenSet, ctx.rescueTokens);
  let overlap = 0;
  for (const q of ctx.rescueTokens) if (tokenSet.has(q)) overlap++;
  if (stemmed < 2 && overlap < neededOverlap) return none;
  if (ctx.wrongContext(i)) return none;
  let protective = false;
  if (stemmed >= 2) {
    for (const x of ctx.qtypes) {
      if (concreteTypeValue(x, ctx.lines[i]!)) {
        protective = true;
        break;
      }
    }
  }
  if (overlap < neededOverlap) return { plausible: false, protective };
  const ltypes = ctx.lineTypes(i);
  for (const x of ctx.qtypes) {
    if (NUMERIC_TYPES.has(x) ? concreteTypeValue(x, ctx.lines[i]!) || ltypes.has(x) : ltypes.has(x)) {
      if (typedEvidenceProtective(ctx, i, x, overlap)) protective = true;
      return { plausible: true, protective };
    }
  }
  return { plausible: false, protective };
}

const QUALIFICATION_SPAN =
  /\b(?:provided|unless|within|up to|subject to|but only|except|however|as long as|so long as|only if|must|required|note that|important|warning|caution|do not|don't|never|always|avoid|avoiding|refrain|must not|should not|shouldn't|be sure|remember to|make sure|ensure|forbidden|not permitted|prohibited\w*)\b/i;

/** Refine long natural-retrieval lines to their evidence-bearing sentences, always keeping qualification
 * clauses and citation markers. A line that would barely shrink stays whole. */
function refineRenderedSpans(ctx: RescueCtx, renderedCompact: readonly string[]): string[] {
  return renderedCompact.map((renderedLine) => {
    // Dense retrieval items already went through refineDenseLine's richer span semantics; a second generic
    // pass can only re-fragment what that pass deliberately kept, so it skips them entirely.
    if (renderedLine.length < 240 || /^\s*-\s*\[[^\]]+\]/.test(renderedLine)) return renderedLine;
    const citationMasks: string[] = [];
    const maskedLine = renderedLine.replace(/\[item:\s*[^\]]+\]|^\[\d+\]\s*[^:\]]*:/g, (m) => {
      citationMasks.push(m);
      return `\uE000${citationMasks.length - 1}\uE001`;
    });
    const sentences = maskedLine.split(/(?<=[.!?])\s+(?=[A-Z0-9"'\[(])/);
    if (sentences.length < 2) return renderedLine;
    const unmask = (x: string): string => x.replace(/\uE000(\d+)\uE001/g, (_w, i) => citationMasks[Number(i)]!);
    const keepIdx = new Set<number>();
    let evidenceSentences = 0;
    for (const [si, maskedSentence] of sentences.entries()) {
      const sentence = unmask(maskedSentence);
      const citation = /\uE000\d+\uE001/.test(maskedSentence) || /\[item:\s*[^\]]+\]|^\[\d+\]/.test(sentence);
      const overlap = ctx.rescueOverlapCount(sentence);
      const typed = [...ctx.qtypes].some((type) => concreteTypeValue(type, sentence));
      const strongEvidence = overlap >= 2 || (overlap >= 1 && typed);
      if (citation || strongEvidence || QUALIFICATION_SPAN.test(sentence)) {
        keepIdx.add(si);
        if (strongEvidence) evidenceSentences++;
        // A qualification pronoun refers to the action in the sentence before it; keeping the restriction
        // while dropping its antecedent re-attaches it to whatever fact survives instead.
        if (QUALIFICATION_SPAN.test(sentence) && si > 0) keepIdx.add(si - 1);
      }
    }
    const keep = sentences.map((x) => unmask(x)).filter((_x, si) => keepIdx.has(si));
    if (!evidenceSentences) return renderedLine;
    const joined = keep.join(" ");
    return joined.length < renderedLine.length * 0.8 ? joined : renderedLine;
  });
}

/** Tree-output detection: many indented path rows and an indirect path question mean the output is a file
 * tree whose lines are cheap scaffolding rather than evidence. */
function treeLikeScan(lines: readonly string[]): boolean {
  if (lines.length <= 100) return false;
  let pathLines = 0;
  const limit = Math.min(lines.length, 240);
  for (let i = 0; i < limit; i++) {
    if (/^\s+(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+\.[a-z0-9]+\s*$/i.test(lines[i]!)) pathLines++;
  }
  return pathLines >= 12;
}

/** Dense-tabular detection: comma, alignment, or pipe rows dominating the first lines mean the output is a
 * dense table whose evidence is fragmented across columns. */
function denseTabularScan(lines: readonly string[]): boolean {
  if (lines.length < 8) return false;
  const limit = Math.min(lines.length, 200);
  let commaRows = 0;
  let alignedRows = 0;
  let pipeRows = 0;
  for (let i = 0; i < limit; i++) {
    const line = lines[i]!;
    if ((line.match(/,/g) ?? []).length >= 2) commaRows++;
    if (/\S\s{2,}\S/.test(line)) alignedRows++;
    if ((line.match(/\|/g) ?? []).length >= 2) pipeRows++;
  }
  return Math.max(commaRows, alignedRows, pipeRows) >= Math.min(10, Math.ceil(limit / 3));
}

/** Whether a PASS/checkmark line itself carries the requested typed value — a deadline, a version, an
 * amount. Success vocabulary is intrinsic to pass lines, so a status-type match proves nothing; only
 * value-carrying types (dates, amounts, versions, references) make the wrapper evidence. */
function passLineCarriesValue(ctx: RescueCtx, i: number): boolean {
  for (const type of evidenceTypesNormalized(ctx.normOf(i))) {
    if (type === "status") continue;
    if (ctx.qtypes.has(type) && concreteTypeValue(type, ctx.lines[i]!)) return true;
  }
  return false;
}

/** Best utility among evidence-shaped lines: shell echoes and valueless pass lines are boilerplate whose
 * residual utility must not veto an otherwise empty output's confident null. */
function evidenceMaxUtilityScan(ctx: RescueCtx): number {
  let best = -1e9;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (ctx.utility[i]! <= -1e8) continue;
    // A shell echo or green checkmark that itself carries the requested typed value — a deadline, a version, an
    // amount — is evidence in an unusual wrapper, not boilerplate: a renderer-shifted score must not let the
    // null gate erase it. Only bare echoes and valueless pass ctx.lines are excluded.
    if (/^\s*\$\s/.test(ctx.lines[i]!)) continue;
    if (/^\s*(?:PASS\b|✓\s)/.test(ctx.lines[i]!) && !passLineCarriesValue(ctx, i)) continue;
    if (ctx.utility[i]! > best) best = ctx.utility[i]!;
  }
  return best;
}

/** Final attribution check: when the output carries the question's subject somewhere but the selection does
 * not, whatever survived cannot answer — the values are unbound fragments or decoys, and that is never a
 * compression decision but a fail-open. The same discipline certifies nulls. */
function attributionUnbound(ctx: RescueCtx, selected: readonly number[]): boolean {
  const subjectTermsFinal = [...ctx.rescueTokens].filter((q) => !TYPE_WORDS.has(q) && ctx.standaloneTok(q));
  const carriesSubject = (line: string) => {
    const lt = ctx.selectionTokenSet(line);
    return subjectTermsFinal.some((q) => tokenHit(lt, q));
  };
  const hasLiveSubjectCarrier = () =>
    ctx.lines.some(
      (l, li) =>
        carriesSubject(l ?? "") &&
        !/^\s*\$\s/.test(l ?? "") &&
        !/^\s*(?:PASS\b|✓\s)/.test(l ?? "") &&
        !ctx.staleParent(li) &&
        !ctx.explicitStale(li) &&
        !ctx.hostMismatchAt(li),
    );
  let unbound = false;
  if (subjectTermsFinal.length && selected.length) {
    const outputHasSubject = hasLiveSubjectCarrier();
    const selectionHasSubject = selected.some((i) => carriesSubject(ctx.lines[i]!));
    // A structurally certified answer row in the selection is the binding itself: the question's manner
    // vocabulary never had to appear in it for the row to be the answer, and voiding the delivery strictly
    // loses information the extraction already certified.
    const selectionHasStructure = selected.some((i) => ctx.structurallyAdded.has(i));
    unbound = outputHasSubject && !selectionHasSubject && !selectionHasStructure;
  } else if (subjectTermsFinal.length && !selected.length) {
    // The same discipline certifies nulls: "nothing relevant" can only be confident when nothing in the
    // output even mentions the question's subject. Typeless natural questions — "what caused the crash" —
    // otherwise get null-certified by a −6 fallback on shapes the model has never seen, which is the exact
    // signature of the noise lottery, not of emptiness.
    // Tautological carriers prove nothing: the command echo repeats the query because the user ran it, pass
    // boilerplate is scaffolding, and stale or host-mismatched ctx.lines are excluded from exactly the same scan
    // in the null machinery — a certified empty output is one where nothing live even mentions the subject.
    const subjectCarrier = hasLiveSubjectCarrier();
    if (subjectCarrier) unbound = true;
  }
  return unbound;
}

/** Consecutive-duplicate collapse and citation compaction: repeated verbatim lines carry no information
 * unless the query is about multiplicity or ordering, and a citation whose title already appears in its
 * evidence line drops only the proven duplicate title bytes. */
function compactCitations(ctx: RescueCtx, rendered: string[], selected: readonly number[]): string[] {
  // Logs repeat identical ctx.lines verbatim; consecutive copies carry no information unless the query is about
  // multiplicity or ordering. Non-consecutive duplicates are never collapsed: a state sequence like A-B-A is
  // exactly the evidence for rollout, rollback and transition questions, and even for neutral queries the
  // interleaving is what the output actually contained.
  if (
    !/\b(?:how many|how often|count|number of times|occurrences?|frequency|repeatedly|when did|history|timeline|transitions?|rollouts?|rollbacks?|sequence|order|before|after|first|then|again|flapping)\b/i.test(
      ctx.intent,
    )
  ) {
    for (let k = rendered.length - 1; k > 0; k--) {
      if (rendered[k] === rendered[k - 1]) rendered.splice(k, 1);
    }
  }
  // Source-list citations repeat the item title even when the selected evidence line already carries that exact
  // title. Keep the ordinal, source and item id but drop only the proven duplicate title bytes; if the title is not
  // present elsewhere (for example when a body continuation was selected), retain the full citation unchanged.
  const denseOrdinal = new Map<number, number>();
  let denseCount = 0;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (/^\s*-\s*\[[^\]]+\]/.test(ctx.lines[i]!)) denseOrdinal.set(i, denseCount++);
  }
  return rendered.map((renderedLine, position) => {
    const citation = /^\[(\d+)\]\s*([^:\]]+):\s*(.*?)\s*(\[item:\s*[^\]]+\])\s*$/.exec(renderedLine);
    if (!citation) return renderedLine;
    const title = citation[3]!.trim();
    const duplicated =
      title.length >= 8 &&
      rendered.some(
        (other, otherPosition) =>
          otherPosition !== position &&
          denseOrdinal.get(selected[otherPosition]!) === Number(citation[1]) &&
          other.includes(title),
      );
    return duplicated ? `[${citation[1]}] ${citation[2]} ${citation[4]}` : renderedLine;
  });
}

const FILETREE_TYPE_VOCABULARY = new Set([
  "blocked",
  "block",
  "hold",
  "held",
  "stopped",
  "paused",
  "deadline",
  "due",
  "expiry",
  "expires",
  "cost",
  "fee",
  "price",
  "rate",
  "premium",
  "version",
  "revision",
  "release",
  "build",
  "owner",
  "contact",
  "error",
  "bug",
  "issue",
  "config",
  "setting",
  "current",
  "applies",
  "apply",
  "find",
  "check",
  "which",
  "what",
]);

const DURATION_SCOPE_STOP = new Set([
  "what",
  "which",
  "was",
  "were",
  "the",
  "slowest",
  "fastest",
  "longest",
  "shortest",
  "query",
  "queries",
  "duration",
  "latency",
  "against",
  "took",
  "time",
  "for",
  "ms",
  "did",
  "take",
  "long",
  "how",
]);

const DOCKER_INSPECT_STOPWORDS = new Set([
  "what",
  "is",
  "the",
  "of",
  "for",
  "container",
  "docker",
  "inspect",
  "does",
  "do",
  "a",
  "an",
  "in",
  "on",
  "its",
  "it",
  "which",
  "how",
  "much",
  "many",
  "are",
  "there",
  "any",
  "running",
]);

const EXIT_STATUS_FAIL_STOP = new Set([
  "did",
  "do",
  "does",
  "any",
  "the",
  "fail",
  "failed",
  "fails",
  "failure",
  "failures",
  "error",
  "errors",
  "crash",
  "crashed",
  "job",
  "jobs",
  "task",
  "tasks",
  "there",
  "have",
  "has",
  "with",
  "what",
  "which",
  "were",
  "was",
  "are",
  "is",
  "exit",
  "exits",
  "exited",
  // Generic category nouns are never subjects — "which commands failed" asks about every row,
  // and scoping to the word "commands" would reject them all exactly when failures exist.
  "command",
  "commands",
  "process",
  "processes",
  "service",
  "services",
  "script",
  "scripts",
  "program",
  "programs",
  "container",
  "containers",
  "pod",
  "pods",
  "host",
  "hosts",
  "run",
  "runs",
]);

const KUBECTL_KV_STOP = new Set([
  "what",
  "the",
  "pod",
  "pods",
  "address",
  "value",
  "does",
  "kubectl",
  "describe",
  "show",
  "get",
  "service",
]);

const JQ_STOP = new Set([
  "what",
  "the",
  "is",
  "in",
  "of",
  "does",
  "pod",
  "pods",
  "value",
  "json",
  "kubectl",
  "get",
  "show",
  "it",
  "its",
  "are",
  "there",
  "which",
]);

const COVERABLE_TYPES = [
  "error",
  "blocked",
  "deadline",
  "cost",
  "reference",
  "location",
  "owner",
  "version",
  "threshold",
  "config",
  "status",
];

/** `setCoverRescue`'s status-line gate: bigram evidence, or two overlap tokens, or one long distinctive one. */
function statusOverlapAcceptable(ctx: RescueCtx, i: number): boolean {
  const overlapTokens = [...ctx.rescueTokens].filter((x) => ctx.selectionTokenSet(ctx.lines[i]!).has(x));
  return ctx.hasQueryBigram(ctx.lines[i]!) || overlapTokens.length >= 2 || overlapTokens.some((x) => x.length >= 7);
}

/** `filter`'s multi-part set cover: at most one same-topic line per requested evidence type still missing. */
function setCoverRescue(ctx: RescueCtx): void {
  for (const type of COVERABLE_TYPES) {
    if (!ctx.qtypes.has(type)) continue;
    if (
      (type === "error" || type === "blocked") &&
      !COVERABLE_TYPES.some(
        (other) => other !== type && other !== "error" && other !== "blocked" && ctx.qtypes.has(other),
      )
    )
      continue;
    const failureType = type === "error" || type === "blocked";
    const requestedFailureEvidence = (i: number): boolean => {
      if (!ctx.lineTypes(i).has(type)) return false;
      if (!failureType) return true;
      const low = ctx.normOf(i);
      if (type === "error" && negatedFailureText(low)) return false;
      return ctx.wantsResolution || !/\b(inactive|resolved|closed)\b|no longer affects/.test(low);
    };
    let covered = false;
    for (const i of ctx.chosen) {
      const typeCovered = failureType ? requestedFailureEvidence(i) : ctx.relevantTypeValue(type, ctx.lines[i]!);
      if (typeCovered) covered = true;
    }
    if (covered) continue;
    for (const i of ctx.evidenceOrder) {
      const actionCriticalFailure =
        failureType && /\brequires escalation\b/.test(ctx.normOf(i)) && ctx.rescueOverlapCount(ctx.lines[i]!) >= 2;
      if (ctx.chosen.has(i) || ctx.unusableEvidence(i)) continue;
      const overlap = ctx.rescueOverlapCount(ctx.lines[i]!);
      if (ctx.utility[i]! < rescueThreshold(ctx.threshold, type, overlap, actionCriticalFailure)) continue;
      if (type === "status" ? !statusOverlapAcceptable(ctx, i) : overlap < 1) continue;
      if (!(failureType ? requestedFailureEvidence(i) : ctx.lineTypes(i).has(type))) continue;
      if (!ctx.relevantTypeValue(type, ctx.lines[i]!)) continue;
      ctx.add(i);
      break;
    }
  }
}

/** `filter`'s dense-retrieval rescues: direct-read binding and retrieval-address coverage (see the passes' notes). */
function denseRetrievalRescues(ctx: RescueCtx): void {
  const denseAll = ctx.denseAll;
  if (denseAll.length === 1) {
    singleDenseRescue(ctx, denseAll[0]!);
    return;
  }
  // A retrieval argument is a direct address, not just more query text. When the agent searched for a document
  // title, exact title coverage identifies the intended result even if another item has more repeated filler. Bind
  // that title to its first evidence-bearing continuation across multi-item search results.
  const retrievalQuery = retrievalQueryOf(ctx.args);
  const retrievalTokens = new Set(
    [...ctx.selectionTokenSet(retrievalQuery)].filter((x) => x.length > 3 && !GENERIC_RESCUE_WORDS.has(x)),
  );
  if (!retrievalTokens.size || denseAll.length <= 1) return;
  const scored: { i: number; coverage: number }[] = [];
  for (const i of denseAll) {
    const lt = ctx.selectionTokenSet(ctx.lines[i]!);
    let coverage = 0;
    for (const token of retrievalTokens) if (lt.has(token)) coverage++;
    scored.push({ i, coverage });
  }
  scored.sort((a, b) => b.coverage - a.coverage);
  if (/\"question\"/.test(ctx.args)) {
    questionCoverageRescue(ctx, scored, retrievalTokens);
    return;
  }
  uniqueAddressBinding(ctx, denseAll, scored, retrievalTokens);
}

/** `filter`'s environment veto: selections naming a different single environment than the query are not its answer. */
function environmentVeto(ctx: RescueCtx): void {
  if (!ctx.queryEnv || /\b(compare|comparison|versus|vs\.?|both|each|difference|differs)\b/.test(ctx.queryNorm)) return;
  for (const x of [...ctx.chosen]) {
    if (ctx.envMismatchText(ctx.lines[x]!)) {
      ctx.remove(x);
      ctx.suppressed.add(x);
    }
  }
}

/** `filter`'s subject veto: a record line explicitly naming a different subject is not this query's evidence. */
function subjectVeto(ctx: RescueCtx): void {
  for (const x of [...ctx.chosen]) {
    const range = ctx.jsonRecordRange(x);
    if (!range) continue;
    const fields = recordFieldsAt(ctx.lines, ctx.ranges()!, range);
    if (fields.subject && ctx.strictOverlapCount(ctx.lines[x]!) < 1 && ctx.strictOverlapCount(fields.subject) < 1) {
      ctx.remove(x);
      ctx.suppressed.add(x);
    }
  }
}

/** `filter`'s mechanism rescue: a decisive numbered/bold line when nothing else survived the ordinary threshold. */
function mechanismRescue(ctx: RescueCtx): void {
  if (ctx.chosen.size || !ctx.qtypes.has("mechanism") || !ctx.evidenceOrder.length) return;
  const best = ctx.evidenceOrder[0]!;
  const second = ctx.evidenceOrder.length > 1 ? ctx.utility[ctx.evidenceOrder[1]!]! : -1e9;
  if (
    ctx.utility[best]! > ctx.threshold - 11 &&
    ctx.utility[best]! - second > 2 &&
    /^\s*\d+\.\s*\*\*/.test(ctx.lines[best]!)
  )
    ctx.add(best);
}

/** Environment name aliases recognized by the comparative rescue. */
const COMPARATIVE_ENVIRONMENTS = [
  ["prod", ["prod", "production"]],
  ["staging", ["staging", "stage"]],
  ["dev", ["dev", "development"]],
  ["test", ["test", "qa"]],
  ["canary", ["canary"]],
] as const;

/** Comparative questions are set-cover problems across environments. A valid staging row can score below the
 * production row even though the question explicitly asks for both; bind the best responsive row for each named
 * environment instead of treating the environments as competing answers. */
function comparativeEnvRescue(ctx: RescueCtx, coherentTypes: readonly string[]): void {
  for (const [, aliases] of COMPARATIVE_ENVIRONMENTS) {
    if (!aliases.some((x) => new RegExp(`\\b${x}\\b`).test(ctx.queryNorm))) continue;
    let best: number | undefined;
    // This rescue intentionally scans the physical output, not only cascade-scored candidates: plural/stemmed
    // subject agreement can be invisible to the cheap exact-word first stage even when it is decisive here.
    for (let i = 0; i < ctx.lines.length; i++) {
      const low = ctx.normOf(i);
      if (
        ctx.citationLine(i) ||
        !aliases.some((x) => new RegExp(`\\b${x}\\b`).test(low)) ||
        ctx.rescueOverlapCount(ctx.lines[i]!) < 2 ||
        ctx.wrongContextOrTime(i) ||
        !coherentTypes.some((type) => concreteTypeValue(type, ctx.lines[i]!))
      )
        continue;
      if (best === undefined || ctx.utility[i]! > ctx.utility[best]!) best = i;
    }
    if (best !== undefined) ctx.add(best);
  }
}

/** Cross-field coherence is a second-pass comparator for structured records. A correct CSV/table row normally
 * echoes the same amount/reference/name/date in its metadata and answer prose; wrong twins often contradict
 * themselves. When exactly one repeated value emerges for the requested type, prefer rows carrying it and drop
 * same-topic rows whose typed values conflict with it. This is extractive evidence arbitration, not generation. */
function crossFieldCoherenceRescue(ctx: RescueCtx, coherentTypes: readonly string[], comparativeQuery: boolean): void {
  for (const type of coherentTypes) {
    const repeated = new Map<string, number[]>();
    for (let i = 0; i < ctx.lines.length; i++) {
      const structuredRecord =
        (ctx.lines[i]!.match(/,/g)?.length ?? 0) >= 4 || (ctx.lines[i]!.match(/\|/g)?.length ?? 0) >= 3;
      if (!structuredRecord || ctx.rescueOverlapCount(ctx.lines[i]!) < 1 || ctx.wrongContextOrTime(i)) continue;
      for (const value of repeatedTypeValues(type, ctx.lines[i]!)) {
        const bucket = repeated.get(value) ?? [];
        bucket.push(i);
        repeated.set(value, bucket);
      }
    }
    if (repeated.size !== 1) continue;
    const [truth, coherent] = [...repeated.entries()][0]!;
    const bestCoherent = coherent.sort((a, b) => ctx.utility[b]! - ctx.utility[a]!)[0]!;
    if (!ctx.chosen.has(bestCoherent)) ctx.add(bestCoherent);
    for (const i of comparativeQuery ? [] : [...ctx.chosen]) {
      if (coherent.includes(i) || ctx.rescueOverlapCount(ctx.lines[i]!) < 1) continue;
      const structuredRecord =
        (ctx.lines[i]!.match(/,/g)?.length ?? 0) >= 4 || (ctx.lines[i]!.match(/\|/g)?.length ?? 0) >= 3;
      if (!structuredRecord) continue;
      const values = typeValues(type, ctx.lines[i]!);
      if (values.length && !values.includes(truth)) ctx.remove(i);
    }
  }
}

/** Acceptance/pay decisions need schedule complements: a shift or hours line is part of the commitment even
 * when the question's explicit type is cost. */
function decisionCostScheduleRescue(ctx: RescueCtx): void {
  for (const i of ctx.denseAll) {
    if (
      ctx.chosen.has(i) ||
      ctx.rescueOverlapCount(ctx.lines[i]!) < 2 ||
      (ctx.overlapCount(ctx.lines[i]!) < 2 && !ctx.hasQueryBigram(ctx.lines[i]!))
    )
      continue;
    const low = ctx.normOf(i);
    if (ctx.explicitStale(i) || ctx.hostMismatchAt(i)) continue;
    if (/\b\d{1,2}:\d{2}\b|\b(starts?|finish\w*|hours?|shift)\b/.test(low)) ctx.add(i);
  }
}

/** Updates are recency evidence relative to bare notes about the same entity. Active wrong-value twins often
 * repeat the same topic in a note while the current update carries the superseding value. Arbitrate only when
 * the update is about the same query subject and covers the same evidence types; otherwise unrelated updates or
 * partial updates can erase complementary evidence such as an unchanged venue. */
function recencyArbitration(ctx: RescueCtx): void {
  const arbitrationTypes = ["reference", "deadline", "cost", "version", "location"];
  if (ctx.qtypes.has("owner")) arbitrationTypes.push("owner");
  arbitrationTypes.push("status");
  const arbitrationTypeWords = new Set([
    "reference",
    "identifier",
    "ticket",
    "deadline",
    "date",
    "time",
    "renewal",
    "cost",
    "price",
    "fee",
    "rate",
    "premium",
    "version",
    "release",
    "owner",
    "contact",
    "location",
    "venue",
    "place",
  ]);
  const querySubjects = new Set([...ctx.rescueTokens].filter((x) => !arbitrationTypeWords.has(x) && !/^\d+$/.test(x)));
  const contextFor = (i: number): string =>
    ctx.parentIndex[i]! >= 0 ? `${ctx.lines[ctx.parentIndex[i]!]!}\n${ctx.lines[i]!}` : ctx.lines[i]!;
  const subjectOverlap = (i: number): number => {
    const lt = ctx.selectionTokenSet(contextFor(i));
    let n = 0;
    for (const token of querySubjects) if (lt.has(token)) n++;
    return n;
  };
  const recordTitle = (line: string): string => {
    const jsonTitle = /"title"\s*:\s*"([^"]{3,120})"/.exec(line)?.[1];
    if (jsonTitle) return jsonTitle;
    const pipeCells = line.split("|").map((x) => x.trim());
    if (pipeCells.length > 2 && pipeCells[1]) return pipeCells[1];
    return (
      /^\s*(?:\d+[.)]|[-*])\s*([^—:|]{3,120})/.exec(line)?.[1] ??
      /^\s*([A-Z][A-Za-z0-9' -]{3,100}?)(?=\s+(?:Account|Limit|Status|Notes?|Owner|Current|Due|Decision|Applies)\b)/.exec(
        line,
      )?.[1] ??
      line.slice(0, 40)
    );
  };
  const recencyKind = (i: number): "update" | "note" | null => {
    const source = ctx.parentIndex[i]! >= 0 ? ctx.lines[ctx.parentIndex[i]!]! : ctx.lines[i]!;
    if (!/update|latest|current|note/i.test(source)) return null;
    const title = normText(recordTitle(source));
    if (/\b(?:archived|archive|old|older|previous)\b/.test(title)) return null;
    if (/\b(?:update|updated|latest|current)\b/.test(title)) return "update";
    if (/\b(?:note|notes)\b/.test(title)) return "note";
    return null;
  };
  const statusCoverageKeys = (text: string): Set<string> => {
    const low = normText(text);
    const keys = new Set<string>();
    const facet = (word: string): string => {
      if (
        /^(?:confirmed|cancelled|canceled|pending|rescheduled|active|inactive|expired|superseded|current)$/.test(word)
      )
        return "lifecycle";
      if (/^(?:paid|unpaid)$/.test(word)) return "payment";
      if (/^(?:complete|completed|incomplete)$/.test(word)) return "completion";
      if (/^(?:unsigned|signed|missing)$/.test(word)) return "signature";
      if (/^(?:resolved|open)$/.test(word)) return "resolution";
      return "state";
    };
    const statusWord =
      "confirmed|cancelled|canceled|pending|rescheduled|active|inactive|expired|superseded|current|paid|unpaid|complete|completed|incomplete|unsigned|signed|resolved|open|missing";
    const factRe = new RegExp(
      `([a-z][a-z0-9 ]{1,70}?)\\s+(?:has(?:\\s+now)?\\s+been|have(?:\\s+now)?\\s+been|is|are|was|were|remains?|still)(?:\\s+now)?\\s+(${statusWord})\\b`,
      "g",
    );
    let match: RegExpExecArray | null;
    while ((match = factRe.exec(low))) {
      const objectWords = match[1]!
        .trim()
        .split(/\s+/)
        .filter((x) => x.length > 1)
        .slice(-4);
      while (objectWords.length && /^(?:the|a|an|and|but|also)$/.test(objectWords[0]!)) objectWords.shift();
      const object = objectWords.join(" ");
      if (object) {
        keys.add(`${facet(match[2]!)}:${object}`);
        if (/^(?:paid|complete|completed)$/.test(match[2]!)) keys.add(`lifecycle:${object}`);
      }
    }
    if (!keys.size) {
      const bareRe = new RegExp(`\\b(${statusWord})\\b`, "g");
      while ((match = bareRe.exec(low))) keys.add(facet(match[1]!));
    }
    return keys;
  };
  const entries: { i: number; kind: "update" | "note"; types: Set<string>; subjects: number }[] = [];
  for (let i = 0; i < ctx.lines.length; i++) {
    const kind = recencyKind(i);
    if (!kind) continue;
    if (ctx.rescueOverlapCount(ctx.lines[i]!) < 1 || ctx.wrongTimeOrHost(i)) continue;
    const types = new Set<string>();
    for (const type of arbitrationTypes) {
      if (type === "status") for (const key of statusCoverageKeys(ctx.lines[i]!)) types.add(key);
      else if (concreteTypeValue(type, ctx.lines[i]!)) types.add(type);
    }
    if (types.size) entries.push({ i, kind, types, subjects: subjectOverlap(i) });
  }
  const updates = entries.filter((x) => x.kind === "update");
  const notes = entries.filter((x) => x.kind === "note");
  for (const note of notes) {
    if (!ctx.chosen.has(note.i) || note.subjects < 1) continue;
    for (const update of updates) {
      if (
        !ctx.chosen.has(update.i) &&
        update.subjects >= note.subjects &&
        ctx.utility[update.i]! > ctx.threshold - 8 &&
        [...note.types].some((type) => update.types.has(type))
      )
        ctx.add(update.i);
    }
    const rivals = updates.filter(
      (update) =>
        ctx.chosen.has(update.i) &&
        update.subjects >= note.subjects &&
        [...note.types].some((type) => update.types.has(type)),
    );
    if (!rivals.length) continue;
    const rivalTypes = new Set(rivals.flatMap((update) => [...update.types]));
    const uncovered = [...note.types].filter((type) => !rivalTypes.has(type));
    if (!uncovered.length) ctx.remove(note.i);
  }
}

/** A retrieval/search-result heading is a locator, not evidence: short, unpunctuated, list- or heading-marked,
 * with an indented body beneath it. */
function locatorTitleAt(lines: readonly string[], i: number): boolean {
  const t = lines[i]!.trim();
  return (
    t.length > 2 &&
    t.length < 140 &&
    !/[.!?](?:\s|$)/.test(t) &&
    /^((?:[-*]\s+)|(?:#{1,3}\s+)|(?:\d+[.)]\s+)|(?:-\s*\[))/.test(t) &&
    i + 1 < lines.length &&
    /^\s+\S/.test(lines[i + 1]!)
  );
}

/** Citation rescue is deterministic rather than learned: when a dense retrieval item survives, its source-list
 * entry is part of the evidence contract because the agent needs the item id for follow-up reads. Dense context
 * blocks enumerate retrieval items in the same order as their source-list citations, so propagate that ordinal;
 * fall back to source/title matching for less regular renderers. */
function propagateCitations(ctx: RescueCtx): void {
  if (!ctx.chosen.size) return;
  const citations: { index: number; num: number; source: string; title: string }[] = [];
  const itemOrdinal = new Map<number, number>();
  let ordinal = 0;
  for (let i = 0; i < ctx.lines.length; i++) {
    if (/^\s*-\s*\[[^\]]+\]/.test(ctx.lines[i]!)) itemOrdinal.set(i, ordinal++);
    const m = /^\[(\d+)\]\s*([^:\]]+):\s*(.*?)\s*\[item:\s*[^\]]+\]\s*$/.exec(ctx.lines[i]!);
    if (m) citations.push({ index: i, num: Number(m[1]), source: normText(m[2]!), title: normText(m[3]!) });
  }
  if (!citations.length) return;
  for (const i of [...ctx.chosen]) {
    const raw = ctx.lines[i]!.trimStart();
    const low = ctx.normOf(i);
    if (!raw.startsWith("- [")) continue;
    const byOrdinal = citations.find((c) => c.num === itemOrdinal.get(i));
    if (byOrdinal) {
      ctx.add(byOrdinal.index, true);
      continue;
    }
    for (const c of citations) {
      if (c.title.length >= 8 && low.includes(`[${c.source}]`) && low.includes(c.title)) ctx.add(c.index, true);
    }
  }
}

/** Search-result headings are only locators: their indented snippet/body is the evidence the title refers to.
 * Bind title and body structurally across renderer syntaxes, just as nested config or JSON evidence is bound to
 * its parent; then top the selection up with the strongest support lines. */
function locatorBindingPass(ctx: RescueCtx, support: Float64Array, threshold: number): void {
  // Search-result headings are only locators: their indented snippet/body is the evidence the title refers to.
  // Bind title and body structurally across renderer syntaxes, just as nested config or JSON evidence is bound to
  // its parent.
  const locatorTitle = (i: number): boolean => locatorTitleAt(ctx.lines, i);
  for (const i of [...ctx.chosen]) {
    // A bare heading with zero query-content overlap is pagination chrome, not evidence. Its body may still be
    // selected independently; keeping the heading itself only teaches the composer to prefer renderer noise.
    if (locatorTitle(i) && ctx.overlapCount(ctx.lines[i]!) < 1) ctx.remove(i);
  }
  const bindLocatorBody = (i: number): void => {
    if (!locatorTitle(i)) return;
    for (let j = i + 1; j < ctx.lines.length && /^\s+\S/.test(ctx.lines[j]!); j++) {
      // Bind the immediate body of a result locator, not an entire indented section. Independent expanded
      // evidence ctx.lines remain selectable on their own; filler continuations are usually far below threshold.
      if (ctx.explicitStale(j)) continue;
      if (ctx.utility[j]! < threshold - 4 && support[j]! < 0 && ctx.rescueOverlapCount(ctx.lines[j]!) < 2) break;
      if (!ctx.add(j)) break;
    }
  };
  for (const i of [...ctx.chosen]) bindLocatorBody(i);
  for (const i of [...ctx.chosen]) {
    if (!/^\s+\S/.test(ctx.lines[i]!)) continue;
    let j = i - 1;
    while (j >= 0 && i - j <= 20 && /^\s+\S/.test(ctx.lines[j]!)) j--;
    if (j >= 0 && locatorTitle(j)) ctx.add(j);
  }
  const sorder = [...support.keys()].sort((a, b) => support[b]! - support[a]!);
  let addedSupport = 0;
  for (const i of sorder) {
    if (ctx.chosen.has(i) || ctx.citationLine(i) || ctx.unusableEvidence(i) || support[i]! < 0 || addedSupport >= 2)
      continue;
    if (locatorTitle(i) && ctx.overlapCount(ctx.lines[i]!) < 1) continue;
    if (ctx.add(i)) addedSupport++;
  }
  // A locator can be added by the support head rather than evidence scoring; still bind the body it locates.
  for (const i of [...ctx.chosen]) bindLocatorBody(i);
}

/** Builds the rescue context for one filter() call: the shared selection state, line predicates and
 * certification helpers every rescue pass reads. Extracted so filter() reads as a coordinator. */
function setupRescueCtx(o: {
  lines: string[];
  intent: string;
  tool: string;
  args: string;
  utility: Float64Array;
  chosen: Set<number>;
  order: readonly number[];
  normOf: (i: number) => string;
  maxLines: number;
  maxBytes: number;
  threshold: number;
  margin: number | undefined;
  refineDenseLine: (intent: string, tool: string, args: string, line: string) => string;
}): RescueCtx {
  const {
    lines,
    intent,
    tool,
    args,
    utility,
    chosen,
    order,
    normOf,
    maxLines,
    maxBytes,
    threshold,
    margin,
    refineDenseLine,
  } = o;
  let total = 0;
  const citationLine = (i: number) => /^\[\d+\]\s*[^:\]]+:\s*.*?\s*\[item:\s*[^\]]+\]\s*$/.test(lines[i]!);
  const refinedLine = memo1((i: number): string => {
    if (citationLine(i)) return lines[i]!;
    return refineDenseLine(intent, tool, args, lines[i]!);
  });
  const costOf = (i: number): number => {
    if (!/^\s*-\s*\[[^\]]+\]/.test(lines[i]!)) return lines[i]!.length + 1;
    return refinedLine(i).length + 1;
  };
  // Lines dropped as dangerous partial compound answers stay dropped: later set-cover or coherence rescues
  // must not resurrect them, or the fail-open guarantee is void.
  const suppressed = new Set<number>();
  // Lines a deterministic structural extraction pass certifies as the answer by shape alone: their presence
  // in the selection is itself the subject binding, because structure — not lexical overlap — is what makes
  // them evidence. The final attribution check reads this so a question whose only non-type vocabulary is a
  // tool or manner word ("lint", "scan") cannot void rows that are the answer by construction.
  const structurallyAdded = new Set<number>();
  const queryNorm = normText(intent);
  const certify = (i: number): void => {
    chosen.add(i);
    structurallyAdded.add(i);
  };
  const certifyRows = (rows: Iterable<number>): void => {
    for (const i of rows) certify(i);
  };
  const certifyBounded = (rows: readonly number[], max: number, min = 1): boolean => {
    if (rows.length < min || rows.length > max) return false;
    certifyRows(rows);
    return true;
  };
  const scanRows = (test: (line: string, i: number) => boolean, start = 0, end = lines.length): number[] => {
    const hits: number[] = [];
    for (let i = start; i < end; i++) if (test(lines[i]!, i)) hits.push(i);
    return hits;
  };
  const certifyRequired = (i: number): void => {
    if (add(i, true)) structurallyAdded.add(i);
  };
  const add = (i: number, required = false): boolean => {
    if (suppressed.has(i)) return false;
    if (chosen.has(i)) return true;
    const cost = costOf(i);
    if ((!required && chosen.size >= maxLines) || (!required && chosen.size && total + cost > maxBytes)) return false;
    chosen.add(i);
    total += cost;
    return true;
  };
  const remove = (i: number): void => {
    if (chosen.delete(i)) total -= costOf(i);
  };
  const evidenceOrder = order.filter((i) => !citationLine(i));
  const wantsHistorical = /\b(old|older|previous|historical|alternative|archived)\b/.test(queryNorm);
  const parentIndex = parentIndexOf(lines);
  const staleRetrievalTitle = staleRetrievalTitlesOf(lines);
  const staleParent = (i: number): boolean => {
    if (wantsHistorical) return false;
    if (staleRetrievalTitle[i]) return true;
    const j = parentIndex[i]!;
    return j >= 0 && staleRetrievalTitle[j]!;
  };
  const wantsResolution = /\b(fixed|resolved|resolution|cleared|no longer|still affected)\b/.test(queryNorm);
  const diffRemovedLines = diffRemovedLinesOf(lines);
  const staleScan: StaleScan = {
    lines,
    diffRemoved: diffRemovedLines,
    wantsHistorical,
    wantsResolution,
    // Line-independent: the backup question is read once for the whole output, not once a line.
    wantsBackup: /\bbackup\b/.test(normText(`${intent} ${args}`)),
  };
  const explicitStale = memo1((i: number): boolean => explicitStaleLine(staleScan, i, normOf(i)));
  const lineTypes = memo1((i: number): Set<string> => evidenceTypes(lines[i]!));
  const qtypes = intentEvidenceTypes(intent);
  const paymentStatusQuery = /\b(?:pay|paid|payment|invoice|receipt|transfer|bank)\b/i.test(intent);
  const relevantTypeValue = (type: string, line: string): boolean =>
    concreteTypeValue(type, line) &&
    (type !== "status" ||
      !paymentStatusQuery ||
      /\b(?:paid|unpaid|payment|receipt|invoice|transfer|bank|direct debit)\b/i.test(line));
  // Acceptance/payment questions are expanded in intentEvidenceTypes before feature extraction so the model,
  // cascade, refinement, and deterministic cover all see the same multi-constraint request.
  const numericTypeQuery = [...NUMERIC_TYPES].some((x) => qtypes.has(x));
  const typedEvidenceMissing = (i: number): boolean => {
    if (!numericTypeQuery) return false;
    NUM.lastIndex = 0;
    if (NUM.test(lines[i]!)) return false;
    const ltypes = lineTypes(i);
    for (const x of ltypes) if (qtypes.has(x)) return false;
    return true;
  };
  const queryTemporal = new Set(
    (normText(`${intent} ${args}`).match(/[a-z0-9]+/g) ?? [])
      .filter((x) => TEMPORAL_WORDS.has(x))
      .map(canonicalTemporal),
  );
  const querySpecificTemporal = new Set([...queryTemporal].filter((x) => !CADENCE_TEMPORAL.has(x)));
  const openTemporalAnswer =
    /\b(when|what date|which date|renewal|renew|deadline|due date|expiry|expires)\b/.test(
      normText(`${intent} ${args}`),
    ) && querySpecificTemporal.size === 0;
  const temporalMismatchAt = memo1((i: number): boolean => {
    if (!queryTemporal.size || !numericTypeQuery) return false;
    const cadenceless = normOf(i).replace(
      /\b(?:paid|payment|payable|billing|billed|direct debit)\s+(monthly|weekly|annual|annually|yearly)\b/g,
      (whole, period) => (queryTemporal.has(canonicalTemporal(period)) ? whole : " "),
    );
    const lt = overlapTokenSet(cadenceless);
    const lineTemporal = new Set([...TEMPORAL_WORDS].filter((x) => lt.has(x)).map(canonicalTemporal));
    const temporalOverlap = [...queryTemporal].some((x) => lineTemporal.has(x));
    const cadenceMismatch =
      [...lineTemporal].some((x) => CADENCE_TEMPORAL.has(x)) &&
      ![...CADENCE_TEMPORAL].some((x) => queryTemporal.has(x) && lineTemporal.has(x));
    return (
      lineTemporal.size > 0 && !temporalOverlap && (cadenceMismatch || !(openTemporalAnswer && qtypes.has("deadline")))
    );
  });
  const selectionTokenSet = memo1((text: string): Set<string> => selectionTokenSetUncached(text));
  const qtokens = new Set(
    [...selectionTokenSet(`${intent} ${args}`)].filter(
      (x) => x.length > 3 && !GENERIC_RESCUE_WORDS.has(x) && !/\d/.test(x),
    ),
  );
  // Tool names are short — sed, awk, df — and they are the subject exactly when they appear in the
  // command itself, so args tokens bind at length two while question-only prose still needs four.
  const argsToks = selectionTokenSet(args);
  // Query-language and shell scaffolding are in every command — they are never the subject however
  // short and specific they look.
  const rawArgsL = args.toLowerCase();
  const standaloneTok = (x: string) =>
    x.length > 3 ||
    (x.length >= 2 && argsToks.has(x) && new RegExp("(^|[^\\w-])" + escapeRegExp(x) + "([^\\w-]|$)").test(rawArgsL));
  const rescueTokens = new Set(
    [...selectionTokenSet(`${intent} ${args}`)].filter(
      (x) => standaloneTok(x) && !GENERIC_RESCUE_WORDS.has(x) && !ARG_SCAFFOLD.has(x),
    ),
  );
  const overlapCount = (line: string) => {
    const lt = selectionTokenSet(line);
    let n = 0;
    for (const q of qtokens) if (lt.has(q)) n++;
    return n;
  };
  const rescueOverlapCount = (line: string) => {
    const lt = selectionTokenSet(line);
    let n = 0;
    for (const q of rescueTokens) if (tokenHit(lt, q)) n++;
    return n;
  };
  // Subject binding is measured on subject tokens alone: every deadline line contains the word "deadline", so
  // type vocabulary inflates ordinary overlap counts and would let any record's answer cover any subject.
  const strictOverlapCount = (line: string) => {
    const lt = selectionTokenSet(line);
    let n = 0;
    for (const q of rescueTokens) if (!TYPE_WORDS.has(q) && lt.has(q)) n++;
    return n;
  };
  // Object extents come from one linear pass over the output with string literals stripped, so braces are
  // counted depth-aware and the shared record text is joined once per object rather than once per property.
  // Rescanning naively would be quadratic on large JSON results and a forward scan that stops at the first
  // closing brace truncates records whose nested objects close before the outer status line.
  let jsonRanges: JsonRanges | null = null;
  const jsonRecordRange = (i: number): { text: string; start: number; end: number } | null => {
    // Property lines and bare string entries of arrays are record members; structural lines (braces,
    // brackets) are not, even when the depth pass would place them inside an enclosing object.
    if (!/^\s*"[^"]+"\s*:/.test(lines[i]!) && !/^\s*"[^"]*"\s*,?\s*$/.test(lines[i]!)) return null;
    if (!jsonRanges) jsonRanges = computeJsonRanges(lines);
    const start = jsonRanges.inner[i]!;
    if (start < 0) return null;
    const end = jsonRanges.endByStart.get(start);
    if (end === undefined || end <= start) return null;
    let text = jsonRanges.textByStart.get(start);
    if (text === undefined) {
      text = lines.slice(start, end + 1).join("\n");
      jsonRanges.textByStart.set(start, text);
    }
    return { text, start, end };
  };
  // Record fields bind structurally, not by indentation: direct children of an object are exactly the lines
  // whose innermost object is that object, so layout variations and values sharing a closing-brace line cannot
  // hide them. A candidate nested inside metadata walks the ancestor chain outward, because the enclosing
  // record's status, account and subject still govern its eligibility. Extraction is one memoised scan per
  // object, keeping large records linear overall.
  const negatedVersion = (line: string, low: string): boolean => {
    const cells = line.split(/[,|]/);
    if (cells.some((cell) => /^(?:not applicable|n\/a)$/.test(cell.trim().toLowerCase()))) return true;
    if (/\s{2,}not applicable(?:\s{2,}|$)/.test(line.toLowerCase())) return true;
    return (
      /\b(?:version|release|build|candidate|deployment|rollout)\b[^.;]{0,40}\bnot applicable\b/.test(low) ||
      /\bnot applicable\b[^.;]{0,40}\b(?:version|release|build|candidate|deployment|rollout)\b/.test(low)
    );
  };
  const requiredAccount = /\baccount\s*=\s*['\"]([^'\"]+)['\"]/i.exec(args)?.[1]?.toLowerCase() ?? "";
  const lineEligible = (i: number, low: string): boolean =>
    !wrongContextOrTime(i) &&
    !(qtypes.has("error") && negatedFailureText(low)) &&
    !(qtypes.has("version") && !qtypes.has("error") && negatedVersion(lines[i]!, low)) &&
    !(!wantsResolution && /\b(inactive|resolved|closed)\b|no longer affects/.test(low));
  // Coverage means a valid answer, not just a responsive string: a closed or historical deadline is rejected
  // evidence, so it cannot satisfy a compound question whether the model or the scan surfaced it.
  // A record that explicitly names another subject cannot cover this query even when it sits inside the
  // same response envelope: the renewals array of a pyralis record holds other-service deadlines, and the
  // ancestor-chain subject is the binding evidence, not the envelope's.
  const namesOtherSubject = (li: number, fields: RecordFields): boolean =>
    fields.subject !== "" && strictOverlapCount(lines[li]!) < 1 && strictOverlapCount(fields.subject) < 1;
  const staleForQuery = (fields: RecordFields): boolean => !wantsResolution && staleRecordStatus(fields.status);
  const accountMismatch = (fields: RecordFields): boolean =>
    requiredAccount !== "" && fields.account !== "" && fields.account.toLowerCase() !== requiredAccount;
  const validCover = (li: number, type: string): boolean => {
    const low = normText(lines[li]!);
    if (!responsiveType(type, low, lines[li]!) || !lineEligible(li, low)) return false;
    const range = jsonRecordRange(li);
    if (!range) return true;
    const fields = recordFieldsAt(lines, jsonRanges!, range);
    if (namesOtherSubject(li, fields)) return false;
    if (staleForQuery(fields)) return false;
    if (accountMismatch(fields)) return false;
    return true;
  };

  const rescueTokenList = (normText(`${intent} ${args}`).match(/[a-z0-9]+/g) ?? []).filter(
    (x) => x.length > 3 && !FUNCTION_WORDS.has(x),
  );
  const queryBigrams = new Set<string>();
  for (let i = 1; i < rescueTokenList.length; i++) queryBigrams.add(`${rescueTokenList[i - 1]} ${rescueTokenList[i]}`);
  const hasQueryBigram = (line: string): boolean => {
    const lt = (normText(line).match(/[a-z0-9]+/g) ?? []).filter((x) => x.length > 3 && !FUNCTION_WORDS.has(x));
    for (let i = 1; i < lt.length; i++) {
      if (queryBigrams.has(`${lt[i - 1]} ${lt[i]}`) || queryBigrams.has(`${lt[i]} ${lt[i - 1]}`)) return true;
    }
    return false;
  };
  // Environment names are binding constraints like hosts: an owner or status on staging does not answer a
  // production question. Canonicalise the usual aliases and treat mismatch as evidence-killing, but only when
  // the query itself names an environment — otherwise environment words are ordinary content.
  // A question naming two environments ("what are the production and staging memory limits?") wants evidence
  // from both even without comparison keywords; vetoing one side would answer half the question. Only a single
  // named environment constrains binding.
  const queryEnvs = new Set<string>();
  {
    const low = ` ${normText(`${intent} ${args}`)} `;
    for (const [canon, aliases] of ENV_ALIASES) {
      for (const a of aliases) {
        // Bare "test" after another environment word is a test OF that environment ("the production test"),
        // not the test environment itself; suite vocabulary makes the collision constant.
        if (a === "test") {
          const direct = new RegExp(`\\btest\\b`).test(low);
          const envish =
            /\b(?:in|to|on|from|deploy\w*|environment|env|cluster)\s+(?:the\s+)?test\b|\btest\s+(?:environment|env|cluster)\b/.test(
              low,
            );
          if (!direct || !envish) continue;
        } else if (!new RegExp(`\\b${a}\\b`).test(low)) {
          continue;
        }
        queryEnvs.add(canon);
        break;
      }
    }
  }
  const queryEnv = queryEnvs.size === 1 ? [...queryEnvs][0]! : null;
  const envMismatchText = (line: string): boolean => {
    if (!queryEnv) return false;
    const le = envOf(line);
    return le !== null && le !== queryEnv;
  };
  const queryHosts = extractHosts(`${intent} ${args}`);
  const hostMismatchText = (line: string): boolean => {
    if (!queryHosts.size) return false;
    const lineHosts = extractHosts(line);
    if (!lineHosts.size) return false;
    for (const host of lineHosts) if (queryHosts.has(host)) return false;
    return true;
  };
  const hostMismatchAt = memo1((i: number): boolean => hostMismatchText(lines[i]!));
  // Lines ruled out before type or freshness tests: stale themselves, under a stale parent, or for another host.
  const wrongTimeOrHost = (i: number): boolean => explicitStale(i) || hostMismatchAt(i) || temporalMismatchAt(i);
  const wrongContext = (i: number): boolean => staleParent(i) || explicitStale(i) || hostMismatchAt(i);
  const wrongContextOrTime = (i: number): boolean => wrongContext(i) || temporalMismatchAt(i);
  const unusableEvidence = (i: number): boolean => wrongContext(i) || typedEvidenceMissing(i) || temporalMismatchAt(i);
  const bestUtility = evidenceOrder.length ? utility[evidenceOrder[0]!]! : -1e9;
  // Lexical dominance is comparative: once a high-coverage line answers the query, a partial-overlap twin is
  // usually an active wrong value rather than complementary evidence. Multi-part positives survive because they
  // share the same topic/entity coverage; renderer noise and same-date wrong twins usually do not.
  const indentOf = (line: string): number => line.length - line.trimStart().length;
  const structuralComplement = (i: number): boolean => {
    if (!/^\s*["']?[A-Za-z0-9_.-]+["']?\s*[:=]/.test(lines[i]!)) return false;
    const indent = indentOf(lines[i]!);
    for (const d of [-2, -1, 1, 2]) {
      const j = i + d;
      if (j < 0 || j >= lines.length) continue;
      if (Math.abs(indentOf(lines[j]!) - indent) <= 2 && overlapCount(lines[j]!) >= 2) return true;
    }
    return false;
  };
  let overlapBest = 0;
  for (const i of evidenceOrder) {
    if (unusableEvidence(i) || utility[i]! < threshold || utility[i]! < bestUtility - (margin ?? 12.0)) continue;
    const overlap = overlapCount(lines[i]!);
    if (overlapBest >= 2 && overlap * 2 <= overlapBest && bestUtility - utility[i]! > 0.5 && !structuralComplement(i))
      continue;
    if (!add(i)) continue;
    overlapBest = Math.max(overlapBest, overlap);
  }
  const statusTypes = ["error", "version", "blocked", "config", "deadline", "cost", "reference", "owner"].filter((x) =>
    qtypes.has(x),
  );
  const denseAll = lines.flatMap((line, i) => (/^\s*-\s*\[[^\]]+\]/.test(line) ? [i] : []));
  const pathEvidence = lines
    .map((line, i) => ({ line, i }))
    .filter(({ line }) => /^\s*(?:[\w.-]+\/)+[\w.-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|log|csv)\s*$/i.test(line));
  return {
    lines,
    intent,
    args,
    utility,
    chosen,
    qtypes,
    queryNorm,
    numericTypeQuery,
    evidenceOrder,
    threshold,
    add,
    lineTypes,
    explicitStale,
    staleParent,
    hostMismatchAt,
    temporalMismatchAt,
    typedEvidenceMissing,
    unusableEvidence,
    hasQueryBigram,
    rescueOverlapCount,
    wrongContext,
    envMismatchText,
    wantsResolution,
    normOf,
    wrongContextOrTime,
    statusTypes,
    requiredAccount,
    suppressed,
    remove,
    validCover,
    lineEligible,
    jsonRecordRange,
    ranges: () => jsonRanges,
    queryEnv,
    strictOverlapCount,
    denseAll,
    selectionTokenSet,
    relevantTypeValue,
    rescueTokens,
    order,
    overlapCount,
    parentIndex,
    queryEnvs,
    citationLine,
    wantsHistorical,
    standaloneTok,
    refinedLine,
    structurallyAdded,
    certify,
    certifyRows,
    certifyBounded,
    certifyRequired,
    scanRows,
    pathEvidence,
    wrongTimeOrHost,
  };
}

export class ToolFilter {
  private readonly h: Header;
  private readonly emb: Int8Array | Uint8Array;
  private readonly emb4: boolean;
  private readonly arr = new Map<string, Float32Array>();
  private readonly scale: Float64Array;
  private readonly q0: Float64Array;
  private readonly q: Float64Array;
  private readonly qw: Float64Array;
  private readonly qa: Float64Array;
  private readonly x: Float64Array;
  private readonly xa: Float64Array;
  private readonly att: Float64Array;
  private readonly tok: Float64Array;
  private attMax = 0;
  private attEntropy = 0;
  private readonly sem: Float64Array;
  private readonly z: Float64Array;
  private readonly h1: Float64Array;
  private readonly h2: Float64Array;
  private readonly fmean: Float64Array;
  private readonly qfeat: Float64Array;

  constructor(bytes: Uint8Array) {
    // The embedding table is deliberately high-capacity but extremely low-entropy after int4 quantisation. Keep the
    // checked-in artifact as a zstd frame and decompress once at load; inference then uses the same flat ETF1 arrays.
    if (bytes.length > 4 && bytes[0] === 0x28 && bytes[1] === 0xb5 && bytes[2] === 0x2f && bytes[3] === 0xfd)
      bytes = new Uint8Array(Bun.zstdDecompressSync(bytes));
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    if (new TextDecoder().decode(bytes.subarray(0, 4)) !== "ETF1") throw new Error("tool filter: bad magic");
    const len = view.getUint32(4, true);
    this.h = JSON.parse(new TextDecoder().decode(bytes.subarray(8, 8 + len)));
    const base = bytes.byteOffset + 8 + len;
    let emb: Int8Array | Uint8Array | null = null;
    for (const a of this.h.arrays) {
      const n = a.shape.reduce((x, y) => x * y, 1);
      const width = a.dtype === "int8" || a.dtype === "int4" ? 1 : 4;
      // int4 arrays are exported with their already-packed byte shape, so shape product is the byte count.
      const stored = n;
      if (8 + len + a.offset + stored * width > bytes.byteLength) throw new Error("tool filter: array past end");
      if (a.dtype === "int8") emb = new Int8Array(bytes.buffer, base + a.offset, n);
      else if (a.dtype === "int4") emb = new Uint8Array(bytes.buffer, base + a.offset, stored);
      else {
        const copy = bytes.slice(8 + len + a.offset, 8 + len + a.offset + 4 * n);
        this.arr.set(a.name, new Float32Array(copy.buffer));
      }
    }
    if (!emb || this.h.arch !== "cba" || this.h.featn !== FEATN) throw new Error("tool filter: malformed weights");
    this.emb = emb;
    this.emb4 = this.h.quant === "int4";
    const scale = this.arr.get("scale");
    if (!scale || scale.length !== this.h.dim) throw new Error("tool filter: no embedding scale");
    this.scale = Float64Array.from(scale);
    const { dim, hidden } = this.h;
    const semn = this.h.semn ?? 5;
    this.q0 = new Float64Array(dim);
    this.q = new Float64Array(dim);
    this.qw = new Float64Array(dim);
    this.qa = new Float64Array(dim);
    this.x = new Float64Array(dim);
    this.xa = new Float64Array(dim);
    this.att = new Float64Array(this.h.cap);
    this.tok = new Float64Array(this.h.cap * dim);
    this.sem = new Float64Array(semn);
    this.z = new Float64Array(semn + FEATN);
    this.h1 = new Float64Array(hidden);
    this.h2 = new Float64Array(Math.max(1, hidden >> 1));
    this.fmean = new Float64Array(FEATN);
    this.qfeat = new Float64Array(dim + FEATN);
    const need = (name: string, n: number) => {
      if ((this.arr.get(name)?.length ?? -1) !== n) throw new Error(`tool filter: bad ${name}`);
    };
    need("qproj.0.weight", hidden * dim);
    need("qproj.0.bias", hidden);
    need("qproj.2.weight", dim * hidden);
    need("qproj.2.bias", dim);
    need("inter.weight", dim * dim);
    if ((this.h.semn ?? 5) >= 8) need("attn.weight", dim * dim);
    need("head.0.weight", hidden * (FEATN + (this.h.semn ?? 5)));
    need("head.0.bias", hidden);
    need("head.2.weight", (hidden >> 1) * hidden);
    need("head.2.bias", hidden >> 1);
    need("util.weight", hidden >> 1);
    need("util.bias", 1);
    need("supp.weight", hidden >> 1);
    need("supp.bias", 1);
    need("nullg.weight", dim + FEATN);
    need("nullg.bias", 1);
  }

  private linear(layer: {
    out: Float64Array;
    w: Float32Array;
    b: Float32Array;
    x: Float64Array;
    activation: "relu" | "tanh" | "none";
  }): void {
    const { out, w, b, x } = layer;
    const activate = ACTIVATIONS[layer.activation];
    const width = x.length;
    for (let j = 0, r = 0; j < out.length; j++, r += width) {
      let s = b[j]!;
      for (let i = 0; i < width; i++) s += w[r + i]! * x[i]!;
      out[j] = activate(s);
    }
  }

  private embValue(flat: number): number {
    if (!this.emb4) return this.emb[flat]!;
    const packed = this.emb[flat >> 1]!;
    return (flat & 1 ? packed >> 4 : packed & 15) - 8;
  }

  private embedMean(ids: readonly number[], out: Float64Array): void {
    out.fill(0);
    const dim = this.h.dim;
    for (const id of ids) {
      const row = id * dim;
      for (let d = 0; d < dim; d++) out[d]! += this.embValue(row + d) * this.scale[d]!;
    }
    const n = Math.max(1, ids.length);
    for (let d = 0; d < dim; d++) out[d]! /= n;
  }

  /** v2's query-conditioned Bloom attention, plus the ordinary mean in `x` as a fallback channel. */
  private embedAttention(ids: readonly number[]): void {
    this.x.fill(0);
    this.xa.fill(0);
    const max = this.attentionScorePass(ids);
    this.softmaxAttention(ids, max);
    this.accumulateAttention(ids);
  }

  // First pass: write the scaled token embeddings into tok, accumulate their mean into x, and score each
  // token against the query attention vector.
  private attentionScorePass(ids: readonly number[]): number {
    const dim = this.h.dim;
    let max = -Infinity;
    for (let j = 0; j < ids.length; j++) {
      const row = ids[j]! * dim;
      let score = 0;
      const flat = j * dim;
      for (let d = 0; d < dim; d++) {
        const v = this.embValue(row + d) * this.scale[d]!;
        this.tok[flat + d] = v;
        this.x[d]! += v;
        score += v * this.qa[d]!;
      }
      score *= (this.h.attnTemp ?? ((this.h.semn ?? 5) === 10 ? 1 : 4)) / Math.sqrt(dim);
      this.att[j] = score;
      if (score > max) max = score;
    }
    return max;
  }

  private softmaxAttention(ids: readonly number[], max: number): void {
    let total = 0;
    for (let j = 0; j < ids.length; j++) {
      const w = Math.exp(this.att[j]! - max);
      this.att[j] = w;
      total += w;
    }
    total = Math.max(1e-12, total);
    for (let j = 0; j < ids.length; j++) this.att[j]! /= total;
  }

  // Third pass: attention-weighted accumulation into xa plus the max/entropy attention shape statistics,
  // then the mean embedding normalization of x.
  private accumulateAttention(ids: readonly number[]): void {
    const dim = this.h.dim;
    const n = Math.max(1, ids.length);
    this.attMax = 0;
    this.attEntropy = 0;
    for (let j = 0; j < ids.length; j++) {
      const flat = j * dim;
      const w = this.att[j]!;
      this.attMax = Math.max(this.attMax, w);
      if (w > 1e-12) this.attEntropy -= w * Math.log(w);
      for (let d = 0; d < dim; d++) this.xa[d]! += this.tok[flat + d]! * w;
    }
    this.attEntropy /= Math.max(1e-6, Math.log(Math.max(1, ids.length)));
    for (let d = 0; d < dim; d++) this.x[d]! /= n;
  }

  private writeSem(x: Float64Array, qnorm: number, offset: number): void {
    const dim = this.h.dim;
    let dot = 0;
    let xnorm = 0;
    let cos = 0;
    for (let d = 0; d < dim; d++) {
      dot += x[d]! * this.qw[d]!;
      xnorm += x[d]! * x[d]!;
      cos += x[d]! * this.q[d]!;
    }
    dot /= Math.sqrt(dim);
    xnorm = Math.sqrt(xnorm + 1e-8);
    cos /= xnorm * qnorm;
    this.sem[offset] = dot;
    this.sem[offset + 1] = cos;
    this.sem[offset + 2] = dot * cos;
    this.sem[offset + 3] = Math.abs(dot);
    this.sem[offset + 4] = xnorm / 8;
  }

  /** Feature scan over the output lines: lazy normalisation, per-line ngram ids, the hand-crafted feature
   * vectors and the null-gate penalty. Normalisation is lazy in cascade mode — only exact-comparator
   * candidates, their three-line structural neighbourhoods and the null-gate sample pay for it, because the
   * cheap scan has already read every line once. */
  private scanLineFeatures(input: {
    lines: readonly string[];
    candidates: ReadonlySet<number> | undefined;
    sample: ReadonlySet<number> | undefined;
    qtokens: ReadonlySet<string>;
    qnums: ReadonlySet<string>;
    qtypes: ReadonlySet<string>;
    qgrams: ReadonlySet<number>;
    hashCache: Map<string, number>;
    normOf: (i: number) => string;
  }): { linegrams: (number[] | undefined)[]; allFeats: (Float64Array | undefined)[]; nullPenalty: number } {
    const { lines, candidates, sample, qtokens, qnums, qtypes, qgrams, hashCache, normOf } = input;
    const { bits, dim } = this.h;
    const normLines: (string | undefined)[] = new Array(lines.length);
    const normAt = (i: number): string => {
      if (normLines[i] === undefined) normLines[i] = normOf(i);
      return normLines[i]!;
    };
    const linegrams: (number[] | undefined)[] = new Array(lines.length);
    if (!candidates) for (let i = 0; i < lines.length; i++) normAt(i);
    const allFeats: (Float64Array | undefined)[] = new Array(lines.length);
    this.fmean.fill(0);
    let meanCount = 0;
    for (let i = 0; i < lines.length; i++) {
      const inMean = !candidates || sample?.has(i);
      const need = !candidates || candidates.has(i) || inMean;
      if (!need) continue;
      for (let j = Math.max(0, i - 3); j <= Math.min(lines.length - 1, i + 3); j++) normAt(j);
      if (!linegrams[i])
        linegrams[i] = toolNgrams(normAt(i), bits, { cap: this.h.cap, cache: hashCache, qtokens, qtypes });
      allFeats[i] = toolLineFeatures({
        line: lines[i]!,
        qtokens,
        qnums,
        pos: i,
        count: lines.length,
        lines,
        qtypes,
        normLines: normLines as readonly string[],
        qgrams,
        linegrams: linegrams[i]!,
      });
      if (inMean) {
        meanCount++;
        for (let f = 0; f < FEATN; f++) this.fmean[f]! += allFeats[i]![f]!;
      }
    }
    for (let f = 0; f < FEATN; f++) this.fmean[f]! /= Math.max(1, meanCount);
    this.qfeat.set(this.q);
    this.qfeat.set(this.fmean, dim);
    const nw = this.arr.get("nullg.weight")!;
    let ns = this.arr.get("nullg.bias")![0]!;
    for (let i = 0; i < this.qfeat.length; i++) ns += nw[i]! * this.qfeat[i]!;
    return { linegrams, allFeats, nullPenalty: sigmoid(ns) * 2 };
  }

  private scoreInternal(
    intent: string,
    tool: string,
    args: string,
    output: string,
    options: {
      candidates?: ReadonlySet<number>;
      sample?: ReadonlySet<number>;
      depth?: number;
      disableNullPenalty?: boolean;
    } = {},
  ): { utility: Float64Array; support: Float64Array; nullPenalty: number } {
    const { candidates, sample, depth = 0, disableNullPenalty = false } = options;
    const { bits, dim, hidden } = this.h;
    const qcap = this.h.qcap ?? 48;
    const qtokens0 = overlapTokenSet(`${intent} ${args}`);
    this.projectQuery(intent, tool, args, qtokens0);
    const semn = this.h.semn ?? 5;

    const lines = outputLines(output);
    const normOf = memoizedNorms(lines);
    const qtokens = overlapTokenSet(`${intent} ${args}`);
    const qnums = numsOf(`${intent} ${args}`);
    const qtypes = intentEvidenceTypes(intent);
    const hashCache = new Map<string, number>();
    const qgrams = new Set(
      toolNgrams(`${intent}\n${tool} ${args}`, bits, { cap: qcap, cache: hashCache, qtokens, qtypes }),
    );
    // Normalisation is lazy in cascade mode: only exact-comparator candidates, their three-line structural
    // neighbourhoods and the null-gate sample pay for it. The cheap scan has already read every line once, so
    // eagerly normalising all 10,000 lines here would duplicate most of the cascade's cost.
    const scan = this.scanLineFeatures({
      lines,
      candidates,
      sample,
      qtokens,
      qnums,
      qtypes,
      qgrams,
      hashCache,
      normOf,
    });
    const linegrams = scan.linegrams;
    const allFeats = scan.allFeats;
    const nullPenalty = scan.nullPenalty;

    const utility = new Float64Array(lines.length).fill(-1e9);
    const support = new Float64Array(lines.length).fill(-1e9);
    const h2n = hidden >> 1;
    let qnorm = 0;
    for (let d = 0; d < dim; d++) qnorm += this.q[d]! * this.q[d]!;
    qnorm = Math.sqrt(qnorm + 1e-8);
    for (let li = 0; li < lines.length; li++) {
      if (candidates && !candidates.has(li)) continue;
      const ids = linegrams[li]!;
      const [u, s] = this.scoreLineHead(ids, allFeats[li]!, qnorm, semn, h2n);
      utility[li] = u - (disableNullPenalty ? 0 : nullPenalty);
      support[li] = s;
    }

    if (!depth) this.promoteEvidenceSpans(intent, tool, args, lines, candidates, utility);
    return { utility, support, nullPenalty };
  }

  /** Embed the intent+args query and project it through the query stack into this.q/qw (and qa when the
   * semantic head uses attention). */
  private projectQuery(intent: string, tool: string, args: string, qtokens0: ReadonlySet<string>): void {
    const { bits, dim } = this.h;
    const qcap = this.h.qcap ?? 48;
    const qtypes0 = intentEvidenceTypes(intent);
    const qids = toolNgrams(`${intent}\n${tool} ${args}`, bits, { cap: qcap, qtokens: qtokens0, qtypes: qtypes0 });
    this.embedMean(qids, this.q0);
    this.linear({
      out: this.h1,
      w: this.arr.get("qproj.0.weight")!,
      b: this.arr.get("qproj.0.bias")!,
      x: this.q0,
      activation: "tanh",
    });
    this.linear({
      out: this.q,
      w: this.arr.get("qproj.2.weight")!,
      b: this.arr.get("qproj.2.bias")!,
      x: this.h1,
      activation: "none",
    });
    this.linear({
      out: this.qw,
      w: this.arr.get("inter.weight")!,
      b: new Float32Array(dim),
      x: this.q,
      activation: "none",
    });
    if ((this.h.semn ?? 5) >= 8)
      this.linear({
        out: this.qa,
        w: this.arr.get("attn.weight")!,
        b: new Float32Array(dim),
        x: this.q,
        activation: "none",
      });
  }

  /** Hierarchical evidence reading: any long multi-sentence line is a miniature document, not one atomic bag
   * of ngrams. Score its sentence-like spans as a second exact pass and promote the best decisive span to the
   * parent. Filler can no longer dilute a short fact merely because a renderer concatenated them into one
   * physical line. */
  private promoteEvidenceSpans(
    intent: string,
    tool: string,
    args: string,
    lines: readonly string[],
    candidates: ReadonlySet<number> | undefined,
    utility: Float64Array,
  ): void {
    // Hierarchical evidence reading: any long multi-sentence line is a miniature document, not one atomic bag of
    // ngrams. Score its sentence-like spans as a second exact pass and promote the best decisive span to the parent.
    // Filler can no longer dilute a short fact merely because a renderer concatenated them into one physical line.
    const spanLines: string[] = [];
    const spanParent: number[] = [];
    for (let i = 0; i < lines.length; i++) {
      if (candidates && !candidates.has(i)) continue;
      for (const span of this.evidenceSpans(lines[i]!)) {
        spanParent.push(i);
        spanLines.push(span);
      }
    }
    if (spanLines.length) {
      const inner = this.scoreInternal(intent, tool, args, spanLines.join("\n"), {
        depth: 1,
        disableNullPenalty: true,
      });
      const bestSpan = new Map<number, number>();
      for (let i = 0; i < spanParent.length; i++) {
        const parent = spanParent[i]!;
        bestSpan.set(parent, Math.max(bestSpan.get(parent) ?? -1e9, inner.utility[i]!));
      }
      for (const [parent, best] of bestSpan) if (best >= 4) utility[parent] = Math.max(utility[parent]!, best);
    }
  }

  /** One line's forward pass through the embedding, semantic stats and the two-layer utility/support head. */
  private scoreLineHead(
    ids: readonly number[],
    feats: Float64Array,
    qnorm: number,
    semn: number,
    h2n: number,
  ): [number, number] {
    const { dim, hidden } = this.h;
    if (semn >= 8) {
      this.embedAttention(ids);
      this.writeSem(this.xa, qnorm, 0);
      if (semn === 10) {
        this.writeSem(this.x, qnorm, 5);
      } else {
        let meanNorm = 0;
        for (let d = 0; d < dim; d++) meanNorm += this.x[d]! * this.x[d]!;
        this.sem[5] = Math.sqrt(meanNorm + 1e-8) / 8;
        this.sem[6] = this.attMax;
        this.sem[7] = this.attEntropy;
      }
    } else {
      this.embedMean(ids, this.x);
      this.writeSem(this.x, qnorm, 0);
    }
    this.z.set(this.sem);
    this.z.set(feats, semn);
    this.linear({
      out: this.h1,
      w: this.arr.get("head.0.weight")!,
      b: this.arr.get("head.0.bias")!,
      x: this.z,
      activation: "relu",
    });
    const h2 = this.h2.subarray(0, h2n);
    this.linear({
      out: h2,
      w: this.arr.get("head.2.weight")!,
      b: this.arr.get("head.2.bias")!,
      x: this.h1.subarray(0, hidden),
      activation: "relu",
    });
    let u = this.arr.get("util.bias")![0]!;
    let s = this.arr.get("supp.bias")![0]!;
    const uw = this.arr.get("util.weight")!;
    const sw = this.arr.get("supp.weight")!;
    for (let i = 0; i < h2n; i++) {
      u += uw[i]! * h2[i]!;
      s += sw[i]! * h2[i]!;
    }
    return [u, s];
  }

  /** Utility/support logits for every output line, including hierarchical retrieval-item promotion. */
  score(intent: string, tool: string, args: string, output: string): { utility: Float64Array; support: Float64Array } {
    return this.scoreInternal(intent, tool, args, output);
  }

  /** Raw line-level logits without the runtime's hierarchical span pass; used to verify artifact parity. */
  rawScore(
    intent: string,
    tool: string,
    args: string,
    output: string,
  ): { utility: Float64Array; support: Float64Array } {
    return this.scoreInternal(intent, tool, args, output, { depth: 1 });
  }

  /**
   * Cheap first stage of the cascade: substring/type agreement proposes a small candidate set. The expensive exact
   * comparator then runs only there; a stride sample approximates the noise-dominated null gate's feature mean.
   */

  /** Lowercase/hyphen-normalise for the first pass. Whitespace collapse is unnecessary: every probe is one word. */
  private scanText(line: string): string {
    const low = line.toLowerCase();
    return low.includes("_") || low.includes("-") ? low.replace(/[_-]+/g, " ") : low;
  }

  private cascadeCandidates(
    lines: readonly string[],
    intent: string,
    args: string,
  ): { candidates: Set<number>; sample: Set<number> } {
    const profile = cascadeQueryProfile(intent, args);
    const scores: [number, number][] = [];
    const structuralLines = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
      scores.push([cascadeLineScore(lines[i]!, this.scanText(lines[i]!), profile), i]);
      if (structuralHeaderLine(lines[i]!)) structuralLines.add(i);
    }
    return pickCascadeCandidates(lines.length, scores, structuralLines);
  }

  /** Sentence-like spans inside one dense retrieval line. Segments are verbatim; tiny fragments merge forward. */
  private evidenceSpans(line: string): string[] {
    if (line.length < 220) return [];
    // Retrieval items often begin with a source/title prefix on the same physical line. Keep that metadata out of
    // span scoring: it repeats query terms and would otherwise make a filler first sentence beat the factual one.
    const body = line.replace(/^(\s*-\s*\[[^\]]+\]\s*[^:]{3,120}:\s*)/, "");
    const cuts = [...labelCuts(body), ...sentenceEndCuts(body)].sort((a, b) => a - b);
    const raw = sliceAtCuts(body, cuts);
    if (raw.length < 2) return [];
    return mergeSpanFragments(raw);
  }

  /** Re-score spans of a selected dense line and keep decisive sentence(s), not surrounding small talk. */
  private refineDenseLine(intent: string, tool: string, args: string, line: string): string {
    const spans = this.evidenceSpans(line);
    if (!spans.length) return line;
    const scoringArgs = searchScoringArgs(tool, args, line);
    const got = this.scoreInternal(intent, tool, scoringArgs, spans.join("\n"));
    const order = [...got.utility.keys()].sort((a, b) => got.utility[b]! - got.utility[a]!);
    if (!order.length) return line;
    const scan = denseScanOf(intent, scoringArgs, { spans, utility: got.utility, order });
    const best = selectBestSpan(scan);
    const keep = new Set<number>([best]);
    coverTypeSpans(scan, best, keep);
    continuationSpans(scan, keep);
    fillEvidenceSpans(scan, best, keep);
    attachProhibitionSpans(scan, best, keep);
    return assembleDenseBody(line, spans, keep);
  }

  /** Select useful lines under the exported budget and render them verbatim in source order. */
  filter(
    intent: string,
    tool: string,
    args: string,
    output: string,
    maxLines = this.h.maxLines,
    maxBytes = this.h.maxBytes,
  ): ToolFilterVerdict {
    intent = intentWithoutContextBlocks(intent);
    const lines = outputLines(output);
    const normOf = memoizedNorms(lines);
    let utility: Float64Array;
    let support: Float64Array;
    let nullPenalty: number;
    if (lines.length > 768) {
      const { candidates, sample } = this.cascadeCandidates(lines, intent, args);
      ({ utility, support, nullPenalty } = this.scoreInternal(intent, tool, args, output, { candidates, sample }));
    } else {
      ({ utility, support, nullPenalty } = this.scoreInternal(intent, tool, args, output));
    }
    // Unscored cascade lines are sentinel-valued filler. Keeping them out of every downstream evidence-order scan
    // makes deterministic post-processing proportional to the candidate set rather than the original output size;
    // direct whole-output scans still see every line when a structural fallback needs them.
    const order = [...utility.keys()].filter((i) => utility[i]! > -1e8).sort((a, b) => utility[b]! - utility[a]!);
    const chosen = new Set<number>();
    const rescueCtx = setupRescueCtx({
      lines,
      intent,
      tool,
      args,
      utility,
      chosen,
      order,
      normOf,
      maxLines,
      maxBytes,
      threshold: this.h.threshold,
      margin: this.h.margin,
      refineDenseLine: (i2, t2, a2, l2) => this.refineDenseLine(i2, t2, a2, l2),
    });
    const {
      add,
      remove,
      qtypes,
      queryNorm,
      rescueOverlapCount,
      overlapCount,
      parentIndex,
      wrongContextOrTime,
      rescueTokens,
      explicitStale,
      citationLine,
      wrongTimeOrHost,
      wantsHistorical,
      unusableEvidence,
      structurallyAdded,
      refinedLine,
      hostMismatchAt,
      hasQueryBigram,
      denseAll,
    } = rescueCtx;
    // Mechanism evidence often has zero content-word overlap with the question ("what is the stage called?" versus
    // the component name), so its calibrated utility sits below exact-match evidence even when it is clearly dominant.
    // Use a narrow type-conditioned rescue: only a decisive numbered/bold line, only when nothing else survived the
    // ordinary threshold, and only when it has a real margin over the next candidate. Stale archival twins remain
    // excluded by the much lower floor rather than being selected merely for being best-of-nothing.
    mechanismRescue(rescueCtx);
    // Absolute utility calibration can shift on renderer families far from training even when the relative ranking is
    // decisive. Rescue only a strongly dominant line that carries exact lexical evidence; null outputs may have a
    // best-of-nothing margin, but they do not share the query's content bigram or multiple content terms.
    dominantEvidenceRescue(rescueCtx);

    // Ownership statements are structural evidence even when unrelated filler has already survived the learned
    // threshold. Add a unique role-bearing answer independently of the zero-selection calibrated rescue.
    ownershipRescue(rescueCtx);

    resolutionRescue(rescueCtx);

    // Structured rows often carry a value once as metadata and again inside the answer-bearing prose. Repetition is
    // a self-consistency signal: active wrong-value twins usually contradict their own metadata, while the correct
    // row echoes the same reference/date/amount. Use it only as a unique, zero-selection rescue so repetition can
    // never crowd out evidence the learned comparator already trusted.
    repetitionRescue(rescueCtx);

    // Operational status is part of meaning, not just wording: a resolved incident is not the current error and an
    // inactive row is not the deployed build. Apply that only to unique zero-selection rescues, with historical
    // queries exempted by the ordinary stale-evidence rules above.
    // Compound completeness is enforced however the selection arose: a model answering only half a compound
    // question is exactly as dangerous as one answering nothing, so type-incomplete partial selections enter
    // the same record-bound completion path as the zero-selection rescue. The widened entry gate is cheap:
    // the scan below exits immediately unless the selection is empty or genuinely type-incomplete.
    compoundCompleteness(rescueCtx);

    // Environment binding applies to the model's own selections exactly as to rescues: a line that names a
    // different environment than the query cannot be its answer. Comparative questions name several environments
    // deliberately, so the veto only applies to single-environment queries.
    environmentVeto(rescueCtx);

    // A line inside a JSON record that explicitly names a different subject is not this query's evidence however
    // strongly its type vocabulary matches: answering with another record's deadline is strictly worse than
    // failing open. Queries without identifiable subject tokens cannot bind, so they do not veto.
    const queryHasSubjectTokens = [...rescueTokens].some((q) => !TYPE_WORDS.has(q) && !GENERIC_RESCUE_WORDS.has(q));
    if (queryHasSubjectTokens) subjectVeto(rescueCtx);

    // Dense retrieval has two priors a pure line classifier cannot infer from one line alone. First, a direct item
    // read normally contains exactly one item because the agent already chose it from a citation; moderate lexical
    // overlap is therefore enough to preserve it. Second, acceptance/pay questions often require complementary
    // schedule evidence even when the question's explicit type is cost. These rescues are deliberately structural
    // and still bounded by a low utility floor/staleness cues rather than blindly matching keywords.
    denseRetrievalRescues(rescueCtx);

    const decisionAboutCost =
      qtypes.has("cost") && /\b(should|accept|commit|say yes|okay|plan|afford|financially|worth)\b/.test(queryNorm);
    if (decisionAboutCost) decisionCostScheduleRescue(rescueCtx);

    // Explicit multi-part questions need set cover, not just the top independent lines: a rate line can dominate a
    // time line by more than the scalar margin even when the question asks for both. Add at most one same-topic line
    // for each requested evidence type still missing from the selection, ordered by the learned utility.
    setCoverRescue(rescueCtx);

    // File-tree evidence is often encoded in metadata rather than prose: the decisive answer may be the fact that
    // `ops/acme-cost-64.md` exists at all. Decode basename type markers independently of line utility, requiring an
    // entity from the question so ordinary filenames cannot win merely by containing a type word.
    fileTreeEvidenceRescue(rescueCtx);

    const coherentTypes = ["reference", "deadline", "cost", "version", "owner"].filter((x) => qtypes.has(x));
    const comparativeQuery = /\b(compare|comparison|versus|vs\.?|both|each|difference|differs)\b/.test(queryNorm);

    // Comparative questions are set-cover problems across environments. A valid staging row can score below the
    // production row even though the question explicitly asks for both; bind the best responsive row for each named
    // environment instead of treating the environments as competing answers.
    if (comparativeQuery) comparativeEnvRescue(rescueCtx, coherentTypes);

    crossFieldCoherenceRescue(rescueCtx, coherentTypes, comparativeQuery);

    if (chosen.size) locatorBindingPass(rescueCtx, support, this.h.threshold);

    // Updates are recency evidence relative to bare notes about the same entity. Active wrong-value twins often
    // repeat the same topic in a note while the current update carries the superseding value. Arbitrate only when
    // the update is about the same query subject and covers the same evidence types; otherwise unrelated updates or
    // partial updates can erase complementary evidence such as an unchanged venue.
    if (!wantsHistorical && chosen.size && /\b(?:update|updated|latest|current|note|notes)\b/i.test(output))
      recencyArbitration(rescueCtx);

    // A retrieval heading is a locator, not evidence. If arbitration or budget removal leaves none of its indented
    // body selected, the orphan heading only adds renderer noise and can look like a competing answer.
    for (const i of [...chosen]) {
      const title = lines[i]!.trim();
      const locator = locatorTitleAt(lines, i);
      if (!locator) continue;
      let bodyChosen = false;
      for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]!); j++) {
        if (chosen.has(j)) {
          bodyChosen = true;
          break;
        }
      }
      const titleEvidence = [...qtypes].some((type) => concreteTypeValue(type, title));
      if (!bodyChosen && !titleEvidence) remove(i);
    }

    propagateCitations(rescueCtx);

    treeTypeVeto(rescueCtx);

    // In multi-part failure questions, an uncovered active failure is worse than no compression at all: keeping only
    // the version/build half would silently erase the cause. Fail open when a subject-matched actionable failure row
    // exists but none survived selection.
    multipartFailureGuard(rescueCtx);

    // Multi-environment questions are compound over environments: an answer covering only production when the
    // user asked for production and staging is a partial answer, and partial answers are worse than failing open.
    // Lines naming no environment cannot be attributed either way, so they neither satisfy coverage nor get dropped.
    envCoverageGuard(rescueCtx);

    // Key=value outputs — env files, ini config, property dumps — are read through the model's hash noise: the
    // answer key (DB_HOST) is exactly the kind of rare token the embedding lottery scores at random, so a
    // negative-scored key line can never even reach rescue candidacy. Keys are deterministic structure, though:
    // when the output is predominantly key=value and a key carries the question's tokens, that line is evidence
    // regardless of its score. Purely additive — the worst case is extra config lines beside the answer.
    keyValueRescue(rescueCtx);

    // YAML mappings are the same shape of blindness as key=value configs, one level deeper: the model picks
    // every line carrying the type word (five different `timeout:` values) while the binding lines that say
    // which mapping each belongs to (`payment:`) score as hash noise. Mappings are deterministic structure:
    // every selected field gets its ancestor keys so the answer is attributable, and a key whose full path
    // carries the question's tokens is evidence regardless of its score. Purely additive like the others.
    yamlMappingRescue(rescueCtx);

    // Test-run output is read through the same lottery: PASSED lines are boilerplate the model suppresses
    // wholesale, and the FAILED lines drown in the uniform negative mass even when they discriminate at all.
    // Failure lines are deterministic structure: in a predominantly test-result output, when the question asks
    // about failures, the failing cases and the run summary are the answer.
    testRunRescue(rescueCtx);

    // Compiler and linter diagnostics are line-precise structure the model reads as noise: `file(line,col):
    // error` rows score in the uniform negative mass and the whole output fails open. The diagnostic rows are
    // the answer when the question asks about errors or warnings — rows for a named file bind by path token,
    // and a general "what errors" question keeps them all.
    compilerDiagnosticRescue(rescueCtx);

    // A rare numeric identifier in the question — a port, a pid — is the most selective subject a question
    // can carry: "which process listens on 5432" is answered by exactly the rows carrying `:5432`, and the
    // model reads columnar process tables as noise. When the number appears in a handful of rows at most,
    // those rows extract with the column header that makes them readable.
    numericIdentifierRescue(rescueCtx);

    // Access logs answer error questions through status codes: a `500` row is evidence by its code alone,
    // and the model scores the uniform request rows as interchangeable noise. In output shaped like an access
    // log — quoted requests trailed by status codes — the server-error rows extract for failure questions.
    accessLogRescue(rescueCtx);

    // Terraform plan output is diff structure the model reads as noise: the action comments (`# x will be
    // destroyed`) and the resource blocks beneath them are the answer to plan questions, and a heading alone
    // reads as an answer while carrying nothing. The asked action scopes which comments extract; each carries
    // its indented resource block, and the Plan summary line always travels.
    terraformPlanRescue(rescueCtx);

    // Failure-status rows answer failure questions whatever the table shape: a CrashLoopBackOff or Exited row
    // is evidence by its status vocabulary alone, and the frozen model scores these words as noise — it can
    // deliver one failing row beside another it dropped, which reads as authoritative while incomplete. Rows
    // carrying strong failure vocabulary are extracted for failure-flavored questions; negated or resolved
    // mentions are not failures, and the density gate keeps extraction meaningful.
    failureStatusRescue(rescueCtx);

    // Crash and error backtraces answer causation questions through the error line and its stack: the noise
    // around them (heartbeat INFO lines) is exactly what the model over-selects or the null gate drowns in.
    // The error line plus its indented `at`-frames is deterministic structure — extract it when the question
    // asks what happened or why.
    backtraceRescue(rescueCtx);

    // CSV tables are the SQL-table shape with commas: a header naming the columns, rows of values the model
    // reads as noise. When the header's columns or the question bind a row's cells, the matching rows plus the
    // header are the answer — without the header the values are unattributable, so the two travel together.
    csvTableRescue(rescueCtx);

    // SQL result tables are pure structure the model has never learned: the column header carries the query's
    // semantics (expired_count for "how many expired ...") while the answer is a bare number with zero lexical
    // overlap, so the whole table scores as a confident null even with no noise present. When a dash-separated
    // header names the question's tokens, the rows beneath it are the answer — extract them deterministically.
    sqlTableRescue(rescueCtx);

    // Pretty-printed JSON records answer through their fields, but the model scores the identity fields
    // (vendor, id, name) as hash noise while the requested value field scores on type — so a selected renewal
    // or amount arrives disembodied among identical decoys and the model cannot tell which record it belongs
    // to. Records are deterministic structure: complete any record a selected fragment lives in. Records are
    // small, the completion is additive, and an answer the model can attribute is never wrong-evidence.
    jsonRecordRescue(rescueCtx);

    // Diff output binds hunks to their file: the model reads `@@` headers and plus-minus lines as uniform
    // noise, so a question about one file's changes nulls out or strands hunks without the file they belong
    // to. In diff-shaped output the block of the file the question names extracts whole — a partial diff is
    // not the answer to what changed.
    diffOutputRescue(rescueCtx);

    // Git-log output binds a message to its commit header: the model reads the uniform hash lines as noise
    // and lifts the message alone, leaving the answer unattributable — "fix auth timeout" with no commit it
    // belongs to. In commit-shaped output every chosen line inside a commit block drags its block's header
    // along, the same binding discipline the diagnostic pass gives file labels.
    gitLogRescue(rescueCtx);

    // Build output announces errors as `ERROR in <path>` blocks whose decisive detail is the continuation
    // lines beneath the header — the model keeps the headers but drops `TS2304: ...` detail lines, delivering
    // an incomplete error list as if complete. Extract each block whole, plus the compiler's own summary.
    buildOutputRescue(rescueCtx);

    // Curl verbose output reports the response status as `< HTTP/2 429` — shape vocabulary, not prose. For
    // failure questions the 4xx/5xx status line is the decisive evidence, with rate-limit headers its cause.
    curlVerboseRescue(rescueCtx);

    // Extremum questions over columnar tables — "which process uses the most memory", "which filesystem is
    // fullest" — are computations, not matches: the model cannot rank rows, so every row scores as uniform
    // noise and the output fails open at exactly the sizes where compression matters most. When the question's
    // resource noun names exactly one numeric column unambiguously, the extreme row plus the header extract.
    extremumTableRescue(rescueCtx);

    // Permission questions name a file whose answer is its `ls -l` row — mode bits, owner and group in one
    // line. The uniform rows score as noise; bind the named file's row like git-diff blocks bind basenames.
    permissionRowRescue(rescueCtx);

    // Ansible reports failures twice — `failed: [host]` task rows and the recap's `failed=N` counts — and
    // healthy rows carry `failed=0`, so the count digits cannot certify by themselves. Failure questions
    // extract the failing task rows plus exactly the recap rows whose failed count is nonzero.
    ansibleFailureRescue(rescueCtx);
    systemctlStatusRescue(rescueCtx);

    // Duration questions over timed log rows — "what was the slowest query" — are extrema over an inline
    // numeric field rather than a table column. Rows sharing a `duration: N ms` shape rank deterministically.
    durationRescue(rescueCtx);

    // Certificate expiry questions answer in the `Not After` line — the validity window's end is the
    // expiry whatever the subject or issuer. Rows declaring their own end-of-validity extract.
    certExpiryRescue(rescueCtx);
    dnsAnswerRescue(rescueCtx);

    // Severity questions read severity words as the answer — "what critical events happened" binds rows
    // declaring emergency/critical/fatal severity, however the surrounding log line is phrased.
    severityRescue(rescueCtx);

    // Slow-query logs tag their rows — `"msg":"Slow query"` in jsonl, `slow query` markers in text — and a
    // question about slow queries or operations binds exactly the tagged rows.
    slowQueryRescue(rescueCtx);

    // Diffstat rows — ` src/payments.ts | 45 +++-` — are the file-change evidence for questions about what
    // a commit touched: path, bar magnitude and the summary line together. Uniform rows score as noise.
    diffstatRescue(rescueCtx);
    dockerInspectRescue(rescueCtx);

    // Vulnerability reports bind severity to the package block above it — `lodash <=4.17.20` then
    // `Severity: high` — and a severity question without the package name is an answer with no subject.
    // High-severity blocks extract with their header; the report's own count summary rides along.
    vulnReportRescue(rescueCtx);

    // Scaffolding lines — code fences, markdown table separators, bare punctuation, closing braces — are never
    // evidence themselves; they ride along only through structural grouping. Drop them whenever real content
    // survived, but never leave the output empty because of them.
    const scaffold = (i: number): boolean =>
      /^\s*```\w*\s*$/.test(lines[i]!) ||
      /^[\s:|\-]+$/.test(lines[i]!) ||
      /^\s*[*\-_=]{2,}\s*$/.test(lines[i]!) ||
      /^\s*[}\]),;]+\s*$/.test(lines[i]!);
    // Structurally certified evidence is immune: a diff block's deleted horizontal rule reads as a row of
    // dashes, but inside the extraction it is exactly the change the question asked about.
    const scaffolded = [...chosen].filter((i) => scaffold(i) && !structurallyAdded.has(i));
    if (scaffolded.length && scaffolded.length < chosen.size) {
      for (const i of scaffolded) chosen.delete(i);
    }
    // Crosstab tables label their rows — free prints `Mem:` and `Swap:` beneath a total/used/free
    // header — so a question naming both a row label and a column word binds exactly that row with
    // its header. Both anchors are required: the column word alone is vocabulary shared with every
    // capacity question, and the row label alone says nothing about which fact is asked.
    crosstabTableRescue(rescueCtx);

    // Interface blocks indent their addresses beneath the interface header — ip addr groups `inet`
    // rows under `N: eth0:` — so a question naming the interface extracts its header and address rows
    // without the noise of every other interface.
    interfaceBlockRescue(rescueCtx);

    // Exit-status rows are the answer to any failure question whatever tool printed them — cron's
    // CMDEND lines, wrapper scripts, supervision logs all end in `exit code N`. Success rows never
    // bind because a zero exit is not a failure, so the nonzero shape is the whole contract.
    exitStatusRescue(rescueCtx);

    // Presence questions about a named process — "is node running" — are answered by the ps rows that
    // name it. The name comes from the raw question so compound names survive normalization, and rows
    // must look like process-list entries so prose mentions never impersonate evidence.
    processPresenceRescue(rescueCtx);
    kubectlEventRescue(rescueCtx);

    // Mount questions name the mountpoint — lsblk rows carry it in the last column, indented beneath
    // their parent disk. The row naming the mountpoint extracts with its parent chain so the answer
    // identifies the device, never just the bare tree fragment.
    mountRowRescue(rescueCtx);

    // Find output is a bare path list — a question asking where a named file or component lives extracts
    // exactly the paths that name it. The name binds raw so dots and dashes in filenames survive.
    findOutputRescue(rescueCtx);
    gitStatusSectionRescue(rescueCtx);

    // Ping answers live in the statistics trailer — loss questions bind the transmitted/received line,
    // latency questions the rtt line. The per-packet echo rows are noise for both.
    pingStatsRescue(rescueCtx);

    // Terraform outcomes certify in one line — Apply/Destroy complete or the Error rows that prevented
    // it. Success-vocabulary questions bind exactly those lines; resource churn rows are noise.
    terraformOutcomeRescue(rescueCtx);

    // Kernel and boot logs report errors lowercase inside bracket-timestamp rows — dmesg's
    // `error: { ICRC ABRT }` is the same evidence class as the uppercase FAILED rows the failure
    // passes already bind, and missing it halves the answer. The bracket prefix certifies the
    // operational shape so prose uses of the word never fire.
    kernelLogRescue(rescueCtx);

    // Login listings are rows keyed by user — "when did root last log in" binds the rows whose first
    // token is the asked user. The name matches raw so host-specific questions stay out.
    loginListingRescue(rescueCtx);

    // Outdated-package reports are small tables whose every row is the answer — npm outdated exists
    // only to list them. The question's outdated vocabulary certifies the intent and the header plus
    // all package rows extract.
    outdatedPackageRescue(rescueCtx);
    systemctlListUnitsRescue(rescueCtx);

    // Connection-state questions bind rows in that state — netstat and ss print the state as the
    // final or penultimate column. The asked state word comes from the question; rows are certified
    // by their address:port columns so prose never fires.
    connectionStateRescue(rescueCtx);

    // Certificate verification certifies in the verify line — validity questions bind it whatever
    // the chain noise around it says.
    certVerifyRescue(rescueCtx);

    // Warning rows answer warning questions — operational logs print WARN/WARNING in the level
    // column and the asked severity word comes from the question, exactly like the error passes.
    warningRowRescue(rescueCtx);

    // Status-value questions name the state itself — crashloopbackoff, pending, completed — and the
    // rows carrying it are the answer. The kubectl table header certifies the shape.
    statusValueRescue(rescueCtx);
    grepContextRescue(rescueCtx);

    // Cli tools prefix their own error rows — sed:, kubectl's error converting, openssl's verify —
    // and a question about what went wrong is answered by exactly those rows. The row must open
    // with the severity word or carry the tool prefix; mid-sentence uses stay out.
    cliErrorRescue(rescueCtx);

    // Mount rows carry their flags in parentheses — read-only questions bind rows whose flags
    // include ro, exactly the inverse of the rw noise around them.
    mountFlagsRescue(rescueCtx);

    // Route questions name their row — the default gateway is the default row's via address, and
    // subnet questions bind the rows naming their prefix.
    routeRowRescue(rescueCtx);

    // TLS negotiation answers live in the session block — version questions bind the Protocol line,
    // cipher questions the Cipher line.
    tlsSessionRescue(rescueCtx);

    // Compiler warnings carry their own severity prefix — warning questions bind the warning rows
    // with their source-location continuations.
    compilerWarningRescue(rescueCtx);

    // Tool-error rows name their tool then their severity — rsync error:, ssh error — the space
    // separated variant of the cli-prefix shape.
    toolErrorRescue(rescueCtx);

    // Count questions over grep -c output bind every count row — the distribution across files is
    // the answer, and a partial one is no answer at all.
    grepCountRescue(rescueCtx);

    // Cron rows open with their schedule — when-questions bind the rows whose command mentions the
    // question's content words.
    cronRowRescue(rescueCtx);

    // Constants answer what-is questions directly — the retry limit lives in MAX_RETRIES. Binding is
    // stem-aware against the identifier's snake/camel parts; noise assignments stay out because they
    // never mention the question's words.
    constantAnswerRescue(rescueCtx);

    // Functions answer how-does questions with their whole definition — a partial body is no
    // answer at all. Extraction spans the braced or indented block the definition opens, capped so
    // a monster function degrades to fail-open rather than silence.
    functionDefRescue(rescueCtx);

    // Markdown sections answer their topic questions — the heading binds by content word and the
    // body follows until the next heading.
    markdownSectionRescue(rescueCtx);

    // Kubectl describe and friends print flat key-value rows — the pod's address is the IP row,
    // and the key binds by content word exactly like a config setting does.
    kubectlKvRescue(rescueCtx);

    // Authentication failures end in their own verdict rows — permission denied is the answer to
    // why the login failed, whatever the handshake noise above it says.
    authFailureRescue(rescueCtx);
    lsSizeRescue(rescueCtx);

    // Firewall tables carry their verdict in an action column — denied-port questions extract the
    // DENY rows exactly, and the header certifies the table shape.
    firewallTableRescue(rescueCtx);
    duSizeRescue(rescueCtx);

    // Status-certified tables lowercase their verdicts — helm prints `failed` where kubectl prints
    // CrashLoopBackOff, and the casing that keeps prose out must not keep table rows out. The STATUS
    // header certifies the shape; prose never carries one.
    lowercaseStatusRescue(rescueCtx);

    // Curl's verbose trace marks the response with angle brackets — the status question is answered
    // by the `< HTTP` row exactly, and the handshake noise around it is never evidence.
    curlTraceRescue(rescueCtx);

    // Resolver configuration is its nameserver rows — a dns question needs them all, since the
    // fallback order is the answer.
    resolverConfigRescue(rescueCtx);

    // Pretty-printed json scalars answer their key questions directly — the pod's image is the
    // `"image":` row. The uniqueness certificate is the whole safety case: a key appearing exactly
    // once in the output can have no decoys, and scalar-only values keep nested structure out.
    jsonScalarRescue(rescueCtx);

    // A specific-subject verdict question — "did nginx fail" — is only answered by rows that mention
    // the subject. Rows about some other service are not evidence for it however failed they are:
    // delivering them reads as nginx's verdict, which is the dangerous direction. Absence of the
    // subject everywhere means the output cannot answer, and that is a fail-open.
    subjectVerdictRescue(rescueCtx);

    // Stash listings order newest first — the most-recent question binds the lowest-indexed row.
    stashListingRescue(rescueCtx);

    const selected = [...chosen].sort((a, b) => a - b);
    let maxUtility = utility.length ? -1e9 : Number.NEGATIVE_INFINITY;
    for (let i = 0; i < utility.length; i++) if (utility[i]! > maxUtility) maxUtility = utility[i]!;
    const { plausible: plausibleTypedEvidence, protective: protectiveTypedEvidence } = typedEvidenceScan(rescueCtx);

    const rendered = selected.map((i) => (this.h.spans ? refinedLine(i) : lines[i]!));
    const renderedCompact = compactCitations(rescueCtx, rendered, selected);

    // Long natural-retrieval lines carry most of the remaining output bytes, and usually only one or two of their
    // sentences bear on the question. Refine them to evidence-bearing sentences, always keeping qualification
    // clauses (conditions, prohibitions, warnings) and citation markers so meaning and the fetch contract survive.
    // A line that would barely shrink stays whole: fragmentation is only worth its risk when it saves real bytes.
    const refinedSpans = refineRenderedSpans(rescueCtx, renderedCompact);

    const text = refinedSpans.join("\n");
    const indirectPathQuery = /\b(implement\w*|location|where|wiring|path|file)\b/.test(normText(`${intent} ${args}`));
    const treeLikeOutput = indirectPathQuery && treeLikeScan(lines);
    const denseTabularOutput = !selected.length && denseTabularScan(lines);

    const lexicalNull = qtypes.size > 0 ? !plausibleTypedEvidence : maxUtility < this.h.threshold - 6;
    // Comparator utility is strongly bimodal on empty outputs, while typed lexical tokens often appear in unrelated
    // rows. A very low best score can therefore certify a null even when the conservative lexical scan cannot.
    // Dense CSV/table/grid records are exempt: their evidence is fragmented across columns and is exactly where a
    // missed positive must continue to fail open.
    // Command echoes and test-pass boilerplate repeat the query's subject tautologically — the user ran the
    // command about that subject — so their residual utility must not veto an otherwise empty output's confident
    // null. Evidence never takes the shape of a shell prompt or a routine green checkmark.
    const evidenceMaxUtility = evidenceMaxUtilityScan(rescueCtx);

    // Final attribution check: when the output does carry the question's subject somewhere but the selection
    // does not, whatever survived cannot answer the question — the values in it are unbound fragments or decoys.
    // That is never a compression decision; it is a fail-open. Cost is bytes on exactly the outputs the noise
    // lottery mishandles; the answer can never again be silently absent while look-alikes pass through.
    // Compound fragments never bind: api inside search-api_records is part of a name, not a tool.
    // A short token is a subject only when it stands alone in the command text.
    const unboundSubject = attributionUnbound(rescueCtx, selected);

    const lowUtilityNull =
      (maxUtility < this.h.threshold - 16 || evidenceMaxUtility < this.h.threshold - 16) &&
      !denseTabularOutput &&
      !protectiveTypedEvidence;
    const verdict = {
      lines: unboundSubject ? [] : selected,
      text: unboundSubject ? "" : text,
      utility,
      support,
      inputBytes: Buffer.byteLength(output, "utf8"),
      outputBytes: Buffer.byteLength(text, "utf8"),
      confidentNull: selected.length === 0 && !unboundSubject && !treeLikeOutput && (lexicalNull || lowUtilityNull),
      nullPenalty,
    };
    return verdict;
  }
}

/** A filter read from a weights file, or null when the file cannot be parsed (the proxy must fail open). */
export function loadToolFilter(file: URL | string): ToolFilter | null {
  try {
    return new ToolFilter(new Uint8Array(readFileSync(file)));
  } catch {
    return null;
  }
}
