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

/** Resolves a citation to the corpus item it stands for: by item id, then by url (an MCP connector mints its own ids). */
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
  citations: number;
}

/** One answer against one question's gold: each gold item counts once, cited by itself or by a copy holding its evidence. */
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
  return { cited: c / q.gold.length, shown: s / q.gold.length, citations: res.citations.length };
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
