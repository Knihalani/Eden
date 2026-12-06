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

  test("a width-incompatible embedding model bypasses the screen rather than refusing everything", async () => {
    const maker = new TableMaker();
    const wide = {
      embedder: { id: "fake", embed: async (texts: string[]) => texts.map(() => [1, 2, 3]) },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: wide });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenDropped).toBe(0);
  });

  test("an item forgotten while its batch waited for embeddings is never read", async () => {
    const maker = new TableMaker();
    // The embed holds its batch: forget lands in the middle of the wait.
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = {
      embedder: { id: "fake", embed: async (texts: string[]) => { await gate; return texts.map(() => [2, 0]); } },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: slow });
    const it = item("vet", "Appointment confirmation", FACTOID);
    e.enqueue(scope, [it]);
    await new Promise((r) => setImmediate(r));
    e.forget(scope, "chat");
    release();
    await e.idle();
    expect(maker.calls).toEqual([]);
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
