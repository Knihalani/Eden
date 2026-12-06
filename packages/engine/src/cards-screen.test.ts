import { describe, expect, test } from "bun:test";
import { Budget, FakeModel, type ChatRequest } from "@eden/llm";
import type { ContextItem, Scope } from "@eden/protocol";
import { CardEnricher, ModelCardMaker, screenScore, type CardScreenDeps } from "./cards";

/** Tuesday 27 October 2026, 09:00 UTC. */
const NOW = Date.parse("2026-10-27T09:00:00Z");
const scope: Scope = { tenantId: "t1", userId: "u1" };
const item = (id: string, title: string, text: string): ContextItem => ({
  id: `chat:${id}`,
  sourceId: "chat",
  ref: id,
  title,
  text,
});

/** One fixed card for anything read, so extraction is observable through the maker's call count. */
class TableMaker {
  readonly calls: number[] = [];
  async make(items: ContextItem[], _today: string, _opts: object, request: ChatRequest): Promise<object> {
    this.calls.push(items.length);
    return { cards: items.map((_, i) => ({ i, kind: "none" })) };
  }
}

/** Weights of dim 2: the score is sigmoid(first component). admitAbove 0.3, rejectBelow 0.15. */
const weights = { dim: 2, intercept: 0, coef: [1, 0] };
const embedder = (vector: number[]) => ({
  id: "fake",
  embed: async (texts: string[]) => texts.map(() => [...vector]),
});
const screen = (vector: number[]): CardScreenDeps => ({
  embedder: embedder(vector),
  weights,
  admitAbove: 0.3,
  rejectBelow: 0.15,
});

// A vet appointment: no deontic language, the measured shape of the factoid hole.
const FACTOID = "This confirms Biscuit's appointment on 14 March at 10:30 with Dr. Anand for a check-up.";
// Constraint wording: passes the prefilter regardless of the screen.
const CONSTRAINT = "The Kestrel cluster is frozen from 4 to 9 November.";

describe("cardsScreen: the embedding screen at extraction admission", () => {
  test("screenScore is a sigmoid over the dot product, 0 for a wrong-width vector", () => {
    expect(screenScore(weights, [0, 0])).toBeCloseTo(0.5);
    expect(screenScore(weights, [2, 0])).toBeCloseTo(0.881, 2);
    expect(screenScore(weights, [1, 0, 0])).toBe(0);
  });

  test("a prefilter-rejected factoid at the admission line is extracted", async () => {
    const maker = new TableMaker();
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: screen([2, 0]) });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenAdmitted).toBe(1);
    expect(e.stats.prefiltered).toBe(1);
  });

  test("a prefilter-rejected item under the line is dropped unread", async () => {
    const maker = new TableMaker();
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: screen([-2, 0]) });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.screenDropped).toBe(1);
    expect(e.stats.screenAdmitted).toBe(0);
  });

  test("constraint-worded noise under the reject line is dropped despite the prefilter", async () => {
    const maker = new TableMaker();
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: screen([-3, 0]) });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.screenDropped).toBe(1);
  });

  test("a constraint item over the reject line is extracted as before", async () => {
    const maker = new TableMaker();
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: screen([1, 0]) });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenDropped).toBe(0);
  });

  test("a failed embed fails open: extraction decides, as without the screen", async () => {
    const maker = new TableMaker();
    const failing = {
      embedder: { id: "fake", embed: async () => { throw new Error("endpoint down"); } },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: failing });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
  });

  test("an mlp32 head scores with its hidden layer, not a linear read", () => {
    // dim 2, hidden 2: neuron 1 fires on positive v0, neuron 2 on negative v0; W2 signs oppose so the
    // score is high only when v0 is positive. A linear head could not express the negative branch.
    const mlp = {
      dim: 2,
      arch: "mlp32" as const,
      hidden: 2,
      W1: [[1, -1], [0, 0]],
      b1: [0, 0],
      W2: [4, -4],
      b2: 0,
    };
    expect(screenScore(mlp as never, [1, 0])).toBeCloseTo(1 / (1 + Math.exp(-4)), 5);
    expect(screenScore(mlp as never, [-1, 0])).toBeCloseTo(1 / (1 + Math.exp(4)), 5);
    expect(screenScore(mlp as never, [0, 0])).toBeCloseTo(0.5, 5);
  });

  test("an mlp32 screen admits and drops through the same valves", async () => {
    const maker = new TableMaker();
    // positive v0 -> high score; negative v0 -> high score too (symmetric), zero -> low.
    const mlp = {
      dim: 2,
      arch: "mlp32" as const,
      hidden: 2,
      W1: [[1, -1], [0, 0]],
      b1: [0, 0],
      W2: [4, 4],
      b2: -2,
    };
    const deps = { embedder: { id: "fake", embed: async (texts: string[]) => texts.map((t) => (t.includes("FACT") ? [1, 0] : [0, 0])) }, weights: mlp, admitAbove: 0.3, rejectBelow: 0.15 };
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: deps as never });
    e.enqueue(scope, [item("vet", "Appointment confirmation", "FACT Your appointment for Biscuit is confirmed."), item("junk", "Selling", "Buy our noise PRODUCT today")]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenAdmitted).toBe(1);
    expect(e.stats.screenDropped).toBe(1);
  });

  test("without a screen wired the prefilter-rejected factoid is dropped as before", async () => {
    const maker = new TableMaker();
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.prefiltered).toBe(1);
  });
});
