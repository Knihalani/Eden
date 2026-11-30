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
  ) {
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
      if (!input.checkedFacts) return { on: "oracle proxy", hits: "this request", act: true };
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
      const words = decisive.trim().split(/\s+/).filter(Boolean);
      const fact = () => {
        if (words.length <= 20) return words.join(" ");
        // A long source sentence can put the operative word after word 20 ("the ceiling ... has now been
        // reached"). Pick the bounded contiguous span carrying the most hidden-fact vocabulary instead of
        // always quoting its preamble.
        const stop = new Set(
          "a an and are as at be been by for from has have in is it its of on or that the this to was were with".split(
            " ",
          ),
        );
        const wanted = new Set([...detail].filter((w) => !stop.has(w)));
        const token = (word: string) => word.toLowerCase().match(/[\p{L}\p{N}]+/gu)?.[0] ?? "";
        const raw = (word: string) =>
          word
            .toLowerCase()
            .replace(/^[^\p{L}\p{N}'’]+|[^\p{L}\p{N}'’]+$/gu, "")
            .replace(/’/g, "'");
        const negation = words.findIndex((word) =>
          /^(don'?t|not|never|cannot|can'?t|mustn'?t|shouldn'?t)$/u.test(raw(word)),
        );
        // A prohibition is itself the action-changing fact; never trade it away for the consequence that follows it.
        const first = negation >= 0 ? Math.max(0, negation - 19) : 0;
        const last = negation >= 0 ? Math.min(negation, words.length - 20) : words.length - 20;
        const incompleteEnd = new Set([
          "a",
          "an",
          "and",
          "are",
          "as",
          "be",
          "been",
          "is",
          "not",
          "of",
          "or",
          "the",
          "to",
        ]);
        const badEnd = (start: number) => incompleteEnd.has(token(words[start + 19]!));
        let best = first;
        let bestScore = -1;
        let bestBadEnd = false;
        for (let start = first; start <= last; start++) {
          const overlap = new Set(
            words
              .slice(start, start + 20)
              .map(token)
              .filter((w) => wanted.has(w)),
          ).size;
          const bad = badEnd(start);
          if (overlap > bestScore || (overlap === bestScore && (bestBadEnd || start > best) && (!bad || bestBadEnd))) {
            best = start;
            bestScore = overlap;
            bestBadEnd = bad;
          }
        }
        return words.slice(best, best + 20).join(" ");
      };
      return {
        on: "oracle proxy",
        hits: "this request",
        ...(input.checkedFacts ? { says: fact() } : {}),
        act: true,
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

export function taskScopedCheck(
  checker: PushChecker,
  model: OracleCheckModel,
  taskOf: (session: string) => DumpTask | undefined,
): void {
  const check = checker.check.bind(checker);
  checker.check = (scope, session, input, signal) =>
    model.run(taskOf(session), input, () => check(scope, session, input, signal));
}
