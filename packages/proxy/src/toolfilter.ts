/**
 * R1's read-tool filter: a tiny learned selector that reads the agent's intent, tool name/arguments and a tool
 * result, then chooses only the lines worth putting back into the model request. It never generates text: the output
 * is a set of source line indexes, rendered verbatim in document order.
 *
 * The Python twin is packages/sim/lab/toolfilter/train.py. Feature hashing is CRC32 over exactly the same normalised
 * strings; `toolfilter-parity.test.ts` compares exported PyTorch logits with this forward pass.
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const FEATN = 62;
const WORD = /[a-z0-9_./$:-]+/gi;
const NUM = /(?<![\w])(?:\$?\d[\d,]*(?:\.\d+)?|\d{4}-\d{2}-\d{2}|[A-Z]{2,5}-[A-Z0-9]{4,10})(?![\w])/g;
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
export function toolNgrams(
  text: string,
  bits: number,
  cap = 32,
  cache?: Map<string, number>,
  qtokens?: ReadonlySet<string>,
  qtypes?: ReadonlySet<string>,
): number[] {
  const t = normText(text).slice(0, 600);
  // Subject-invariant masking, mirrored exactly with train.py: a query token without evidence-type semantics
  // (a name, project or place) is canonicalized to a per-query placeholder before hashing in both the query and
  // line streams, so the embedding table can never memorise or suppress specific subjects.
  const qsorted = qtokens ? [...qtokens].sort() : [];
  const canon = (w: string): string =>
    qtokens?.has(w) && evidenceTypes(w).size === 0 ? `qxw${qsorted.indexOf(w)}` : w;
  const rawWords = wordsOf(t).slice(0, 72);
  const words = rawWords.map(canon);
  const entries: { id: number; score: number; order: number }[] = [];
  const seen = new Set<number>();
  const numericBoost = !!qtypes && ["cost", "deadline", "reference", "version", "threshold"].some((x) => qtypes.has(x));
  const numericWord = /^(?:\$?\d[\d,]*(?:\.\d+)?|\d{1,2}(?::\d{2})?(?:am|pm)?|\d+x)$/i;
  const boostMemo = new Map<string, number>();
  const boostWord = (w: string): number => {
    const memo = boostMemo.get(w);
    if (memo !== undefined) return memo;
    let score = 0;
    const parts = w.match(/[a-z0-9]+/g) ?? [];
    if (qtokens?.has(w) || parts.some((part) => qtokens?.has(part))) score += 100;
    if (numericBoost && (/\d/.test(w) || numericWord.test(w))) score += 60;
    if (qtypes) {
      for (const [kind, re] of TYPE_PATTERNS) {
        if (qtypes.has(kind) && has(re, w)) {
          score += 40;
          break;
        }
      }
    }
    boostMemo.set(w, score);
    return score;
  };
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
  const picked =
    entries.length > cap ? entries.sort((a, b) => b.score - a.score || a.order - b.order).slice(0, cap) : entries;
  return picked.map((x) => x.id);
}

function uniqueStrings(xs: readonly string[]): string[] {
  const out: string[] = [];
  for (const x of xs) if (!out.includes(x)) out.push(x);
  return out;
}

function tokenSet(text: string): Set<string> {
  return overlapTokenSet(text);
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

function compoundTermMatches(text: string, term: string): boolean {
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9-])${escaped}(?![a-z0-9-])`, "i").test(text);
}

function negatedFailureText(low: string): boolean {
  const failureWord =
    /\b(?:error|fail\w*|fatal|exception|breakage|problem|fault|outage|quota exceeded|escalation required|requires escalation)\b/;
  if (!failureWord.test(low)) return false;
  const negatedClause = (clause: string): boolean =>
    /\b(?:no|zero|without)\s+(?:failure|error|issue|incident|outage|problem|exception)s?\b/.test(clause) ||
    /\b(?:failure|error|issue|incident|outage|problem|exception)s?\s+(?:classification\s+)?(?:was\s+|is\s+|were\s+|are\s+)?(?:not applicable|not detected|absent|none)\b/.test(
      clause,
    );
  let negatedList = false;
  const parts = low.split(/([.,;])\s*/);
  for (let partIndex = 0; partIndex < parts.length; partIndex += 2) {
    const clause = parts[partIndex]!;
    const separator = partIndex > 0 ? parts[partIndex - 1] : "";
    if (separator === "." || separator === ";") negatedList = false;
    const continuation = /^(?:or\s+)?(?:failure|error|issue|incident|outage|problem|exception)s?\b$/.test(clause);
    if (negatedClause(clause)) {
      negatedList = true;
      continue;
    }
    if (negatedList && continuation) continue;
    negatedList = false;
    if (failureWord.test(clause)) return false;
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

function staleTextIgnoringAncillary(text: string): string {
  const low = normText(text);
  const trigger = /\b(?:booking form|form|attachment|document|copy|file|photo|scan)\b/g;
  const ranges: Array<[number, number]> = [];
  for (let match = trigger.exec(low); match; match = trigger.exec(low)) {
    const windowEnd = Math.min(low.length, match.index + 240);
    const window = low.slice(match.index, windowEnd);
    const stale = /(?:superseded|archived)/.exec(window);
    if (!stale) continue;
    let start = match.index;
    let end = match.index + stale.index + stale[0].length;
    const before = low.slice(Math.max(0, start - 160), start);
    const beforeBoundary = Math.max(before.lastIndexOf("."), before.lastIndexOf("!"), before.lastIndexOf("?"));
    if (beforeBoundary >= 0) start = Math.max(0, start - 160) + beforeBoundary + 1;
    const after = low.slice(end, Math.min(low.length, end + 160));
    const afterOffsets = [after.indexOf("."), after.indexOf("!"), after.indexOf("?")].filter((x) => x >= 0);
    if (afterOffsets.length) end += Math.min(...afterOffsets) + 1;
    ranges.push([start, end]);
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
function typeValues(type: string, text: string): string[] {
  let values: string[] = [];
  if (type === "cost")
    values =
      text.match(
        /[$£€]\d[\d,]*(?:\.\d+)?|\b\d+(?:\.\d+)?x\b|\b(?:double time|time and a half|premium rate|base rate|standard rate|pay rate|hourly rate)\b/gi,
      ) ?? [];
  else if (type === "reference") values = text.match(/\b[A-Z]{1,8}-[A-Z0-9-]{3,}\b|\b[A-Z0-9]{6,}\b/g) ?? [];
  else if (type === "version") values = text.replace(/[$£€]\d[\d,]*(?:\.\d+)?/g, " ").match(/\b\d+\.\d+\.\d+\b/g) ?? [];
  else if (type === "deadline")
    values =
      text.match(
        /\b\d{4}-\d{2}-\d{2}\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}(?:\s+\d{4})?\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*(?:\s+\d{4})?\b/gi,
      ) ?? [];
  else if (type === "owner") values = text.match(/\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/g) ?? [];
  return values.map((x) => x.toLowerCase());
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

function concreteTypeValue(type: string, text: string): boolean {
  const low = normText(text);
  switch (type) {
    case "deadline":
      return (
        /\b\d{4}-\d{2}-\d{2}\b/.test(text) ||
        /\b\d{1,2}:\d{2}\b|\b\d{1,2}(?:am|pm)\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b|\b(today|tomorrow|tonight)\b/.test(
          low,
        )
      );
    case "cost":
      return /[$£€]|\b\d+(?:\.\d+)?x\b|\b(?:double time|time and a half|premium rate|base rate|standard rate|pay rate|hourly rate)\b/i.test(
        text,
      );
    case "reference":
      return /\b[A-Z]{1,8}-[A-Z0-9-]{3,}\b|\b[A-Z0-9]{6,}\b/.test(text);
    case "version":
      return /\b\d+(?:\.\d+)+\b/.test(low.replace(/[$£€]\d[\d,]*(?:\.\d+)?/g, " "));
    case "threshold": {
      // Parenthesized elapsed timings ("(0 ms)") are test-runner decoration, not configured limits — but only in
      // the pass/completion lines that produce them; "Default: (500 ms)" is a configured value in parentheses.
      const passLike = /^\s*(?:pass\b|✓)|\b(?:completed|passed|finished)\b/.test(low);
      const stripped = passLike ? low.replace(/\(\d+(?:\.\d+)?\s*(?:ms|s|m)\)/g, " ") : low;
      return /\d/.test(stripped);
    }
    case "owner":
      return (
        /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/.test(text) || (text.includes("@") && /[\w.+-]+@[\w-]+\.[\w.-]+/.test(text))
      );
    case "location":
      return /(?:\b[\w.-]+\/)+[\w.-]+|\b(?:at|in|venue|location)\s+(?:the\s+)?[A-Za-z][A-Za-z0-9'-]+/.test(text);
    case "config":
      return /process\.env\.|\bexport const\b|\b[A-Z][A-Z0-9_]{2,}\s*[=:]\s*\S+|\b[a-z][\w.-]*\.(?:ts|tsx|js|json|yaml|yml|toml)\b/.test(
        text,
      );
    case "status":
      return (
        /\b(active|current|confirmed|cancelled|paid|unpaid|complete|completed|pending|expired|superseded|resolved|missing|unsigned)\b/i.test(
          text,
        ) ||
        /\b(?:payment|transfer)\b[^\n]{0,60}\breceived\b|\breceived\b[^\n]{0,30}\b(?:payment|transfer)\b/i.test(text)
      );
    default:
      return true;
  }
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

/** train.py's line_features, in exactly its order. */
export function toolLineFeatures(
  line: string,
  qtokens: ReadonlySet<string>,
  qnums: ReadonlySet<string>,
  pos: number,
  count: number,
  lines: readonly string[] = [line],
  qtypes: ReadonlySet<string> = new Set(),
  normLines?: readonly string[],
  qgrams: ReadonlySet<number> = new Set(),
  linegrams: readonly number[] = [],
): Float64Array {
  const t = line.trim();
  const low = normLines?.[pos] ?? normText(t);
  const toks = [...overlapTokenSet(low)];
  let inter = 0;
  for (const x of toks) if (qtokens.has(x)) inter++;
  const cover = inter / Math.max(1, qtokens.size);
  NUM.lastIndex = 0;
  const nnums = uniqueStrings(t.match(NUM) ?? []);
  let nmatch = 0;
  for (const x of nnums) if (qnums.has(x)) nmatch++;
  const ltypes = evidenceTypesNormalized(low);
  let typeOverlap = false;
  for (const x of ltypes) if (qtypes.has(x)) typeOverlap = true;
  let goverlap = 0;
  for (const x of linegrams) if (qgrams.has(x)) goverlap++;
  let indent = 0;
  while (indent < line.length && line.charCodeAt(indent) === 32) indent++;
  let punctCount = 0;
  for (let ci = 0; ci < t.length; ci++) {
    const cc = t.charCodeAt(ci);
    if (
      cc === 123 ||
      cc === 125 ||
      cc === 91 ||
      cc === 93 ||
      cc === 40 ||
      cc === 41 ||
      cc === 44 ||
      cc === 58 ||
      cc === 59
    )
      punctCount++;
  }
  const punct = punctCount / Math.max(1, t.length);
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
  const broadNegative = has(
    /\b(not|no longer|resolved|cleared|cancelled|inactive|archiv|legacy|superseded|old)\b/,
    low,
  );
  const activeCurrent = has(/\b(active|current)\b/, low);
  const resolvedClosed = has(/\b(resolved|cleared|closed)\b/, low);
  const stale = has(/\b(historical|archiv\w*|legacy|superseded|old)\b|rolled back/, low);
  const negated = has(/\b(not|no longer|never)\b/, low);
  const required = has(/escalation required|must be|\brequired\b/, low);
  const plus = t.startsWith("+") && !t.startsWith("+++");
  const minus = t.startsWith("-") && !t.startsWith("---");
  const quote = t.startsWith(">");
  const statusKey = has(/['"]?(?:status|state)['"]?\s*[:=]/, low);
  const tailHasStatus = tail.includes("status") || tail.includes("state");
  const headHasStatus = head.includes("status") || head.includes("state");
  const tailCurrent = tailHasStatus && has(/\b(?:status|state)\b.{0,48}\b(current|active)\b/, tail);
  const tailStale = tailHasStatus && has(/\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b/, tail);
  const headCurrent = headHasStatus && has(/\b(?:status|state)\b.{0,48}\b(current|active)\b/, head);
  const headStale = headHasStatus && has(/\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b/, head);
  const aroundCurrent = tailCurrent || headCurrent;
  const aroundStale = tailStale || headStale;
  const structuralCurrent = activeCurrent || aroundCurrent || plus;
  const structuralStale = stale || aroundStale || minus || (quote && low.includes("superseded"));
  const typeMismatch = ltypes.size > 0 && qtypes.size > 0 && !typeOverlap;
  const flags = [
    has(/\b(error|fail|fatal|exception|blocked|hold|deadline|owner|cost|version|reference)\b/, low),
    broadNegative,
    t.startsWith("#") ||
      t.startsWith("##") ||
      t.startsWith("diff ") ||
      t.startsWith("@@") ||
      t.startsWith("Subject:") ||
      t.startsWith("From:") ||
      t.startsWith("Date:"),
    has(/^[A-Z][A-Z _-]{5,}\s*$/, t),
    has(/^\s*[{}\[\]],?$/, t),
    has(/^\s*['"][^'"]+['"]\s*:/, t),
    t.includes("|") || (t.includes(",") && t.split(",").length >= 4),
    has(/^\d{4}-\d{2}-\d{2}T/, t),
    t.includes("/") && has(/\.\w{1,5}\b/, t),
    t.startsWith(">") || t.startsWith("+") || t.startsWith("-"),
    has(/\b(true|false|null|none)\b/, low),
    has(/\b(active|current|production|required|must|escalation)\b/, low),
    activeCurrent,
    resolvedClosed,
    stale,
    negated,
    required,
    plus,
    minus,
    quote,
    t.startsWith("diff ") || t.startsWith("@@") || t.startsWith("---") || t.startsWith("+++"),
    statusKey,
    tailCurrent,
    tailStale,
    headCurrent,
    headStale,
    has(/\b(blocking issue|deadline|owner|cost|version|reference|config|setting)\b/, low),
    has(/\b(active|current)\b/, low) ||
      has(/\b(?:status|state)\b.{0,48}\b(current|active)\b/, `${tail} ${head}`) ||
      (t.startsWith("+") && !t.startsWith("+++")),
    has(/\b(historical|archiv\w*|legacy|superseded|old)\b|rolled back/, low) ||
      has(/\b(?:status|state)\b.{0,48}\b(historical|inactive|closed|resolved)\b/, `${tail} ${head}`) ||
      (t.startsWith("-") && !t.startsWith("---")) ||
      (t.startsWith(">") && low.includes("superseded")),
    typeOverlap,
    typeMismatch,
    ltypes.size > 0,
    qtypes.size > 0,
    typeOverlap && structuralCurrent,
    typeOverlap && structuralStale,
    typeMismatch && structuralCurrent,
    typeMismatch && structuralStale,
    has(/^\s*(\d+[.)]|[-*]\s+\*\*)/, t),
    t.includes("**"),
    t.includes("process.env") || t.startsWith("export const") || t.startsWith("const "),
    has(/(?:packages|src|docs)\/[\w./-]+\.(?:ts|tsx|js|md|py|json)\b/, t),
    has(/\b(?:check|verify|test|lint|eval|proxy)[\w:.-]{0,60}\s*[:=]\s*[\"']/, t) ||
      t.includes("bun run") ||
      t.includes(".sh"),
  ];
  const masks = [0, 0, 0, 0];
  const seenChars: Record<number, 1> = {};
  let unique = 0;
  for (let ci = 0; ci < t.length; ci++) {
    let cc = t.charCodeAt(ci);
    if (cc >= 0xd800 && cc <= 0xdbff && ci + 1 < t.length) {
      const lo = t.charCodeAt(ci + 1);
      if (lo >= 0xdc00 && lo <= 0xdfff) {
        cc = 0x10000 + ((cc - 0xd800) << 10) + lo - 0xdc00;
        ci++;
      }
    }
    if (cc < 128) {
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
  const vals = [
    Math.min(1, t.length / 240),
    pos / Math.max(1, count - 1),
    Math.min(1, indent / 24),
    Math.min(1, toks.length / 30),
    Math.min(1, punct * 3),
    inter / 8,
    cover,
    Math.min(1, nmatch / 2),
    Math.min(1, nnums.length / 4),
    /\d/.test(t) ? 1 : 0,
    t.length < 8 ? 1 : 0,
    t.length > 180 ? 1 : 0,
    Math.min(1, unique / 60),
    t === "" ? 1 : 0,
    inter === 0 ? 1 : 0,
    Math.min(1, qtokens.size / 30),
    Math.min(1, goverlap / 8),
    goverlap / Math.max(1, linegrams.length),
    goverlap / Math.max(1, qgrams.size),
  ];
  const out = new Float64Array(FEATN);
  for (let i = 0; i < vals.length; i++) out[i] = vals[i]!;
  for (let i = 0; i < flags.length; i++) out[vals.length + i] = flags[i] ? 1 : 0;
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
  private readonly resultCache = new Map<string, Map<string, ToolFilterVerdict>>();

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

  private linear(
    out: Float64Array,
    w: Float32Array,
    b: Float32Array,
    x: Float64Array,
    activation: "relu" | "tanh" | "none",
  ): void {
    const width = x.length;
    for (let j = 0, r = 0; j < out.length; j++, r += width) {
      let s = b[j]!;
      for (let i = 0; i < width; i++) s += w[r + i]! * x[i]!;
      out[j] = activation === "relu" ? Math.max(0, s) : activation === "tanh" ? Math.tanh(s) : s;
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
    const dim = this.h.dim;
    const n = Math.max(1, ids.length);
    this.x.fill(0);
    this.xa.fill(0);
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
    let total = 0;
    for (let j = 0; j < ids.length; j++) {
      const w = Math.exp(this.att[j]! - max);
      this.att[j] = w;
      total += w;
    }
    total = Math.max(1e-12, total);
    this.attMax = 0;
    this.attEntropy = 0;
    for (let j = 0; j < ids.length; j++) {
      const flat = j * dim;
      const w = this.att[j]! / total;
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

  private scoreInternal(
    intent: string,
    tool: string,
    args: string,
    output: string,
    candidates?: ReadonlySet<number>,
    sample?: ReadonlySet<number>,
    depth = 0,
    disableNullPenalty = false,
  ): { utility: Float64Array; support: Float64Array; nullPenalty: number } {
    const { bits, dim, hidden } = this.h;
    const qcap = this.h.qcap ?? 48;
    const qtokens0 = tokenSet(`${intent} ${args}`);
    const qtypes0 = intentEvidenceTypes(intent);
    const qids = toolNgrams(`${intent}\n${tool} ${args}`, bits, qcap, undefined, qtokens0, qtypes0);
    this.embedMean(qids, this.q0);
    this.linear(this.h1, this.arr.get("qproj.0.weight")!, this.arr.get("qproj.0.bias")!, this.q0, "tanh");
    this.linear(this.q, this.arr.get("qproj.2.weight")!, this.arr.get("qproj.2.bias")!, this.h1, "none");
    this.linear(this.qw, this.arr.get("inter.weight")!, new Float32Array(dim), this.q, "none");
    const semn = this.h.semn ?? 5;
    if (semn >= 8) this.linear(this.qa, this.arr.get("attn.weight")!, new Float32Array(dim), this.q, "none");

    // Terminal color is noise to every downstream pass — a red ERROR row must extract exactly like a
    // plain one, and the escape bytes are tokens the model never needed. Stripping is within-line, so
    // indices are unchanged.
    const lines = output
      .split("\n")
      .map((l) => (l.includes("\x1b") ? l.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "") : l));
    // Normalized/lowercased forms are needed by many independent passes; memoize them once per line.
    const normMemo: (string | null)[] = new Array(lines.length).fill(null);
    const normOf = (i: number): string => {
      let v = normMemo[i];
      if (v === null || v === undefined) {
        v = normText(lines[i]!);
        normMemo[i] = v;
      }
      return v;
    };
    const qtokens = tokenSet(`${intent} ${args}`);
    const qnums = numsOf(`${intent} ${args}`);
    const qtypes = intentEvidenceTypes(intent);
    const hashCache = new Map<string, number>();
    const qgrams = new Set(toolNgrams(`${intent}\n${tool} ${args}`, bits, qcap, hashCache, qtokens, qtypes));
    // Normalisation is lazy in cascade mode: only exact-comparator candidates, their three-line structural
    // neighbourhoods and the null-gate sample pay for it. The cheap scan has already read every line once, so
    // eagerly normalising all 10,000 lines here would duplicate most of the cascade's cost.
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
      if (!linegrams[i]) linegrams[i] = toolNgrams(normAt(i), bits, this.h.cap, hashCache, qtokens, qtypes);
      allFeats[i] = toolLineFeatures(
        lines[i]!,
        qtokens,
        qnums,
        i,
        lines.length,
        lines,
        qtypes,
        normLines as readonly string[],
        qgrams,
        linegrams[i]!,
      );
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
    const nullPenalty = sigmoid(ns) * 2;

    const utility = new Float64Array(lines.length).fill(-1e9);
    const support = new Float64Array(lines.length).fill(-1e9);
    const h2n = hidden >> 1;
    let qnorm = 0;
    for (let d = 0; d < dim; d++) qnorm += this.q[d]! * this.q[d]!;
    qnorm = Math.sqrt(qnorm + 1e-8);
    for (let li = 0; li < lines.length; li++) {
      if (candidates && !candidates.has(li)) continue;
      const ids = linegrams[li]!;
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
      this.z.set(allFeats[li]!, semn);
      this.linear(this.h1, this.arr.get("head.0.weight")!, this.arr.get("head.0.bias")!, this.z, "relu");
      const h2 = this.h2.subarray(0, h2n);
      this.linear(
        h2,
        this.arr.get("head.2.weight")!,
        this.arr.get("head.2.bias")!,
        this.h1.subarray(0, hidden),
        "relu",
      );
      let u = this.arr.get("util.bias")![0]!;
      let s = this.arr.get("supp.bias")![0]!;
      const uw = this.arr.get("util.weight")!;
      const sw = this.arr.get("supp.weight")!;
      for (let i = 0; i < h2n; i++) {
        u += uw[i]! * h2[i]!;
        s += sw[i]! * h2[i]!;
      }
      utility[li] = u - (disableNullPenalty ? 0 : nullPenalty);
      support[li] = s;
    }

    if (!depth) {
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
        const inner = this.scoreInternal(intent, tool, args, spanLines.join("\n"), undefined, undefined, 1, true);
        const bestSpan = new Map<number, number>();
        for (let i = 0; i < spanParent.length; i++) {
          const parent = spanParent[i]!;
          bestSpan.set(parent, Math.max(bestSpan.get(parent) ?? -1e9, inner.utility[i]!));
        }
        for (const [parent, best] of bestSpan) if (best >= 4) utility[parent] = Math.max(utility[parent]!, best);
      }
    }
    return { utility, support, nullPenalty };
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
    return this.scoreInternal(intent, tool, args, output, undefined, undefined, 1);
  }

  /**
   * Cheap first stage of the cascade: substring/type agreement proposes a small candidate set. The expensive exact
   * comparator then runs only there; a stride sample approximates the noise-dominated null gate's feature mean.
   */
  private static readonly CHEAP_TYPE_PROBE: Record<string, string> = {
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
    const stop = new Set([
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
    const qwords = uniqueStrings(wordsOf(normText(intent)))
      .filter((x) => x.length >= 4 && !stop.has(x))
      .slice(0, 16);
    const qnums = [...numsOf(`${intent} ${args}`)].map((x) => x.toLowerCase());
    const qtypes = intentEvidenceTypes(intent);
    // Cascade-only query-type completion: these broad retrieval words are too noisy for the exact feature extractor,
    // but they are useful when combined with structural line shapes here.
    if (/\b(component|part|step|how)\b/.test(normText(intent))) qtypes.add("mechanism");
    const cheapParts = [...qtypes].map((x) => ToolFilter.CHEAP_TYPE_PROBE[x]).filter(Boolean);
    const cheapType = cheapParts.length ? new RegExp(`\\b(?:${cheapParts.join("|")})\\b`) : null;
    const scores: [number, number][] = [];
    const structuralLines = new Set<number>();
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      const low = this.scanText(line);
      let score = 0;
      for (const q of qwords) if (q && low.includes(q)) score += 2 + Math.min(1, q.length / 8);
      for (const q of qnums) if (q && low.includes(q)) score += 5;
      if (cheapType?.test(low)) score += 4;
      const enumerated = qtypes.has("mechanism") && /^\s*(\d+[.)]|[-*]\s+\*\*)/.test(line);
      const trimmed = line.trimStart();
      const envOrConst =
        line.includes("process.env") || trimmed.startsWith("export const") || trimmed.startsWith("const ");
      const pathImpl =
        qtypes.has("location") && /(?:packages|src|docs)\/[\w./-]+\.(?:ts|tsx|js|md|py|json)\b/.test(line);
      const scriptCommand =
        qtypes.has("command") &&
        (/\b(?:check|verify|test|lint|eval|proxy)[\w:.-]{0,60}\s*[:=]\s*[\"']/.test(line) ||
          line.includes("bun run") ||
          line.includes(".sh"));
      if (
        qtypes.has("mechanism") &&
        (enumerated || line.includes("**") || envOrConst || /\b(trial|component|selector)\b/.test(low))
      )
        score += 3;
      if (qtypes.has("blocked") && /\b(cannot proceed|can t proceed|waiting on|held up)\b/.test(low)) score += 4;
      if (qtypes.has("reference") && /\b[A-Z]{2,5}-[A-Z0-9]{4,10}\b/.test(line)) score += 3;
      if (qtypes.has("location") && pathImpl) score += 3;
      if (qtypes.has("command") && scriptCommand) score += 3;
      if (qtypes.has("threshold") && envOrConst) score += 3;
      if (
        line.startsWith("#") ||
        line.startsWith("diff ") ||
        line.startsWith("@@") ||
        line.startsWith("Subject:") ||
        line.startsWith("From:") ||
        line.startsWith("Date:")
      ) {
        score += 0.2;
        structuralLines.add(i);
      }
      scores.push([score, i]);
    }
    scores.sort((a, b) => b[0] - a[0]);
    const cap = Math.min(320, Math.max(128, Math.floor(lines.length * 0.03)));
    const candidates = new Set<number>();
    for (const i of structuralLines) if (candidates.size < 64) candidates.add(i);
    for (const [rank, [score, i]] of scores.slice(0, cap).entries()) {
      if (score <= 0) break;
      candidates.add(i);
      // Only the strongest candidates pay for adjacent structural context; otherwise the radius expansion triples
      // exact-comparator work without improving direct-evidence recall.
      if (rank < 64) {
        if (i > 0) candidates.add(i - 1);
        if (i + 1 < lines.length) candidates.add(i + 1);
      }
    }
    const stride = Math.max(1, Math.ceil(lines.length / 192));
    const sample = new Set<number>();
    for (let i = 0; i < lines.length; i += stride) {
      sample.add(i);
      // Stratified exploration: even a paraphrase-invisible decisive line has a bounded chance to be scored exactly.
      candidates.add(i);
    }
    return { candidates, sample };
  }

  /** Sentence-like spans inside one dense retrieval line. Segments are verbatim; tiny fragments merge forward. */
  private evidenceSpans(line: string): string[] {
    if (line.length < 220) return [];
    // Retrieval items often begin with a source/title prefix on the same physical line. Keep that metadata out of
    // span scoring: it repeats query terms and would otherwise make a filler first sentence beat the factual one.
    const body = line.replace(/^(\s*-\s*\[[^\]]+\]\s*[^:]{3,120}:\s*)/, "");
    const boundary =
      /\s+(?=(?:[-–—]\s+|\d{1,2}\.\s+|[A-Z][A-Za-z0-9 /]{1,32}:\s*|(?:Notes?|Status|Owner|Decision needed|Applies to)\b))/g;
    const cuts = new Set<number>();
    if (body.length >= 180) {
      for (const match of body.matchAll(boundary)) {
        let cut = match.index! + 1;
        while (cut < body.length && /\s/.test(body[cut]!)) cut++;
        const before = body.slice(Math.max(0, cut - 12), cut).trim();
        const monthStart = /^(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b/i.test(body.slice(cut));
        // `14 Nov 2026` is one date, not a structural label starting at Nov. Do not split inside it.
        if (monthStart && /\b\d{1,2}$/.test(before)) continue;
        if (cut > 0 && cut < body.length) cuts.add(cut);
      }
    }
    for (let i = 0; i < body.length - 1; i++) {
      if (!/[.!?]/.test(body[i]!) || !/\s/.test(body[i + 1]!)) continue;
      const before = body.slice(Math.max(0, i - 12), i + 1);
      // Numbered-list markers are structural starts, not sentence ends: "1. Reporting" is one evidence span.
      if (/(?:^|\s)\d+\.$/.test(before)) continue;
      let cut = i + 1;
      while (cut < body.length && /\s/.test(body[cut]!)) cut++;
      if (cut < body.length) cuts.add(cut);
    }
    const raw: string[] = [];
    let cursor = 0;
    for (const cut of [...cuts].sort((a, b) => a - b)) {
      if (cut - cursor >= 2) raw.push(body.slice(cursor, cut).trim());
      cursor = cut;
    }
    if (body.length - cursor >= 2) raw.push(body.slice(cursor).trim());

    if (raw.length < 2) return [];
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
        if (spans.length) spans[spans.length - 1] += ` ${part}`;
        else pendingPrefix = pendingPrefix ? `${pendingPrefix} ${part}` : part;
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

  /** Re-score spans of a selected dense line and keep decisive sentence(s), not surrounding small talk. */
  private refineDenseLine(intent: string, tool: string, args: string, line: string, force = false): string {
    const spans = this.evidenceSpans(line);
    if (!spans.length) return line;
    let scoringArgs = args;
    try {
      const parsed = JSON.parse(args) as { query?: unknown; q?: unknown; question?: unknown };
      const retrieval = typeof parsed.query === "string" ? parsed.query : typeof parsed.q === "string" ? parsed.q : "";
      if (/\bsearch\b|search_/.test(tool) && retrieval) {
        // Search arguments mix two kinds of information: title locators ("Family library loans tracker") and
        // inferred evidence terms ("Mount Pleasant"). Locator tokens repeat in the item title and crowd out the
        // answer-bearing clauses; retain only query terms not already explained by the dense item's title prefix.
        const prefixedTitle = /^\s*-\s*\[[^\]]+\]\s*([^:]{3,120}):\s*/.exec(line)?.[1];
        const jsonTitle = /"title"\s*:\s*"([^"]{3,120})"/.exec(line)?.[1];
        const pipeCells = line.split("|").map((x) => x.trim());
        const pipeTitle = pipeCells.length > 2 ? pipeCells[1] : undefined;
        const markerTitle = /^\s*(?:\d+[.)]|[-*])\s*([^—:|]{3,120})/.exec(line)?.[1];
        const repeatedTitle =
          /^\s*([A-Z][A-Za-z0-9' -]{3,100}?)(?=\s+(?:Account|Limit|Status|Notes?|Owner|Current|Due|Decision|Applies)\b)/.exec(
            line,
          )?.[1];
        const titleTokens = selectionTokenSet(
          prefixedTitle ?? jsonTitle ?? pipeTitle ?? markerTitle ?? repeatedTitle ?? "",
        );
        const answerStatusTokens = new Set([
          "approved",
          "approval",
          "pending",
          "rejected",
          "active",
          "current",
          "blocked",
          "resolved",
          "fixed",
          "cancelled",
          "expired",
          "superseded",
          "archived",
        ]);
        const kept = (retrieval.match(/[A-Za-z0-9]+/g) ?? []).filter((word) => {
          const stems = selectionTokenSet(word);
          return ![...stems].some((stem) => titleTokens.has(stem));
        });
        scoringArgs = JSON.stringify({ query: kept.join(" ") });
      }
    } catch {}
    const got = this.scoreInternal(intent, tool, scoringArgs, spans.join("\n"));
    const order = [...got.utility.keys()].sort((a, b) => got.utility[b]! - got.utility[a]!);
    if (!order.length) return line;
    const qtypes = intentEvidenceTypes(intent);
    const queryContent = new Set(
      (normText(`${intent} ${scoringArgs}`).match(/[a-z0-9]+/g) ?? []).filter(
        (x) => x.length > 3 && !FUNCTION_WORDS.has(x),
      ),
    );
    const spanOverlap = (span: string): number => {
      const lt = new Set(normText(span).match(/[a-z0-9]+/g) ?? []);
      let n = 0;
      for (const q of queryContent) if (lt.has(q)) n++;
      return n;
    };
    const hasRequestedType = (i: number): boolean => {
      if (!spanOverlap(spans[i]!)) return false;
      const spanTypes = evidenceTypes(spans[i]!);
      for (const type of spanTypes) if (qtypes.has(type) && concreteTypeValue(type, spans[i]!)) return true;
      return false;
    };
    const typeMatched = (i: number): boolean => {
      const spanTypes = evidenceTypes(spans[i]!);
      for (const type of spanTypes) if (qtypes.has(type) && concreteTypeValue(type, spans[i]!)) return true;
      return false;
    };
    const overlaps = spans.map((span) => spanOverlap(span));
    const maxOverlap = Math.max(0, ...overlaps);
    const scopeQuery =
      /\b(?:who|whom|appl(?:y|ies)|eligib\w*|scope)\b/.test(normText(intent)) ||
      (/\bcover(?:ed|s)?\b/.test(normText(intent)) &&
        /\b(?:staff|policy|employees?|workers?)\b/.test(normText(intent)));
    const boilerplate = (i: number): boolean =>
      (/\b(?:applies to)\b/i.test(spans[i]!) && !scopeQuery) ||
      /\b(?:purpose|scope|introduction|overview)\b/i.test(spans[i]!) ||
      (/\b(?:policy|procedure|guidance|handbook|tracker|summary)\b/i.test(spans[i]!) &&
        !/\d/.test(spans[i]!) &&
        evidenceTypes(spans[i]!).size === 0);
    const evidenceOrder = order.filter((i) => !boilerplate(i));
    const lexicalBest = evidenceOrder.find((i) => overlaps[i]! === maxOverlap);
    const deadlineCue = /\b(?:due|deadline|expiry|expires|expire|cutoff|renewal|lapses|starts?|ends?)\b/i;
    // Among type-responsive spans the decisive one is the most lexical, not the first in scalar utility order:
    // dense price/deadline lists repeat the cue type in every row, so model order alone scatters across filler
    // rows while the queried subject's row carries the overlap.
    const bestOverlapTyped = (candidates: number[]): number | undefined => {
      let pick: number | undefined;
      let bestOv = 0;
      for (const i of candidates) {
        if ((overlaps[i] ?? 0) > bestOv) {
          bestOv = overlaps[i]!;
          pick = i;
        }
      }
      return pick ?? candidates[0];
    };
    // Casual permission questions ("can I just mark Wed-Fri as sick?") are answered by quantified conditional
    // rules ("more than two days require X"), not procedural instructions ("log absences in the portal") — even
    // though both carry requirement modals. Rank quantified-condition spans first, then bare requirement/prohibition
    // spans, then procedural filler; scalar utility only breaks ties inside each class.
    const casualPermission =
      qtypes.size <= 1 &&
      /\b(?:can i|i can|am i allowed|is it (?:fine|ok|okay)|do i need|may i|is it possible)\b/i.test(intent);
    const quantifiedCue = /\b(?:more than|fewer than|or fewer|or less|at least|no more than|exceeding|longer than)\b/i;
    const prohibitionCue = /\b(?:requir\w*|do not|don't|prohibit\w*|not permitted|forbidden)\b/i;
    const casualRank = (i: number): number => {
      if (quantifiedCue.test(spans[i]!)) return 2;
      if (prohibitionCue.test(spans[i]!)) return 1;
      return 0;
    };
    if (casualPermission) {
      evidenceOrder.sort((a, b) => casualRank(b) - casualRank(a) || got.utility[b]! - got.utility[a]!);
    }
    const requestedBest = qtypes.has("deadline")
      ? (bestOverlapTyped(
          evidenceOrder.filter(
            (i) => concreteTypeValue("deadline", spans[i]!) && deadlineCue.test(spans[i]!) && overlaps[i]! > 0,
          ),
        ) ?? bestOverlapTyped(evidenceOrder.filter((i) => hasRequestedType(i))))
      : bestOverlapTyped(evidenceOrder.filter((i) => hasRequestedType(i)));
    const typedBest = evidenceOrder.find((i) => typeMatched(i));
    const best =
      requestedBest ??
      (maxOverlap >= 2 && lexicalBest !== undefined ? lexicalBest : (typedBest ?? evidenceOrder[0] ?? order[0]!));
    const keep = new Set<number>([best]);
    // Cover distinct requested evidence types before filling the small span budget by scalar utility. Dense
    // semistructured records often put the amount, payment state, and deadline in separate clauses; utility order
    // otherwise lets three lexically strong opening clauses crowd out the decisive payment/status clause.
    const coverableSpanTypes = ["cost", "deadline", "reference", "version", "location", "owner", "status", "threshold"];
    for (const type of coverableSpanTypes) {
      if (!qtypes.has(type) || concreteTypeValue(type, spans[best]!)) continue;
      const candidates = evidenceOrder.filter((i) => !keep.has(i) && concreteTypeValue(type, spans[i]!));
      let candidate = candidates.find((i) => overlaps[i]! > 0) ?? candidates[0];
      if (type === "deadline") {
        const cued = candidates.filter((i) => deadlineCue.test(spans[i]!));
        candidate = cued.find((i) => overlaps[i]! > 0) ?? cued[0] ?? candidate;
      }
      if (candidate !== undefined && keep.size < 3) keep.add(candidate);
    }
    // A dash fragment immediately after a terse status/value clause is usually the value's continuation in
    // punctuation-less dense text (`Status: PAID - direct debit...`), not an independent bullet.
    for (const i of [...keep]) {
      const terseStatusEnd =
        /\b(?:status|state)\s*:\s*(?:paid|unpaid|pending|confirmed|cancelled|active|inactive|complete|completed|superseded|expired)\s*$/i.test(
          spans[i]!,
        );
      if (terseStatusEnd && i + 1 < spans.length && /^[-–—]\s+/.test(spans[i + 1]!) && keep.size < 4) keep.add(i + 1);
    }
    const positiveOverlapAvailable = evidenceOrder.some((i) => overlaps[i]! > 0);
    const seenSpanText = new Set<string>([normText(spans[best]!).replace(/\s+/g, " ")]);
    const coveredTypes = new Set<string>();
    for (const i of keep) {
      for (const type of evidenceTypes(spans[i]!)) {
        if (qtypes.has(type) && concreteTypeValue(type, spans[i]!)) coveredTypes.add(type);
      }
    }
    const typedValueQuery = ["cost", "deadline", "reference", "version", "threshold"].some((x) => qtypes.has(x));
    const multiDeadline =
      qtypes.has("deadline") && /\b(?:both|first|second|installments?|dates|schedules?)\b/i.test(intent);
    for (const i of order.filter((x) => x !== best)) {
      // A decisive retrieval sentence often carries the number/date/rate even when the query overlap sits in the
      // first sentence. Once the parent item is relevant, typed values are evidence rather than filler.
      const spanTypes = evidenceTypes(spans[i]!);
      let requestedType = false;
      const nonDeadlineDate = /\b(?:printed|print date|issued|generated|statement date|created)\b/i.test(spans[i]!);
      for (const type of spanTypes) {
        if (
          qtypes.has(type) &&
          concreteTypeValue(type, spans[i]!) &&
          (!coveredTypes.has(type) ||
            type === "cost" ||
            (type === "deadline" && multiDeadline) ||
            (overlaps[i]! > 0 && !(type === "deadline" && nonDeadlineDate)))
        )
          requestedType = true;
      }
      const typedValue = requestedType || (typedValueQuery && /\d/.test(spans[i]!) && spanOverlap(spans[i]!) > 0);
      const polarity =
        /\b(superseded|previous|old arrangement|no longer|cancelled|not yet|missing|unsigned|expired)\b/i.test(
          spans[i]!,
        );
      const duplicate = seenSpanText.has(normText(spans[i]!).replace(/\s+/g, " "));
      if (
        boilerplate(i) ||
        duplicate ||
        (qtypes.has("deadline") && coveredTypes.has("deadline") && nonDeadlineDate && !deadlineCue.test(spans[i]!)) ||
        (!typedValue && !polarity && positiveOverlapAvailable && overlaps[i] === 0) ||
        keep.size >= 3 ||
        // Zero lexical and zero type signal means scalar utility is ordering noise: extra spans are filler riding
        // a flat distribution, and a casual yes/no question is answered by its single decisive clause.
        (maxOverlap === 0 && qtypes.size === 0 && !polarity) ||
        (!typedValue && !polarity && got.utility[i]! < got.utility[best]! - 3.5)
      )
        continue;
      seenSpanText.add(normText(spans[i]!).replace(/\s+/g, " "));
      keep.add(i);
    }
    // Explicit prohibitions attached to already-selected evidence are decisive action constraints, not boilerplate.
    // They are added only after typed/polarity evidence has had the core slots, then may use one extra slot.
    const selectedTokens = new Set<string>();
    for (const i of keep)
      for (const token of selectionTokenSet(spans[i]!)) if (token.length > 3) selectedTokens.add(token);
    const prohibitions: { i: number; attached: number }[] = [];
    for (const [i, span] of spans.entries()) {
      if (keep.has(i) || !/\b(?:do not|don't|must not|avoid)\b/i.test(span)) continue;
      // A prohibition constrains the agent only when it is about the asked-about action: require a stem-level
      // content token shared with the selected evidence or the query itself, so inflection mismatches
      // ("tenant"/"tenants") cannot strand real constraints but unrelated warnings cannot displace the answer.
      const tokens = [...selectionTokenSet(span)].filter((token) => token.length > 3);
      const stemHit = (token: string, pool: Set<string>): boolean =>
        [...pool].some((sel) => sel.startsWith(token.slice(0, 5)) || token.startsWith(sel.slice(0, 5)));
      const queryTokens = new Set(
        (normText(intent).match(/[a-z0-9]+/g) ?? []).filter((x) => x.length > 3 && !FUNCTION_WORDS.has(x)),
      );
      const attached = tokens.filter((token) => stemHit(token, selectedTokens) || stemHit(token, queryTokens)).length;
      // Inclusion is unconditional: with the permission-cap protection below, warnings can no longer displace
      // answer evidence, so a context-only restriction is safe to keep — losing it is strictly worse than the
      // few bytes an irrelevant one costs. Token overlap only orders priority when several compete.
      prohibitions.push({ i, attached });
    }
    prohibitions.sort((a, b) => b.attached - a.attached || got.utility[b.i]! - got.utility[a.i]! || a.i - b.i);
    const prohibitionSpans = new Set<number>();
    for (const prohibition of prohibitions) {
      if (keep.size >= 4) break;
      if (!keep.has(prohibition.i)) prohibitionSpans.add(prohibition.i);
      keep.add(prohibition.i);
    }
    if (casualPermission && keep.size > 3) {
      // The decisive answer span is untouchable on a capped permission question: cue-based ranking cannot
      // distinguish answer-requirements from warning-requirements, so no syntactic class may displace the span
      // the evidence logic actually chose. The remaining slot goes to the best-ranked survivor.
      const ranked = [...keep]
        .filter((x) => x !== best)
        .sort((a, b) => casualRank(b) - casualRank(a) || got.utility[b]! - got.utility[a]!);
      keep.clear();
      keep.add(best);
      // Permission answers genuinely need three spans when the rules disagree: the grant, the requirement and
      // the denial are each decisive, and a two-slot cap forces one of them out whichever ordering is chosen.
      for (const x of ranked.slice(0, 2)) keep.add(x);
    }
    const body = [...keep]
      .sort((a, b) => a - b)
      .map((i) => spans[i]!)
      .join(" ");
    if (body.length < 24 || body.length > line.length * 0.78) return line;
    const prefix = /^(\s*-\s*\[[^\]]+\]\s*[^:]{3,120}:\s*)/.exec(line)?.[1] ?? "";
    return prefix && !body.startsWith(line.slice(0, Math.min(30, line.length))) ? prefix + body : body;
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
    // Hermes-style cumulative conversations repeat the same tool result on every later request. The exact selector
    // is deterministic, so memoise a small bounded set keyed by hashes of the output and query context. Hashes avoid
    // retaining raw tool text, prompts or arguments after the request ends.
    const outputHash = createHash("sha256").update(output).digest("hex");
    const cacheKey = createHash("sha256")
      .update(`${intent}\u0000${tool}\u0000${args}\u0000${maxLines}\u0000${maxBytes}`)
      .digest("hex");
    let byOutput = this.resultCache.get(outputHash);
    const cached = byOutput?.get(cacheKey);
    if (cached) {
      this.resultCache.delete(outputHash);
      this.resultCache.set(outputHash, byOutput!);
      return cached;
    }
    const lines = output
      .split("\n")
      .map((l) => (l.includes("\x1b") ? l.replace(/\x1b\[[0-9;?]*[A-Za-z]|\x1b\][^\x07]*\x07/g, "") : l));
    // Normalized/lowercased forms are needed by many independent passes; memoize them once per line.
    const normMemo: (string | null)[] = new Array(lines.length).fill(null);
    const normOf = (i: number): string => {
      let v = normMemo[i];
      if (v === null || v === undefined) {
        v = normText(lines[i]!);
        normMemo[i] = v;
      }
      return v;
    };
    let utility: Float64Array;
    let support: Float64Array;
    let nullPenalty: number;
    if (lines.length > 768) {
      const { candidates, sample } = this.cascadeCandidates(lines, intent, args);
      ({ utility, support, nullPenalty } = this.scoreInternal(intent, tool, args, output, candidates, sample));
    } else {
      ({ utility, support, nullPenalty } = this.scoreInternal(intent, tool, args, output));
    }
    // Unscored cascade lines are sentinel-valued filler. Keeping them out of every downstream evidence-order scan
    // makes deterministic post-processing proportional to the candidate set rather than the original output size;
    // direct whole-output scans still see every line when a structural fallback needs them.
    const order = [...utility.keys()].filter((i) => utility[i]! > -1e8).sort((a, b) => utility[b]! - utility[a]!);
    const chosen = new Set<number>();
    let total = 0;
    const refinedCache = new Map<string, string>();
    const citationLine = (i: number) => /^\[\d+\]\s*[^:\]]+:\s*.*?\s*\[item:\s*[^\]]+\]\s*$/.test(lines[i]!);
    const refinedLine = (i: number, force = false): string => {
      if (citationLine(i)) return lines[i]!;
      const key = `${i}:${force ? 1 : 0}`;
      let v = refinedCache.get(key);
      if (v === undefined) {
        v = this.refineDenseLine(intent, tool, args, lines[i]!, force);
        refinedCache.set(key, v);
      }
      return v;
    };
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
    const wantsHistorical = /\b(old|older|previous|historical|alternative|archived)\b/.test(normText(intent));
    const parentIndex = new Array<number>(lines.length).fill(-1);
    let lastUnindented = -1;
    for (let i = 0; i < lines.length; i++) {
      if (/^\s+\S/.test(lines[i]!)) parentIndex[i] = lastUnindented;
      else lastUnindented = i;
    }
    const staleRetrievalTitle = new Array<boolean>(lines.length).fill(false);
    for (let i = 0; i < lines.length; i++) {
      if (!/^\s*(?:-\s*\[[^\]]+\]|[-*]\s+|#{1,3}\s+|\d+[.)]\s+)/.test(lines[i]!)) continue;
      const title = lines[i]!.toLowerCase();
      const ageWording = /\b\d+\s+(?:years?|months?|weeks?|days?)\s+old\b/.test(title);
      const correctionWording = /\b(?:now|new|updated|latest)\b/.test(title);
      staleRetrievalTitle[i] = correctionWording
        ? false
        : ageWording
          ? /\b(older|alternative|previous|archived)\b/.test(title)
          : /\b(older|old|alternative|previous|archived)\b/.test(title);
    }
    const staleParent = (i: number): boolean => {
      if (wantsHistorical) return false;
      if (staleRetrievalTitle[i]) return true;
      const j = parentIndex[i]!;
      return j >= 0 && staleRetrievalTitle[j]!;
    };
    const wantsResolution = /\b(fixed|resolved|resolution|cleared|no longer|still affected)\b/.test(normText(intent));
    const diffRemovedLines = new Set<number>();
    let diffOldLeft = 0;
    let diffNewLeft = 0;
    let inDiffHunk = false;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!;
      if (/^diff --git\b/.test(line)) {
        inDiffHunk = false;
        diffOldLeft = 0;
        diffNewLeft = 0;
        continue;
      }
      const hunk = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
      if (hunk) {
        diffOldLeft = Number(hunk[2] ?? 1);
        diffNewLeft = Number(hunk[4] ?? 1);
        inDiffHunk = true;
        continue;
      }
      if (!inDiffHunk) continue;
      if (line === "") {
        inDiffHunk = false;
        continue;
      }
      if (line.startsWith("-") && !line.startsWith("---")) {
        if (diffOldLeft > 0) {
          diffRemovedLines.add(i);
          diffOldLeft--;
        } else inDiffHunk = false;
      } else if (line.startsWith("+") && !line.startsWith("+++")) {
        if (diffNewLeft > 0) diffNewLeft--;
        else inDiffHunk = false;
      } else if (line.startsWith(" ")) {
        if (diffOldLeft > 0) diffOldLeft--;
        if (diffNewLeft > 0) diffNewLeft--;
      } else if (!line.startsWith("\\")) inDiffHunk = false;
    }
    const explicitStaleRaw = (i: number): boolean => {
      if (wantsHistorical) return false;
      const quickLow = lines[i]!.toLowerCase();
      if (
        !diffRemovedLines.has(i) &&
        !/(old|previous|alternative|archiv|superseded|no[ _-]+longer|deprecated|backup\/)/.test(quickLow)
      )
        return false;
      const low = normOf(i);
      const ancillaryCleared = staleTextIgnoringAncillary(lines[i]!);
      const staleStatement =
        /\b(this (?:was|is) the (?:previous|old) arrangement|(?:was|is|has been) superseded|has since been superseded|superseded by|no longer applies|no longer current)\b|\(?:superseded\)|\barchived fixture\b/.test(
          ancillaryCleared,
        ) ||
        (!wantsResolution && /\bno longer affects\b/.test(ancillaryCleared));
      const itemTitle =
        /^\s*-\s*\[[^\]]+\]\s*(.{0,160})/.exec(lines[i]!.toLowerCase())?.[1]?.split(":", 1)[0] ??
        /^\s*(?:[-*]\s+|#{1,3}\s+|\d+[.)]\s+)\s*(.{0,160})/.exec(lines[i]!.toLowerCase())?.[1]?.split(":", 1)[0] ??
        "";
      const ageWording = /\b\d+\s+(?:years?|months?|weeks?|days?)\s+old\b/.test(itemTitle);
      const staleTitle = ageWording
        ? /\b(older|previous|alternative|archived)\b/.test(itemTitle)
        : /\b(older|old|previous|alternative|archived)\b/.test(itemTitle);
      const trimmed = lines[i]!.trim().toLowerCase();
      const stalePath = /^(?:\.\/|~\/|(?:[a-z0-9_.-]+\/)*)(?:archive|archived|old|deprecated)(?:\/|-)/.test(trimmed);
      const staleTypedValue =
        /\b(?:old|previous)(?: premium)? (?:rate|price|cost|date|time|deadline)\b/.test(ancillaryCleared) ||
        /\bOLD-\d/.test(lines[i]!);
      const backupMatch = /\bbackup\/([a-z0-9_./-]+)/.exec(trimmed);
      const wantsBackup = /\bbackup\b/.test(normText(`${intent} ${args}`));
      let backupShadowed = false;
      if (backupMatch && !wantsBackup) {
        const suffix = backupMatch[1]!.split(/\s|:/)[0]!;
        for (let j = 0; j < lines.length; j++) {
          if (j === i) continue;
          const other = lines[j]!.trim().toLowerCase();
          if (!/\bbackup\//.test(other) && other.includes(suffix)) {
            backupShadowed = true;
            break;
          }
        }
      }
      const diffRemoved = diffRemovedLines.has(i);
      if (!staleStatement && !staleTitle && !stalePath && !backupShadowed && !staleTypedValue && !diffRemoved)
        return false;
      // A correction line can mention the superseded arrangement and the replacement in one item. Keep those; drop
      // lines whose only answer is explicitly stale.
      return !/\b(now|currently|instead|replacement|new arrangement)\b/.test(low);
    };
    const staleCache = new Map<number, boolean>();
    const explicitStale = (i: number): boolean => {
      let v = staleCache.get(i);
      if (v === undefined) {
        v = explicitStaleRaw(i);
        staleCache.set(i, v);
      }
      return v;
    };
    const lineTypeCache = new Map<number, Set<string>>();
    const lineTypes = (i: number): Set<string> => {
      let v = lineTypeCache.get(i);
      if (!v) {
        v = evidenceTypes(lines[i]!);
        lineTypeCache.set(i, v);
      }
      return v;
    };
    const qtypes = intentEvidenceTypes(intent);
    const paymentStatusQuery = /\b(?:pay|paid|payment|invoice|receipt|transfer|bank)\b/i.test(intent);
    const relevantTypeValue = (type: string, line: string): boolean =>
      concreteTypeValue(type, line) &&
      (type !== "status" ||
        !paymentStatusQuery ||
        /\b(?:paid|unpaid|payment|receipt|invoice|transfer|bank|direct debit)\b/i.test(line));
    // Acceptance/payment questions are expanded in intentEvidenceTypes before feature extraction so the model,
    // cascade, refinement, and deterministic cover all see the same multi-constraint request.
    const numericTypes = new Set(["cost", "deadline", "reference", "version", "threshold"]);
    const numericTypeQuery = [...numericTypes].some((x) => qtypes.has(x));
    const typedEvidenceMissing = (i: number): boolean => {
      if (!numericTypeQuery) return false;
      NUM.lastIndex = 0;
      if (NUM.test(lines[i]!)) return false;
      const ltypes = lineTypes(i);
      for (const x of ltypes) if (qtypes.has(x)) return false;
      return true;
    };
    const genericRescueWords = new Set([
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
    const temporalWords = new Set([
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
    const canonicalTemporal = (x: string): string => (x === "yearly" || x === "annually" ? "annual" : x);
    const queryTemporal = new Set(
      (normText(`${intent} ${args}`).match(/[a-z0-9]+/g) ?? [])
        .filter((x) => temporalWords.has(x))
        .map(canonicalTemporal),
    );
    const cadenceTemporal = new Set(["daily", "weekly", "monthly", "annual"]);
    const querySpecificTemporal = new Set([...queryTemporal].filter((x) => !cadenceTemporal.has(x)));
    const openTemporalAnswer =
      /\b(when|what date|which date|renewal|renew|deadline|due date|expiry|expires)\b/.test(
        normText(`${intent} ${args}`),
      ) && querySpecificTemporal.size === 0;
    const temporalCache = new Map<number, boolean>();
    const temporalMismatchAt = (i: number): boolean => {
      if (!queryTemporal.size || !numericTypeQuery) return false;
      let v = temporalCache.get(i);
      if (v === undefined) {
        const cadenceless = normOf(i).replace(
          /\b(?:paid|payment|payable|billing|billed|direct debit)\s+(monthly|weekly|annual|annually|yearly)\b/g,
          (whole, period) => (queryTemporal.has(canonicalTemporal(period)) ? whole : " "),
        );
        const lt = overlapTokenSet(cadenceless);
        const lineTemporal = new Set([...temporalWords].filter((x) => lt.has(x)).map(canonicalTemporal));
        const temporalOverlap = [...queryTemporal].some((x) => lineTemporal.has(x));
        const cadenceMismatch =
          [...lineTemporal].some((x) => cadenceTemporal.has(x)) &&
          ![...cadenceTemporal].some((x) => queryTemporal.has(x) && lineTemporal.has(x));
        v =
          lineTemporal.size > 0 &&
          !temporalOverlap &&
          (cadenceMismatch || !(openTemporalAnswer && qtypes.has("deadline")));
        temporalCache.set(i, v);
      }
      return v;
    };
    const selectionTokenCache = new Map<string, Set<string>>();
    const selectionTokenSet = (text: string): Set<string> => {
      let v = selectionTokenCache.get(text);
      if (!v) {
        v = selectionTokenSetUncached(text);
        selectionTokenCache.set(text, v);
      }
      return v;
    };
    const qtokens = new Set(
      [...selectionTokenSet(`${intent} ${args}`)].filter(
        (x) => x.length > 3 && !genericRescueWords.has(x) && !/\d/.test(x),
      ),
    );
    // Tool names are short — sed, awk, df — and they are the subject exactly when they appear in the
    // command itself, so args tokens bind at length two while question-only prose still needs four.
    const argsToks = selectionTokenSet(args);
    // Query-language and shell scaffolding are in every command — they are never the subject however
    // short and specific they look.
    const argScaffold = new Set([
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
    const rawArgsL = args.toLowerCase();
    const standaloneTok = (x: string) =>
      x.length > 3 ||
      (x.length >= 2 &&
        argsToks.has(x) &&
        new RegExp("(^|[^\\w-])" + x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^\\w-]|$)").test(rawArgsL));
    const rescueTokens = new Set(
      [...selectionTokenSet(`${intent} ${args}`)].filter(
        (x) => standaloneTok(x) && !genericRescueWords.has(x) && !argScaffold.has(x),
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
      for (const q of rescueTokens) if (lt.has(q) || (TOKEN_ALIASES[q] && lt.has(TOKEN_ALIASES[q]!))) n++;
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
    const deadlineEvidence = (line: string): boolean => {
      const explicitDate =
        /\b\d{4}-\d{2}-\d{2}\b/.test(line) ||
        /\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\s+\d{1,2}\b|\b\d{1,2}\s+(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\w*\b/i.test(
          line,
        );
      return (
        explicitDate &&
        /\b(?:deadline|due|expiry|expires|expire|cutoff|renewal|lapses?|complete by|finish by|starts?|ends?)\b/i.test(
          line,
        )
      );
    };
    // Object extents come from one linear pass over the output with string literals stripped, so braces are
    // counted depth-aware and the shared record text is joined once per object rather than once per property.
    // Rescanning naively would be quadratic on large JSON results and a forward scan that stops at the first
    // closing brace truncates records whose nested objects close before the outer status line.
    let jsonRanges: {
      inner: Int32Array;
      endByStart: Map<number, number>;
      arrayDepth: Map<number, number>;
      textByStart: Map<number, string>;
    } | null = null;
    const computeJsonRanges = () => {
      const inner = new Int32Array(lines.length).fill(-1);
      const endByStart = new Map<number, number>();
      const arrayDepth = new Map<number, number>();
      const stack: number[] = [];
      let brackets = 0;
      for (let li = 0; li < lines.length; li++) {
        inner[li] = stack.length ? stack[stack.length - 1]! : -1;
        const bare = lines[li]!.replace(/"(?:[^"\\]|\\.)*"/g, '""');
        for (const ch of bare) {
          if (ch === "{") {
            stack.push(li);
            arrayDepth.set(li, brackets);
          } else if (ch === "}" && stack.length) {
            const opened = stack.pop()!;
            if (!endByStart.has(opened)) endByStart.set(opened, li);
          } else if (ch === "[") brackets++;
          else if (ch === "]") brackets = Math.max(0, brackets - 1);
        }
      }
      return { inner, endByStart, arrayDepth, textByStart: new Map<number, string>() };
    };
    const jsonRecordRange = (i: number): { text: string; start: number; end: number } | null => {
      // Property lines and bare string entries of arrays are record members; structural lines (braces,
      // brackets) are not, even when the depth pass would place them inside an enclosing object.
      if (!/^\s*"[^"]+"\s*:/.test(lines[i]!) && !/^\s*"[^"]*"\s*,?\s*$/.test(lines[i]!)) return null;
      if (!jsonRanges) jsonRanges = computeJsonRanges();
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
    const objectFieldMemo = new Map<number, { status: string; subject: string; account: string }>();
    const directFields = (start: number, end: number) => {
      const memo = objectFieldMemo.get(start);
      if (memo) return memo;
      const fields = { status: "", subject: "", account: "" };
      const re = /^\s*"(status|subject|account)"\s*:\s*"([^"]+)"/;
      const inner = jsonRanges!.inner;
      // The closing line is inclusive: compact layouts put a final property on the same line as the brace.
      for (let li = start + 1; li <= end; li++) {
        if (inner[li] !== start) continue;
        const match = re.exec(lines[li]!);
        if (match && !fields[match[1] as keyof typeof fields]) fields[match[1] as keyof typeof fields] = match[2]!;
      }
      objectFieldMemo.set(start, fields);
      return fields;
    };
    const staleRecordStatus = (status: string): boolean => {
      const low = status.toLowerCase();
      // A status is stale when any stale word appears non-negated: "not closed" is open, but "still closed"
      // is closed, and in "not closed; inactive" the negation of one word must not mask the other.
      for (const m of low.matchAll(/\b(?:historical|inactive|resolved|closed)\b/g)) {
        // Negation distributes inside a clause ("not closed or inactive" negates both) but never across a
        // clause boundary ("not closed; inactive" leaves inactive asserted).
        const before = low.slice(0, m.index);
        const boundary = Math.max(
          before.lastIndexOf(";"),
          before.lastIndexOf("."),
          before.lastIndexOf(","),
          before.lastIndexOf(" but "),
        );
        const clause = boundary < 0 ? before : before.slice(boundary + 1);
        const neg = /(?:\bnot\b|\bnever\b|\bisn't\b|\bisn\u2019t\b|\bno\s+longer\b)(?!.*\b(?:not|never)\b)/.exec(
          clause,
        );
        // Negation applies within its own conjunct and distributes across or/nor, but never across
        // and/but: "not closed or inactive" negates both, "not renewed and isn't closed" negates closed
        // through the second conjunct's own negation, "not renewed and now closed" leaves closed asserted.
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
        if (!negated) return true;
      }
      return false;
    };
    const recordFieldsAt = (i: number, range: { start: number; end: number }) => {
      const fields = { status: "", subject: "", account: "" };
      const inner = jsonRanges!.inner;
      let obj = range.start;
      for (let depth = 0; obj >= 0 && depth < 8; depth++) {
        const end = jsonRanges!.endByStart.get(obj);
        if (end !== undefined) {
          const direct = directFields(obj, end);
          if (!fields.status) fields.status = direct.status;
          if (!fields.subject) fields.subject = direct.subject;
          if (!fields.account) fields.account = direct.account;
        }
        obj = inner[obj] ?? -1;
      }
      return fields;
    };
    const responsiveType = (i: number, type: string, low: string, text = lines[i]!): boolean => {
      const types = evidenceTypes(text);
      if (type === "error" || type === "blocked" || type === "config") return types.has(type);
      if (type === "owner") {
        const ownerWord = "(?:owner|maintainer|contact|responsible|point person|organis\\w*|organizer|sent by)";
        const person = "[A-Z][a-z]+\\s+[A-Z][a-z]+";
        return (
          new RegExp(`\\b${ownerWord}\\b[^\\n]{0,60}\\b${person}\\b`, "i").test(text) ||
          new RegExp(`\\b${person}\\b[^\\n]{0,40}\\b${ownerWord}\\b`, "i").test(text) ||
          (/\b(?:owner|maintainer|contact|responsible|point person|organis\w*|organizer|sent by)\b/i.test(text) &&
            /[\w.+-]+@[\w-]+\.[\w.-]+/.test(text))
        );
      }
      if (type === "deadline") return deadlineEvidence(text);
      if (type === "cost" || type === "reference") return concreteTypeValue(type, text);
      if (type === "version") return /\b\d+\.\d+\.\d+\b/.test(low);
      return false;
    };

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
      !staleParent(i) &&
      !explicitStale(i) &&
      !hostMismatchAt(i) &&
      !temporalMismatchAt(i) &&
      !(qtypes.has("error") && negatedFailureText(low)) &&
      !(qtypes.has("version") && !qtypes.has("error") && negatedVersion(lines[i]!, low)) &&
      !(!wantsResolution && /\b(inactive|resolved|closed)\b|no longer affects/.test(low));
    // Coverage means a valid answer, not just a responsive string: a closed or historical deadline is rejected
    // evidence, so it cannot satisfy a compound question whether the model or the scan surfaced it.
    const validCover = (li: number, type: string): boolean => {
      const low = normText(lines[li]!);
      if (!responsiveType(li, type, low) || !lineEligible(li, low)) return false;
      const range = jsonRecordRange(li);
      if (!range) return true;
      const fields = recordFieldsAt(li, range);
      // A record that explicitly names another subject cannot cover this query even when it sits inside the
      // same response envelope: the renewals array of a pyralis record holds other-service deadlines, and the
      // ancestor-chain subject is the binding evidence, not the envelope's.
      if (fields.subject && strictOverlapCount(lines[li]!) < 1 && strictOverlapCount(fields.subject) < 1) return false;
      if (!wantsResolution && staleRecordStatus(fields.status)) return false;
      if (requiredAccount && fields.account && fields.account.toLowerCase() !== requiredAccount) return false;
      return true;
    };

    const rescueTokenList = (normText(`${intent} ${args}`).match(/[a-z0-9]+/g) ?? []).filter(
      (x) => x.length > 3 && !FUNCTION_WORDS.has(x),
    );
    const queryBigrams = new Set<string>();
    for (let i = 1; i < rescueTokenList.length; i++)
      queryBigrams.add(`${rescueTokenList[i - 1]} ${rescueTokenList[i]}`);
    const hasQueryBigram = (line: string): boolean => {
      const lt = (normText(line).match(/[a-z0-9]+/g) ?? []).filter((x) => x.length > 3 && !FUNCTION_WORDS.has(x));
      for (let i = 1; i < lt.length; i++) {
        if (queryBigrams.has(`${lt[i - 1]} ${lt[i]}`) || queryBigrams.has(`${lt[i]} ${lt[i - 1]}`)) return true;
      }
      return false;
    };
    const hostRe = /\b[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+\b/g;
    const fileTlds = new Set([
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
    const hostLike = (x: string): boolean => {
      const tld = x.split(".").pop() ?? "";
      return /^[a-z]{2,}$/.test(tld) && !fileTlds.has(tld) && !/^\d+(?:\.\d+)?x$/.test(x);
    };
    const extractHosts = (text: string): Set<string> => {
      const low = text.toLowerCase();
      const out = new Set<string>();
      for (const match of low.matchAll(/(?:https?:\/\/|www\.)[a-z0-9.-]+/g)) {
        const host = match[0]
          .replace(/^https?:\/\//, "")
          .replace(/^www\./, "")
          .split(/[/?#\s]/)[0]!;
        if (hostLike(host)) out.add(host);
      }
      for (const host of low.match(hostRe) ?? []) {
        // Bare one-dot names are usually filenames or code identifiers in operational output. Accept them only when
        // their suffix is not a file extension; multi-dot names are host-shaped on their own. Pay-rate multipliers
        // like 1.5x only borrow the dotted shape; treating them as hosts makes a rate question mismatch its own answer.
        if (host === "process.env") continue;
        if (/^\d+(?:\.\d+)?x$/.test(host)) continue;
        if (hostLike(host) && (host.split(".").length > 2 || !fileTlds.has(host.split(".").pop()!))) out.add(host);
      }
      return out;
    };
    // Environment names are binding constraints like hosts: an owner or status on staging does not answer a
    // production question. Canonicalise the usual aliases and treat mismatch as evidence-killing, but only when
    // the query itself names an environment — otherwise environment words are ordinary content.
    const envAliases: Array<[string, string[]]> = [
      ["production", ["production", "prod"]],
      ["staging", ["staging", "stage"]],
      ["development", ["development", "dev"]],
      ["qa", ["qa", "test"]],
    ];
    const envOf = (text: string): string | null => {
      // Test filenames (proxy.test.ts, foo_test.go) are not the qa/test environment; strip them before scanning.
      const low = ` ${normText(text.replace(/[\w.-]*[._]test\.[a-z0-9]+/gi, " "))} `;
      for (const [canon, aliases] of envAliases) {
        for (const a of aliases) if (new RegExp(`\\b${a}\\b`).test(low)) return canon;
      }
      return null;
    };
    // A question naming two environments ("what are the production and staging memory limits?") wants evidence
    // from both even without comparison keywords; vetoing one side would answer half the question. Only a single
    // named environment constrains binding.
    const queryEnvs = new Set<string>();
    {
      const low = ` ${normText(`${intent} ${args}`)} `;
      for (const [canon, aliases] of envAliases) {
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
    const hostCache = new Map<number, boolean>();
    const hostMismatchAt = (i: number): boolean => {
      let v = hostCache.get(i);
      if (v === undefined) {
        v = hostMismatchText(lines[i]!);
        hostCache.set(i, v);
      }
      return v;
    };
    const hostMismatch = hostMismatchText;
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
      if (
        staleParent(i) ||
        explicitStale(i) ||
        hostMismatchAt(i) ||
        typedEvidenceMissing(i) ||
        temporalMismatchAt(i) ||
        utility[i]! < this.h.threshold ||
        utility[i]! < bestUtility - (this.h.margin ?? 12.0)
      )
        continue;
      const overlap = overlapCount(lines[i]!);
      if (overlapBest >= 2 && overlap * 2 <= overlapBest && bestUtility - utility[i]! > 0.5 && !structuralComplement(i))
        continue;
      if (!add(i)) continue;
      overlapBest = Math.max(overlapBest, overlap);
    }
    // Mechanism evidence often has zero content-word overlap with the question ("what is the stage called?" versus
    // the component name), so its calibrated utility sits below exact-match evidence even when it is clearly dominant.
    // Use a narrow type-conditioned rescue: only a decisive numbered/bold line, only when nothing else survived the
    // ordinary threshold, and only when it has a real margin over the next candidate. Stale archival twins remain
    // excluded by the much lower floor rather than being selected merely for being best-of-nothing.
    if (!chosen.size && evidenceTypes(intent).has("mechanism") && evidenceOrder.length) {
      const best = evidenceOrder[0]!;
      const second = evidenceOrder.length > 1 ? utility[evidenceOrder[1]!]! : -1e9;
      if (
        utility[best]! > this.h.threshold - 11 &&
        utility[best]! - second > 2 &&
        /^\s*\d+\.\s*\*\*/.test(lines[best]!)
      )
        add(best);
    }
    // Absolute utility calibration can shift on renderer families far from training even when the relative ranking is
    // decisive. Rescue only a strongly dominant line that carries exact lexical evidence; null outputs may have a
    // best-of-nothing margin, but they do not share the query's content bigram or multiple content terms.
    if (!chosen.size && evidenceOrder.length) {
      const best = evidenceOrder[0]!;
      const second = evidenceOrder.length > 1 ? utility[evidenceOrder[1]!]! : -1e9;
      const lowIntent = normText(intent);
      const personQuery = /\b(who|contact|owner|organis\w*|reply to|chase)\b/.test(lowIntent);
      NUM.lastIndex = 0;
      const typedAnswer = numericTypeQuery && NUM.test(lines[best]!);
      let typeAnswer = false;
      for (const type of lineTypes(best)) {
        if (qtypes.has(type) && concreteTypeValue(type, lines[best]!)) typeAnswer = true;
      }
      const personAnswer = personQuery && /\b[A-Z][a-z]+\s+[A-Z][a-z]+\b/.test(lines[best]!);
      const responsiveAnswer = typedAnswer || typeAnswer || personAnswer;
      const calibratedShift = utility[best]! > this.h.threshold - 8 && utility[best]! - second > 4;
      const rendererShift =
        responsiveAnswer &&
        hasQueryBigram(lines[best]!) &&
        utility[best]! > this.h.threshold - 16 &&
        utility[best]! - second > 0.5;
      if (
        (calibratedShift || rendererShift) &&
        (hasQueryBigram(lines[best]!) || rescueOverlapCount(lines[best]!) >= 2) &&
        !staleParent(best) &&
        !explicitStale(best) &&
        !hostMismatchAt(best) &&
        !typedEvidenceMissing(best) &&
        !temporalMismatchAt(best)
      )
        add(best);
      // Renderer shift can invert the utility ranking itself: a line carrying the query's exact content bigram or
      // multiple content terms is the answer however the scalar scores order, provided the lexical dominance is
      // unique — ties and competing overlap mean the output genuinely does not resolve the query.
      // Hyphenated compound subjects bind whole: a line matching only one part of "search-api" is about a
      // different service, however many other query terms it repeats.
      const lexicalCompounds = new Set(
        (`${intent} ${args}`.toLowerCase().match(new RegExp("[a-z0-9]+(?:-[a-z0-9]+)+", "g")) ?? []).filter(
          (x) => x.length > 4,
        ),
      );
      const lexicalSubjectOk = (line: string): boolean => {
        if (!lexicalCompounds.size) return true;
        const rawLow = line.toLowerCase();
        const normalized = normText(line);
        for (const subject of lexicalCompounds) {
          if (compoundTermMatches(rawLow, subject) || compoundTermMatches(normalized, subject.replaceAll("-", " ")))
            return true;
          // Ops compounds hide behind their abbreviations: the database host lives at DB_HOST, so "database host"
          // must also try "db host" against the normalized line. Same-direction widening only — more evidence
          // passes the subject gate, never less.
          const words = subject.replaceAll("-", " ").split(" ");
          const variants = (prefix: string, rest: string[]): string[] => {
            if (!rest.length) return [prefix.trim()];
            const w = rest[0]!;
            const out: string[] = [];
            for (const form of new Set([w, TOKEN_ALIASES[w] ?? w])) {
              for (const tail of variants(`${prefix} ${form}`, rest.slice(1))) out.push(tail);
            }
            return out;
          };
          for (const variant of variants("", words)) {
            if (variant !== subject && compoundTermMatches(normalized, variant)) return true;
          }
        }
        return false;
      };
      const lexicalCandidates = evidenceOrder.filter(
        (i) =>
          (hasQueryBigram(lines[i]!) || rescueOverlapCount(lines[i]!) >= 2) &&
          lexicalSubjectOk(lines[i]!) &&
          !staleParent(i) &&
          !explicitStale(i) &&
          !hostMismatchAt(i) &&
          !typedEvidenceMissing(i) &&
          !temporalMismatchAt(i) &&
          utility[i]! > this.h.threshold - 16,
      );
      if (lexicalCandidates.length === 1) {
        const lex = lexicalCandidates[0]!;
        const lexOverlap = rescueOverlapCount(lines[lex]!);
        const dominated = evidenceOrder.every((i) => i === lex || rescueOverlapCount(lines[i]!) * 2 <= lexOverlap);
        // Rescue is additive, not last-ditch: when the model's noise lottery elevates config-shaped boilerplate
        // beside a missing answer, the answer must still be force-included — worst case is extra bytes beside the
        // evidence, never its absence.
        if (dominated) add(lex);
      }
      const ownerRe =
        /\b(?:[A-Z][A-Za-z'-]+\s+){1,3}(?:owns|leads|manages|is responsible for)\b|\b(?:owner|contact|maintainer)\s+(?:is|:)\s+(?:[A-Z][A-Za-z'-]+\s+){1,3}\b/;
      const selectedOwner = [...chosen].some((i) => ownerRe.test(lines[i]!));
      if (!selectedOwner && personQuery) {
        const owners: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (
            ownerRe.test(lines[i]!) &&
            (hasQueryBigram(lines[i]!) || rescueOverlapCount(lines[i]!) >= 2) &&
            !staleParent(i) &&
            !explicitStale(i) &&
            !hostMismatchAt(i) &&
            !envMismatchText(lines[i]!)
          )
            owners.push(i);
        }
        if (owners.length === 1) add(owners[0]!);
      }
    }

    // Ownership statements are structural evidence even when unrelated filler has already survived the learned
    // threshold. Add a unique role-bearing answer independently of the zero-selection calibrated rescue.
    {
      const personQuery = /\b(who|contact|owner|organis\w*|reply to|chase)\b/.test(normText(intent));
      const ownerRe =
        /\b(?:[A-Z][A-Za-z'-]+\s+){1,3}(?:owns|leads|manages|is responsible for)\b|\b(?:owner|contact|maintainer)\s+(?:is|:)\s+(?:[A-Z][A-Za-z'-]+\s+){1,3}\b/;
      if (personQuery && ![...chosen].some((i) => ownerRe.test(lines[i]!))) {
        const owners: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (
            ownerRe.test(lines[i]!) &&
            (hasQueryBigram(lines[i]!) || rescueOverlapCount(lines[i]!) >= 2) &&
            !staleParent(i) &&
            !explicitStale(i)
          )
            owners.push(i);
        }
        if (owners.length === 1) add(owners[0]!);
      }
    }

    if (!chosen.size && wantsResolution && qtypes.has("error")) {
      const matches: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (
          rescueOverlapCount(lines[i]!) >= 1 &&
          /\b(resolved|fixed|cleared)\b|no longer affects/.test(normOf(i)) &&
          !staleParent(i) &&
          !explicitStale(i) &&
          !hostMismatchAt(i)
        )
          matches.push(i);
      }
      if (matches.length === 1) add(matches[0]!);
    }

    // Structured rows often carry a value once as metadata and again inside the answer-bearing prose. Repetition is
    // a self-consistency signal: active wrong-value twins usually contradict their own metadata, while the correct
    // row echoes the same reference/date/amount. Use it only as a unique, zero-selection rescue so repetition can
    // never crowd out evidence the learned comparator already trusted.
    if (!chosen.size) {
      const answerTypes = ["reference", "deadline", "cost", "version", "owner"].filter((x) => qtypes.has(x));
      if (answerTypes.length) {
        const matches: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (
            rescueOverlapCount(lines[i]!) < 1 ||
            staleParent(i) ||
            explicitStale(i) ||
            hostMismatchAt(i) ||
            temporalMismatchAt(i)
          )
            continue;
          if (answerTypes.some((type) => repeatedTypeValue(type, lines[i]!))) matches.push(i);
        }
        if (matches.length === 1) add(matches[0]!);
      }
    }

    // Operational status is part of meaning, not just wording: a resolved incident is not the current error and an
    // inactive row is not the deployed build. Apply that only to unique zero-selection rescues, with historical
    // queries exempted by the ordinary stale-evidence rules above.
    const statusTypes = ["error", "version", "blocked", "config", "deadline", "cost", "reference", "owner"].filter(
      (x) => qtypes.has(x),
    );
    // Compound completeness is enforced however the selection arose: a model answering only half a compound
    // question is exactly as dangerous as one answering nothing, so type-incomplete partial selections enter
    // the same record-bound completion path as the zero-selection rescue. The widened entry gate is cheap:
    // the scan below exits immediately unless the selection is empty or genuinely type-incomplete.
    if ((!chosen.size || statusTypes.length >= 2) && statusTypes.length) {
      const matches: number[] = [];
      const compoundSubjects = new Set(
        (intent.toLowerCase().match(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b/g) ?? []).filter((x) => x.length > 4),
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
      for (const c of chosen) for (const type of statusTypes) if (validCover(c, type)) chosenTypeCover.add(type);
      const compoundActive =
        !chosen.size || (statusTypes.length >= 2 && statusTypes.some((type) => !chosenTypeCover.has(type)));
      for (let i = 0; i < lines.length; i++) {
        if (!compoundActive) break;
        const low = normOf(i);
        const range = jsonRecordRange(i);
        const recordText = range?.text ?? "";
        const evidenceText = recordText || lines[i]!;
        const recordFields = range ? recordFieldsAt(i, range) : { status: "", subject: "", account: "" };
        const recordStatus = recordFields.status.toLowerCase();
        const recordSubject = recordFields.subject;
        const recordAccount = recordFields.account.toLowerCase();
        if (requiredAccount && recordAccount && recordAccount.toLowerCase() !== requiredAccount) continue;
        const subjectMatched = recordText
          ? rescueOverlapCount(lines[i]!) >= 1 || rescueOverlapCount(recordSubject) >= 1
          : rescueOverlapCount(lines[i]!) >= 1;
        if (
          !subjectMatched ||
          !matchesCompoundSubject(evidenceText) ||
          !lineEligible(i, low) ||
          (!wantsResolution && staleRecordStatus(recordStatus))
        )
          continue;
        const structuredRecord =
          recordText.length > 0 ||
          (lines[i]!.match(/,/g)?.length ?? 0) >= 4 ||
          (lines[i]!.match(/\|/g)?.length ?? 0) >= 3 ||
          (lines[i]!.match(/\S\s{2,}\S/g)?.length ?? 0) >= 3;
        const responsive = structuredRecord && statusTypes.some((type) => responsiveType(i, type, low));
        if (responsive) matches.push(i);
      }
      // Uniqueness binds at record granularity, not line granularity: a compound JSON answer naturally matches
      // both its contact and its deadline line, and those are one answer, not competing evidence. Competing
      // records still cancel the rescue exactly as competing rows do for CSV and aligned tables.
      // Partial selections seed the grouping directly: the model may have picked a responsive line whose
      // scan filters (subject overlap, host or temporal cues) differ from the rescue's, but it still belongs
      // to the record its completeness is judged against.
      if (compoundActive)
        for (const c of chosen) {
          if (matches.includes(c)) continue;
          if (statusTypes.some((type) => validCover(c, type))) matches.push(c);
        }
      // Matches merge into one answer at their nearest common ancestor, provided the merge never crosses an
      // array boundary: a contact in metadata and a deadline in a dates object of the same record share the
      // record at one array level, while sibling records only meet above the array that separates them — even
      // when a response wrapper carries its own status field.
      const objectChain = (obj: number): number[] => {
        const chain: number[] = [];
        for (let depth = 0; obj >= 0 && depth < 8; depth++) {
          chain.push(obj);
          obj = jsonRanges!.inner[obj] ?? -1;
        }
        return chain;
      };
      const mergeKey = (a: number, b: number): number => {
        if (a < 0 || b < 0 || !jsonRanges) return -1;
        const chainA = objectChain(a);
        const chainB = new Set(objectChain(b));
        const shared = chainA.find((x) => chainB.has(x));
        if (shared === undefined) return -1;
        const depth = jsonRanges.arrayDepth.get(shared) ?? -1;
        if ((jsonRanges.arrayDepth.get(a) ?? -1) !== depth || (jsonRanges.arrayDepth.get(b) ?? -1) !== depth) return -1;
        return shared;
      };
      const recordRangeOf = (key: number): { text: string; start: number; end: number } | null => {
        if (key < 0 || !jsonRanges) return null;
        const end = jsonRanges.endByStart.get(key);
        if (end === undefined || end <= key) return null;
        let text = jsonRanges.textByStart.get(key);
        if (text === undefined) {
          text = lines.slice(key, end + 1).join("\n");
          jsonRanges.textByStart.set(key, text);
        }
        return { text, start: key, end };
      };
      const groups = new Map<number, number[]>();
      for (const m of matches) {
        let key = jsonRecordRange(m)?.start ?? -(m + 1);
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
      if (groups.size === 1) {
        const groupKey = groups.keys().next().value!;
        const groupMatches = groups.values().next().value!;
        const rescued = groupMatches[0]!;
        const range = groupKey >= 0 ? recordRangeOf(groupKey) : jsonRecordRange(rescued);
        // Compound questions need every requested type in the output, not just somewhere in the record: a contact
        // line whose record also holds the deadline elsewhere must emit that deadline line or fail open rather
        // than answer half the question.
        const emit = new Set(groupMatches);
        let complete = true;
        for (const type of statusTypes) {
          if ([...emit].some((li) => validCover(li, type))) continue;
          let cover = -1;
          if (range) {
            for (let li = range.start + 1; li < range.end; li++) {
              const coverLow = normText(lines[li]!);
              if (!responsiveType(li, type, coverLow) || !lineEligible(li, coverLow)) continue;
              const coverRange = jsonRecordRange(li);
              if (!coverRange) continue;
              // The scan range spans nested arrays too, but a deadline inside an arrayed sub-record belongs
              // to that sub-record, not to the group record — apply the same array-boundary rule as grouping.
              if (groupKey >= 0 && mergeKey(coverRange.start, groupKey) < 0) continue;
              const coverFields = recordFieldsAt(li, coverRange);
              if (!wantsResolution && staleRecordStatus(coverFields.status)) continue;
              if (requiredAccount && coverFields.account && coverFields.account.toLowerCase() !== requiredAccount)
                continue;
              cover = li;
              break;
            }
          }
          if (cover < 0) {
            complete = false;
            break;
          }
          emit.add(cover);
        }
        if (complete) {
          for (const x of emit) add(x);
        } else if (chosen.size && compoundActive && groupKey >= 0) {
          // An incompletable record-anchored compound must not answer half the question: drop the partial
          // lines the model selected from this record and let the fail-open/null machinery decide.
          for (const x of [...chosen]) {
            if (groupMatches.includes(x) || (range && x > range.start && x < range.end)) {
              remove(x);
              suppressed.add(x);
            }
          }
        }
      }
      // Independently of grouping, a model-selected line that is responsive to a demanded type but invalid as
      // coverage — a closed renewal, another subject's nested record, an arrayed sub-record — is not evidence for
      // this query. It only survives typechecking because cue types look alike in isolation, so veto it here.
      if (compoundActive) {
        for (const x of [...chosen]) {
          const xlow = normOf(x);
          if (
            statusTypes.some((type) => responsiveType(x, type, xlow)) &&
            !statusTypes.some((type) => validCover(x, type))
          ) {
            remove(x);
            suppressed.add(x);
          }
        }
      }
    }

    // Environment binding applies to the model's own selections exactly as to rescues: a line that names a
    // different environment than the query cannot be its answer. Comparative questions name several environments
    // deliberately, so the veto only applies to single-environment queries.
    if (queryEnv && !/\b(compare|comparison|versus|vs\.?|both|each|difference|differs)\b/.test(normText(intent))) {
      for (const x of [...chosen]) {
        if (envMismatchText(lines[x]!)) {
          remove(x);
          suppressed.add(x);
        }
      }
    }

    // A line inside a JSON record that explicitly names a different subject is not this query's evidence however
    // strongly its type vocabulary matches: answering with another record's deadline is strictly worse than
    // failing open. Queries without identifiable subject tokens cannot bind, so they do not veto.
    const queryHasSubjectTokens = [...rescueTokens].some((q) => !TYPE_WORDS.has(q) && !genericRescueWords.has(q));
    if (queryHasSubjectTokens) {
      for (const x of [...chosen]) {
        const range = jsonRecordRange(x);
        if (!range) continue;
        const fields = recordFieldsAt(x, range);
        if (fields.subject && strictOverlapCount(lines[x]!) < 1 && strictOverlapCount(fields.subject) < 1) {
          remove(x);
          suppressed.add(x);
        }
      }
    }

    // Dense retrieval has two priors a pure line classifier cannot infer from one line alone. First, a direct item
    // read normally contains exactly one item because the agent already chose it from a citation; moderate lexical
    // overlap is therefore enough to preserve it. Second, acceptance/pay questions often require complementary
    // schedule evidence even when the question's explicit type is cost. These rescues are deliberately structural
    // and still bounded by a low utility floor/staleness cues rather than blindly matching keywords.
    const denseAll = lines.flatMap((line, i) => (/^\s*-\s*\[[^\]]+\]/.test(line) ? [i] : []));
    // A retrieval argument is a direct address, not just more query text. When the agent searched for a document
    // title, exact title coverage identifies the intended result even if another item has more repeated filler. Bind
    // that title to its first evidence-bearing continuation across multi-item search results.
    let retrievalQuery = "";
    try {
      const parsed = JSON.parse(args) as { query?: unknown; q?: unknown; question?: unknown };
      if (typeof parsed.query === "string") retrievalQuery = parsed.query;
      else if (typeof parsed.q === "string") retrievalQuery = parsed.q;
      else if (typeof parsed.question === "string") retrievalQuery = parsed.question;
    } catch {}
    const retrievalTokens = new Set(
      [...selectionTokenSet(retrievalQuery)].filter((x) => x.length > 3 && !genericRescueWords.has(x)),
    );
    if (retrievalTokens.size && denseAll.length > 1) {
      const scored: { i: number; coverage: number }[] = [];
      for (const i of denseAll) {
        const lt = selectionTokenSet(lines[i]!);
        let coverage = 0;
        for (const token of retrievalTokens) if (lt.has(token)) coverage++;
        scored.push({ i, coverage });
      }
      scored.sort((a, b) => b.coverage - a.coverage);
      if (/\"question\"/.test(args)) {
        const uncovered = new Set(retrievalTokens);
        const addedRows: number[] = [];
        for (const row of scored) {
          if (row.coverage < 2 || addedRows.length >= 2) break;
          const lt = selectionTokenSet(lines[row.i]!);
          let novel = 0;
          for (const token of uncovered) if (lt.has(token)) novel++;
          if (novel < 2 || explicitStale(row.i) || hostMismatchAt(row.i) || temporalMismatchAt(row.i)) continue;
          add(row.i);
          addedRows.push(row.i);
          for (const token of uncovered) if (lt.has(token)) uncovered.delete(token);
        }
        // A retrieval result's indented body is part of the same item even when it uses a reference or synonym
        // instead of repeating the title. Bind one evidence-bearing continuation without pruning other results:
        // complementary answers in separate items still survive, unlike a single-item direct read.
        for (const row of addedRows) {
          for (let j = row + 1; j < lines.length && j <= row + 4; j++) {
            if (!/^\s+\S/.test(lines[j]!)) break;
            const typed = [...evidenceTypes(lines[j]!)].some(
              (type) => qtypes.has(type) && relevantTypeValue(type, lines[j]!),
            );
            if (
              !staleParent(j) &&
              !explicitStale(j) &&
              !hostMismatchAt(j) &&
              !temporalMismatchAt(j) &&
              (rescueOverlapCount(lines[j]!) >= 1 || typed)
            ) {
              add(j);
              break;
            }
          }
        }
      }
      const best = scored[0]!;
      const second = scored[1]?.coverage ?? 0;
      const uniquelyAddressed =
        best.coverage >= 2 &&
        best.coverage > second &&
        (best.coverage >= second + 2 || best.coverage >= retrievalTokens.size - 1);
      if (!/\"question\"/.test(args) && uniquelyAddressed && !explicitStale(best.i) && !hostMismatchAt(best.i)) {
        const ownerOf = (lineIndex: number): number => {
          for (let j = lineIndex; j >= 0; j--) if (denseAll.includes(j)) return j;
          return -1;
        };
        for (const i of [...chosen]) {
          const owner = ownerOf(i);
          if (owner >= 0 && owner !== best.i) remove(i);
        }
        add(best.i);
        for (let j = best.i + 1; j < lines.length && j <= best.i + 4; j++) {
          if (!/^\s+\S/.test(lines[j]!)) break;
          if (
            !staleParent(j) &&
            !explicitStale(j) &&
            !hostMismatchAt(j) &&
            (rescueOverlapCount(lines[j]!) >= 1 || retrievalTokens.size > 0)
          ) {
            add(j);
            break;
          }
        }
      }
    }

    if (denseAll.length === 1) {
      const i = denseAll[0]!;
      if (!chosen.size && !explicitStale(i) && !hostMismatchAt(i) && rescueOverlapCount(lines[i]!) >= 2) add(i);
      // A retrieval title is only a locator. When it is the sole item and clearly matches the request, its immediate
      // indented body is hierarchical evidence rather than an independent low-overlap line; bind at least the first
      // evidence-bearing continuation so the answer is not reduced to the title alone.
      const firstBodyOverlap =
        i + 1 < lines.length && /^\s+\S/.test(lines[i + 1]!) ? rescueOverlapCount(lines[i + 1]!) : 0;
      if (
        !explicitStale(i) &&
        (rescueOverlapCount(lines[i]!) >= 2 || hasQueryBigram(lines[i]!) || firstBodyOverlap >= 2)
      ) {
        for (let j = i + 1; j < lines.length && j <= i + 4; j++) {
          if (!/^\s+\S/.test(lines[j]!)) break;
          if (
            !staleParent(j) &&
            !explicitStale(j) &&
            !hostMismatchAt(j) &&
            !temporalMismatchAt(j) &&
            (rescueOverlapCount(lines[j]!) >= 1 || evidenceTypes(lines[j]!).size > 0 || /\d/.test(lines[j]!))
          ) {
            add(j);
            break;
          }
        }
      }
    }
    const decisionAboutCost =
      evidenceTypes(intent).has("cost") &&
      /\b(should|accept|commit|say yes|okay|plan|afford|financially|worth)\b/.test(normText(intent));
    if (decisionAboutCost) {
      for (const i of denseAll) {
        if (
          chosen.has(i) ||
          rescueOverlapCount(lines[i]!) < 2 ||
          (overlapCount(lines[i]!) < 2 && !hasQueryBigram(lines[i]!))
        )
          continue;
        const low = normOf(i);
        if (explicitStale(i) || hostMismatchAt(i)) continue;
        if (/\b\d{1,2}:\d{2}\b|\b(starts?|finish\w*|hours?|shift)\b/.test(low)) add(i);
      }
    }

    // Explicit multi-part questions need set cover, not just the top independent lines: a rate line can dominate a
    // time line by more than the scalar margin even when the question asks for both. Add at most one same-topic line
    // for each requested evidence type still missing from the selection, ordered by the learned utility.
    const coverableTypes = [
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
    for (const type of coverableTypes) {
      if (!qtypes.has(type)) continue;
      if (
        (type === "error" || type === "blocked") &&
        !["deadline", "cost", "reference", "location", "owner", "version", "threshold", "config", "status"].some(
          (other) => other !== type && qtypes.has(other),
        )
      )
        continue;
      let covered = false;
      const requestedFailureEvidence = (i: number): boolean => {
        if (!lineTypes(i).has(type)) return false;
        if (type !== "error" && type !== "blocked") return true;
        const low = normOf(i);
        if (type === "error" && negatedFailureText(low)) return false;
        return wantsResolution || !/\b(inactive|resolved|closed)\b|no longer affects/.test(low);
      };
      for (const i of chosen) {
        const typeCovered =
          type === "error" || type === "blocked" ? requestedFailureEvidence(i) : relevantTypeValue(type, lines[i]!);
        if (typeCovered) covered = true;
      }
      if (covered) continue;
      for (const i of evidenceOrder) {
        const actionCriticalFailure =
          (type === "error" || type === "blocked") &&
          /\brequires escalation\b/.test(normOf(i)) &&
          rescueOverlapCount(lines[i]!) >= 2;
        if (
          chosen.has(i) ||
          staleParent(i) ||
          explicitStale(i) ||
          hostMismatchAt(i) ||
          typedEvidenceMissing(i) ||
          temporalMismatchAt(i) ||
          utility[i]! <
            (type === "owner" || type === "status"
              ? this.h.threshold - 8
              : (type === "error" || type === "blocked") && rescueOverlapCount(lines[i]!) >= 2
                ? this.h.threshold - (actionCriticalFailure ? 20 : 16)
                : this.h.threshold) ||
          (type === "status"
            ? (() => {
                const overlapTokens = [...rescueTokens].filter((x) => selectionTokenSet(lines[i]!).has(x));
                return (
                  !hasQueryBigram(lines[i]!) && overlapTokens.length < 2 && !overlapTokens.some((x) => x.length >= 7)
                );
              })()
            : rescueOverlapCount(lines[i]!) < 1) ||
          !(type === "error" || type === "blocked" ? requestedFailureEvidence(i) : lineTypes(i).has(type)) ||
          !relevantTypeValue(type, lines[i]!)
        )
          continue;
        add(i);
        break;
      }
    }

    // File-tree evidence is often encoded in metadata rather than prose: the decisive answer may be the fact that
    // `ops/acme-cost-64.md` exists at all. Decode basename type markers independently of line utility, requiring an
    // entity from the question so ordinary filenames cannot win merely by containing a type word.
    const pathEvidence = lines
      .map((line, i) => ({ line, i }))
      .filter(({ line }) => /^\s*(?:[\w.-]+\/)+[\w.-]+\.(?:md|txt|json|ya?ml|ts|tsx|js|log|csv)\s*$/i.test(line));
    const filenameTypePatterns: Record<string, RegExp> = {
      blocked: /(?:^|[-_.])(blocked|hold|held|stopped|paused|freeze)(?:[-_.]|$)/i,
      deadline: /(?:^|[-_.])(deadline|due|expiry|expires|date)(?:[-_.]|$)|\b\d{4}[-_.]\d{2}[-_.]\d{2}\b/i,
      cost: /(?:^|[-_.])(cost|fee|price|rate|premium)(?:[-_.]|$)/i,
      version: /(?:^|[-_.])(version|revision|release|build|v\d+)(?:[-_.]|$)/i,
      owner: /(?:^|[-_.])(owner|contact|maintainer)(?:[-_.]|$)/i,
      error: /(?:^|[-_.])(error|bug|issue|incident)(?:[-_.]|$)/i,
      config: /(?:^|[-_.])(config|setting|configuration)(?:[-_.]|$)/i,
      reference: /(?:^|[-_.])(reference|identifier|ticket|ref)(?:[-_.]|$)/i,
    };
    if (pathEvidence.length >= 6) {
      const typeVocabulary = new Set([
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
      const subjectTokens = new Set([...rescueTokens].filter((x) => !typeVocabulary.has(x) && !/^\d+$/.test(x)));
      const queryLow = normText(`${intent} ${args}`);
      const wantsArchived = /\b(?:archive|archived)\b/.test(queryLow);
      const archivedPath = (line: string): boolean =>
        /(?:^|\/)(?:archive|archived|old|deprecated)(?:\/|-)/.test(line.trim().toLowerCase());
      const archivedTypeTerms: Record<string, string> = {
        blocked: "blocked|hold|held|stopped|paused|freeze",
        deadline: "deadline|due|expiry|expires|date",
        cost: "cost|fee|price|rate|premium",
        version: "version|revision|release|build",
        owner: "owner|contact|maintainer",
        error: "error|bug|issue|incident",
        config: "config|setting|configuration",
        reference: "reference|identifier|ticket|ref",
      };
      const archivedTypes = new Set<string>();
      for (const [type, terms] of Object.entries(archivedTypeTerms)) {
        const re = new RegExp(`\\b(?:archive|archived)\\b[^.\\n]{0,45}\\b(?:${terms})\\b`);
        if (re.test(queryLow)) archivedTypes.add(type);
      }
      const archiveRequirement = (type: string): boolean =>
        wantsArchived && (archivedTypes.has(type) || archivedTypes.size === 0);
      const filenameWinners = new Set<number>();
      for (const [type, re] of Object.entries(filenameTypePatterns)) {
        if (!qtypes.has(type)) continue;
        const matches: { i: number; subjects: number }[] = [];
        for (const { line, i } of pathEvidence) {
          if (
            !re.test(line) ||
            (archiveRequirement(type)
              ? !archivedPath(line)
              : (wantsArchived || !wantsHistorical) && archivedPath(line)) ||
            explicitStale(i) ||
            hostMismatchAt(i) ||
            temporalMismatchAt(i)
          )
            continue;
          const lt = selectionTokenSet(line);
          let subjects = 0;
          for (const token of subjectTokens) if (lt.has(token)) subjects++;
          if (subjects) matches.push({ i, subjects });
        }
        if (matches.length) {
          matches.sort((a, b) => b.subjects - a.subjects || utility[b.i]! - utility[a.i]!);
          const best = matches[0]!;
          if (best.subjects > (matches[1]?.subjects ?? 0) || matches.length === 1) {
            const pathIndexes = new Set(pathEvidence.map((x) => x.i));
            for (const i of [...chosen]) if (i !== best.i && pathIndexes.has(i) && !filenameWinners.has(i)) remove(i);
            add(best.i);
            filenameWinners.add(best.i);
          }
        }
      }
    }

    const coherentTypes = ["reference", "deadline", "cost", "version", "owner"].filter((x) => qtypes.has(x));
    const comparativeQuery = /\b(compare|comparison|versus|vs\.?|both|each|difference|differs)\b/.test(
      normText(intent),
    );

    // Comparative questions are set-cover problems across environments. A valid staging row can score below the
    // production row even though the question explicitly asks for both; bind the best responsive row for each named
    // environment instead of treating the environments as competing answers.
    if (comparativeQuery) {
      const queryLow = normText(intent);
      const environments = [
        ["prod", ["prod", "production"]],
        ["staging", ["staging", "stage"]],
        ["dev", ["dev", "development"]],
        ["test", ["test", "qa"]],
        ["canary", ["canary"]],
      ] as const;
      for (const [, aliases] of environments) {
        if (!aliases.some((x) => new RegExp(`\\b${x}\\b`).test(queryLow))) continue;
        let best: number | undefined;
        // This rescue intentionally scans the physical output, not only cascade-scored candidates: plural/stemmed
        // subject agreement can be invisible to the cheap exact-word first stage even when it is decisive here.
        for (let i = 0; i < lines.length; i++) {
          const low = normOf(i);
          if (
            citationLine(i) ||
            !aliases.some((x) => new RegExp(`\\b${x}\\b`).test(low)) ||
            rescueOverlapCount(lines[i]!) < 2 ||
            staleParent(i) ||
            explicitStale(i) ||
            hostMismatchAt(i) ||
            temporalMismatchAt(i) ||
            !coherentTypes.some((type) => concreteTypeValue(type, lines[i]!))
          )
            continue;
          if (best === undefined || utility[i]! > utility[best]!) best = i;
        }
        if (best !== undefined) add(best);
      }
    }

    // Cross-field coherence is a second-pass comparator for structured records. A correct CSV/table row normally
    // echoes the same amount/reference/name/date in its metadata and answer prose; wrong twins often contradict
    // themselves. When exactly one repeated value emerges for the requested type, prefer rows carrying it and drop
    // same-topic rows whose typed values conflict with it. This is extractive evidence arbitration, not generation.
    for (const type of coherentTypes) {
      const repeated = new Map<string, number[]>();
      for (let i = 0; i < lines.length; i++) {
        const structuredRecord =
          (lines[i]!.match(/,/g)?.length ?? 0) >= 4 || (lines[i]!.match(/\|/g)?.length ?? 0) >= 3;
        if (
          !structuredRecord ||
          rescueOverlapCount(lines[i]!) < 1 ||
          staleParent(i) ||
          explicitStale(i) ||
          hostMismatchAt(i) ||
          temporalMismatchAt(i)
        )
          continue;
        for (const value of repeatedTypeValues(type, lines[i]!)) {
          const bucket = repeated.get(value) ?? [];
          bucket.push(i);
          repeated.set(value, bucket);
        }
      }
      if (repeated.size !== 1) continue;
      const [truth, coherent] = [...repeated.entries()][0]!;
      const bestCoherent = coherent.sort((a, b) => utility[b]! - utility[a]!)[0]!;
      if (!chosen.has(bestCoherent)) add(bestCoherent);
      for (const i of comparativeQuery ? [] : [...chosen]) {
        if (coherent.includes(i) || rescueOverlapCount(lines[i]!) < 1) continue;
        const structuredRecord =
          (lines[i]!.match(/,/g)?.length ?? 0) >= 4 || (lines[i]!.match(/\|/g)?.length ?? 0) >= 3;
        if (!structuredRecord) continue;
        const values = typeValues(type, lines[i]!);
        if (values.length && !values.includes(truth)) remove(i);
      }
    }

    const serpContinuation = new Set<number>();
    const propagateCitations = (): void => {
      if (!chosen.size) return;
      // Citation rescue is deterministic rather than learned: when a dense retrieval item survives, its source-list
      // entry is part of the evidence contract because the agent needs the item id for follow-up reads. Dense context
      // blocks enumerate retrieval items in the same order as their source-list citations, so propagate that ordinal;
      // fall back to source/title matching for less regular renderers.
      const citations: { index: number; num: number; source: string; title: string }[] = [];
      const itemOrdinal = new Map<number, number>();
      let ordinal = 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^\s*-\s*\[[^\]]+\]/.test(lines[i]!)) itemOrdinal.set(i, ordinal++);
        const m = /^\[(\d+)\]\s*([^:\]]+):\s*(.*?)\s*\[item:\s*[^\]]+\]\s*$/.exec(lines[i]!);
        if (m) citations.push({ index: i, num: Number(m[1]), source: normText(m[2]!), title: normText(m[3]!) });
      }
      if (citations.length) {
        for (const i of [...chosen]) {
          const raw = lines[i]!.trimStart();
          const low = normOf(i);
          if (!raw.startsWith("- [")) continue;
          const byOrdinal = citations.find((c) => c.num === itemOrdinal.get(i));
          if (byOrdinal) {
            add(byOrdinal.index, true);
            continue;
          }
          for (const c of citations) {
            if (c.title.length >= 8 && low.includes(`[${c.source}]`) && low.includes(c.title)) add(c.index, true);
          }
        }
      }
    };

    if (chosen.size) {
      // Search-result headings are only locators: their indented snippet/body is the evidence the title refers to.
      // Bind title and body structurally across renderer syntaxes, just as nested config or JSON evidence is bound to
      // its parent. Continuation lines do not carry a retrieval prefix, so remember them for forced refinement.
      const locatorTitle = (i: number): boolean => {
        const t = lines[i]!.trim();
        return (
          t.length > 2 &&
          t.length < 140 &&
          !/[.!?](?:\s|$)/.test(t) &&
          /^((?:[-*]\s+)|(?:#{1,3}\s+)|(?:\d+[.)]\s+)|(?:-\s*\[))/.test(t) &&
          i + 1 < lines.length &&
          /^\s+\S/.test(lines[i + 1]!)
        );
      };
      for (const i of [...chosen]) {
        // A bare heading with zero query-content overlap is pagination chrome, not evidence. Its body may still be
        // selected independently; keeping the heading itself only teaches the composer to prefer renderer noise.
        if (locatorTitle(i) && overlapCount(lines[i]!) < 1) remove(i);
      }
      for (const i of [...chosen]) {
        if (!locatorTitle(i)) continue;
        for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]!); j++) {
          // Bind the immediate body of a result locator, not an entire indented section. Independent expanded
          // evidence lines remain selectable on their own; filler continuations are usually far below threshold.
          if (explicitStale(j)) continue;
          if (utility[j]! < this.h.threshold - 4 && support[j]! < 0 && rescueOverlapCount(lines[j]!) < 2) break;
          if (!add(j)) break;
          serpContinuation.add(j);
        }
      }
      for (const i of [...chosen]) {
        if (!/^\s+\S/.test(lines[i]!)) continue;
        let j = i - 1;
        while (j >= 0 && i - j <= 20 && /^\s+\S/.test(lines[j]!)) j--;
        if (j >= 0 && locatorTitle(j)) add(j);
      }
      const sorder = [...support.keys()].sort((a, b) => support[b]! - support[a]!);
      let addedSupport = 0;
      for (const i of sorder) {
        if (
          chosen.has(i) ||
          citationLine(i) ||
          staleParent(i) ||
          explicitStale(i) ||
          hostMismatchAt(i) ||
          typedEvidenceMissing(i) ||
          temporalMismatchAt(i) ||
          support[i]! < 0 ||
          addedSupport >= 2
        )
          continue;
        if (locatorTitle(i) && overlapCount(lines[i]!) < 1) continue;
        if (add(i)) addedSupport++;
      }
      // A locator can be added by the support head rather than evidence scoring; still bind the body it locates.
      for (const i of [...chosen]) {
        if (!locatorTitle(i)) continue;
        for (let j = i + 1; j < lines.length && /^\s+\S/.test(lines[j]!); j++) {
          // Bind the immediate body of a result locator, not an entire indented section. Independent expanded
          // evidence lines remain selectable on their own; filler continuations are usually far below threshold.
          if (explicitStale(j)) continue;
          if (utility[j]! < this.h.threshold - 4 && support[j]! < 0 && rescueOverlapCount(lines[j]!) < 2) break;
          if (!add(j)) break;
          serpContinuation.add(j);
        }
      }
    }
    // Updates are recency evidence relative to bare notes about the same entity. Active wrong-value twins often
    // repeat the same topic in a note while the current update carries the superseding value. Arbitrate only when
    // the update is about the same query subject and covers the same evidence types; otherwise unrelated updates or
    // partial updates can erase complementary evidence such as an unchanged venue.
    if (!wantsHistorical && chosen.size && /\b(?:update|updated|latest|current|note|notes)\b/i.test(output)) {
      const arbitrationTypes = ["reference", "deadline", "cost", "version", "location"];
      if (qtypes.has("owner")) arbitrationTypes.push("owner");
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
      const querySubjects = new Set([...rescueTokens].filter((x) => !arbitrationTypeWords.has(x) && !/^\d+$/.test(x)));
      const contextFor = (i: number): string =>
        parentIndex[i]! >= 0 ? `${lines[parentIndex[i]!]!}\n${lines[i]!}` : lines[i]!;
      const subjectOverlap = (i: number): number => {
        const lt = selectionTokenSet(contextFor(i));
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
        const source = parentIndex[i]! >= 0 ? lines[parentIndex[i]!]! : lines[i]!;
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
            /^(?:confirmed|cancelled|canceled|pending|rescheduled|active|inactive|expired|superseded|current)$/.test(
              word,
            )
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
      for (let i = 0; i < lines.length; i++) {
        const kind = recencyKind(i);
        if (!kind) continue;
        if (rescueOverlapCount(lines[i]!) < 1 || explicitStale(i) || hostMismatchAt(i) || temporalMismatchAt(i))
          continue;
        const types = new Set<string>();
        for (const type of arbitrationTypes) {
          if (type === "status") for (const key of statusCoverageKeys(lines[i]!)) types.add(key);
          else if (concreteTypeValue(type, lines[i]!)) types.add(type);
        }
        if (types.size) entries.push({ i, kind, types, subjects: subjectOverlap(i) });
      }
      const updates = entries.filter((x) => x.kind === "update");
      const notes = entries.filter((x) => x.kind === "note");
      for (const note of notes) {
        if (!chosen.has(note.i) || note.subjects < 1) continue;
        for (const update of updates) {
          if (
            !chosen.has(update.i) &&
            update.subjects >= note.subjects &&
            utility[update.i]! > this.h.threshold - 8 &&
            [...note.types].some((type) => update.types.has(type))
          )
            add(update.i);
        }
        const rivals = updates.filter(
          (update) =>
            chosen.has(update.i) &&
            update.subjects >= note.subjects &&
            [...note.types].some((type) => update.types.has(type)),
        );
        if (!rivals.length) continue;
        const rivalTypes = new Set(rivals.flatMap((update) => [...update.types]));
        const uncovered = [...note.types].filter((type) => !rivalTypes.has(type));
        if (!uncovered.length) remove(note.i);
      }
    }

    // A retrieval heading is a locator, not evidence. If arbitration or budget removal leaves none of its indented
    // body selected, the orphan heading only adds renderer noise and can look like a competing answer.
    for (const i of [...chosen]) {
      const title = lines[i]!.trim();
      const locator =
        title.length > 2 &&
        title.length < 140 &&
        !/[.!?](?:\s|$)/.test(title) &&
        /^((?:[-*]\s+)|(?:#{1,3}\s+)|(?:\d+[.)]\s+)|(?:-\s*\[))/.test(title) &&
        i + 1 < lines.length &&
        /^\s+\S/.test(lines[i + 1]!);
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

    propagateCitations();

    if (pathEvidence.length >= 6) {
      const requestedFileTypes = Object.entries(filenameTypePatterns).filter(([type]) => qtypes.has(type));
      if (requestedFileTypes.length) {
        const treeLine = (line: string): boolean => /^\s*\/?(?:[\w.-]+\/)+[\w.-]+\/?\s*$/.test(line);
        const configSubjectRequest = requestedFileTypes.length === 1 && requestedFileTypes[0]![0] === "config";
        for (const i of [...chosen]) {
          if (!treeLine(lines[i]!)) continue;
          const typed = requestedFileTypes.some(([, re]) => re.test(lines[i]!));
          const configSubject =
            configSubjectRequest && /\.[a-z0-9]+\s*$/i.test(lines[i]!.trim()) && rescueOverlapCount(lines[i]!) >= 1;
          if (!typed && !configSubject) remove(i);
        }
      }
    }

    // In multi-part failure questions, an uncovered active failure is worse than no compression at all: keeping only
    // the version/build half would silently erase the cause. Fail open when a subject-matched actionable failure row
    // exists but none survived selection.
    const multipartFailureQuery =
      (qtypes.has("error") || qtypes.has("blocked")) &&
      ["deadline", "cost", "reference", "location", "owner", "version", "threshold", "config", "status"].some((x) =>
        qtypes.has(x),
      );
    if (chosen.size && multipartFailureQuery) {
      const compoundSubjects = intent.toLowerCase().match(/\b[a-z0-9]+(?:-[a-z0-9]+)+\b/g) ?? [];
      let uncoveredActionableFailure = false;
      for (let i = 0; i < lines.length; i++) {
        const low = normOf(i);
        const parent = parentIndex[i]!;
        const mixedCurrentArchiveParent =
          parent >= 0 &&
          /\bcurrent\b/.test(lines[parent]!.toLowerCase()) &&
          /\barchived\b/.test(lines[parent]!.toLowerCase());
        const typeMatch =
          (qtypes.has("error") && lineTypes(i).has("error")) || (qtypes.has("blocked") && lineTypes(i).has("blocked"));
        if (
          !typeMatch ||
          (staleParent(i) && !mixedCurrentArchiveParent) ||
          explicitStale(i) ||
          hostMismatchAt(i) ||
          temporalMismatchAt(i)
        )
          continue;
        if (
          (qtypes.has("error") && negatedFailureText(low)) ||
          (!wantsResolution && /\b(inactive|resolved|closed)\b|no longer affects/.test(low))
        )
          continue;
        const exactCompound = compoundSubjects.some(
          (subject) =>
            compoundTermMatches(lines[i]!, subject) || compoundTermMatches(low, subject.replaceAll("-", " ")),
        );
        const subjectMatched = exactCompound;
        if (!subjectMatched) continue;
        if (chosen.has(i)) {
          uncoveredActionableFailure = false;
          break;
        }
        uncoveredActionableFailure = true;
      }
      if (uncoveredActionableFailure) for (const i of [...chosen]) remove(i);
    }

    // Multi-environment questions are compound over environments: an answer covering only production when the
    // user asked for production and staging is a partial answer, and partial answers are worse than failing open.
    // Lines naming no environment cannot be attributed either way, so they neither satisfy coverage nor get dropped.
    if (queryEnvs.size >= 2 && chosen.size) {
      const coveredEnvs = new Set<string>();
      const envLines: number[] = [];
      for (const x of chosen) {
        const lineEnvs = new Set<string>();
        const xlow = ` ${normText(lines[x]!.replace(/[\w.-]*[._]test\.[a-z0-9]+/gi, " "))} `;
        for (const [canon, aliases] of envAliases) {
          for (const a of aliases) {
            if (new RegExp(`\\b${a}\\b`).test(xlow)) {
              lineEnvs.add(canon);
              break;
            }
          }
        }
        if (!lineEnvs.size) continue;
        envLines.push(x);
        for (const le of lineEnvs) if (queryEnvs.has(le)) coveredEnvs.add(le);
      }
      const incomplete = [...queryEnvs].some((env) => !coveredEnvs.has(env));
      if (incomplete) {
        for (const x of envLines) {
          remove(x);
          suppressed.add(x);
        }
      }
    }

    // Key=value outputs — env files, ini config, property dumps — are read through the model's hash noise: the
    // answer key (DB_HOST) is exactly the kind of rare token the embedding lottery scores at random, so a
    // negative-scored key line can never even reach rescue candidacy. Keys are deterministic structure, though:
    // when the output is predominantly key=value and a key carries the question's tokens, that line is evidence
    // regardless of its score. Purely additive — the worst case is extra config lines beside the answer.
    {
      const kv = lines.map((l) => /^\s*([A-Za-z_][\w.]*)\s*=\s*(\S.*)?$/.exec(l ?? ""));
      const kvCount = kv.filter(Boolean).length;
      const nonEmpty = lines.filter((l) => (l ?? "").trim()).length;
      if (nonEmpty >= 4 && kvCount / nonEmpty >= 0.6) {
        for (let i = 0; i < lines.length; i++) {
          if (!kv[i]) continue;
          const keyTokens = new Set(
            (kv[i]![1] ?? "")
              .toLowerCase()
              .split(/[^a-z0-9]+/)
              .filter(Boolean),
          );
          let keyOverlap = 0;
          for (const q of rescueTokens) {
            if (TYPE_WORDS.has(q)) continue;
            if (keyTokens.has(q) || (TOKEN_ALIASES[q] && keyTokens.has(TOKEN_ALIASES[q]!))) keyOverlap++;
          }
          // Required insertion: the noise lottery otherwise fills the line budget with score-positive junk
          // before the answer key can be added — exactly the failure this pass exists to reverse.
          if (keyOverlap >= 1 && keyTokens.size <= 6) add(i, true);
        }
      }
    }

    // YAML mappings are the same shape of blindness as key=value configs, one level deeper: the model picks
    // every line carrying the type word (five different `timeout:` values) while the binding lines that say
    // which mapping each belongs to (`payment:`) score as hash noise. Mappings are deterministic structure:
    // every selected field gets its ancestor keys so the answer is attributable, and a key whose full path
    // carries the question's tokens is evidence regardless of its score. Purely additive like the others.
    {
      // Keys may be quoted ("cache": is the same mapping as cache:) — an unquoted mapping otherwise absorbs
      // the quoted sibling's children into its own ancestry. Document separators reset the ancestry stack:
      // a key in the next document has no parent in this one.
      const yamlKeyRaw = lines.map((l) => /^\s*(?:"([^"]+)"|'([^']+)'|([\w.-]+))\s*:/.exec(l ?? ""));
      const yamlKey = yamlKeyRaw.map((m) => {
        if (!m) return null;
        return [m[0], m[1] ?? m[2] ?? m[3] ?? ""] as unknown as RegExpExecArray;
      });
      const nonEmpty = lines.filter((l) => {
        const t = (l ?? "").trim();
        return t && !t.startsWith("#");
      }).length;
      const yamlCount = lines.filter(
        (l, i) => yamlKey[i] && (l ?? "").trim() && !(l ?? "").trim().startsWith("#"),
      ).length;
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
      if (nonEmpty >= 4 && yamlCount / nonEmpty >= 0.5 && !jsonShaped) {
        // Question-only tokens: rescueTokens folds the tool arguments in, and a filename naming another
        // mapping (cache-config.yaml) must not credit that mapping with words the question never asked —
        // the filename's subject relevance is real for retrieval, but inside precise key structure it only
        // inflates sibling mappings past the requested one.
        const yamlQuestionTokens = new Set(
          [...selectionTokenSet(intent)].filter((x) => x.length > 3 && !genericRescueWords.has(x)),
        );
        // Ancestor keys by indentation: a key line at indent d is the parent of deeper keys until the indent
        // returns to d or less.
        const ancestors: number[][] = lines.map(() => []);
        const stack: { ind: number; line: number }[] = [];
        // Block scalar content is prose, not keys: a `runbook: |` example line `timeout: 999s` inside the
        // scalar is documentation, and treating it as a field both steals the type word's binding and can
        // outrank the live setting. A scalar swallows every deeper-indented line beneath its opener.
        let scalarIndent = -1;
        // Flow collections inline (`healthcheck: {` wrapping over lines) are not mapping structure: their
        // entries align with the opener and would bind as the outer mapping's own children, so a nested
        // health-check timeout presents as the service's direct timeout. Brace depth closes them out.
        let flowIndent = -1;
        // Flow depth, not a binary flag: collections nest (`{` holding `[`), and a nested closer must not
        // end the outer flow — otherwise the keys after it parse as the outer mapping's own children and a
        // nested health-check interval presents as the service's interval.
        let flowDepth = 0;
        // Both quote kinds are string delimiters in yaml: a bracket inside either is data, never structure —
        // a single-quoted `}` miscounted as a closer ends the flow early and exposes its remaining fields as
        // the enclosing mapping's own settings.
        const bracketDelta = (t: string): number => {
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
        };
        for (let i = 0; i < lines.length; i++) {
          const rawInd = /^ */.exec(lines[i]!)![0].length;
          if (scalarIndent >= 0) {
            if ((lines[i] ?? "").trim() && rawInd > scalarIndent) {
              yamlKey[i] = null;
              continue;
            }
            scalarIndent = -1;
          }
          if (/^\s*(---|\.\.\.)\s*$/.test(lines[i] ?? "")) {
            stack.length = 0;
            yamlKey[i] = null;
            continue;
          }
          if (flowIndent >= 0) {
            // The closer often shares its line with the final value (`retries: 3}`) — only the bracket
            // balance matters, or the flow state leaks and swallows every mapping key after it.
            const flowCode = (lines[i] ?? "").replace(/\s+#.*$/, "");
            yamlKey[i] = null;
            flowDepth += bracketDelta(flowCode);
            if (flowDepth <= 0 || !(lines[i] ?? "").trim()) {
              flowIndent = -1;
              flowDepth = 0;
            }
            continue;
          }
          if (!yamlKey[i]) continue;
          const ind = rawInd;
          while (stack.length && stack[stack.length - 1]!.ind >= ind) stack.pop();
          ancestors[i] = stack.map((s) => s.line);
          stack.push({ ind, line: i });
          // The scalar opener is syntax, so it is tested on the line's code part only: a trailing comment
          // that itself ends in `: |` ("payment:  # override: |") is prose about the mapping, and reading it
          // as an opener swallows the mapping's real children into pretend scalar text.
          const codePart = (lines[i] ?? "").replace(/\s+#.*$/, "");
          if (/:\s*[|>][+-]?\s*$/.test(codePart)) scalarIndent = ind;
          else if (/:\s*[\{\[][^\}\]]*$/.test(codePart)) {
            flowIndent = ind;
            flowDepth = bracketDelta(codePart);
          }
        }
        // Binding completion: any selected field line keeps its ancestor keys with it, so a bare `timeout: 2s`
        // is never disembodied from the `cache:` mapping it answers inside.
        for (const i of [...chosen]) {
          if (!yamlKey[i]) continue;
          for (const a of ancestors[i]!) add(a, true);
        }
        // Path-aware insertion: a leaf key answers through its full path (`payment` + `timeout`), so overlap
        // counts the ancestor keys' tokens too — the exact structural signal the hash lottery cannot see.
        for (let i = 0; i < lines.length; i++) {
          if (!yamlKey[i]) continue;
          const pathTokens = new Set<string>();
          for (const j of [i, ...ancestors[i]!]) {
            for (const tok of (yamlKey[j]![1] ?? "").toLowerCase().split(/[^a-z0-9]+/)) if (tok) pathTokens.add(tok);
          }
          // Type-independent counting, deliberate and scoped to this pass: the question's subject is often
          // itself type vocabulary ("payment" is payment-type), which blinds type-filtered subject matching
          // to exactly the binding that matters. Inside a predominantly-yaml mapping a key path is precise
          // structure, so every question token counts — the noise risk the type filter exists for does not
          // apply to literal key names.
          let overlap = 0;
          for (const q of yamlQuestionTokens) {
            if (pathTokens.has(q) || (TOKEN_ALIASES[q] && pathTokens.has(TOKEN_ALIASES[q]!))) overlap++;
          }
          if (overlap >= 2) {
            add(i, true);
            for (const a of ancestors[i]!) add(a, true);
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
        const overlapCount = (i: number): number => {
          const toks = new Set<string>();
          for (const j of [i, ...ancestors[i]!]) {
            for (const tok of (yamlKey[j]![1] ?? "").toLowerCase().split(/[^a-z0-9]+/)) if (tok) toks.add(tok);
          }
          let n = 0;
          for (const q of yamlQuestionTokens) {
            if (toks.has(q) || (TOKEN_ALIASES[q] && toks.has(TOKEN_ALIASES[q]!))) n++;
          }
          return n;
        };
        // Only value-carrying leaves compete as evidence: a bare mapping key (`payment:`) is binding
        // structure, never a decoy, and pruning it away is exactly the disembodiment this pass exists to fix.
        const selectedFields = [...chosen].filter(
          (i) => yamlKey[i] && ancestors[i]!.length > 0 && /:\s*\S/.test(lines[i]!),
        );
        if (selectedFields.length > 1) {
          const counts = new Map(selectedFields.map((i) => [i, overlapCount(i)]));
          const best = Math.max(...counts.values());
          if (best >= 2) {
            const keep = new Set<number>();
            for (const [i, n] of counts) {
              if (n < best) continue;
              keep.add(i);
              for (const a of ancestors[i]!) keep.add(a);
            }
            for (const [i, n] of counts) {
              if (n >= best) continue;
              chosen.delete(i);
              for (const a of ancestors[i]!) if (!keep.has(a)) chosen.delete(a);
            }
          }
        }
      }
    }

    // Test-run output is read through the same lottery: PASSED lines are boilerplate the model suppresses
    // wholesale, and the FAILED lines drown in the uniform negative mass even when they discriminate at all.
    // Failure lines are deterministic structure: in a predominantly test-result output, when the question asks
    // about failures, the failing cases and the run summary are the answer.
    {
      const isResult = lines.map((l) => /::.+\b(PASSED|FAILED|ERROR|XFAIL|XPASS)\b|^\s*(FAILED|ERROR)\s/.test(l ?? ""));
      const resultCount = isResult.filter(Boolean).length;
      const failWords = /\b(fail|failing|failed|failure|error|broke|broken)\b/.test(normText(intent));
      if (resultCount >= 3 && failWords) {
        for (let i = 0; i < lines.length; i++) {
          if (!isResult[i]) continue;
          if (/\b(FAILED|ERROR)\b/.test(lines[i]!) && !/\b(PASSED|XFAIL|XPASS)\b/.test(lines[i]!)) add(i, true);
        }
        for (let i = 0; i < lines.length; i++) {
          if (/^=+.*\b\d+ failed\b.*=+\s*$/.test(lines[i]!)) add(i, true);
        }
      }
    }

    // Compiler and linter diagnostics are line-precise structure the model reads as noise: `file(line,col):
    // error` rows score in the uniform negative mass and the whole output fails open. The diagnostic rows are
    // the answer when the question asks about errors or warnings — rows for a named file bind by path token,
    // and a general "what errors" question keeps them all.
    {
      // Three real diagnostic shapes: tsc `file(line,col): error`, the `file:line:col: error` family, and
      // eslint's stylish report — indented `line:col  error` rows grouped under a bare file-path line (the
      // path itself travels as the run's label through the scan-back below).
      const diagRe =
        /^[\w.@/\\-]+\.(ts|tsx|js|jsx|mjs|py|go|rs|java|scala|c|cc|cpp|h|hpp|cs|rb|php|swift|kt)\(\d+,\d+\):\s*(error|warning)\b|^\s*[\w.@/\\-]+\.(ts|tsx|js|jsx|mjs|py|go|rs|java|c|cc|cpp|h|hpp|cs|rb|php|swift|kt):\d+:\d+:?\s+(error|warning)\b|^\s+\d+:\d+\s+(error|warning)\b/i;
      const isDiag = lines.map((l) => diagRe.test(l ?? ""));
      const intentNorm = normText(intent);
      const diagWords =
        /\b(error|errors|warning|warnings|fail|failing|failed|failure|broke|broken|compile|compiling|typecheck|lint|diagnostic|problem|problems|issue|issues)\b/.test(
          intentNorm,
        );
      // Severity is part of the question: a warnings question is not answered by error rows, and extraction
      // must never deliver the wrong severity as if it were the answer — an exclusive question with no rows of
      // its severity abstains entirely, leaving the fail-open path to carry whatever the build printed.
      const warnsAsked = /\bwarning(s)?\b/.test(intentNorm);
      const errsAsked =
        /\b(error|errors|fail|failing|failed|failure|broke|broken|problem|problems|issue|issues)\b/.test(intentNorm);
      // Severity is positional, never lexical: the word "warning" inside a path like `src/warning.ts` is a
      // filename, so only the severity keyword captured at the diagnostic's own location suffix counts.
      const severityOf = (l: string): "error" | "warning" | null => {
        const m = diagRe.exec(l ?? "");
        const sev = m ? (m[2] ?? m[4] ?? m[5]) : undefined;
        return sev ? (sev.toLowerCase() as "error" | "warning") : null;
      };
      const severityMatch = (i: number): boolean => {
        const sev = severityOf(lines[i] ?? "");
        if (!sev) return false;
        if (warnsAsked && !errsAsked) return sev === "warning";
        if (errsAsked && !warnsAsked) return sev === "error";
        return true;
      };
      const wantedDiag = lines.map((l, i) => isDiag[i] && severityMatch(i));
      // The output's shape is severity-independent — three diagnostics shape it however they split between
      // errors and warnings. Counting only severity-matching rows toward the shape gate would let a build with
      // two errors and one warning skip extraction and fall to the confident-null lottery on the error rows.
      const shapeCount = isDiag.filter(Boolean).length;
      const wantedCount = wantedDiag.filter(Boolean).length;
      if (shapeCount >= 3 && diagWords && wantedCount > 0) {
        // Diagnostics output is uniform evidence: every row is an error or warning the question asks about,
        // so extraction keeps them all. File-specific narrowing is deliberately absent — a pathological token
        // collision ("ts" matches every ".ts" path) makes per-file binding unreliable, and the full diagnostic
        // list is always a correct answer to an error question about the run.
        // Rows are extracted as contiguous runs rather than isolated lines: workspace builds print project
        // headers between the groups they label, and TypeScript explains one error across indented follow-up
        // lines — both are lines in between two diagnostics, so a bounded run span carries the labels and the
        // details with the rows and never strands a disembodied fragment.
        const diagIdx = lines.map((l, i) => (wantedDiag[i] ? i : -1)).filter((i) => i >= 0);
        // Group nearby rows into runs, then extract each run's full span directly. There is no length cutoff:
        // every diagnostic row is an answer the build printed, and dropping one past any cap is information
        // loss — the cost of a large run is bytes only, and extraction is still smaller than the noise around
        // it. Abstaining wholesale would be worse than either: an empty verdict can read as confident-empty
        // and replace every diagnostic with "no relevant lines found".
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
        for (const [rowStart, rowEnd] of spans) {
          // A short label-like line right before the run — no sentence punctuation, no diagnostic of its own —
          // is the project header the group belongs to; rows extracted without it answer "which package" with
          // nothing. The scan is bounded so longer noise above the run stays out.
          let start = rowStart;
          for (let k = rowStart - 1; k >= 0 && k >= rowStart - 3; k--) {
            const t = (lines[k] ?? "").trim();
            if (!t || /[.!?;]$/.test(t)) break;
            // An opposite-severity row in between is part of the same report block, not noise — scan past it
            // or the first wanted row of an eslint file block could never reach its path. A wanted row here
            // would already be in the run, so any diagnostic that ends the scan is one of those.
            if (isDiag[k] && wantedDiag[k]) break;
            // The length cap keeps prose noise out, but a whitespace-free line is a path — and real build
            // paths are longer than any prose label. Neither shape is a sentence.
            const cap = /\s/.test(t) ? 90 : 200;
            if (t.length > cap) break;
            if (!isDiag[k]) start = k;
          }
          // Indented lines beneath the run's last row are the compiler's own explanation of that error — one
          // error explained across three lines answers nothing when only its header survives. Bounded, and a
          // line that itself looks like a new diagnostic or a fresh margin record ends the continuation.
          let end = rowEnd;
          for (let k = rowEnd + 1; k < lines.length && k <= rowEnd + 6; k++) {
            const t = lines[k] ?? "";
            if (!t.trim() || isDiag[k] || !/^\s+\S/.test(t)) break;
            end = k;
          }
          for (let k = start; k <= end; k++) {
            // Inside the span, an opposite-severity diagnostic is never a label or a continuation: it is a row
            // the question did not ask about, and run inclusion must not smuggle it past the severity gate.
            if (isDiag[k] && !wantedDiag[k]) continue;
            if (add(k, true)) structurallyAdded.add(k);
          }
        }
      }
    }

    // A rare numeric identifier in the question — a port, a pid — is the most selective subject a question
    // can carry: "which process listens on 5432" is answered by exactly the rows carrying `:5432`, and the
    // model reads columnar process tables as noise. When the number appears in a handful of rows at most,
    // those rows extract with the column header that makes them readable.
    {
      // Linux pids reach seven digits; years stay excluded. A question naming several identifiers is
      // all-or-nothing like every other extraction: extracting the four-digit pid's row while the six-digit
      // one goes unseen would deliver a partial process table as if whole.
      const nums = [...new Set(normText(intent).match(/\b\d{3,7}\b/g) ?? [])].filter((x) => !/^(19|20)\d{2}$/.test(x));
      if (nums.length) {
        const headerish = (l: string): boolean =>
          /\b(PID|PORT|COMMAND|Process|Netid|State|Proto)\b/.test(l ?? "") && !/\d{3,5}/.test(l ?? "");
        // Listening questions are answered by listeners: a client connection carries the same number in
        // its peer column, and returning it as the local listener inverts the answer.
        // Listening is the question's mode only when the word stands un-negated and no client-side
        // vocabulary shares the question: "connected to 8080, not listening" asks for the connections,
        // and "server and client on 8080" asks for both. UDP sockets never carry a LISTEN state — they
        // are stateless — so ownership of a udp row is its presence, not a flag it cannot have.
        const listenWord = /\b(listen|listening|owns?)\b/.test(normText(intent));
        const listenNegated = /\b(not|no|without|besides)\s+(listen|listening)\b/.test(normText(intent));
        const clientSide = /\b(client|clients|connect|connects|connected|connections|established|outbound)\b/.test(
          normText(intent),
        );
        const listenish = listenWord && !listenNegated && !clientSide;
        const wanted = (l: string, num: string): boolean => {
          if (!new RegExp(`[:\\s=]${num}\\b`).test(l)) return false;
          if (!listenish) return true;
          return /\bLISTEN(ING)?\b/.test(l) || /^\s*(udp|udp6)\b/.test(l);
        };
        const perNum = nums.map((num) => lines.map((l, i) => (wanted(l ?? "", num) ? i : -1)).filter((i) => i >= 0));
        const vocab = /\b(port|pid|listening|listen|owns?|using|process|connect)\b/.test(normText(intent));
        const allBound = perNum.every((hits) => hits.length >= 1 && hits.length <= 4);
        if (vocab && allBound) {
          for (const hits of perNum) {
            for (const i of hits) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          }
          for (let i = 0; i < lines.length; i++) {
            if (headerish(lines[i] ?? "")) {
              if (add(i, true)) structurallyAdded.add(i);
              break;
            }
          }
        }
      }
    }

    // Access logs answer error questions through status codes: a `500` row is evidence by its code alone,
    // and the model scores the uniform request rows as interchangeable noise. In output shaped like an access
    // log — quoted requests trailed by status codes — the server-error rows extract for failure questions.
    {
      const failIntent2 =
        /\b(fail|failing|failed|failure|error|errors|erroring|5xx|500|502|503|504|404|4xx|broke|broken|down|timeout)\b/.test(
          normText(intent),
        );
      if (failIntent2) {
        const stripA = (l: string): string => l.replace(/\x1b\[[0-9;]*m/g, "");
        // The status is the first numeric field after the request's closing quote — byte counts and durations
        // sit later in the row, and a quoted user agent never precedes the request itself in the combined
        // format, so positional parsing never reads a 521-byte length as a 5xx error.
        const statusOf = (l: string): number => {
          const m = /"[^"]*"\s+(\d{3})\s/.exec(stripA(l ?? ""));
          return m ? parseInt(m[1]!, 10) : 0;
        };
        const accessCount = lines.filter((l) => statusOf(l ?? "") >= 100).length;
        if (accessCount >= 3) {
          // The asked codes scope extraction exactly: a 500 question never receives 502s, and a 404 question
          // is answered by 404 rows however non-server-error they look.
          const askedCodes = new Set((normText(intent).match(/\b[45]\d{2}\b/g) ?? []).map((x) => parseInt(x, 10)));
          // Class phrasing scopes by range: a 4xx question is answered by client errors, and the 5xx default
          // only applies when the question never says which errors it means.
          const askedClasses = new Set<number>();
          // A negated mention excludes the class rather than requesting it: "show 4xx errors, not 5xx" never
          // receives server-error rows.
          for (const m of normText(intent).matchAll(/\b([45])xx\b/g)) {
            const before = normText(intent).slice(Math.max(0, (m.index ?? 0) - 30), m.index ?? 0);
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
          const wanted = (i: number): boolean => {
            const st = statusOf(lines[i] ?? "");
            if (!st) return false;
            if (askedCodes.size) return askedCodes.has(st);
            if (askedClasses.size) return askedClasses.has(Math.floor(st / 100));
            return st >= 500 && st < 600;
          };
          // Endpoint scoping binds like subjects do elsewhere: a question naming a path is answered by that
          // path's rows whatever their status, and other endpoints' failures beside them are noise.
          const pathTerms = [...rescueTokens].filter(
            (q) =>
              !TYPE_WORDS.has(q) &&
              q.length > 2 &&
              !/^(error|errors|fail|failed|failure|request|requests|log|logs|endpoint|api)$/.test(q),
          );
          const rowToks = lines.map((l) => selectionTokenSet(stripA(l ?? "")));
          const hit = (i: number): boolean =>
            pathTerms.some((q) => rowToks[i]!.has(q) || (TOKEN_ALIASES[q] && rowToks[i]!.has(TOKEN_ALIASES[q]!)));
          const scoped = pathTerms.length > 0 && lines.some((_, i) => hit(i) && statusOf(lines[i] ?? "") >= 100);
          for (let i = 0; i < lines.length; i++) {
            if (statusOf(lines[i] ?? "") < 100) continue;
            // Scoped questions extract the endpoint's own rows whatever their status — a row of 200s answers
            // "is /api/pay erroring" honestly, where dropping them would invert the answer. Unscoped questions
            // extract the status-matching rows.
            if ((scoped && hit(i)) || (!scoped && wanted(i))) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          }
        }
      }
    }

    // Terraform plan output is diff structure the model reads as noise: the action comments (`# x will be
    // destroyed`) and the resource blocks beneath them are the answer to plan questions, and a heading alone
    // reads as an answer while carrying nothing. The asked action scopes which comments extract; each carries
    // its indented resource block, and the Plan summary line always travels.
    {
      const planWords =
        /\b(destroy|destroyed|create|created|plan|terraform|replace|replaced|update|updated|change|changed)\b/.test(
          normText(intent),
        );
      if (planWords) {
        // Shell captures carry terraform's colors: match on the ansi-stripped text, keep the original lines.
        const stripAnsi = (l: string): string => l.replace(/\x1b\[[0-9;]*m/g, "");
        const plain = lines.map((l) => stripAnsi(l ?? ""));
        // Replacement is destruction: terraform counts the delete half in the destroy summary, and "must be
        // replaced" is how a tainted resource says so — both phrasings answer a destroy question.
        const actionRe =
          /^\s*#\s+(\S[\w.-]*).*(?:will be (destroyed|created|updated|replaced|changed|read)|must be (replaced))\b/;
        const isComment = plain.map((l) => actionRe.exec(l));
        const commentCount = isComment.filter(Boolean).length;
        if (commentCount >= 1) {
          const wantsDestroy = /\bdestroy/.test(normText(intent)) && !/\b(creat|updat)/.test(normText(intent));
          const wantsCreate = /\bcreat/.test(normText(intent)) && !/\bdestroy/.test(normText(intent));
          const actionOf = (m: RegExpExecArray | null): string => (m ? (m[2] ?? m[3] ?? "") : "");
          for (let i = 0; i < lines.length; i++) {
            const m = isComment[i];
            if (!m) continue;
            const act = actionOf(m);
            if (wantsDestroy && act !== "destroyed" && act !== "replaced") continue;
            if (wantsCreate && act !== "created") continue;
            if (add(i, true)) structurallyAdded.add(i);
            // The indented block beneath the comment — the `-/+ resource` line and its attributes down to the
            // closing brace — is the detail of what happens to the resource; the comment alone is a locator.
            const baseInd = (plain[i] ?? "").length - (plain[i] ?? "").trimStart().length;
            for (let j = i + 1; j < lines.length && j <= i + 40; j++) {
              const t = plain[j] ?? "";
              if (!t.trim()) break;
              const ind = t.length - t.trimStart().length;
              if (actionRe.test(t)) break;
              if (ind <= baseInd && /^\s*[+#\-]/.test(t) === false && t.trim() !== "}") break;
              if (add(j, true)) structurallyAdded.add(j);
              if (t.trim() === "}") break;
            }
          }
          for (let i = 0; i < lines.length; i++) {
            if (/^Plan:\s*\d+ to add/.test((plain[i] ?? "").trim())) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          }
          // A plan that errored prints `Error:` blocks whose diagnostics are the answer to what happened —
          // partial actions beside them never tell the story alone, so the error and its indented detail
          // always travel when present.
          for (let i = 0; i < lines.length; i++) {
            if (!/^Error:/.test((plain[i] ?? "").trim())) continue;
            if (add(i, true)) structurallyAdded.add(i);
            for (let j = i + 1; j < lines.length && j <= i + 12; j++) {
              const t = plain[j] ?? "";
              if (!t.trim()) break;
              if (!/^\s+\S/.test(t)) break;
              if (add(j, true)) structurallyAdded.add(j);
            }
          }
        }
      }
    }

    // Failure-status rows answer failure questions whatever the table shape: a CrashLoopBackOff or Exited row
    // is evidence by its status vocabulary alone, and the frozen model scores these words as noise — it can
    // deliver one failing row beside another it dropped, which reads as authoritative while incomplete. Rows
    // carrying strong failure vocabulary are extracted for failure-flavored questions; negated or resolved
    // mentions are not failures, and the density gate keeps extraction meaningful.
    {
      // "Not running"/"not starting" is how ops questions phrase failure without failure vocabulary: "which
      // pods are not running" asks exactly for the failure rows. Inert infrastructure words stay out — the
      // density gate and subject scoping absorb the rare non-failure use.
      const failIntent =
        /\b(fail|failing|failed|failure|error|errors|crash|crashing|crashed|broke|broken|down|exited|stopped|unhealthy|restart|restarting)\b|\bnot\s+(running|starting|up|healthy|responding)\b/.test(
          normText(intent),
        );
      // Causal phrasing does not abstain — abstention is strictly worse than partial delivery: the model
      // nulls out on these shapes, and an empty verdict becomes "no relevant lines found" over output that
      // carries the failures, which is total information loss. Instead the extraction widens for causal
      // questions: the cause in operational output almost always sits in the lines adjacent to the failure
      // row, so those neighbors travel with it. Identification questions keep the rows alone.
      const causalPhrasing =
        /\b(why|what caused|what causes|what triggers|what triggered|what happened)\b|\bwhat broke\b(?=\s+\S)/.test(
          normText(intent),
        );
      if (failIntent) {
        // Case is meaningful per token: gradle and pytest print FAILED in capitals, docker-compose reports
        // lowercase `exited (1)`, and prose "failed" without operational casing stays out of the vocabulary.
        // Structured log vocabulary binds by shape, not prose: a `"level":"error"` jsonl row or `level=fatal`
        // pair is a failure row however the message reads, and the casing lottery never gets a vote.
        const strongFail =
          /\b(CrashLoopBackOff|ImagePullBackOff|ErrImagePull|OOMKilled|Evicted|BackOff|Failed\w*|FAILED|FAILURE|Error|ERROR|ERR|FAIL|Exited\s*\([1-9]\d*|exited\s*\([1-9]\d*|unhealthy|dead|fatal|FATAL)\b|\[(?:emerg|crit|alert)\]|\b[Pp]ermission denied\b|\btimed out\b|\bConnection refused\b|"level"\s*:\s*"(?:error|fatal|critical|panic)"|\blevel=(?:error|fatal|critical|panic)\b|^\s*[✕✗×]\s|^\s*●\s/;
        const negated =
          /\b(no|zero|without|resolved|fixed|cleared)\s+(errors?|failures?|crashes?)\b|^\s*0\s+(errors?|failures?)\b/i;
        // Lines the backtrace pass owns — an error line that actually carries a stack beneath it — are not
        // this pass's rows. Ownership requires the trace, not the keyword: a bare FATAL status line with no
        // frames following is a status row, and excluding it here while the backtrace gate sleeps on the
        // question's phrasing strands the only fatal error behind "no relevant lines found".
        const errorLine = (l: string): boolean =>
          /\b(FATAL|CRITICAL|panic:|panic\b|Exception|Traceback|crashed)\b/.test(l ?? "") ||
          /\bERROR\b.*\b(exception|failed|fatal|crash)/i.test(l ?? "");
        const frameAhead = (idx: number): boolean => {
          for (let j = idx + 1; j < lines.length && j <= idx + 4; j++) {
            const t = lines[j] ?? "";
            if (!t.trim()) return false;
            if (/^\s*(at |File "|\.\.\.|Caused by|During handling|Traceback|Suppressed:)/.test(t)) return true;
            if (!/^\s/.test(t)) return false;
          }
          return false;
        };
        // Shape-certified rows — a jsonl level field, a unicode failure mark, a bracketed severity — are
        // failure rows whatever their message text says: `level:error` with a message quoting "no errors"
        // from another operation is still an error row, and message-level negation can never void the level.
        // The FIRST severity field in a row is the row's own level: an info row quoting an error-level
        // payload inside its message keeps its own severity, because the embedded field is never first.
        // Level-flavored vocabulary therefore certifies only through the first field, never any later one.
        // A row's own severity is its SHALLOWEST unescaped level field: payload quoted inside a message is
        // backslash-escaped (`\"level\"`), which never certifies, and metadata nested deeper than the row's
        // own field loses to the shallower one. First-wins among equals.
        const ownLevel = (l: string): string => {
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
        };
        const firstLevelIsError = (l: string): boolean => /^(?:error|fatal|critical|panic)$/.test(ownLevel(l));
        const shapeCertified = (l: string): boolean =>
          firstLevelIsError(l) || /^\s*[✕✗×]\s|^\s*●\s|\[(?:emerg|crit|alert)\]/.test(l);
        const backtraceOwned = lines.map((l, i) => errorLine(l ?? "") && frameAhead(i));
        // When a row declares any level of its own, the level is decisive both ways: an error level certifies
        // however the message reads, and a non-error level suppresses keyword vocabulary in the message — the
        // row's own structure outranks its prose. Rows without level structure match keywords as before.
        // Negated-status questions ask for non-running rows whatever their failure flavor: a Pending or
        // ContainerCreating pod is exactly what "which pods are not running" asks about, though neither is
        // a failure. The lifecycle states join the row vocabulary only under that phrasing.
        const nonRunning = /\bnot\s+(running|up)\b/.test(normText(intent))
          ? /\b(Pending|ContainerCreating|Terminating|ImagePullBackOff|CrashLoopBackOff|ErrImagePull)\b/
          : null;
        const failRows = lines.map((l, i) => {
          const level = ownLevel(l ?? "");
          const failureRow =
            (level ? firstLevelIsError(l ?? "") : strongFail.test(l ?? "") || /^\s*[✕✗×]\s|^\s*●\s/.test(l ?? "")) ||
            (nonRunning?.test(l ?? "") ?? false);
          return failureRow && !(negated.test(l ?? "") && !shapeCertified(l ?? "")) && !backtraceOwned[i];
        });
        const count = failRows.filter(Boolean).length;
        // Sparse failure rows in a larger output are exactly the needle a failure question asks for; dense
        // failure output is already uniform evidence the other passes or the model cover.
        if (count >= 1 && count <= Math.max(4, lines.length / 3)) {
          // A subject-scoped question ("is search-api failing?") is answered by the subject's own row whatever
          // its status — Running included. Other services' failures beside it are noise at best, and without
          // the subject row the delivery inverts the answer. The subject rows join the extraction unconditionally.
          const subjectTerms = [...rescueTokens].filter(
            (q) =>
              !TYPE_WORDS.has(q) &&
              q.length > 2 &&
              !/^(fail|failing|failed|failure|error|errors|crash|crashing|crashed|broke|broken|down|exited|stopped|unhealthy|restart|restarting|running|starting|healthy|responding|pod|pods|container|containers|service|services|test|tests|build|job|jobs|task|tasks)$/.test(
                q,
              ),
          );
          const rowTokens = lines.map((l) => selectionTokenSet(l ?? ""));
          const subjectHit = (i: number): boolean =>
            subjectTerms.some(
              (q) => rowTokens[i]!.has(q) || (TOKEN_ALIASES[q] && rowTokens[i]!.has(TOKEN_ALIASES[q]!)),
            );
          const anySubjectRow = subjectTerms.length > 0 && lines.some((_, i) => subjectHit(i));
          for (let i = 0; i < lines.length; i++) {
            const wanted = failRows[i] || (anySubjectRow && subjectHit(i));
            if (!wanted) continue;
            if (add(i, true)) structurallyAdded.add(i);
            if (causalPhrasing) {
              for (const j of [i - 1, i + 1]) {
                if (j < 0 || j >= lines.length || !(lines[j] ?? "").trim()) continue;
                if (add(j, true)) structurallyAdded.add(j);
              }
            }
          }
          if (causalPhrasing) {
            // The cause does not always sit adjacent — a rejection or timeout explanation can be lines away
            // from the status row. Causal-connective vocabulary is precise enough to carry wherever it sits:
            // these words are how operational output says why, and a causal question is exactly their owner.
            const causeVocab =
              /\b(because|due to|caused by|root cause|reason:|misconfigur\w+|rejected|denied|timed? ?out|timeout|connection refused|unauthorized|forbidden|signature mismatch|out of memory|disk full|permission)\b/i;
            let carried = 0;
            for (let i = 0; i < lines.length && carried < 8; i++) {
              if (!causeVocab.test(lines[i] ?? "")) continue;
              if (add(i, true)) {
                structurallyAdded.add(i);
                carried++;
              }
            }
          }
        }
      }
    }

    // Crash and error backtraces answer causation questions through the error line and its stack: the noise
    // around them (heartbeat INFO lines) is exactly what the model over-selects or the null gate drowns in.
    // The error line plus its indented `at`-frames is deterministic structure — extract it when the question
    // asks what happened or why.
    {
      const causal =
        /\b(crash|crashed|cause|caused|error|fail|failed|failure|why|fatal|exception|panic|wrong|problem|issue|incident|outage)\b/.test(
          normText(intent),
        );
      if (causal) {
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          if (
            !/\b(FATAL|CRITICAL|panic:|panic\b|Exception|Traceback|crashed)\b/.test(l) &&
            !/\bERROR\b.*\b(exception|failed|fatal|crash)/i.test(l)
          )
            continue;
          add(i, true);
          // The stack belongs to its error line — and the cause is usually at the stack's far end: Python
          // prints source lines between its frames and the final `ValueError: msg` at column zero, Java nests
          // `Caused by:` chains. Frames continue while lines stay indented beneath the error, and unindented
          // exception lines (`Caused by`, `During handling`, a bare `\w+Error:`) continue the chain rather
          // than end it — a trace without its cause is precisely the wrong answer compressed.
          // Frame precision matters both ways: too loose and unrelated indented log records pose as frames —
          // a record naming the requested service can then satisfy the subject check and suppress the actual
          // cause. The shapes are exact: java frames start with `at`, python frames with `File "`, and a
          // python source line is admitted only as the single indented line right after its own `File` frame.
          let fileFrameOpen = false;
          for (let j = i + 1; j < lines.length && j <= i + 30; j++) {
            const t = lines[j] ?? "";
            if (!t.trim()) break;
            const chainLine =
              /^\s*(at |File "|\.\.\.|Caused by|During handling|Traceback|Suppressed:)/.test(t) ||
              /^\s*[\w.$]*?(Error|Exception|panic)\b/.test(t);
            if (chainLine) {
              add(j, true);
              fileFrameOpen = /^\s*File "/.test(t);
              continue;
            }
            // python underlines its source line with a marker row of carets and tildes: it belongs to the
            // frame and must neither end the scan nor consume the source line's slot.
            // Marker rows are carets and tildes only — tested on the trimmed line so overlapping whitespace
            // quantifiers never backtrack against caller-supplied tool text.
            if (/^[~^]+$/.test(t.trim())) {
              add(j, true);
              continue;
            }
            if (fileFrameOpen && /^\s+\S/.test(t)) {
              add(j, true);
              fileFrameOpen = false;
              continue;
            }
            break;
          }
        }
      }
    }

    // CSV tables are the SQL-table shape with commas: a header naming the columns, rows of values the model
    // reads as noise. When the header's columns or the question bind a row's cells, the matching rows plus the
    // header are the answer — without the header the values are unattributable, so the two travel together.
    {
      const nonEmpty = lines.filter((l) => (l ?? "").trim()).length;
      // Commas inside quoted fields are data, not delimiters: a row of quoted text otherwise inflates its
      // width past the header's and can replace the header in detection or match as a spurious extra column.
      const commaCount = (l: string) => {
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
      };
      const consistent = (() => {
        let best = 0;
        let bestCount = 0;
        for (const l of lines) {
          const c = commaCount(l ?? "");
          if (c >= 2) {
            if (c === best) bestCount++;
            else if (c > best || bestCount === 0) {
              if (c !== best) {
                best = c;
                bestCount = 1;
              }
            }
          }
        }
        return { width: best, count: bestCount };
      })();
      // Factoid lookups only: a causal or diagnostic question ("why is search-api failing?") is not answered
      // by the row it names — the row is context a compressed view must not pass off as the answer, so those
      // questions keep the fail-open contract while "what was the q3 revenue" style lookups extract.
      // Value-of-column questions are factoid however the column is flavored: "what is the failure count"
      // asks for a number in a cell, not an explanation, and treating it as diagnostic returns the header
      // without the requested count. The causal gate otherwise stays broad — missing a diagnostic question
      // compresses away context, while missing a factoid only fails open.
      const factoidValue =
        /\b(count|rate|number|total|amount|size|value|revenue|cost|price|usage|average|mean|median|max|min|sum)\b/.test(
          normText(intent),
        ) && /^\s*(what|which|how much|how many)\b/.test(normText(intent));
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
      const causalPhrasing =
        /\b(why|what caused|what causes|what triggers|what triggered|what happened|what broke)\b/.test(intentUnquoted);
      const causalQuestion =
        !(factoidValue && !causalPhrasing) &&
        /\b(why|cause|caused|causes|reason|failing|failed|failure|broken|wrong|problem|issue|trigger|triggered|outage|incident|down|unavailable|degraded|crash|crashed|alert|timeout|slow)\b/.test(
          intentUnquoted,
        );
      if (nonEmpty >= 4 && consistent.width >= 2 && consistent.count / nonEmpty >= 0.7 && !causalQuestion) {
        // the header is the first max-width line; rows matching the question's non-type tokens bind through it
        let headerIdx = -1;
        for (let i = 0; i < lines.length; i++) {
          if (commaCount(lines[i] ?? "") === consistent.width) {
            headerIdx = i;
            break;
          }
        }
        if (headerIdx >= 0) {
          const matched: number[] = [];
          for (let i = headerIdx + 1; i < lines.length; i++) {
            if (commaCount(lines[i] ?? "") !== consistent.width) continue;
            const lt = selectionTokenSet(lines[i]!);
            let overlap = 0;
            for (const q of rescueTokens) {
              if (TYPE_WORDS.has(q)) continue;
              if (lt.has(q) || (TOKEN_ALIASES[q] && lt.has(TOKEN_ALIASES[q]!))) overlap++;
            }
            if (overlap >= 1) matched.push(i);
          }
          // all-or-nothing like the SQL pass: a row count past the cap is left for fail-open rather than
          // delivered partial-as-if-whole, and no match at all means the structure is not the answer here.
          if (matched.length > 0 && matched.length <= 50) {
            add(headerIdx, true);
            for (const i of matched) add(i, true);
          }
        }
      }
    }

    // SQL result tables are pure structure the model has never learned: the column header carries the query's
    // semantics (expired_count for "how many expired ...") while the answer is a bare number with zero lexical
    // overlap, so the whole table scores as a confident null even with no noise present. When a dash-separated
    // header names the question's tokens, the rows beneath it are the answer — extract them deterministically.
    {
      for (let i = 1; i < lines.length - 1; i++) {
        if (!/^\s*-{2,}[-\s|+]*$/.test(lines[i]!)) continue;
        const header = lines[i - 1]!;
        if (!/\S/.test(header) || /^\s*-/.test(header)) continue;
        const ht = selectionTokenSet(header);
        let overlap = 0;
        for (const q of rescueTokens) {
          if (TYPE_WORDS.has(q)) continue;
          if (ht.has(q) || (TOKEN_ALIASES[q] && ht.has(TOKEN_ALIASES[q]!))) overlap++;
        }
        if (!overlap) continue;
        add(i - 1, true);
        add(i, true);
        // A silently truncated table is a wrong answer: count the rows before extracting anything, and a
        // table past the cap is left for the fail-open path rather than delivered partial-as-if-whole.
        let rowCount = 0;
        for (let j = i + 1; j < lines.length; j++) {
          if (!/\S/.test(lines[j]!) || /^\s*\(\d+ rows?\)/.test(lines[j]!)) break;
          rowCount++;
        }
        if (rowCount > 200) continue;
        for (let j = i + 1; j < lines.length; j++) {
          if (!/\S/.test(lines[j]!) || /^\s*\(\d+ rows?\)/.test(lines[j]!)) {
            if (/^\s*\(\d+ rows?\)/.test(lines[j]!)) add(j, true);
            break;
          }
          add(j, true);
        }
      }
    }

    // Pretty-printed JSON records answer through their fields, but the model scores the identity fields
    // (vendor, id, name) as hash noise while the requested value field scores on type — so a selected renewal
    // or amount arrives disembodied among identical decoys and the model cannot tell which record it belongs
    // to. Records are deterministic structure: complete any record a selected fragment lives in. Records are
    // small, the completion is additive, and an answer the model can attribute is never wrong-evidence.
    {
      const isField = lines.map((l) => /^\s*"[^"]+"\s*:/.test(l ?? ""));
      if (isField.some(Boolean)) {
        const indentOf2 = (l: string) => /^ */.exec(l)![0].length;
        for (const i of [...chosen]) {
          if (!isField[i]) continue;
          const ind = indentOf2(lines[i]!);
          let open = -1;
          for (let j = i - 1; j >= 0 && j >= i - 16; j--) {
            if (/^\s*\{/.test(lines[j]!) && indentOf2(lines[j]!) < ind) {
              open = j;
              break;
            }
          }
          if (open < 0) continue;
          const openInd = indentOf2(lines[open]!);
          let close = -1;
          for (let j = i + 1; j < lines.length && j <= open + 24; j++) {
            if (/^\s*\}/.test(lines[j]!) && indentOf2(lines[j]!) <= openInd) {
              close = j;
              break;
            }
          }
          if (close < 0 || close - open > 20) continue;
          for (let j = open + 1; j < close; j++) if (isField[j]) add(j, true);
        }
        // Completion bound every selected fragment to its record — including decoy records the lottery
        // selected beside the answer. Now that attribution exists, the cross-subject discipline can apply:
        // when at least one completed record carries the question's subject, records that carry none of it
        // are noise the model never needed. Removal is strictly conditional on a positive match surviving.
        const subjectTokens = [...rescueTokens].filter((q) => !TYPE_WORDS.has(q) && q.length > 3);
        if (subjectTokens.length) {
          const recordOf = new Map<number, number>();
          const members = new Map<number, number[]>();
          for (const i of [...chosen]) {
            if (!isField[i]) continue;
            const ind = indentOf2(lines[i]!);
            let open = -1;
            for (let j = i - 1; j >= 0 && j >= i - 16; j--) {
              if (/^\s*\{/.test(lines[j]!) && indentOf2(lines[j]!) < ind) {
                open = j;
                break;
              }
            }
            if (open < 0) continue;
            recordOf.set(i, open);
            if (!members.has(open)) members.set(open, []);
            members.get(open)!.push(i);
          }
          const recordMatches = new Map<number, boolean>();
          for (const [open, idxs] of members) {
            let match = false;
            for (const i of idxs) {
              const lt = selectionTokenSet(lines[i]!);
              for (const q of subjectTokens) {
                if (lt.has(q) || (TOKEN_ALIASES[q] && lt.has(TOKEN_ALIASES[q]!))) {
                  match = true;
                  break;
                }
              }
              if (match) break;
            }
            recordMatches.set(open, match);
          }
          // A record is stale when its status says so, not when it mentions stale things: "archived invoices"
          // in a notes field is content. Reuse the negation-aware status machinery rather than re-deriving it.
          // Scan the record region itself, not just the selected members: an unselected status line still
          // declares the record stale, and members-only scanning would miss exactly the line that matters.
          const recordSaysStaleAt = (open: number): boolean => {
            const openInd2 = indentOf2(lines[open]!);
            // Only the record's own fields declare it: a nested attachment's status ("inactive") belongs to the
            // attachment, so only lines at the record's direct field indentation count.
            let fieldInd = -1;
            for (let j = open + 1; j < lines.length && j <= open + 24; j++) {
              const ind = indentOf2(lines[j]!);
              if (/^\s*\}/.test(lines[j]!) && ind <= openInd2) break;
              if (fieldInd < 0 && isField[j]) fieldInd = ind;
              if (fieldInd >= 0 && ind !== fieldInd) continue;
              const m = /^\s*"status"\s*:\s*"([^"]+)"/i.exec(lines[j]!);
              if (m && staleRecordStatus(m[1]!)) return true;
            }
            return false;
          };
          const freshMatch = [...recordMatches.entries()].some(([open, match]) => match && !recordSaysStaleAt(open));
          if ([...recordMatches.values()].some(Boolean)) {
            for (const [open, match] of recordMatches) {
              const staleRecord = recordSaysStaleAt(open);
              // Non-matching records are noise beside a positive match, and stale records must not ride back in
              // through completion when a current record answers — the twin-evidence contracts the completion
              // pass would otherwise void.
              if (!match || (staleRecord && freshMatch)) {
                for (const i of members.get(open)!) remove(i);
              }
            }
          }
        }
      }
    }

    // Diff output binds hunks to their file: the model reads `@@` headers and plus-minus lines as uniform
    // noise, so a question about one file's changes nulls out or strands hunks without the file they belong
    // to. In diff-shaped output the block of the file the question names extracts whole — a partial diff is
    // not the answer to what changed.
    {
      const diffRe = /^diff --git a\/(\S+) b\/(\S+)/;
      const heads = lines.map((l, i) => (diffRe.test(l ?? "") ? i : -1)).filter((i) => i >= 0);
      if (heads.length >= 1) {
        // Binding is by basename token, never directory: naming src/auth.ts is a question about auth.ts, and
        // every sibling in src/ sharing the directory token is noise. Extensions and git-ref words carry no
        // distinguishing force — a file literally named main.ts is not what "git diff main" asks about.
        const fileTerms = [...rescueTokens].filter(
          (q) =>
            !TYPE_WORDS.has(q) &&
            q.length > 2 &&
            !/^(change|changes|changed|diff|diffs|file|files|code|what|whats|the|line|lines|ts|tsx|js|jsx|py|json|md|go|rs|java|rb|yaml|yml|toml|css|html|src|lib|app|test|tests|main|master|head|develop|trunk|origin|upstream)$/.test(
              q,
            ),
        );
        const intentText = normText(intent);
        for (let h = 0; h < heads.length; h++) {
          const start = heads[h]!;
          const end = h + 1 < heads.length ? heads[h + 1]! : lines.length;
          const m = diffRe.exec(lines[start] ?? "");
          // A rename binds both sides: the question names the file it knew, whichever side of the arrow that
          // name is on. A literal basename-with-extension mention beats every token exclusion — src/main.ts
          // really is a file named main — while a bare git-ref word never matches one.
          const basenames = m ? [m[1] ?? "", m[2] ?? ""].map((x) => x.split("/").pop() ?? "") : [""];
          const named =
            basenames.some(
              (b) =>
                b.length > 4 &&
                // Word characters alone break the literal: sentence punctuation after a filename is normal,
                // while the x of main.tsx is what proves a different file was meant.
                new RegExp(`${b.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\w)`).test(intentText),
            ) ||
            basenames.some((b) => {
              const basenameToks = selectionTokenSet(b);
              return fileTerms.some(
                (q) => basenameToks.has(q) || (TOKEN_ALIASES[q] && basenameToks.has(TOKEN_ALIASES[q]!)),
              );
            });
          if (!named) continue;
          // The block extracts whole, blank context lines included: a hunk's blank lines are its structure,
          // and a deletion of a horizontal rule is exactly the evidence the question asks for.
          for (let i = start; i < end; i++) {
            if (add(i, true)) structurallyAdded.add(i);
          }
        }
      }
    }

    // Git-log output binds a message to its commit header: the model reads the uniform hash lines as noise
    // and lifts the message alone, leaving the answer unattributable — "fix auth timeout" with no commit it
    // belongs to. In commit-shaped output every chosen line inside a commit block drags its block's header
    // along, the same binding discipline the diagnostic pass gives file labels.
    {
      const commitRe = /^commit\s+[0-9a-f]{7,40}\b/;
      const headers = lines.map((l, i) => (commitRe.test(l ?? "") ? i : -1)).filter((i) => i >= 0);
      if (headers.length >= 2) {
        const headerOf = new Array<number>(lines.length).fill(-1);
        let cur = -1;
        for (let i = 0; i < lines.length; i++) {
          if (commitRe.test(lines[i] ?? "")) cur = i;
          headerOf[i] = cur;
        }
        for (const i of [...chosen]) {
          const h = headerOf[i]!;
          if (h >= 0 && h !== i && add(h, true)) structurallyAdded.add(h);
        }
      }
    }

    // Build output announces errors as `ERROR in <path>` blocks whose decisive detail is the continuation
    // lines beneath the header — the model keeps the headers but drops `TS2304: ...` detail lines, delivering
    // an incomplete error list as if complete. Extract each block whole, plus the compiler's own summary.
    {
      const errIntent =
        /\b(error|errors|fail|failing|failed|failure|broke|broken|wrong|problem|problems|issue|issues)\b/.test(
          normText(intent),
        );
      const heads: number[] = [];
      lines.forEach((l, i) => {
        if (/^ERROR in\s+\S/.test(l ?? "") || /^\s*(FAIL|Failed)\s+\S.*\s-\s/.test(l ?? "")) heads.push(i);
      });
      if (errIntent && heads.length >= 1 && heads.length <= 30) {
        for (const h of heads) {
          if (add(h, true)) structurallyAdded.add(h);
          for (let j = h + 1; j < lines.length && j < h + 7; j++) {
            const l = lines[j] ?? "";
            if (!l.trim() || /^ERROR in\s/.test(l) || /^\s*(FAIL|Failed)\s+\S.*\s-\s/.test(l)) break;
            if (l.trim().length > 2) {
              if (add(j, true)) structurallyAdded.add(j);
            }
          }
        }
        lines.forEach((l, i) => {
          if (
            /\bcompiled with\s+\d+\s+errors?\b|\bBUILD FAILED\b|\b\d+\s+errors?\s+and\s+\d+\s+warnings?\b/i.test(
              l ?? "",
            )
          ) {
            if (add(i, true)) structurallyAdded.add(i);
          }
        });
      }
    }

    // Curl verbose output reports the response status as `< HTTP/2 429` — shape vocabulary, not prose. For
    // failure questions the 4xx/5xx status line is the decisive evidence, with rate-limit headers its cause.
    {
      const failIntent3 =
        /\b(fail|failing|failed|failure|error|errors|erroring|broke|broken|down|wrong|problem|refused|timeout|denied|rejecting|limited|throttled)\b/.test(
          normText(intent),
        );
      if (failIntent3) {
        lines.forEach((l, i) => {
          if (/^<\s+HTTP\/[\d.]+\s+[45]\d\d\b/.test(l ?? "")) {
            if (add(i, true)) structurallyAdded.add(i);
          } else if (
            /^<\s+(retry-after|x-ratelimit-remaining|x-ratelimit-limit|www-authenticate):/i.test(l ?? "") &&
            [...chosen].some((j) => j < i)
          ) {
            if (add(i, true)) structurallyAdded.add(i);
          }
        });
      }
    }

    // Extremum questions over columnar tables — "which process uses the most memory", "which filesystem is
    // fullest" — are computations, not matches: the model cannot rank rows, so every row scores as uniform
    // noise and the output fails open at exactly the sizes where compression matters most. When the question's
    // resource noun names exactly one numeric column unambiguously, the extreme row plus the header extract.
    {
      const norm = normText(intent);
      const m = norm.match(
        /\b(most|highest|largest|biggest|fullest|least|lowest|smallest|fewest|running out|eating|hogging|heaviest|using all|consuming)\b/,
      );
      if (m) {
        const wantMax =
          /^(most|highest|largest|biggest|fullest|running out|eating|hogging|heaviest|using all|using the|consuming|hogging all)$/.test(
            m[1]!,
          );
        const colVocab: Array<[RegExp, RegExp]> = [
          [/\b(memory|mem|ram)\b/, /^(%mem|rss|vsz|mem|memory(\(bytes\))?)$/i],
          [/\bcpu\b/, /^(%cpu|cpu(\(cores\))?)$/i],
          [/\b(full|fullest|space|disk|usage|capacity|storage)\b/, /^(i?use%|i?used|capacity|usage|util%?)$/i],
          [/\binode/, /^(iuse%|iused|inodes)$/i],
          [/\b(write|writing|writes)\b/, /^(kb_wrtn\/s|wrtn\/s|w\/s|write\/s|writes)$/i],
          [/\b(read|reading|reads)\b/, /^(kb_read\/s|read\/s|r\/s|reads)$/i],
          [/\b(throughput|io|iops|tps|transactions|busy|busiest|active)\b/, /^(tps|iops|%util|util)$/i],
          [/\b(restart|restarts|restarting|crash|crashes|crashloop)\b/, /^(restarts?|crash(es)?|count)$/i],
        ];
        // The extremum's target is the resource the question ranks by — the noun nearest after the
        // extremum word. "Which process uses the most CPU and how much memory" ranks by cpu; memory is
        // only additional information, however the vocabulary array happens to be ordered.
        const extPos = norm.indexOf(m[1]!);
        let hit: [RegExp, RegExp] | undefined;
        let hitPos = Infinity;
        for (const entry of colVocab) {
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
        if (hit) {
          const colRe = hit[1];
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
          if (headerIdx >= 0) {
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
              const relativeQ =
                /\b(running out|full|fullest|usage|utilization|utilised|utilized|capacity|space|consumed)\b/.test(norm);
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
                        (new RegExp("\\b" + cn + "s?\\b").test(norm) ||
                          (cn === "mem" && /\b(memory|ram)\b/.test(norm))),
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
            if (targetCols.length === 1) {
              const tc = targetCols[0]!;
              // Tables are contiguous blocks: the first line that diverges from the column shape after the
              // rows have started ends the table — otherwise trailing prose noise sharing the column count
              // poisons the parse-ratio guard and the extraction never fires.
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
                if (isNaN(baseNum)) {
                  if (rows.length) break;
                  continue;
                }
                const sfx = (suffixed[2] ?? "").toLowerCase();
                const scale =
                  sfx === "m" || sfx === "milli" || sfx === "u"
                    ? 0.001
                    : sfx === "k" || sfx === "ki"
                      ? 1e3
                      : sfx === "mi"
                        ? 1e6
                        : sfx === "g" || sfx === "gi"
                          ? 1e9
                          : sfx === "t" || sfx === "ti"
                            ? 1e12
                            : 1;
                rows.push([baseNum * scale, i]);
              }
              // Whitespace-aligned tables with multi-word headers — docker stats prints `CPU %` as two
              // tokens — shift every later row token out of the split-index frame, so the count scan
              // finds nothing. Positions never drift: the value a column names sits beneath its header
              // span however many words the header carries. Retried only when the index scan came up
              // empty, so the single-word tables that already parse keep their exact behavior.
              if (rows.length === 0) {
                const hdr = lines[headerIdx] ?? "";
                const hdrToks = [...hdr.matchAll(/\S+/g)].map((mm) => ({
                  t: mm[0],
                  a: mm.index ?? 0,
                  b: (mm.index ?? 0) + mm[0].length,
                }));
                // The same ratio preference the index scan applies: df prints Use% beside Used, and
                // the normalized percent column is the answer to a relative extremum whichever way the
                // row is parsed.
                // The positional scan ranks the SAME column the index scan decided — re-deriving the
                // choice here would let a different percentage win just because the parse path changed.
                const decided = (cols[tc] ?? "").toLowerCase();
                const target = hdrToks.filter((ht) => ht.t.toLowerCase() === decided);
                if (target.length >= 1) {
                  const span = target[0]!;
                  for (let i = headerIdx + 1; i < lines.length; i++) {
                    const raw = lines[i] ?? "";
                    if (!raw.trim()) {
                      if (rows.length) break;
                      continue;
                    }
                    const rt = [...raw.matchAll(/\S+/g)].map((mm) => ({
                      t: mm[0],
                      a: mm.index ?? 0,
                      b: (mm.index ?? 0) + mm[0].length,
                    }));
                    if (rt.length < 2) {
                      if (rows.length) break;
                      continue;
                    }
                    const over = rt.find((c) => c.a < span.b && c.b > span.a);
                    const cell = (over?.t ?? "").trim();
                    if (!cell || cell === "-") {
                      if (!cell && rows.length) break;
                      continue;
                    }
                    // Size suffixes scale the value — du and ls print 500M beside 2.1G, and
                    // comparing the bare mantissas ranks the smaller unit first.
                    const suffM = cell.match(/^([\d.,]+)([KMGTP])?B?[%$]?$/i);
                    if (!suffM) {
                      if (rows.length) break;
                      continue;
                    }
                    const mult = { K: 1e3, M: 1e6, G: 1e9, T: 1e12, P: 1e15 } as Record<string, number>;
                    const v =
                      parseFloat((suffM[1] ?? "").replace(/,/g, "")) *
                      (suffM[2] ? (mult[suffM[2].toUpperCase()] ?? 1) : 1);
                    if (isNaN(v) || !/^[\d.,%]+[KMGTP]?B?[%$]?$/i.test(cell)) {
                      if (rows.length) break;
                      continue;
                    }
                    rows.push([v, i]);
                  }
                }
              }
              // Namespace- and scope-specific questions rank within the rows that mention their scope —
              // "which pod in production restarts the most" over kubectl -A is not answered by another
              // namespace's winner however high its count.
              const extStop = new Set([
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
              const extScope = norm.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !extStop.has(w));
              if (extScope.length) {
                const scoped = rows.filter(([, i]) => {
                  const low = (lines[i] ?? "").toLowerCase();
                  return extScope.some((w) => low.includes(w));
                });
                if (scoped.length) ((rows.length = 0), rows.push(...scoped));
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
                  if (add(headerIdx, true)) structurallyAdded.add(headerIdx);
                  for (const i of winners) {
                    if (add(i, true)) structurallyAdded.add(i);
                  }
                }
              }
            }
          }
        }
      }
    }

    // Permission questions name a file whose answer is its `ls -l` row — mode bits, owner and group in one
    // line. The uniform rows score as noise; bind the named file's row like git-diff blocks bind basenames.
    {
      const permRows = lines
        .map((l, i) => (/^[drwxlst-]{10}\s+\d/.test((l ?? "").trim()) || /^[drwxlst-]{10}\s/.test(l ?? "") ? i : -1))
        .filter((i) => i >= 0);
      if (permRows.length >= 1) {
        // Names match the raw question text — normalizing splits underscored names like api_token.env —
        // and a row qualifies only when the name is its whole final token or ends at a token boundary:
        // secrets.env.bak is never evidence about secrets.env.
        const qfiles = (intent + " " + args)
          .toLowerCase()
          .match(/\b[\w.-]+\.(?:env|sh|yaml|yml|json|pem|key|conf|cfg|ini|txt|log|ts|js|py)\b/g);
        for (const f of new Set(qfiles ?? [])) {
          const boundary = new RegExp(` ${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(\\s|$)`);
          const hits = permRows.filter((i) => {
            const toks = (lines[i] ?? "").trim().split(/\s+/);
            return (toks[toks.length - 1] ?? "").toLowerCase() === f || boundary.test((lines[i] ?? "").toLowerCase());
          });
          if (hits.length >= 1 && hits.length <= 3) {
            for (const i of hits) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          }
        }
      }
    }

    // Ansible reports failures twice — `failed: [host]` task rows and the recap's `failed=N` counts — and
    // healthy rows carry `failed=0`, so the count digits cannot certify by themselves. Failure questions
    // extract the failing task rows plus exactly the recap rows whose failed count is nonzero.
    {
      const failIntent4 = /\b(fail|failing|failed|failure|error|errors|broke|broken|wrong)\b/.test(normText(intent));
      if (failIntent4) {
        let anyFail = false;
        lines.forEach((l, i) => {
          if (/\bfailed\s*:\s*\[\S+\]/.test(l ?? "")) {
            if (add(i, true)) structurallyAdded.add(i);
            anyFail = true;
          } else if (/\bfailed=[1-9]/.test(l ?? "") && /\bok=\d+/.test(l ?? "")) {
            if (add(i, true)) structurallyAdded.add(i);
            anyFail = true;
          }
        });
        if (anyFail) {
          lines.forEach((l, i) => {
            if (/^\s*PLAY RECAP/.test(l ?? "")) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          });
        }
      }
    }

    // systemctl status answers running questions in the `Active:` line — `failed (Result: exit-code)` is the
    // decisive evidence whatever the unit's name. The dot-header and Main PID rows carry the identity.
    {
      const statusish = /\b(running|up|down|status|state|active|alive|healthy)\b/.test(normText(intent));
      if (statusish) {
        // `systemctl status` can print several unit blocks; the question names the one it asks about.
        // A named service extracts only its own block — the first block's Active line is never evidence
        // for a different unit — and an unnamed question extracts every block.
        const dots = lines
          // Under LC_ALL=C systemctl prints `*` for the unit mark, colliding with markdown bullets; the
          // certificate is structural instead — a real unit header is followed within a few lines by the
          // indented Loaded:/Active: status lines no bullet list carries.
          .map((l, i) => {
            const unitHead =
              /^\s*\S\s+\S+\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)\b/;
            if (!unitHead.test(l ?? "")) return -1;
            for (let j = i + 1; j < Math.min(lines.length, i + 6); j++) {
              if (/^\s{2,}(Active:|Loaded:|Main PID:)/.test(lines[j] ?? "")) return i;
              if (unitHead.test(lines[j] ?? "")) break;
            }
            return -1;
          })
          .filter((i) => i >= 0);
        if (dots.length) {
          const qnames = new Set(
            ((intent + " " + args).toLowerCase().match(/\b[a-z][\w-]*(?:\.service)?\b/g) ?? []).map((w) =>
              w.replace(/\.service$/, ""),
            ),
          );
          const blockName = (i: number): string =>
            ((lines[i] ?? "").match(/^\s*\S\s+(\S+)/)?.[1] ?? "")
              .toLowerCase()
              .replace(/\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)$/, "");
          // Instance units — getty@tty1.service — answer to their base name, and a bare question word can
          // collide across unit types: "getty" matches both getty@tty1.service and getty.target. Match on
          // the base, then prefer the type the question named; a still-ambiguous question keeps every
          // matching block rather than dropping the asked one.
          const blockBase = (i: number): string => blockName(i).replace(/@.*$/, "");
          const blockType = (i: number): string =>
            (lines[i] ?? "").match(
              /\.((service|timer|socket|target|mount|path|slice|scope|device|swap|automount))\b/,
            )?.[1] ?? "";
          let named = dots.filter((i) => qnames.has(blockName(i)) || qnames.has(blockBase(i)));
          if (named.length > 1) {
            const qtype =
              (intent + " " + args)
                .toLowerCase()
                .match(/\b(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)s?\b/)?.[1] ?? "";
            if (qtype) {
              const typed = named.filter((i) => blockType(i) === qtype);
              if (typed.length) named = typed;
            }
          }
          const use = named.length ? named : dots;
          for (const dot of use) {
            for (let i = dot; i < Math.min(lines.length, dot + 8); i++) {
              // A short block must not bleed into the next unit: any fresh unit header — active ● or
              // inactive ○ — ends the scan, or the next unit's Active line would arrive orphaned under
              // this service's name with its own header dropped.
              if (
                i > dot &&
                /^\s*\S\s+\S+\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)\b/.test(
                  lines[i] ?? "",
                )
              )
                break;
              if (
                /^\s*\S\s+\S+\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)\b/.test(
                  lines[i] ?? "",
                ) ||
                /^\s+(Active:|Main PID:|Loaded:)/.test(lines[i] ?? "")
              ) {
                if (add(i, true)) structurallyAdded.add(i);
              }
            }
          }
          // When the question names its unit, status lines inside OTHER units' blocks are contradiction-
          // risk noise however they were selected: an `Active: active` line belonging to a neighbor reads
          // as the answer under the asked unit's name. Strip them; the named block's own lines stay.
          if (named.length) {
            const unitRe = /^\s*\S\s+\S+\.(service|timer|socket|target|mount|path|slice|scope|device|swap|automount)\b/;
            const foreign = new Set<number>();
            for (const d of dots) {
              if (use.includes(d)) continue;
              for (let i = d; i < Math.min(lines.length, d + 8); i++) {
                if (i > d && unitRe.test(lines[i] ?? "")) break;
                foreign.add(i);
              }
            }
            for (const i of [...chosen]) {
              if (
                foreign.has(i) &&
                /^\s+(Active:|Main PID:|Loaded:)/.test(lines[i] ?? "") &&
                !structurallyAdded.has(i)
              ) {
                chosen.delete(i);
              }
            }
          }
        }
      }
    }

    // Duration questions over timed log rows — "what was the slowest query" — are extrema over an inline
    // numeric field rather than a table column. Rows sharing a `duration: N ms` shape rank deterministically.
    {
      const norm = normText(intent);
      if (
        /\b(slowest|fastest|longest|shortest)\b/.test(norm) &&
        /(quer\w*|duration|latency|requests?|operations?|took|time)/.test(norm)
      ) {
        const wantMax = /\b(slowest|longest)\b/.test(norm);
        const allRows: Array<[number, number]> = [];
        lines.forEach((l, i) => {
          const m =
            (l ?? "").match(/\bduration:\s*([\d.]+)\s*ms\b/i) ?? (l ?? "").match(/"durationMillis"\s*:\s*([\d.]+)/);
          if (m) allRows.push([parseFloat(m[1]!), i]);
        });
        // "Slowest query against orders" ranks within the rows that mention orders — the overall winner
        // from another table is not the answer, and certifying it omits the real one.
        const scopeStop = new Set([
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
        const scopeWords = norm.split(/[^a-z]+/).filter((w) => w.length >= 4 && !scopeStop.has(w));
        let rows = allRows;
        if (scopeWords.length) {
          const scoped = allRows.filter(([, i]) => {
            const low = (lines[i] ?? "").toLowerCase();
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
              if (add(i, true)) structurallyAdded.add(i);
            }
          }
        }
      }
    }

    // Certificate expiry questions answer in the `Not After` line — the validity window's end is the
    // expiry whatever the subject or issuer. Rows declaring their own end-of-validity extract.
    {
      // Validity has a direction: expiry questions answer in `Not After`, inception questions in
      // `Not Before` — sending the end date when the start was asked is the wrong fact, not compression.
      if (/\b(expire|expires|expiring|expiry|expiration|valid|validity|renew)\b/.test(normText(intent))) {
        const startish =
          /\b(become|becomes|became|start|starts|started|begin|begins|began|from|issued|effective|since)\b/.test(
            normText(intent),
          );
        const endish = /\b(expire|expires|expiring|expiry|expiration|renew|end|ends|until)\b/.test(normText(intent));
        lines.forEach((l, i) => {
          const isEnd =
            /\bNot After\s*:/.test(l ?? "") || /\b(valid until|expires?|expiration)\s*[:=]\s*\S/i.test(l ?? "");
          const isStart =
            /\bNot Before\s*:/.test(l ?? "") || /\b(valid from|issued on|effective)\s*[:=]\s*\S/i.test(l ?? "");
          const want = (isEnd && (endish || !startish)) || (isStart && (startish || !endish));
          if ((isEnd || isStart) && want) {
            if (add(i, true)) structurallyAdded.add(i);
          }
        });
      }
    }

    // dns resolution questions answer in the ANSWER SECTION — the question section echoes the query, the
    // answer section carries the records. Resolution intent extracts the answer rows and their header.
    {
      if (/\b(resolve|resolves|resolving|resolution|ip|address|lookup|dns|point)\b/.test(normText(intent))) {
        const ans = lines.findIndex((l) => /^\s*;;\s*ANSWER SECTION/.test(l ?? ""));
        if (ans >= 0) {
          if (add(ans, true)) structurallyAdded.add(ans);
          for (let i = ans + 1; i < Math.min(lines.length, ans + 12); i++) {
            const l = lines[i] ?? "";
            if (!l.trim() || /^\s*;;/.test(l)) break;
            if (/\bIN\s+(A|AAAA|CNAME|MX|TXT|NS|SOA|PTR|SRV)\b/.test(l)) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          }
        }
      }
    }

    // Severity questions read severity words as the answer — "what critical events happened" binds rows
    // declaring emergency/critical/fatal severity, however the surrounding log line is phrased.
    {
      const sevQ = normText(intent).match(/\b(critical|crit|emergency|emerg|fatal|panic|severe|severity)\b/);
      if (sevQ) {
        const word = sevQ[1]!;
        // Criticality is a family, not a literal: a question about critical events binds rows declaring
        // any high-severity level — emergency, fatal, panic — since the word "critical" itself rarely
        // appears in the rows that are its answer.
        const sevRe = /\b(emerg|emergency|crit|critical|fatal|panic|alert)\b/i;
        lines.forEach((l, i) => {
          if (sevRe.test(l ?? "")) {
            if (add(i, true)) structurallyAdded.add(i);
          }
        });
      }
    }

    // Slow-query logs tag their rows — `"msg":"Slow query"` in jsonl, `slow query` markers in text — and a
    // question about slow queries or operations binds exactly the tagged rows.
    {
      // The question must actually be about slow queries or operations — "why is the API slow" names no
      // query family and must not bind these rows, but word order carries nothing: "why is the invoices
      // query slow" is exactly the question these rows answer. And the mention must not be exculpatory:
      // "queries are fine" clears the queries of suspicion, so the slow rows stop being the answer.
      const qi = normText(intent);
      const exculpatory =
        /(quer\w*|operations?|statements?)\s+(\w+\s+){0,2}(are|were|look|seem|is)?\s*(fine|healthy|ok|okay|normal|fast|good|performant)\b/.test(
          qi,
        );
      if (!exculpatory && /\bslow\w*\b/.test(qi) && /\bquer\w*|\boperations?\b|\bstatements?\b/.test(qi)) {
        lines.forEach((l, i) => {
          if (/"msg"\s*:\s*"Slow query"/i.test(l ?? "") || /\bslow query\b/i.test(l ?? "")) {
            if (add(i, true)) structurallyAdded.add(i);
          }
        });
      }
    }

    // Diffstat rows — ` src/payments.ts | 45 +++-` — are the file-change evidence for questions about what
    // a commit touched: path, bar magnitude and the summary line together. Uniform rows score as noise.
    {
      if (
        /\b(files?|changed|changes|modified|touched|edited)\b/.test(normText(intent)) &&
        /\b(commits?|changes?|pr|patch|diff)\b/.test(normText(intent))
      ) {
        // `git log --stat` carries several commits: a diffstat row without its commit header is evidence
        // with no attribution — which commit touched the file is exactly the question. Rows extract inside
        // their owning commit's block with the header attached; latest-commit questions scope to the first.
        // Git colors commit headers too, so ownership reads the ansi-stripped text like the row shapes do.
        const commitHeads = lines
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
        lines.forEach((l, i) => {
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
            if (add(i, true)) structurallyAdded.add(i);
            anyStat = true;
            const h = ownerOf(i);
            if (h >= 0) {
              if (add(h, true)) structurallyAdded.add(h);
            }
          }
        });
        if (anyStat) {
          lines.forEach((l, i) => {
            if (/^\s*\d+ files? changed\b/.test(l ?? "")) {
              if (add(i, true)) structurallyAdded.add(i);
              const h = ownerOf(i);
              if (h >= 0) {
                if (add(h, true)) structurallyAdded.add(h);
              }
            }
          });
        }
      }
    }

    // docker inspect answers live deep inside one object of a JSON array: the restart policy of the worker
    // container sits under HostConfig in the object whose Name is worker, and the same keys in sibling
    // containers are decoys. Segment the top-level objects by brace depth; when the question names exactly
    // one of them, its key-path lines bind inside that object's range and nowhere else. Anything ambiguous
    // — no named object, several matches, no matching key — leaves the output untouched.
    {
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
      const objStarts: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        if (depthOf[i] === 1 && /^\s*\{\s*$/.test(lines[i] ?? "")) objStarts.push(i);
      }
      if (objStarts.length >= 1 && objStarts.length <= 20) {
        // Object-closing lines still start inside the object — depth one above the array — so the end is
        // the first depth-2 close after the start, not a depth-1 line that would never exist.
        const objEnd = (start: number): number => {
          for (let i = start + 1; i < lines.length; i++) {
            if (depthOf[i] === 2 && /^\s*\},?\s*$/.test(lines[i] ?? "")) return i;
          }
          return lines.length - 1;
        };
        const named: Array<[number, number]> = [];
        for (const st of objStarts) {
          const en = objEnd(st);
          let name = "";
          for (let i = st; i <= en; i++) {
            const m = (lines[i] ?? "").match(/"Name"\s*:\s*"\/?([\w.-]+)"/);
            if (m) {
              name = m[1]!.toLowerCase();
              break;
            }
          }
          // Names match the raw question — normalizing strips hyphens, turning worker-1 into worker and
          // binding the wrong sibling container. Hyphenated words carry their own boundaries here.
          const rawQ = (intent + " " + args).toLowerCase();
          if (name && new RegExp(`(^|[^\\w-])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`).test(rawQ)) {
            named.push([st, en]);
          }
        }
        if (named.length === 1) {
          const [st, en] = named[0]!;
          const stopwords = new Set([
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
          const qw = normText(intent)
            .split(/[^a-z]+/)
            .filter((w) => w.length >= 3 && !stopwords.has(w));
          // Keys hide anywhere in the line — inline objects carry `"HostConfig": { "RestartPolicy": ...`
          // on one row — so every key occurrence in the line is a candidate, not just the leading one.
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
                keyWords.some(
                  (k) => k === w || (w.length >= 4 && k.startsWith(w)) || (k.length >= 4 && w.startsWith(k)),
                ),
              )
            ) {
              keyLines.push(i);
            }
          }
          if (keyLines.length >= 1 && keyLines.length <= 8) {
            for (let i = st; i <= en; i++) {
              if (/"Name"\s*:/.test(lines[i] ?? "")) {
                if (add(i, true)) structurallyAdded.add(i);
                break;
              }
            }
            for (const i of keyLines) {
              if (add(i, true)) structurallyAdded.add(i);
              // object-valued keys carry their nested values — a policy is its Name inside the braces
              if (/\{\s*$/.test(lines[i] ?? "")) {
                const d0 = depthOf[i] ?? 0;
                for (let j = i + 1; j <= Math.min(en, i + 8); j++) {
                  if (add(j, true)) structurallyAdded.add(j);
                  if (depthOf[j] === d0 + 1 && /\}/.test(lines[j] ?? "")) break;
                }
              }
            }
          }
        }
      }
    }

    // Vulnerability reports bind severity to the package block above it — `lodash <=4.17.20` then
    // `Severity: high` — and a severity question without the package name is an answer with no subject.
    // High-severity blocks extract with their header; the report's own count summary rides along.
    {
      const vsec = /\b(vulnerab|severity|securit|cve|advisor|exploit)\w*/.test(normText(intent));
      if (vsec) {
        const sevRows: number[] = [];
        lines.forEach((l, i) => {
          if (/^\s*Severity:\s*(high|critical)\b/i.test(l ?? "")) sevRows.push(i);
        });
        // pip-audit tables carry no Severity column — the CVE identifier itself certifies the row.
        if (!sevRows.length) {
          lines.forEach((l, i) => {
            if (/\bCVE-\d{4}-\d{4,7}\b/.test(l ?? "")) sevRows.push(i);
          });
        }
        if (sevRows.length >= 1 && sevRows.length <= 10) {
          for (const sr of sevRows) {
            for (let j = Math.max(0, sr - 2); j <= Math.min(lines.length - 1, sr + 2); j++) {
              if ((lines[j] ?? "").trim().length > 2) {
                if (add(j, true)) structurallyAdded.add(j);
              }
            }
          }
          lines.forEach((l, i) => {
            if (/^\s*\d+ vulnerabilities?\s*\(/.test(l ?? "")) {
              if (add(i, true)) structurallyAdded.add(i);
            }
          });
        }
      }
    }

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
    {
      const normQ2 = normText(intent);
      let ctHeader = -1;
      let ctCols: string[] = [];
      for (let i = 0; i < Math.min(lines.length, 10); i++) {
        const parts = (lines[i] ?? "").trim().split(/\s{1,}/);
        if (parts.length >= 3 && parts.every((c) => /^[a-z\/_%]+$/i.test(c)) && !/\d/.test(lines[i] ?? "")) {
          ctHeader = i;
          ctCols = parts.map((c) => c.toLowerCase());
          break;
        }
      }
      if (ctHeader >= 0) {
        const rowHits: number[] = [];
        for (let i = ctHeader + 1; i < lines.length; i++) {
          const lm = (lines[i] ?? "").match(/^\s*([A-Za-z]+):\s+\d/);
          if (!lm) {
            if (rowHits.length) break;
            continue;
          }
          const label = lm[1]!.toLowerCase();
          const labelHit =
            normQ2.includes(label) ||
            (label === "mem" && /\bmemory\b/.test(normQ2)) ||
            (label === "mem" && /\bram\b/.test(normQ2));
          const colHit = ctCols.some(
            (c) => c.length >= 4 && new RegExp("\\b" + c.replace(/[^a-z]/g, "") + "\\b").test(normQ2),
          );
          if (labelHit && colHit) rowHits.push(i);
        }
        if (rowHits.length) {
          chosen.add(ctHeader);
          for (const ri of rowHits) chosen.add(ri);
          for (const ri of rowHits) structurallyAdded.add(ri);
          structurallyAdded.add(ctHeader);
        }
      }
    }

    // Interface blocks indent their addresses beneath the interface header — ip addr groups `inet`
    // rows under `N: eth0:` — so a question naming the interface extracts its header and address rows
    // without the noise of every other interface.
    {
      const normQ3 = normText(intent);
      const ifHits: number[] = [];
      let curHeader = -1;
      let curNamed = false;
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i] ?? "";
        const hm = l.match(/^\d+:\s+([A-Za-z0-9._-]+(?:@if\d+)?):\s+</);
        if (hm) {
          curHeader = i;
          // Peer-linked interfaces print the link index in the header — eth0@if17 — but the question
          // names the interface alone, so the base name is what binds.
          curNamed = normQ3.includes(hm[1]!.toLowerCase().split("@")[0]!);
          if (curNamed) ifHits.push(i);
          continue;
        }
        if (curNamed && curHeader >= 0 && /^\s+inet6?\s+\S+/.test(l)) ifHits.push(i);
      }
      if (ifHits.length) {
        for (const ri of ifHits) {
          chosen.add(ri);
          structurallyAdded.add(ri);
        }
      }
    }

    // Exit-status rows are the answer to any failure question whatever tool printed them — cron's
    // CMDEND lines, wrapper scripts, supervision logs all end in `exit code N`. Success rows never
    // bind because a zero exit is not a failure, so the nonzero shape is the whole contract.
    {
      const normQ4 = normText(intent);
      if (/\b(fail|failed|fails|failure|failures|error|errors|crash|crashed)\b/.test(normQ4)) {
        const exitHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (
            /\bexit(ing)?\s+(code|status)?\s*[1-9]\d*\b/.test(lines[i] ?? "") ||
            /\bexit code [1-9]/.test(lines[i] ?? "")
          ) {
            exitHits.push(i);
          }
        }
        // A question that names its subject — "did the backup fail" — is not answered by another
        // job's nonzero exit: unscoped rows would certify a failure the evidence does not support
        // while the subject's own outcome stays invisible. Rows must mention a content word or the
        // pass stays silent and the question falls through to the model.
        const failStop = new Set([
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
        const scopeWords = normQ4.split(/[^a-z0-9]+/).filter((w) => w.length >= 4 && !failStop.has(w));
        const scopedHits = scopeWords.length
          ? exitHits.filter((i) => {
              const low = (lines[i] ?? "").toLowerCase();
              return scopeWords.some((w) => low.includes(w));
            })
          : exitHits;
        if (scopedHits.length >= 1 && scopedHits.length <= 20) {
          for (const ri of scopedHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Presence questions about a named process — "is node running" — are answered by the ps rows that
    // name it. The name comes from the raw question so compound names survive normalization, and rows
    // must look like process-list entries so prose mentions never impersonate evidence.
    {
      const pm =
        intent.match(
          /\b(?:is|are|was|were)\s+(?:there\s+)?(?:a|an|any\s+)?([A-Za-z0-9][A-Za-z0-9._-]{1,30})\s+(?:process\s+)?(?:running|up|alive)\b/i,
        ) ?? intent.match(/\brunning\s+([A-Za-z0-9][A-Za-z0-9._-]{1,30})\s*\??\s*$/i);
      if (pm) {
        const pname = pm[1]!.toLowerCase();
        if (!/^(it|this|that|the|server|service|process|processes|anything|something|now|currently)$/.test(pname)) {
          const re = new RegExp("(^|[^\\w-])" + pname.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([^\\w-]|$)", "i");
          const psHits: number[] = [];
          for (let i = 0; i < lines.length; i++) {
            const l = lines[i] ?? "";
            if (/^\s*\d+\s+/.test(l) && re.test(l)) psHits.push(i);
          }
          if (psHits.length >= 1 && psHits.length <= 10) {
            for (const ri of psHits) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // kubectl events tabulate TYPE/REASON/OBJECT — a question asking for a severity class extracts
    // exactly the rows carrying it with their header. The severity word must come from the question:
    // every-events output carries rows of several classes, and only the asked class is evidence.
    {
      const normQ5 = normText(intent);
      const sevM = normQ5.match(/\b(warning|warnings|error|errors|normal)\b/);
      if (sevM) {
        const sev = sevM[1]!.replace(/s$/, "");
        let ktHeader = -1;
        for (let i = 0; i < Math.min(lines.length, 6); i++) {
          if (/^\s*LAST SEEN\s+TYPE\s+/.test(lines[i] ?? "") || /^\s*TYPE\s+REASON\s+/.test(lines[i] ?? "")) {
            ktHeader = i;
            break;
          }
        }
        if (ktHeader >= 0) {
          const ktHits: number[] = [];
          for (let i = ktHeader + 1; i < lines.length; i++) {
            const parts = (lines[i] ?? "").trim().split(/\s{2,}/);
            if (parts.length >= 3 && parts.some((c) => c.toLowerCase() === sev)) ktHits.push(i);
          }
          if (ktHits.length >= 1 && ktHits.length <= 30) {
            chosen.add(ktHeader);
            structurallyAdded.add(ktHeader);
            for (const ri of ktHits) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // Mount questions name the mountpoint — lsblk rows carry it in the last column, indented beneath
    // their parent disk. The row naming the mountpoint extracts with its parent chain so the answer
    // identifies the device, never just the bare tree fragment.
    {
      const normQ6 = intent.toLowerCase();
      const mpM = normQ6.match(/\bmounted\s+(?:at|on)\s+(\/[\w./-]*)|(?:at|on)\s+(\/[\w./-]+)\s+mounted\b/);
      const mp = (mpM?.[1] ?? mpM?.[2] ?? "").replace(/[?.,]+$/, "");
      if (mp.length > 1) {
        const rows: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          if (
            /^[\w├└─|]/.test(l) &&
            /\S/.test(l) &&
            new RegExp("\\s" + mp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$").test(l)
          ) {
            rows.push(i);
            for (let j = i - 1; j >= 0; j--) {
              const pl = lines[j] ?? "";
              if (/^\S/.test(pl) && /\bdisk\b/.test(pl)) {
                rows.push(j);
                break;
              }
              if (/^\S/.test(pl) && !/\bdisk\b/.test(pl)) break;
            }
          }
        }
        if (rows.length >= 1 && rows.length <= 8) {
          for (const ri of rows) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Find output is a bare path list — a question asking where a named file or component lives extracts
    // exactly the paths that name it. The name binds raw so dots and dashes in filenames survive.
    {
      const wm = intent.match(/\bwhere\s+(?:is|are|does|do)\b/i);
      if (wm) {
        const pathRows: number[] = [];
        let pathCount = 0;
        for (let i = 0; i < lines.length; i++) {
          if (/^\s*(\.|\/|~)/.test(lines[i] ?? "") && /\/[\w.@-]+$/.test((lines[i] ?? "").trim())) pathCount++;
        }
        if (pathCount >= 2 && pathCount >= lines.filter((l) => (l ?? "").trim()).length / 2) {
          const words = (intent.match(/[A-Za-z][A-Za-z0-9_.-]{2,30}/g) ?? []).filter(
            (w) => !/^(where|is|are|does|the|a|an|do|did|file|files|component|located|live|lives)$/i.test(w),
          );
          for (let i = 0; i < lines.length; i++) {
            const l = (lines[i] ?? "").trim();
            if (!/^\s*(\.|\/|~)/.test(lines[i] ?? "")) continue;
            for (const w of words) {
              const re = new RegExp("(^|[/\\w-])" + w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "([/\\w.-]|$)", "i");
              if (re.test(l)) {
                pathRows.push(i);
                break;
              }
            }
          }
          if (pathRows.length >= 1 && pathRows.length <= 15) {
            for (const ri of pathRows) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // git status groups its answers under section headers — the question's vocabulary names the
    // section: modified rows carry their `modified:` prefix, untracked rows are bare paths beneath
    // the untracked header. Only the asked section extracts; the rest of the status is noise.
    {
      const normQ7 = normText(intent);
      const wantModified = /\bmodified\b/.test(normQ7);
      const wantUntracked = /\buntracked\b/.test(normQ7);
      const wantStaged = /\b(staged|staged)\b/.test(normQ7) || /\bto be committed\b/.test(normQ7);
      if (wantModified || wantUntracked || wantStaged) {
        const gsHits: number[] = [];
        let inUntracked = false;
        let inStaged = false;
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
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
        if (gsHits.length >= 1 && gsHits.length <= 30) {
          for (const ri of gsHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Ping answers live in the statistics trailer — loss questions bind the transmitted/received line,
    // latency questions the rtt line. The per-packet echo rows are noise for both.
    {
      const normQ8 = normText(intent);
      if (/\b(loss|lost|latency|rtt|ping|roundtrip|round trip)\b/.test(normQ8)) {
        // Multiple ping runs each carry their own trailer — pairing is positional: a run's rtt line
        // is the one within its own statistics block, never a later run's.
        for (let statIdx = 0; statIdx < lines.length; statIdx++) {
          if (!/packets transmitted/.test(lines[statIdx] ?? "")) continue;
          chosen.add(statIdx);
          structurallyAdded.add(statIdx);
          // The statistics header names the host — without it the measurements are unattributed.
          if (statIdx > 0 && /--- .* ping statistics ---/.test(lines[statIdx - 1] ?? "")) {
            chosen.add(statIdx - 1);
            structurallyAdded.add(statIdx - 1);
          }
          for (let j = statIdx + 1; j <= Math.min(statIdx + 3, lines.length - 1); j++) {
            if (/^(rtt|round-trip)\s/.test((lines[j] ?? "").trim())) {
              chosen.add(j);
              structurallyAdded.add(j);
              break;
            }
            if (/packets transmitted/.test(lines[j] ?? "")) break;
          }
        }
      }
    }

    // Terraform outcomes certify in one line — Apply/Destroy complete or the Error rows that prevented
    // it. Success-vocabulary questions bind exactly those lines; resource churn rows are noise.
    {
      const normQ9 = normText(intent);
      if (/\b(succeed|succeeded|success|successful|apply|applied|deploy|deployed)\b/.test(normQ9)) {
        const tfHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          if (/^(Apply|Destroy|Plan) complete!/.test(l) || /^Error:/.test(l) || /^Apply failed/.test(l)) tfHits.push(i);
        }
        if (tfHits.length >= 1 && tfHits.length <= 12) {
          for (const ri of tfHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Kernel and boot logs report errors lowercase inside bracket-timestamp rows — dmesg's
    // `error: { ICRC ABRT }` is the same evidence class as the uppercase FAILED rows the failure
    // passes already bind, and missing it halves the answer. The bracket prefix certifies the
    // operational shape so prose uses of the word never fire.
    {
      const normQ10 = normText(intent);
      if (/\b(error|errors|fail|failed|failure|failures)\b/.test(normQ10)) {
        const kHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          if (
            (/^\s*\[[\d\s.]+\]/.test(l) || /^[A-Z][a-z]{2}\s+\d+\s+\d\d:\d\d/.test((l ?? "").trim())) &&
            /\b(error|err|failed|failure|critical|panic)\b/i.test(l) &&
            // A row whose own severity is informational is never an error row however often its
            // message quotes the word — `INFO retrying after error condition` reports recovery.
            !/[:\]]\s+(INFO|DEBUG|TRACE|NOTICE|WARN|WARNING)\b/.test(l) &&
            // A negated mention is clearance, not evidence — "no error detected" certifies health.
            !/\bno\s+(error|errors|err|failure|failures|critical)\b/i.test(l)
          )
            kHits.push(i);
        }
        if (kHits.length >= 1 && kHits.length <= 25) {
          for (const ri of kHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Login listings are rows keyed by user — "when did root last log in" binds the rows whose first
    // token is the asked user. The name matches raw so host-specific questions stay out.
    {
      const lm2 = intent.match(/\b(?:when did|did)\s+([a-z][a-z0-9_-]{1,31})\s+(?:last\s+)?log\s*in\b/i);
      if (lm2) {
        const user = lm2[1]!.toLowerCase();
        const uHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const first = ((lines[i] ?? "").trim().split(/\s+/)[0] ?? "").toLowerCase();
          if (first === user && /\d/.test(lines[i] ?? "")) uHits.push(i);
        }
        if (uHits.length >= 1 && uHits.length <= 5) {
          for (const ri of uHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Outdated-package reports are small tables whose every row is the answer — npm outdated exists
    // only to list them. The question's outdated vocabulary certifies the intent and the header plus
    // all package rows extract.
    {
      const normQ11 = normText(intent);
      if (/\b(outdated|out of date|upgrade|upgradable|updates available)\b/.test(normQ11)) {
        const hdrIdx = lines.findIndex(
          (l) => /^\s*Package\s+/.test(l ?? "") && /\b(Current|Wanted|Latest)\b/.test(l ?? ""),
        );
        if (hdrIdx >= 0) {
          chosen.add(hdrIdx);
          structurallyAdded.add(hdrIdx);
          for (let i = hdrIdx + 1; i < lines.length; i++) {
            const parts = (lines[i] ?? "").trim().split(/\s+/);
            if (parts.length >= 3 && (/\d/.test(parts[1] ?? "") || /^missing$/i.test(parts[1] ?? ""))) {
              chosen.add(i);
              structurallyAdded.add(i);
            } else if ((lines[i] ?? "").trim()) break;
          }
        }
      }
    }

    // systemctl list-units tabulates LOAD/ACTIVE/SUB — a failed-services question binds rows whose
    // active column reads failed, however the unit names are spelled. The table shape certifies:
    // the UNIT header row must be present, so prose mentioning failed never fires.
    {
      const normQ12 = normText(intent);
      if (/\b(fail|failed|failure|error|inactive|dead|broken)\b/.test(normQ12)) {
        const hdr = lines.findIndex((l) => /^UNIT\s+LOAD\s+ACTIVE\s+SUB/.test((l ?? "").trim()));
        if (hdr >= 0) {
          const uHits: number[] = [];
          for (let i = hdr + 1; i < lines.length; i++) {
            const parts = (lines[i] ?? "").trim().split(/\s+/);
            // Every asked type binds, and negated types subtract — "services and timers" keeps both,
            // "units, excluding services" keeps everything but.
            const typeInc = new Set<string>();
            for (const wm of normQ12.matchAll(
              /\b(?:which|what)\s+((?:services?|sockets?|timers?|mounts?)(?:\s+(?:and|or)?\s*(?:services?|sockets?|timers?|mounts?))*)/g,
            )) {
              for (const t of wm[1]!.match(/services?|sockets?|timers?|mounts?/g) ?? [])
                typeInc.add("." + t.replace(/s$/, ""));
            }
            for (const tm of [...typeInc]) {
              if (new RegExp("(?:not|except|excluding|without)\\s+" + tm.slice(1) + "s?").test(normQ12))
                typeInc.delete(tm);
            }
            const typeExc = new Set(
              [...normQ12.matchAll(/(?:not|except|excluding|without)\s+(services?|sockets?|timers?|mounts?)\b/g)].map(
                (tm) => "." + tm[1]!.replace(/s$/, ""),
              ),
            );
            const unitName = parts[0] ?? "";
            const typeOk =
              (typeInc.size === 0 || [...typeInc].some((t) => unitName.endsWith(t))) &&
              ![...typeExc].some((t) => unitName.endsWith(t));
            if (
              parts.length >= 4 &&
              typeOk &&
              ((parts[2] === "failed" && /\b(fail|failed|failure|error|broken)\b/.test(normQ12)) ||
                (parts[2] === "inactive" && /\b(inactive|dead|stopped)\b/.test(normQ12)) ||
                (parts[3] === "dead" && /\b(dead|inactive)\b/.test(normQ12)))
            )
              uHits.push(i);
          }
          if (uHits.length >= 1 && uHits.length <= 25) {
            chosen.add(hdr);
            structurallyAdded.add(hdr);
            for (const ri of uHits) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // Connection-state questions bind rows in that state — netstat and ss print the state as the
    // final or penultimate column. The asked state word comes from the question; rows are certified
    // by their address:port columns so prose never fires.
    {
      const normQ13 = normText(intent);
      const statesAsked = [
        ...new Set(
          (normQ13.match(/\b(established|listen|listening|time_wait|close_wait|syn_sent)\b/g) ?? []).map((w) =>
            w.replace("listening", "listen").toUpperCase(),
          ),
        ),
      ];
      // Negation reads structurally — "established, not listen" excludes listeners however
      // strongly the word matches. Absence checks are not exclusions: "are no sockets listening"
      // asks FOR the listeners that would disprove it, so only exclusion connectives subtract.
      for (const nm of normQ13.matchAll(
        /\b(?:not|except|excluding|without)\s+(established|listen|listening|time_wait|close_wait|syn_sent)\b|\bno\s+(?:rows?|lines?\s+)?(established|listen|listening|time_wait|close_wait|syn_sent)\b/g,
      )) {
        const ex = (nm[1] ?? nm[2])!.replace("listening", "listen").toUpperCase();
        const ix = statesAsked.indexOf(ex);
        if (ix >= 0) statesAsked.splice(ix, 1);
      }
      if (statesAsked.length) {
        const cHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          // Socket rows certify by their numeric address:port columns — a bracket alone is
          // log-level decoration, not evidence of a connection.
          const socketish =
            /\d+\.\d+\.\d+\.\d+(%\S+)?:\d|\*:\d|::1[:\s]|\[[0-9a-f:]+\]:\d|(?:^|\s)[0-9a-f]+(?::[0-9a-f]{0,4})+:%?\d/i.test(
              l,
            );
          if (socketish && statesAsked.some((st) => new RegExp("\\b" + st + "\\b").test(l))) cHits.push(i);
        }
        if (cHits.length >= 1 && cHits.length <= 30) {
          for (const ri of cHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Certificate verification certifies in the verify line — validity questions bind it whatever
    // the chain noise around it says.
    {
      const normQ17 = normText(intent);
      if (/\b(cert|certificate|certificates|valid|validity|expired|expiry|verify|verification)\b/.test(normQ17)) {
        const vHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (/^Verify return code:/.test((lines[i] ?? "").trim())) vHits.push(i);
        }
        if (vHits.length >= 1 && vHits.length <= 4) {
          for (const ri of vHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Warning rows answer warning questions — operational logs print WARN/WARNING in the level
    // column and the asked severity word comes from the question, exactly like the error passes.
    {
      const normQ14 = normText(intent);
      if (/\b(warn|warns|warning|warnings)\b/.test(normQ14)) {
        const wHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (/\bWARN(?:ING)?\b/.test(lines[i] ?? "") || /"level":\s*"warn/.test(lines[i] ?? "")) wHits.push(i);
        }
        if (wHits.length >= 1 && wHits.length <= 25) {
          for (const ri of wHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Status-value questions name the state itself — crashloopbackoff, pending, completed — and the
    // rows carrying it are the answer. The kubectl table header certifies the shape.
    {
      const normQ15 = normText(intent);
      const stV = normQ15.match(
        /\b(crashloopbackoff|imagepullbackoff|pending|completed|terminating|evicted|oomkilled)\b/,
      );
      if (stV) {
        const kubeHdr = lines.findIndex(
          (l) =>
            (/\bNAMESPACE\b/.test(l ?? "") && /\bSTATUS\b/.test(l ?? "")) ||
            /^NAME\s+READY\s+STATUS/.test((l ?? "").trim()),
        );
        const stWord = stV[1]!.toUpperCase();
        const kHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const parts = (lines[i] ?? "").trim().split(/\s+/);
          if (parts.length >= 4 && parts.some((c) => c.toUpperCase() === stWord || c.toUpperCase().startsWith(stWord)))
            kHits.push(i);
        }
        if (kubeHdr >= 0 && kHits.length >= 1 && kHits.length <= 25) {
          chosen.add(kubeHdr);
          structurallyAdded.add(kubeHdr);
          for (const ri of kHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // grep context output interleaves match rows (file:line:) with context rows (file-line-) — a
    // question asking where something is defined binds every row mentioning the symbol, whichever
    // separator shapes grep printed.
    {
      const wm2 = intent.match(/\bwhere\s+(?:is|are|does)\b/i);
      if (wm2) {
        const words = (intent.match(/[A-Za-z][A-Za-z0-9_.-]{2,30}/g) ?? []).filter(
          (w) =>
            !/^(where|is|are|does|the|a|an|do|did|defined|definition|declared|used|function|variable|const)$/i.test(w),
        );
        if (words.length) {
          const gHits: number[] = [];
          for (let i = 0; i < lines.length; i++) {
            const l = lines[i] ?? "";
            if (!/^\S+[:\-]\d+[:\-]/.test(l)) continue;
            for (const w of words) {
              if (l.includes(w)) {
                gHits.push(i);
                break;
              }
            }
          }
          if (gHits.length >= 1 && gHits.length <= 15) {
            for (const ri of gHits) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // Cli tools prefix their own error rows — sed:, kubectl's error converting, openssl's verify —
    // and a question about what went wrong is answered by exactly those rows. The row must open
    // with the severity word or carry the tool prefix; mid-sentence uses stay out.
    {
      const normQ16 = normText(intent);
      if (/\b(error|errors|wrong|fail|failed|failure|problem|issue)\b/.test(normQ16)) {
        const cHits2: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          if (
            /^(error|fatal|panic)(:|\s)/.test(l.trim()) ||
            /^[a-z][\w-]*:.*\b(error|unexpected|invalid|unrecognized)\b/.test(l.trim()) ||
            /^Verify return code:\s*[1-9]/.test(l.trim())
          )
            cHits2.push(i);
        }
        if (cHits2.length >= 1 && cHits2.length <= 20) {
          for (const ri of cHits2) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Mount rows carry their flags in parentheses — read-only questions bind rows whose flags
    // include ro, exactly the inverse of the rw noise around them.
    {
      const normQ18 = normText(intent);
      if (/\b(read.only|readonly|ro\b)/.test(normQ18) || /\bread.only\b/.test(normQ18)) {
        const mHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          if (/^\S+ on \S+ type \S+/.test(l.trim()) && /\(ro[,)]/.test(l)) mHits.push(i);
        }
        if (mHits.length >= 1 && mHits.length <= 20) {
          for (const ri of mHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Route questions name their row — the default gateway is the default row's via address, and
    // subnet questions bind the rows naming their prefix.
    {
      const normQ19 = normText(intent);
      if (/\b(gateway|default route|gw)\b/.test(normQ19)) {
        const rHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (/^default (via|dev)/.test((lines[i] ?? "").trim())) rHits.push(i);
        }
        if (rHits.length >= 1 && rHits.length <= 4) {
          for (const ri of rHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // TLS negotiation answers live in the session block — version questions bind the Protocol line,
    // cipher questions the Cipher line.
    {
      const normQ20 = normText(intent);
      if (/\b(tls|ssl|protocol version|cipher)\b/.test(normQ20)) {
        const tHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const lt = (lines[i] ?? "").trim();
          if (
            (/^Protocol\s*:/.test(lt) && /\b(tls|ssl|protocol)\b/.test(normQ20)) ||
            (/^Cipher\s*:/.test(lt) && /\bcipher\b/.test(normQ20))
          )
            tHits.push(i);
        }
        if (tHits.length >= 1 && tHits.length <= 4) {
          for (const ri of tHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Compiler warnings carry their own severity prefix — warning questions bind the warning rows
    // with their source-location continuations.
    {
      const normQ21 = normText(intent);
      if (/\b(warning|warnings)\b/.test(normQ21)) {
        const cwHits = new Set<number>();
        for (let i = 0; i < lines.length; i++) {
          if (/^warning(\[|:)/i.test((lines[i] ?? "").trim())) {
            cwHits.add(i);
            for (let j = i + 1; j <= Math.min(i + 3, lines.length - 1); j++) {
              if (/^\s+(-->|\||\^)/.test(lines[j] ?? "")) cwHits.add(j);
              else break;
            }
          }
        }
        if (cwHits.size >= 1 && cwHits.size <= 40) {
          for (const ri of cwHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Tool-error rows name their tool then their severity — rsync error:, ssh error — the space
    // separated variant of the cli-prefix shape.
    {
      const normQ22 = normText(intent);
      if (/\b(error|errors|wrong|fail|failed|failure|succeed|success)\b/.test(normQ22)) {
        const tHits2: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (
            /^[a-z][\w-]+ (error|fatal):/.test((lines[i] ?? "").trim()) ||
            /##\[(error|warning)\]/i.test(lines[i] ?? "")
          )
            tHits2.push(i);
        }
        if (tHits2.length >= 1 && tHits2.length <= 15) {
          for (const ri of tHits2) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Count questions over grep -c output bind every count row — the distribution across files is
    // the answer, and a partial one is no answer at all.
    {
      const normQ23 = normText(intent);
      if (/\bhow many\b/.test(normQ23)) {
        const cntRows: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (/^\S+:\d+$/.test((lines[i] ?? "").trim())) cntRows.push(i);
        }
        if (cntRows.length >= 2 && cntRows.length <= 40) {
          for (const ri of cntRows) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Cron rows open with their schedule — when-questions bind the rows whose command mentions the
    // question's content words.
    {
      const normQ24 = normText(intent);
      if (/\bwhen\b/.test(normQ24)) {
        const cronRows: number[] = [];
        const qWords = new Set(
          normQ24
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
        for (let i = 0; i < lines.length; i++) {
          const l = (lines[i] ?? "").trim();
          if (!/^([*\d]|@(reboot|daily|hourly|weekly|monthly|yearly))/.test(l)) continue;
          if (!/^(@\w+|[\d*/,\-]+(\s+[\d*/,\-]+){4})\s/.test(l) && !/^@\w+\s/.test(l)) continue;
          const lw = l.toLowerCase();
          for (const w of qWords) {
            if (lw.includes(w)) {
              cronRows.push(i);
              break;
            }
          }
        }
        if (cronRows.length >= 1 && cronRows.length <= 10) {
          for (const ri of cronRows) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Constants answer what-is questions directly — the retry limit lives in MAX_RETRIES. Binding is
    // stem-aware against the identifier's snake/camel parts; noise assignments stay out because they
    // never mention the question's words.
    {
      const normQ25 = normText(intent);
      if (/\b(what|how much|how many)\b/.test(normQ25) && !/\bused\b|\bcalled\b|\breferenced\b/.test(normQ25)) {
        const stem2 = (w: string) => w.replace(/(ies|ing|es|s)$/, "").replace(/y$/, "");
        const qWords = new Set(
          normQ25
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
          const cstHits: number[] = [];
          for (let i = 0; i < lines.length; i++) {
            const l = lines[i] ?? "";
            const m =
              /^\s*(?:export\s+)?(?:const|let|var|final|static)\s+([A-Za-z_][\w]*)\s*[:=]/.exec(l) ??
              /^\s*#define\s+([A-Za-z_]\w*)/.exec(l) ??
              /^\s*([A-Z][A-Z_]{3,})\s*=/.exec(l);
            if (!m) continue;
            const parts = (m[1] ?? "")
              .toLowerCase()
              .split(/_|(?=[A-Z])/)
              .map((x) => x.toLowerCase())
              .filter(Boolean)
              .map(stem2);
            for (const w of qWords) {
              if (
                parts.some(
                  (pp) => pp === w || (pp.length > 3 && pp.startsWith(w)) || (w.length > 3 && w.startsWith(pp)),
                )
              ) {
                cstHits.push(i);
                break;
              }
            }
          }
          if (cstHits.length >= 1 && cstHits.length <= 6) {
            for (const ri of cstHits) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // Functions answer how-does questions with their whole definition — a partial body is no
    // answer at all. Extraction spans the braced or indented block the definition opens, capped so
    // a monster function degrades to fail-open rather than silence.
    {
      const normQ26 = normText(intent);
      if (/\bhow\b/.test(normQ26) && /\b(handle|work|parse|process|implement|compute|calculate|does)\b/.test(normQ26)) {
        const qWords2 = normQ26
          .split(/\s+/)
          .map((w) => w.replace(/[^a-z0-9]/g, ""))
          .filter((w) => w.length > 3);
        const fnHits = new Set<number>();
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          const fm =
            /^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_]\w*)|^\s*def\s+([A-Za-z_]\w*)|^\s*(?:export\s+)?const\s+([A-Za-z_]\w*)\s*=\s*(?:async\s*)?(?:\(|\w+\s*=>)/.exec(
              l,
            );
          if (!fm) continue;
          const fname = (fm[1] ?? fm[2] ?? fm[3] ?? "").toLowerCase();
          if (!qWords2.some((w) => fname.includes(w) || w.includes(fname))) continue;
          const baseIndent = /^\s*/.exec(l)?.[0].length ?? 0;
          fnHits.add(i);
          const isPy = /^\s*def\s/.test(l);
          if (isPy) {
            for (let j = i + 1; j < lines.length && j - i <= 60; j++) {
              const lj = lines[j] ?? "";
              if (lj.trim() === "") {
                fnHits.add(j);
                continue;
              }
              const ind = /^\s*/.exec(lj)?.[0].length ?? 0;
              if (ind <= baseIndent) break;
              fnHits.add(j);
            }
          } else {
            let depth = 0;
            let opened = false;
            // Quoted braces are string content, never structure — `const suffix = "}"` does not close
            // the function, and counting it truncates the answer mid-body. Quote state carries across
            // lines so a multi-line template literal cannot reopen the count either.
            let quote: string | null = null;
            for (let j = i; j < lines.length && j - i <= 60; j++) {
              if (j > i) fnHits.add(j);
              const lj = lines[j] ?? "";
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
          }
        }
        if (fnHits.size >= 1 && fnHits.size <= 80) {
          for (const ri of fnHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Markdown sections answer their topic questions — the heading binds by content word and the
    // body follows until the next heading.
    {
      const normQ27 = normText(intent);
      if (/\b(how|what|when|where|why)\b/.test(normQ27)) {
        const qWords3 = normQ27
          .split(/\s+/)
          .map((w) => w.replace(/[^a-z0-9]/g, ""))
          .filter((w) => w.length > 3);
        const mdHits = new Set<number>();
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          const hm = /^(#{1,4})\s+(.+)/.exec(l);
          if (!hm) continue;
          const hw = (hm[2] ?? "").toLowerCase();
          if (!qWords3.some((w) => hw.includes(w))) continue;
          mdHits.add(i);
          const lvl = (hm[1] ?? "").length;
          for (let j = i + 1; j < lines.length && j - i <= 40; j++) {
            const lj = lines[j] ?? "";
            const nh = /^(#{1,4})\s/.exec(lj);
            if (nh && (nh[1] ?? "").length <= lvl) break;
            mdHits.add(j);
          }
        }
        if (mdHits.size >= 2 && mdHits.size <= 60) {
          for (const ri of mdHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Kubectl describe and friends print flat key-value rows — the pod's address is the IP row,
    // and the key binds by content word exactly like a config setting does.
    {
      const normQ28 = normText(intent);
      const kvWords = normQ28.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
      const kvStop = new Set([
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
      const kvHits: number[] = [];
      for (let i = 0; i < lines.length; i++) {
        const m = /^([A-Za-z][A-Za-z ]{1,30}):\s+(\S.*)$/.exec((lines[i] ?? "").trim());
        if (m && (m[1] ?? "").trim().split(/\s+/).length > 3) continue;
        if (!m) continue;
        const key = (m[1] ?? "").toLowerCase().replace(/\s+/g, "");
        for (const w of kvWords) {
          if (kvStop.has(w)) continue;
          if (key === w || (key.length > 2 && w.length > 2 && (key.startsWith(w) || w.startsWith(key)))) {
            kvHits.push(i);
            break;
          }
        }
      }
      let kvShape = 0;
      for (let i = 0; i < lines.length; i++) {
        if (/^[A-Za-z][A-Za-z ]{1,30}:\s+\S/.test((lines[i] ?? "").trim())) kvShape++;
      }
      if (kvShape >= 2 && kvHits.length >= 1 && kvHits.length <= 5) {
        for (const ri of kvHits) {
          chosen.add(ri);
          structurallyAdded.add(ri);
        }
      }
    }

    // Authentication failures end in their own verdict rows — permission denied is the answer to
    // why the login failed, whatever the handshake noise above it says.
    {
      const normQ29 = normText(intent);
      if (/\b(why|fail|failed|failure|cant|cannot|can't|denied|refused|error|problem|issue|unable)\b/.test(normQ29)) {
        const aHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (
            /Permission denied|Authentication failed|authentication failure|Access denied|Connection refused/i.test(
              lines[i] ?? "",
            )
          )
            aHits.push(i);
        }
        if (aHits.length >= 1 && aHits.length <= 6) {
          for (const ri of aHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // ls -la rows carry no header at all — the size column is the fifth whitespace field of a
    // permission-led row, and a largest-file question extracts exactly the row topping it.
    {
      const normQ31 = normText(intent);
      if (/\b(largest|biggest|smallest)\b/.test(normQ31) && /\b(file|files)\b/.test(normQ31)) {
        const rows: Array<[number, number]> = [];
        for (let i = 0; i < lines.length; i++) {
          const l = lines[i] ?? "";
          const m2 = /^[-dl][-rwx]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s/.exec(l);
          if (m2) rows.push([i, Number(m2[1])]);
        }
        if (rows.length >= 3) {
          const pickSmallest = /\bsmallest\b/.test(normQ31);
          rows.sort((a, b) => (pickSmallest ? a[1] - b[1] : b[1] - a[1]));
          const top = rows[0];
          if (top && top[1] !== rows[1]?.[1]) {
            chosen.add(top[0]);
            structurallyAdded.add(top[0]);
          }
        }
      }
    }

    // Firewall tables carry their verdict in an action column — denied-port questions extract the
    // DENY rows exactly, and the header certifies the table shape.
    {
      const normQ32 = normText(intent);
      if (/\b(denied|deny|blocked|dropped|reject|rejected)\b/.test(normQ32)) {
        const fwVerdict = /\bdrop/.test(normQ32) ? "DROP" : /\breject/.test(normQ32) ? "REJECT" : "DENY";
        let fwHeader = -1;
        for (let i = 0; i < Math.min(lines.length, 8); i++) {
          if (/^To\s+Action\s+From/.test((lines[i] ?? "").trim()) || /^target\s+prot/i.test((lines[i] ?? "").trim())) {
            fwHeader = i;
            break;
          }
        }
        const fwHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          const parts = (lines[i] ?? "").trim().split(/\s+/);
          if (
            parts.length >= 3 &&
            parts.some((c) => c.toUpperCase() === fwVerdict || (fwVerdict === "DENY" && c.toUpperCase() === "DENY"))
          )
            fwHits.push(i);
        }
        if (fwHits.length >= 1 && fwHits.length <= 20) {
          if (fwHeader >= 0) {
            chosen.add(fwHeader);
            structurallyAdded.add(fwHeader);
          }
          for (const ri of fwHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // du rows are a size and a path with no header at all — the biggest-directory question ranks
    // the suffixed first column exactly like ls ranks its fifth.
    {
      const normQ33 = normText(intent);
      if (
        /\b(largest|biggest|most space|smallest)\b/.test(normQ33) &&
        /\b(dir|directory|directories|folder|space)\b/.test(normQ33)
      ) {
        const mult = (u: string) => (u === "k" ? 1e3 : u === "m" ? 1e6 : u === "g" ? 1e9 : u === "t" ? 1e12 : 1);
        const rows: Array<[number, number]> = [];
        for (let i = 0; i < lines.length; i++) {
          const m3 = /^\s*(\d+(?:\.\d+)?)([KMGT]?)B?\s+\S/.exec((lines[i] ?? "").trim());
          if (m3 && (m3[2] || /^\s*\d/.test(lines[i] ?? ""))) {
            const num = parseFloat(m3[1] ?? "0") * mult((m3[2] ?? "").toLowerCase());
            rows.push([i, num]);
          }
        }
        if (rows.length >= 3) {
          const small = /\bsmallest\b/.test(normQ33);
          rows.sort((a, b) => (small ? a[1] - b[1] : b[1] - a[1]));
          const top = rows[0];
          if (top && top[1] !== rows[1]?.[1]) {
            chosen.add(top[0]);
            structurallyAdded.add(top[0]);
          }
        }
      }
    }

    // Status-certified tables lowercase their verdicts — helm prints `failed` where kubectl prints
    // CrashLoopBackOff, and the casing that keeps prose out must not keep table rows out. The STATUS
    // header certifies the shape; prose never carries one.
    {
      const normQ34 = normText(intent);
      if (/\b(fail|failed|failing|failure|error|errors|broken|down)\b/.test(normQ34)) {
        let stHeader = -1;
        for (let i = 0; i < Math.min(lines.length, 8); i++) {
          if (/\bSTATUS\b/.test(lines[i] ?? "") && !/\d/.test(lines[i] ?? "")) {
            stHeader = i;
            break;
          }
        }
        if (stHeader >= 0) {
          const stHits: number[] = [];
          for (let i = stHeader + 1; i < lines.length; i++) {
            const parts = (lines[i] ?? "").trim().split(/\s+/);
            if (parts.length >= 3 && parts.some((c) => /^(failed|error|uninstalling|pending-install)$/.test(c)))
              stHits.push(i);
          }
          if (stHits.length >= 1 && stHits.length <= 20) {
            chosen.add(stHeader);
            structurallyAdded.add(stHeader);
            for (const ri of stHits) {
              chosen.add(ri);
              structurallyAdded.add(ri);
            }
          }
        }
      }
    }

    // Curl's verbose trace marks the response with angle brackets — the status question is answered
    // by the `< HTTP` row exactly, and the handshake noise around it is never evidence.
    {
      const normQ35 = normText(intent);
      if (/\b(status|status code|response code|http code|response)\b/.test(normQ35)) {
        const cvHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (/^<\s*HTTP\/[\d.]+\s+\d{3}/.test((lines[i] ?? "").trim())) cvHits.push(i);
        }
        if (cvHits.length >= 1 && cvHits.length <= 4) {
          for (const ri of cvHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Resolver configuration is its nameserver rows — a dns question needs them all, since the
    // fallback order is the answer.
    {
      const normQ36 = normText(intent);
      if (/\b(dns|nameserver|nameservers|resolver|resolv)\b/.test(normQ36)) {
        const nsHits: number[] = [];
        for (let i = 0; i < lines.length; i++) {
          if (/^nameserver\s+\S+/.test((lines[i] ?? "").trim())) nsHits.push(i);
        }
        if (nsHits.length >= 1 && nsHits.length <= 6) {
          for (const ri of nsHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // Pretty-printed json scalars answer their key questions directly — the pod's image is the
    // `"image":` row. The uniqueness certificate is the whole safety case: a key appearing exactly
    // once in the output can have no decoys, and scalar-only values keep nested structure out.
    {
      const normQ37 = normText(intent);
      const jqWords = normQ37.split(/[^a-z0-9]+/).filter((w) => w.length >= 2);
      const jqStop = new Set([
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
      const byKey = new Map<string, number[]>();
      for (let i = 0; i < lines.length; i++) {
        const m4 = /^\s*"([A-Za-z_]\w*)"\s*:\s*("?[^{}\[\]"\s][^",]*"?)\s*,?\s*$/.exec(lines[i] ?? "");
        if (!m4) continue;
        const key = (m4[1] ?? "").toLowerCase();
        if (!byKey.has(key)) byKey.set(key, []);
        byKey.get(key)!.push(i);
      }
      if (byKey.size >= 3) {
        const jHits = new Set<number>();
        for (const [key, idxs] of byKey) {
          if (idxs.length !== 1) continue;
          const parts = key
            .split(/_|(?=[A-Z])/)
            .map((x) => x.toLowerCase())
            .filter(Boolean);
          const keyL = key.toLowerCase();
          for (const w of jqWords) {
            if (jqStop.has(w)) continue;
            if (
              keyL === w ||
              parts.includes(w) ||
              (w.length > 3 && keyL.startsWith(w)) ||
              (w.length >= 2 && keyL.length > w.length + 1 && keyL.endsWith(w))
            ) {
              jHits.add(idxs[0]!);
              break;
            }
          }
        }
        if (jHits.size >= 1 && jHits.size <= 4) {
          for (const ri of jHits) {
            chosen.add(ri);
            structurallyAdded.add(ri);
          }
        }
      }
    }

    // A specific-subject verdict question — "did nginx fail" — is only answered by rows that mention
    // the subject. Rows about some other service are not evidence for it however failed they are:
    // delivering them reads as nginx's verdict, which is the dangerous direction. Absence of the
    // subject everywhere means the output cannot answer, and that is a fail-open.
    {
      const vq = intent.match(
        /\b(?:did|does|is|was|has)\s+([a-z][a-z0-9._-]{2,30})\s+(?:fail|failed|crash|crashed|break|broke|die|died|stop|succeed|succeeded|complete|restart)/i,
      );
      if (vq && chosen.size > 0) {
        const subj = vq[1]!.toLowerCase();
        if (
          !/^(it|this|that|the|they|service|server|process|job|task|test|build|deploy|deployment|pod|container)$/.test(
            subj,
          )
        ) {
          const mentioned = [...chosen].some((ri) => (lines[ri] ?? "").toLowerCase().includes(subj));
          if (!mentioned) {
            chosen.clear();
            structurallyAdded.clear();
          }
        }
      }
    }

    // Stash listings order newest first — the most-recent question binds the lowest-indexed row.
    {
      const normQ38 = normText(intent);
      if (/\b(most recent|latest|last)\b/.test(normQ38) && /\bstash\b/.test(normQ38)) {
        for (let i = 0; i < lines.length; i++) {
          if (/^stash@\{0\}/.test((lines[i] ?? "").trim())) {
            chosen.add(i);
            structurallyAdded.add(i);
            break;
          }
        }
      }
    }

    const selected = [...chosen].sort((a, b) => a - b);
    const serpBody = (i: number): boolean => {
      if (!/^\s+\S/.test(lines[i]!)) return false;
      let j = i - 1;
      while (j >= 0 && /^\s+\S/.test(lines[j]!)) j--;
      return j >= 0 && /^\s*-\s*\[[^\]]+:[^\]]+\]/.test(lines[j]!);
    };
    let maxUtility = utility.length ? -1e9 : Number.NEGATIVE_INFINITY;
    for (let i = 0; i < utility.length; i++) if (utility[i]! > maxUtility) maxUtility = utility[i]!;
    const lowUtilityPossible = maxUtility < this.h.threshold - 16;
    let plausibleTypedEvidence = false;
    let protectiveTypedEvidence = false;
    if (qtypes.size) {
      const neededOverlap = 1;
      // Inflection must not hide multi-facet evidence: "finished cleanly" is the answer to "finish ... clean"
      // whether or not the suffixes match exactly, and stop questions are answered by lines that "stopped".
      // The scan only ever widens the veto — it can turn a wrong confident-null into a fail-open, never back.
      const stem = (t: string) => {
        if (t.length <= 5) return t;
        const cut = t.replace(/(?:ing|ed|ly|es|s)$/, "");
        return /(.)\1$/.test(cut) && cut.length > 3 ? cut.slice(0, -1) : cut;
      };
      const stemmedOverlapTokens = (lt: Set<string>) => {
        const stems = new Set<string>();
        for (const tok of lt) stems.add(stem(tok));
        let n = 0;
        for (const q of rescueTokens)
          if (
            lt.has(q) ||
            stems.has(stem(q)) ||
            (TOKEN_ALIASES[q] && (lt.has(TOKEN_ALIASES[q]!) || stems.has(stem(TOKEN_ALIASES[q]!))))
          )
            n++;
        return n;
      };
      // The scan never exits early: the gate it feeds excludes shell echoes while the exit condition did not, so
      // a dated prompt could end the scan before the protective line, and inflected-only matches must reach the
      // stemmed test rather than the exact-overlap gate. It is linear and cheap next to scoring itself.
      for (let i = 0; i < lines.length && !(plausibleTypedEvidence && protectiveTypedEvidence); i++) {
        // Cheap lexical gates run before the expensive freshness checks: the stale/host tests scan the output
        // per call, so applying them to every line of a large log is quadratic, while overlap filtering first
        // means they only run on the rare lines that could possibly matter.
        const tokenSet = selectionTokenSet(lines[i]!);
        const stemmed = stemmedOverlapTokens(tokenSet);
        let overlap = 0;
        for (const q of rescueTokens) if (tokenSet.has(q)) overlap++;
        if (stemmed < 2 && overlap < neededOverlap) continue;
        if (staleParent(i) || explicitStale(i) || hostMismatchAt(i)) continue;
        if (stemmed >= 2) {
          for (const x of qtypes) {
            if (concreteTypeValue(x, lines[i]!)) {
              protectiveTypedEvidence = true;
              break;
            }
          }
        }
        if (overlap < neededOverlap) continue;
        const ltypes = lineTypes(i);
        for (const x of qtypes) {
          if (numericTypes.has(x) ? concreteTypeValue(x, lines[i]!) || ltypes.has(x) : ltypes.has(x)) {
            plausibleTypedEvidence = true;
            // Unresolved failure/blocking evidence is action-critical even when the renderer makes the
            // comparator under-confident, so it vetoes low-utility empty-output compression.
            const resolvedEvidence =
              !wantsResolution && /\b(inactive|resolved|closed)\b|no longer affects/.test(normOf(i));
            // Unresolved failure evidence is action-critical in any renderer, and any line carrying a concrete
            // value of a requested type — a deadline for a when-query, a version for a which-query — is proof the
            // output is not confidently empty: deep-negative scores on such a line mean the shape is alien to the
            // model, and alien shapes are uncertainty, never a certified null.
            if ((x === "error" || x === "blocked") && !resolvedEvidence) protectiveTypedEvidence = true;
            if (overlap >= 2 && concreteTypeValue(x, lines[i]!)) protectiveTypedEvidence = true;
            break;
          }
        }
      }
    }
    const rendered = selected.map((i) =>
      this.h.spans ? refinedLine(i, serpContinuation.has(i) || serpBody(i)) : lines[i]!,
    );
    // Logs repeat identical lines verbatim; consecutive copies carry no information unless the query is about
    // multiplicity or ordering. Non-consecutive duplicates are never collapsed: a state sequence like A-B-A is
    // exactly the evidence for rollout, rollback and transition questions, and even for neutral queries the
    // interleaving is what the output actually contained.
    if (
      !/\b(?:how many|how often|count|number of times|occurrences?|frequency|repeatedly|when did|history|timeline|transitions?|rollouts?|rollbacks?|sequence|order|before|after|first|then|again|flapping)\b/i.test(
        intent,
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
    for (let i = 0; i < lines.length; i++) {
      if (/^\s*-\s*\[[^\]]+\]/.test(lines[i]!)) denseOrdinal.set(i, denseCount++);
    }
    const renderedCompact = rendered.map((renderedLine, position) => {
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
    // Long natural-retrieval lines carry most of the remaining output bytes, and usually only one or two of their
    // sentences bear on the question. Refine them to evidence-bearing sentences, always keeping qualification
    // clauses (conditions, prohibitions, warnings) and citation markers so meaning and the fetch contract survive.
    // A line that would barely shrink stays whole: fragmentation is only worth its risk when it saves real bytes.
    const QUALIFICATION_SPAN =
      /\b(?:provided|unless|within|up to|subject to|but only|except|however|as long as|so long as|only if|must|required|note that|important|warning|caution|do not|don't|never|always|avoid|avoiding|refrain|must not|should not|shouldn't|be sure|remember to|make sure|ensure|forbidden|not permitted|prohibited\w*)\b/i;
    const refinedSpans = renderedCompact.map((renderedLine) => {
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
        const overlap = rescueOverlapCount(sentence);
        const typed = [...qtypes].some((type) => concreteTypeValue(type, sentence));
        const strongEvidence = overlap >= 2 || (overlap >= 1 && typed);
        if (citation || strongEvidence || QUALIFICATION_SPAN.test(sentence)) {
          keepIdx.add(si);
          if (strongEvidence) evidenceSentences++;
          // A qualification pronoun refers to the action in the sentence before it; keeping the restriction
          // while dropping its antecedent re-attaches it to whatever fact survives instead.
          if (QUALIFICATION_SPAN.test(sentence) && si > 0) keepIdx.add(si - 1);
        }
      }
      const keep = sentences.map((x, si) => unmask(x)).filter((_x, si) => keepIdx.has(si));
      if (!evidenceSentences) return renderedLine;
      const joined = keep.join(" ");
      return joined.length < renderedLine.length * 0.8 ? joined : renderedLine;
    });
    const text = refinedSpans.join("\n");
    const indirectPathQuery = /\b(implement\w*|location|where|wiring|path|file)\b/.test(normText(`${intent} ${args}`));
    let treeLikeOutput = false;
    if (indirectPathQuery && lines.length > 100) {
      let pathLines = 0;
      const limit = Math.min(lines.length, 240);
      for (let i = 0; i < limit; i++) {
        if (/^\s+(?:[a-z0-9_.-]+\/)+[a-z0-9_.-]+\.[a-z0-9]+\s*$/i.test(lines[i]!)) pathLines++;
      }
      treeLikeOutput = pathLines >= 12;
    }
    let denseTabularOutput = false;
    if (!selected.length && lines.length >= 8) {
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
      denseTabularOutput = Math.max(commaRows, alignedRows, pipeRows) >= Math.min(10, Math.ceil(limit / 3));
    }
    const lexicalNull = qtypes.size > 0 ? !plausibleTypedEvidence : maxUtility < this.h.threshold - 6;
    // Comparator utility is strongly bimodal on empty outputs, while typed lexical tokens often appear in unrelated
    // rows. A very low best score can therefore certify a null even when the conservative lexical scan cannot.
    // Dense CSV/table/grid records are exempt: their evidence is fragmented across columns and is exactly where a
    // missed positive must continue to fail open.
    // Command echoes and test-pass boilerplate repeat the query's subject tautologically — the user ran the
    // command about that subject — so their residual utility must not veto an otherwise empty output's confident
    // null. Evidence never takes the shape of a shell prompt or a routine green checkmark.
    let evidenceMaxUtility = -1e9;
    for (let i = 0; i < lines.length; i++) {
      if (utility[i]! <= -1e8) continue;
      // A shell echo or green checkmark that itself carries the requested typed value — a deadline, a version, an
      // amount — is evidence in an unusual wrapper, not boilerplate: a renderer-shifted score must not let the
      // null gate erase it. Only bare echoes and valueless pass lines are excluded.
      if (/^\s*\$\s/.test(lines[i]!)) continue;
      if (/^\s*(?:PASS\b|✓\s)/.test(lines[i]!)) {
        const types = evidenceTypesNormalized(normOf(i));
        let carriesRequestedValue = false;
        for (const type of types) {
          // Success vocabulary is intrinsic to pass lines, so a status-type match proves nothing; only
          // value-carrying types (dates, amounts, versions, references) make the wrapper evidence.
          if (type === "status") continue;
          if (qtypes.has(type) && concreteTypeValue(type, lines[i]!)) {
            carriesRequestedValue = true;
            break;
          }
        }
        if (!carriesRequestedValue) continue;
      }
      if (utility[i]! > evidenceMaxUtility) evidenceMaxUtility = utility[i]!;
    }
    // Final attribution check: when the output does carry the question's subject somewhere but the selection
    // does not, whatever survived cannot answer the question — the values in it are unbound fragments or decoys.
    // That is never a compression decision; it is a fail-open. Cost is bytes on exactly the outputs the noise
    // lottery mishandles; the answer can never again be silently absent while look-alikes pass through.
    // Compound fragments never bind: api inside search-api_records is part of a name, not a tool.
    // A short token is a subject only when it stands alone in the command text.
    const subjectTermsFinal = [...rescueTokens].filter((q) => !TYPE_WORDS.has(q) && standaloneTok(q));
    let unboundSubject = false;
    if (subjectTermsFinal.length && selected.length) {
      const carries = (line: string) => {
        const lt = selectionTokenSet(line);
        return subjectTermsFinal.some((q) => lt.has(q) || (TOKEN_ALIASES[q] && lt.has(TOKEN_ALIASES[q]!)));
      };
      const outputHasSubject = lines.some(
        (l, li) =>
          carries(l ?? "") &&
          !/^\s*\$\s/.test(l ?? "") &&
          !/^\s*(?:PASS\b|✓\s)/.test(l ?? "") &&
          !staleParent(li) &&
          !explicitStale(li) &&
          !hostMismatchAt(li),
      );
      const selectionHasSubject = selected.some((i) => carries(lines[i]!));
      // A structurally certified answer row in the selection is the binding itself: the question's manner
      // vocabulary never had to appear in it for the row to be the answer, and voiding the delivery strictly
      // loses information the extraction already certified.
      const selectionHasStructure = selected.some((i) => structurallyAdded.has(i));
      unboundSubject = outputHasSubject && !selectionHasSubject && !selectionHasStructure;
    } else if (subjectTermsFinal.length && !selected.length) {
      // The same discipline certifies nulls: "nothing relevant" can only be confident when nothing in the
      // output even mentions the question's subject. Typeless natural questions — "what caused the crash" —
      // otherwise get null-certified by a −6 fallback on shapes the model has never seen, which is the exact
      // signature of the noise lottery, not of emptiness.
      const carries = (line: string) => {
        const lt = selectionTokenSet(line);
        return subjectTermsFinal.some((q) => lt.has(q) || (TOKEN_ALIASES[q] && lt.has(TOKEN_ALIASES[q]!)));
      };
      // Tautological carriers prove nothing: the command echo repeats the query because the user ran it, pass
      // boilerplate is scaffolding, and stale or host-mismatched lines are excluded from exactly the same scan
      // in the null machinery — a certified empty output is one where nothing live even mentions the subject.
      const subjectCarrier = lines.some(
        (l, li) =>
          carries(l ?? "") &&
          !/^\s*\$\s/.test(l ?? "") &&
          !/^\s*(?:PASS\b|✓\s)/.test(l ?? "") &&
          !staleParent(li) &&
          !explicitStale(li) &&
          !hostMismatchAt(li),
      );
      if (subjectCarrier) unboundSubject = true;
    }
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
    if (!byOutput) {
      byOutput = new Map();
      this.resultCache.set(outputHash, byOutput);
    } else {
      this.resultCache.delete(outputHash);
      this.resultCache.set(outputHash, byOutput);
    }
    byOutput.delete(cacheKey);
    byOutput.set(cacheKey, verdict);
    while (byOutput.size > 4) byOutput.delete(byOutput.keys().next().value!);
    while (this.resultCache.size > 12) this.resultCache.delete(this.resultCache.keys().next().value!);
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
