/**
 * The generalisation benchmark's scorer (plans/generalisation.md, D2350). Retrieval-level and model-free: what the
 * agent is handed for each question in each wording, against the writer's gold items and verbatim evidence.
 *
 * - `cited`: a citation is a gold item, or an item whose text holds the evidence (so a duplicate copy counts);
 * - `shown`: the evidence itself is in the answer text the agent reads (compaction may cut it);
 * - a list question scores the fraction of its gold items cited / shown.
 * A question's `worst` is its lowest score over the four wordings: a question counts only if every wording does.
 */
import type { AskResponse, ContextItem } from "@eden/protocol";
import type { Corpus } from "./corpus";
import type { QuestionKind } from "./splits";

export const WORDINGS = ["question", "imperative", "terse", "indirect"] as const;
export type Wording = (typeof WORDINGS)[number];

export interface Question {
  id: string;
  kind: QuestionKind;
  gold: string[];
  evidence: string[];
  answer: string;
  wordings: Record<Wording, string>;
}

export interface QuestionSet {
  corpus: string;
  questions: Question[];
}

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/<[^>]+>/g, " ")
    .replace(/&[a-z#0-9]+;/g, " ")
    .replace(/[^\p{L}\p{N}$%.@]+/gu, " ")
    .trim();

/**
 * Resolves a citation to the corpus item it stands for: by item id, then by url (an MCP connector mints its own ids).
 */
export class Resolver {
  private readonly byId = new Map<string, ContextItem>();
  private readonly byUrl = new Map<string, ContextItem>();
  private readonly normed = new Map<string, string>();
  constructor(corpus: Corpus) {
    for (const s of corpus.sources)
      for (const i of s.items) {
        this.byId.set(i.id, i);
        if (i.url) this.byUrl.set(i.url, i);
      }
  }
  item(c: { itemId: string; url?: string }): ContextItem | undefined {
    return this.byId.get(c.itemId) ?? (c.url ? this.byUrl.get(c.url) : undefined);
  }
  textOf(item: ContextItem): string {
    let t = this.normed.get(item.id);
    if (t === undefined) this.normed.set(item.id, (t = norm(`${item.title}\n${item.text}`)));
    return t;
  }
}

export interface Scored {
  cited: number;
  shown: number;
  /** The answer itself is in the text: a who's name, a when's date in any common form, else the evidence (shown). */
  answered: number;
  citations: number;
}

const MONTHS = [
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
];
const NAME_STOP = new Set([
  "the",
  "and",
  "of",
  "from",
  "at",
  "on",
  "in",
  "a",
  "an",
  "by",
  "for",
  "to",
  "with",
  "user",
  "team",
  "group",
]);

/** The calendar day an answer names ("Thursday, January 3, 2002", "30 May 2020", "2021-09-22", "3/1/2002"), if one. */
export function dayOf(answer: string): { y: number; m: number; d: number } | null {
  const a = answer.toLowerCase();
  let m = a.match(/(\d{4})-(\d{2})-(\d{2})/);
  if (m) return { y: +m[1]!, m: +m[2]!, d: +m[3]! };
  const month = "(" + MONTHS.map((x) => x.slice(0, 3) + "[a-z]*").join("|") + ")";
  m = a.match(new RegExp(`${month}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(\\d{4})`));
  if (m) return { y: +m[3]!, m: MONTHS.findIndex((x) => m![1]!.startsWith(x.slice(0, 3))) + 1, d: +m[2]! };
  m = a.match(new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s+${month}\\.?,?\\s+(\\d{4})`));
  if (m) return { y: +m[3]!, m: MONTHS.findIndex((x) => m![2]!.startsWith(x.slice(0, 3))) + 1, d: +m[1]! };
  m = a.match(/\b(\d{1,2})\/(\d{1,2})\/(\d{2,4})\b/);
  if (m) return { y: +m[3]! < 100 ? 2000 + +m[3]! : +m[3]!, m: +m[1]!, d: +m[2]! };
  return null;
}

/** Whether a text names the day: ISO, "January 3, 2002", "3 Jan 2002", "1/3/2002", "Jan 3 2002" forms. */
export function namesDay(text: string, day: { y: number; m: number; d: number }): boolean {
  const t = text.toLowerCase();
  const pad = (n: number) => String(n).padStart(2, "0");
  if (t.includes(`${day.y}-${pad(day.m)}-${pad(day.d)}`)) return true;
  const mon = MONTHS[day.m - 1]!.slice(0, 3);
  const forms = [
    new RegExp(`\\b${mon}[a-z]*\\.?\\s+0?${day.d}(?:st|nd|rd|th)?\\b[^\\d]{0,12}${day.y}`),
    new RegExp(`\\b0?${day.d}(?:st|nd|rd|th)?\\s+${mon}[a-z]*\\.?,?\\s+${day.y}`),
    new RegExp(`\\b0?${day.m}/0?${day.d}/(?:${day.y}|${String(day.y).slice(2)})\\b`),
  ];
  return forms.some((f) => f.test(t));
}

/** Whether a text carries a who-answer: most of its name words (two letters or more), as words. */
export function namesWho(text: string, answer: string): boolean {
  const words = norm(answer.replace(/\([^)]*\)/g, " "))
    .split(" ")
    .filter((w) => w.length >= 2 && !NAME_STOP.has(w));
  if (words.length === 0) return false;
  const t = ` ${norm(text)} `;
  const hit = words.filter((w) => t.includes(` ${w} `)).length;
  return hit >= Math.ceil(words.length / 2);
}

/**
 * One answer against one question's gold: each gold item counts once, cited by itself or by a copy holding its
 * evidence.
 */
export function scoreAnswer(q: Question, res: AskResponse, resolver: Resolver): Scored {
  const cited = res.citations.map((c) => resolver.item(c)).filter((i): i is ContextItem => i !== undefined);
  const answer = norm(res.answer);
  let c = 0;
  let s = 0;
  for (let g = 0; g < q.gold.length; g++) {
    const ev = norm(q.evidence[g] ?? q.evidence[0] ?? "");
    if (cited.some((i) => i.id === q.gold[g] || (ev.length >= 6 && resolver.textOf(i).includes(ev)))) c++;
    if (ev.length >= 6 && answer.includes(ev)) s++;
  }
  const answered = answeredOf(q, res.answer, s / q.gold.length);
  return { cited: c / q.gold.length, shown: s / q.gold.length, answered, citations: res.citations.length };
}

/** Whether an answer's text answers: 1 when it names a who or when question's answer, else the share it shows. */
function answeredOf(q: Question, answer: string, shown: number): number {
  if (q.kind === "who" && namesWho(answer, q.answer)) return 1;
  if (q.kind === "when") {
    const day = dayOf(q.answer);
    if (day && namesDay(answer, day)) return 1;
  }
  return shown;
}

/** A mean with a 95% percentile-bootstrap interval over questions (seeded, so a rerun reports the same interval). */
export function meanCi(
  xs: readonly number[],
  reps = 2000,
  seed = 2350,
): { mean: number; lo: number; hi: number; n: number } {
  const n = xs.length;
  if (n === 0) return { mean: NaN, lo: NaN, hi: NaN, n };
  const mean = xs.reduce((a, b) => a + b, 0) / n;
  let x = seed >>> 0;
  const rand = () => (x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const means: number[] = [];
  for (let r = 0; r < reps; r++) {
    let sum = 0;
    for (let i = 0; i < n; i++) sum += xs[Math.floor(rand() * n)]!;
    means.push(sum / n);
  }
  means.sort((a, b) => a - b);
  return { mean, lo: means[Math.floor(0.025 * reps)]!, hi: means[Math.floor(0.975 * reps)]!, n };
}
