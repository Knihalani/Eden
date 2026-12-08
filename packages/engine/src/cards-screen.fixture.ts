import { Budget, type ChatRequest } from "@eden/llm";
import type { ContextItem, Scope } from "@eden/protocol";
import { CardEnricher, type CardScreenDeps } from "./cards";

/** Tuesday 27 October 2026, 09:00 UTC. */
export const NOW = Date.parse("2026-10-27T09:00:00Z");
export const scope: Scope = { tenantId: "t1", userId: "u1" };
export const item = (id: string, title: string, text: string): ContextItem => ({
  id: `chat:${id}`,
  sourceId: "chat",
  ref: id,
  title,
  text,
});

/** One fixed card for anything read, so extraction is observable through the maker's call count. */
export class TableMaker {
  readonly calls: number[] = [];
  verdict?: (items: unknown[]) => Promise<{ verdicts: (boolean | null)[]; costUsd: number }>;
  async make(items: ContextItem[], _today: string, _opts: object, _request: ChatRequest): Promise<object> {
    this.calls.push(items.length);
    return { cards: items.map((_, i) => ({ i, kind: "none" })) };
  }
}

/** Weights of dim 2: the score is sigmoid(first component). admitAbove 0.3, rejectBelow 0.15. */
export const weights = { dim: 2, intercept: 0, coef: [1, 0] };
export const screenWith = (embed: (texts: string[]) => Promise<number[][]>): CardScreenDeps => ({
  embedder: { id: "fake", embed },
  weights,
  admitAbove: 0.3,
  rejectBelow: 0.15,
});
export const screen = (vector: number[]) => screenWith(async (texts) => texts.map(() => [...vector]));
export type EnricherDeps = ConstructorParameters<typeof CardEnricher>[0];
export const cardEnricher = (maker: TableMaker, deps: Partial<Omit<EnricherDeps, "maker" | "budget">> = {}) =>
  new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, ...deps });

// A vet appointment: no deontic language, the measured shape of the factoid hole.
export const FACTOID = "This confirms Biscuit's appointment on 14 March at 10:30 with Dr. Anand for a check-up.";
// Constraint wording: passes the prefilter regardless of the screen.
export const CONSTRAINT = "The Kestrel cluster is frozen from 4 to 9 November.";
