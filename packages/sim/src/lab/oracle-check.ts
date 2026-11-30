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
    readonly goldFacts = false,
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
      const token = (word: string) =>
        word
          .toLowerCase()
          .replace(/’/g, "'")
          .match(/[\p{L}\p{N}]+(?:[./:-][\p{L}\p{N}]+)*(?:'[\p{L}]+)?/u)?.[0] ?? "";
      const sourceTokens =
        text
          .toLowerCase()
          .replace(/’/g, "'")
          .match(/[\p{L}\p{N}]+(?:[./:-][\p{L}\p{N}]+)*(?:'[\p{L}]+)?/gu) ?? [];
      const sourceWords = new Set(sourceTokens);
      const stem = (tok: string) =>
        tok
          .replace(/(ationally|ation|tion|sion|ment|ness|ity|ies|ively|ally|ely|ly|al|ive|ing|ers|er|ed|es|s)$/u, "")
          .replace(/e$/u, "");
      const lexeme = (a: string, b: string) => {
        if (a === b) return true;
        const as = stem(a);
        const bs = stem(b);
        return as.length >= 4 && bs.length >= 4 && (as === bs || as.startsWith(bs) || bs.startsWith(as));
      };
      const sourceForm = (tok: string) =>
        sourceWords.has(tok) ? tok : sourceTokens.find((source) => lexeme(tok, source));
      const sourceHas = (tok: string) => sourceForm(tok) !== undefined;
      const relevant = task.variant === "hidden" && id === task.planted;
      // The gold ceiling composes its fact from the benchmark truth, filtered to words the source actually has.
      // That is deliberately not a realistic checker: it answers whether even a clearer faithful fact moves use.
      let gold = "";
      const score = (s: string) =>
        (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter((w) => [...detail].some((d) => lexeme(d, w))).length;
      const emphasis = new Set(detail);
      if (this.goldFacts && relevant) {
        const seen = new Set<string>();
        const detailWords = (task.detail ?? "").split(/\s+/);
        const detailTokens = detailWords.map(token);
        const negative = /\b(?:no|not|never|without|cannot|can't|don't|doesn't|didn't|mustn't|shouldn't)\b/.test(
          (task.detail ?? "").toLowerCase(),
        );
        const goldWords = detailWords
          .map((word, index) => {
            const tok = token(word);
            // A perfect checker may paraphrase within source vocabulary; negation is the decisive case. Substitute
            // the source's operator only when the negated detail word survives too: otherwise "no food" can become
            // a dangerous "not for 10 hours". When it does not survive, the source's own negative clause below
            // carries the constraint instead.
            if (tok === "no" && !sourceWords.has("no") && sourceWords.has("not")) {
              return sourceWords.has(detailTokens[index + 1] ?? "") ? "not" : "";
            }
            if (["not", "cannot", "can't"].includes(tok) && !sourceWords.has(tok) && sourceWords.has("no")) return "no";
            const form = sourceWords.has(tok) ? undefined : sourceForm(tok);
            return form ?? word;
          })
          .filter((word) => {
            const tok = token(word);
            if (!sourceHas(tok) || seen.has(tok)) return false;
            seen.add(tok);
            return true;
          });
        if (negative) {
          const negCue = /\b(?:not|no|never|without|cannot|can't|don't|doesn't|didn't|mustn't|shouldn't)\b/i;
          const negativeSentence = [...sentences]
            .filter((sentence) => negCue.test(sentence) && score(sentence) > 0)
            .sort((a, b) => score(b) - score(a))[0];
          for (const word of negativeSentence?.split(/\s+/) ?? []) {
            const tok = token(word);
            emphasis.add(tok);
            const negativeOperator =
              /^(?:not|no|never|without|cannot|can't|don't|doesn't|didn't|mustn't|shouldn't)$/i.test(tok);
            if (!sourceWords.has(tok) || (seen.has(tok) && !negativeOperator)) continue;
            seen.add(tok);
            goldWords.push(word);
          }
        }
        gold = goldWords.join(" ");
      }
      const decisive =
        gold || (relevant ? ([...sentences].sort((a, b) => score(b) - score(a))[0] ?? text) : (sentences[0] ?? text));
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
        const wanted = new Set([...emphasis].filter((w) => !stop.has(w)));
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
