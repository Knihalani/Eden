import { AsyncLocalStorage } from "node:async_hooks";
import { CHECK_MAX_ITEMS, SHEET_MAX_CARDS, type PushChecker, type PushCheckInput } from "@eden/engine";
import type { ChatRequest, ChatResponse, Model } from "@eden/llm";
import { draw } from "./reader-stub";
import type { DumpTask } from "./check-dump";

interface CheckTruth {
  task: DumpTask;
  ids: string[];
  rules: string[];
  input: PushCheckInput;
}

export class OracleCheckModel implements Model {
  readonly id = "oracle-push-check";
  readonly stats = { inputTokens: 0, outputTokens: 0 };
  private readonly context = new AsyncLocalStorage<CheckTruth>();

  constructor(
    readonly tp = 1,
    readonly fp = 0,
    readonly explain = false,
    readonly raw = false,
  ) {
    if (explain && raw) throw new Error("oracle check cannot compose raw and explained ceilings");
    for (const [name, rate] of [
      ["TP", tp],
      ["FP", fp],
    ] as const) {
      if (!Number.isFinite(rate) || rate < 0 || rate > 1) throw new Error(`check ${name} must be in [0,1]`);
    }
  }

  run<T>(task: DumpTask | undefined, input: PushCheckInput, fn: () => T): T {
    if (!task) throw new Error("oracle check has no task labels");
    return this.context.run(
      {
        task: { ...task },
        ids: input.items.slice(0, CHECK_MAX_ITEMS).map((i) => i.id),
        rules: input.sheet?.slice(0, SHEET_MAX_CARDS).map((i) => i.id) ?? [],
        input,
      },
      fn,
    );
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const truth = this.context.getStore();
    if (!truth) throw new Error("oracle check called outside its task");
    if (request.signal?.aborted) throw request.signal.reason;
    const { task, ids, rules, input } = truth;
    const selected = (id: string) => {
      const relevant = task.variant === "hidden" && id === task.planted;
      const key = JSON.stringify([task.suite, task.seed, task.variant, task.template, id]);
      return draw(key) < (relevant ? this.tp : this.fp);
    };
    const link = (id: string, text: string) => {
      const ans = input.implicitAsk ? { ans: task.variant === "hidden" && id === task.planted } : {};
      if (!input.checkedFacts) return { on: "oracle proxy", hits: "this request", act: true, ...ans };
      // Structured records put decisive lines after reference metadata without sentence punctuation; newline is a
      // sentence boundary too, or one long prefix can outscore the constraint by sheer volume.
      const sentences = text
        .split(/\n+/)
        .flatMap((line) => line.match(/[^.!?]+[.!?]+(?:\s|$)|[^.!?]+$/g) ?? [line])
        .filter((line) => line.trim());
      const detail = new Set((task.detail ?? "").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []);
      const score = (s: string) => (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => detail.has(w)).length;
      const decisive =
        task.variant === "hidden" && id === task.planted
          ? ([...sentences].sort((a, b) => score(b) - score(a))[0] ?? text)
          : (sentences[0] ?? text);
      // Reader excerpts mark a cut with an ellipsis, often in the middle of a word. Those fragments are not facts
      // the cached item can verify (`checkedFact` reads the whole item), so compression never emits them.
      const visible = decisive
        .replace(/\S*…\S*/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      const words = visible.split(/\s+/).filter(Boolean);
      const fact = () => {
        if (words.length <= 20) return words.join(" ");
        // Compress by omission, in source order: a contiguous 20-word window often cannot hold both sides of a
        // constraint ("shall not underlet ... without written consent"), while dropping low-information words can.
        const stop = new Set(
          "a an and are as at be been by for from has have in is it its of on or that the this to was were with".split(
            " ",
          ),
        );
        const wanted = new Set([...detail].filter((w) => !stop.has(w)));
        const token = (word: string) =>
          word
            .toLowerCase()
            .replace(/’/g, "'")
            .match(/[\p{L}\p{N}]+(?:'[\p{L}]+)?/u)?.[0] ?? "";
        const constraint = new Set(
          "approval before cancel cancelled cancelling cap consent delay delayed exceed exceeds forbid forbids forfeit forfeited freeze frozen hold limit must never no not paid pay payment permit prohibit prohibited received redecorate refund refundable repair require required requires shall should underlet underletting unless until without cannot can't don't doesn't didn't mustn't shouldn't".split(
            " ",
          ),
        );
        const low = new Set(
          "a an and are as at be been by for from has have had in is it its of on or that the this these those to was were we you your".split(
            " ",
          ),
        );
        const stems = [...wanted].filter((w) => w.length > 4);
        const detailish = (tok: string) =>
          wanted.has(tok) || (tok.length > 4 && stems.some((w) => w.startsWith(tok) || tok.startsWith(w)));
        const kept = words.map((word, index) => {
          const tok = token(word);
          let score = 1;
          if (detailish(tok)) score += 5;
          if (constraint.has(tok)) score += 6;
          if (/\d/.test(tok)) score += 2;
          if (/^\p{Lu}/u.test(word)) score += 1;
          if (low.has(tok)) score -= 2;
          return { word, score, index };
        });
        // `checkedFact` bounds the validated line to 160 bytes as well as 20 words. Fit both here: otherwise the
        // validator's hard truncation can cut away the operative end the compression correctly chose to keep.
        while (kept.length > 20 || new TextEncoder().encode(kept.map((entry) => entry.word).join(" ")).length > 150) {
          let drop = 0;
          for (let i = 1; i < kept.length; i++) {
            if (kept[i]!.score < kept[drop]!.score) drop = i;
          }
          kept.splice(drop, 1);
        }
        const trailing = new Set([
          "a",
          "an",
          "and",
          "are",
          "as",
          "be",
          "been",
          "him",
          "is",
          "it",
          "not",
          "of",
          "or",
          "the",
          "them",
          "to",
        ]);
        while (kept.length && trailing.has(token(kept[kept.length - 1]!.word))) kept.pop();
        return kept.map((entry) => entry.word).join(" ");
      };
      return {
        on: "oracle proxy",
        hits: "this request",
        ...(input.checkedFacts ? { says: fact() } : {}),
        act: true,
        ...ans,
      };
    };
    const items = ids.flatMap((id, i) => (selected(id) ? [{ i: i + 1, ...link(id, input.items[i]!.text) }] : []));
    const text = JSON.stringify({
      items,
      ...(rules.length
        ? {
            rules: rules.flatMap((id, r) =>
              !ids.includes(id) && selected(id) ? [{ r: r + 1, ...link(id, input.sheet![r]!.statement) }] : [],
            ),
          }
        : {}),
    });
    const inputTokens = Math.ceil(request.messages.reduce((n, m) => n + m.content.length, 0) / 4);
    const outputTokens = Math.ceil(text.length / 4);
    this.stats.inputTokens += inputTokens;
    this.stats.outputTokens += outputTokens;
    return {
      text,
      model: this.id,
      costUsd: 0,
      latencyMs: 0,
      usage: { inputTokens, outputTokens, cachedInputTokens: 0 },
    };
  }
}

/**
 * The raw-detail ceiling: the longest high-overlap source-visible sentences the checker input already carries, with no
 * actionability synthesis. Unlike `explain`, which writes the benchmark's conclusion, this isolates whether simply
 * surfacing the decisive source text would be enough. Selection still uses the hidden detail, so it is a ceiling too.
 */
export function rawDetail(text: string, detail: string, max = 320): string {
  const parts = text
    .split(/\n+/)
    .flatMap((line) => line.split(/(?<=[.!?])\s+/))
    .map((part) => part.replace(/\s+/g, " ").trim())
    .filter((part) => part.length > 1 && !/^(?:from|date|subject):/i.test(part));
  const stop = new Set(
    "a an and are as at be been by for from has have in is it its of on or so that the this to was were with".split(
      " ",
    ),
  );
  const wanted = new Set((detail.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((token) => !stop.has(token)));
  const scored = parts.map((part, index) => {
    const tokens = part.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const hits = new Set(tokens.filter((token) => wanted.has(token)));
    return { part, index, score: hits.size };
  });
  const picked: { part: string; index: number }[] = [];
  let used = 0;
  for (const entry of [...scored].sort((a, b) => b.score - a.score || a.index - b.index)) {
    if (entry.score === 0 || entry.part.length > max) continue;
    const cost = entry.part.length + (picked.length ? 1 : 0);
    if (used + cost > max) continue;
    picked.push(entry);
    used += cost;
  }
  return picked
    .sort((a, b) => a.index - b.index)
    .map((entry) => entry.part)
    .join(" ");
}

export function taskScopedCheck(
  checker: PushChecker,
  model: OracleCheckModel,
  taskOf: (session: string) => DumpTask | undefined,
): void {
  const check = checker.check.bind(checker);
  checker.check = async (scope, session, input, signal) => {
    const task = taskOf(session);
    const read = await model.run(task, input, () => check(scope, session, input, signal));
    if (
      (!model.explain && !model.raw) ||
      task?.variant !== "hidden" ||
      !task.planted ||
      !read.changes?.has(task.planted)
    ) {
      return read;
    }
    // Circular ceilings: `explain` writes the benchmark conclusion; `raw` only re-presents source-visible text the
    // checker input already carried. Product render bounds still apply to both.
    const changes = new Map(read.changes);
    const item = input.items.find((x) => x.id === task.planted);
    changes.set(task.planted, model.explain ? (task.detail ?? "") : rawDetail(item?.text ?? "", task.detail ?? ""));
    return { ...read, changes };
  };
}
