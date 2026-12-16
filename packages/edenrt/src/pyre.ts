/**
 * Python 3 `re` and `str` semantics in JavaScript, as far as the tokenisers (spec_link.py, spec_time.py,
 * spec_recall.py) need them. Every regex here is compiled with the `u` flag only, never `i`:
 *
 *  - `\w`, `\s`, `\d` and `\b` are Unicode-aware in Python str patterns (ASCII-only in JS): w / W, s / S, d and the
 *    lookarounds below. `\w` = letters, numbers and `_` (str.isalnum), `\s` = str.isspace, `\d` = Nd.
 *  - re.I is reproduced by expanding each cased letter of a literal into the class of characters Python matches it
 *    with (simple case folding plus sre's extra equivalences: i ~ İ ı, k ~ K (Kelvin), s ~ ſ), because JS `iu` also
 *    folds characters such as U+0345 into `\p{L}` classes, which Python does not.
 *  - `$` (no MULTILINE) also matches before a final newline.
 *  - Indices are UTF-16 in JS and code points in Python: cpBack / cpGapAtMost / cpSlice convert where it matters.
 *
 * Checked against CPython 3.13 (Unicode 15.1) over every code point: the classes agree except for characters
 * assigned after Unicode 15.1, which Bun's newer Unicode tables know and Python's do not.
 */

/** Class bodies (for use inside `[...]`). */
export const W = "\\p{L}\\p{N}_";
export const S = "\\t\\n\\v\\f\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
/** Atoms. */
export const w = `[${W}]`;
export const s = `[${S}]`;
export const nonS = `[^${S}]`;
export const d = "\\p{Nd}";
/** `\b` where the next character is known to be a word character. */
export const bL = `(?<!${w})`;
/** `\b` where the previous character is known to be a word character. */
export const bR = `(?!${w})`;
/** `\b` in general. */
export const b = `(?:(?<=${w})(?!${w})|(?<!${w})(?=${w}))`;
/** Python's `$` without MULTILINE: the end, or just before a newline that ends the string. */
export const end = "(?=\\n?(?![\\s\\S]))";

export const re = (src: string, flags = "u"): RegExp => new RegExp(src, flags);

const META = /[\\^$.*+?()[\]{}|/]/g;
/** re.escape for a JS pattern (u mode rejects needless escapes, so only syntax characters are escaped). */
export const esc = (t: string): string => t.replace(META, "\\$&");

const FOLD_EXTRA: Record<string, string> = { i: "\u0130\u0131", k: "\u212a", s: "\u017f", "\u00df": "\u1e9e" };

/** A literal under re.I: every cased letter becomes the class of what Python's re.I matches it with. */
export function ci(literal: string): string {
  let out = "";
  for (const c of literal.toLowerCase()) {
    const up = c.toUpperCase();
    if (up === c && !FOLD_EXTRA[c]) {
      out += esc(c);
      continue;
    }
    out += `[${c}${[...up].length === 1 && up !== c ? up : ""}${FOLD_EXTRA[c] ?? ""}]`;
  }
  return out;
}

interface Trie {
  end: boolean;
  next: Map<string, Trie>;
  /** Children and the end of a word, in the order the words first reach them. */
  order: string[];
}

/**
 * `w1|w2|...` under re.I (or plain with `fold` false), as a trie: `jan(?:uary|)|feb(?:...)`. The same matches as the
 * flat alternation: alternatives that share a node are tried in their original order, and alternatives that part at
 * a node start with different letters (disjoint case-fold classes), so at most one branch can match there.
 */
export function alt(words: readonly string[], fold = true): string {
  const root: Trie = { end: false, next: new Map(), order: [] };
  for (const word of words) {
    let t = root;
    for (const c of fold ? word.toLowerCase() : word) {
      let n = t.next.get(c);
      if (!n) {
        n = { end: false, next: new Map(), order: [] };
        t.next.set(c, n);
        t.order.push(c);
      }
      t = n;
    }
    if (!t.end) t.order.push("");
    t.end = true;
  }
  const emit = (t: Trie): string => {
    const parts = t.order.map((c) => (c ? (fold ? ci(c) : esc(c)) + emit(t.next.get(c)!) : ""));
    if (parts.length === 1) return parts[0]!;
    return `(?:${parts.join("|")})`;
  };
  return emit(root);
}

/** `[a-z]` under re.I. */
export const AZ_I = "[a-zA-Z\\u0130\\u0131\\u212a\\u017f]";

const SPACE = re(`^${s}$`);
/** str.isspace() of one character. */
export const isSpace = (c: string): boolean => SPACE.test(c);

/** str.strip() with no argument (Python's whitespace, not JS trim's). */
export function pyStrip(t: string): string {
  let a = 0;
  let z = t.length;
  while (a < z && isSpace(t[a]!)) a++;
  while (z > a && isSpace(t[z - 1]!)) z--;
  return t.slice(a, z);
}

const UPPER = /^\p{Uppercase}/u;
/** str.isupper() of the first code point of t (Lu and Other_Uppercase). */
export const firstIsUpper = (t: string): boolean => UPPER.test(t);

const ND = /^\p{Nd}$/u;
const digitCache = new Map<number, number>();
/** The value of a Unicode decimal digit: Nd digits come in runs of ten code points, 0 to 9. */
function digitValue(cp: number): number {
  if (cp >= 48 && cp <= 57) return cp - 48;
  let v = digitCache.get(cp);
  if (v === undefined) {
    let n = 0;
    while (ND.test(String.fromCodePoint(cp - n - 1))) n++;
    v = n % 10;
    digitCache.set(cp, v);
  }
  return v;
}

/** int() of a run of Unicode decimal digits (what `\d+` matched in Python). */
export function pyInt(digits: string): number {
  let v = 0;
  for (const c of digits) v = v * 10 + digitValue(c.codePointAt(0)!);
  return v;
}

/** Python's % for ints (the sign of the divisor). */
export const mod = (a: number, n: number): number => ((a % n) + n) % n;

const SURR = /[\ud800-\udfff]/;
export const hasSurrogates = (t: string): boolean => SURR.test(t);

/** t[:n] in code points. */
export function cpSlice(t: string, n: number): string {
  if (t.length <= n || !hasSurrogates(t.slice(0, 2 * n))) return t.slice(0, n);
  let i = 0;
  for (let k = 0; k < n && i < t.length; k++) i += isPair(t, i) ? 2 : 1;
  return t.slice(0, i);
}

const isPair = (t: string, i: number): boolean => {
  const c = t.charCodeAt(i);
  return c >= 0xd800 && c < 0xdc00 && i + 1 < t.length && (t.charCodeAt(i + 1) & 0xfc00) === 0xdc00;
};

/** The UTF-16 index n code points before index i (not before 0): Python's text[max(0, i - n):i]. */
export function cpBack(t: string, i: number, n: number): number {
  for (let k = 0; k < n && i > 0; k++) i -= i >= 2 && isPair(t, i - 2) ? 2 : 1;
  return i;
}

/** 0 <= (code points from UTF-16 index a to b) <= n. */
export function cpGapAtMost(t: string, a: number, b: number, n: number): boolean {
  const g = b - a;
  if (g < 0) return false;
  if (g <= n) return true;
  if (g > 2 * n) return false;
  return [...t.slice(a, b)].length <= n;
}
