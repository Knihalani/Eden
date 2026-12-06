import { describe, expect, test } from "bun:test";
import { Budget, type ChatRequest } from "@eden/llm";
import type { ContextItem, Scope } from "@eden/protocol";
import { CardEnricher, screenScore, type CardScreenDeps } from "./cards";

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
  verdict?: (items: unknown[]) => Promise<{ verdicts: (boolean | null)[]; costUsd: number }>;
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
    const e = new CardEnricher({
      maker: maker as never,
      budget: new Budget(),
      now: () => NOW,
      screen: screen([-2, 0]),
    });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.screenDropped).toBe(1);
    expect(e.stats.screenAdmitted).toBe(0);
  });

  test("constraint-worded noise under the reject line is dropped despite the prefilter", async () => {
    const maker = new TableMaker();
    const e = new CardEnricher({
      maker: maker as never,
      budget: new Budget(),
      now: () => NOW,
      screen: screen([-3, 0]),
    });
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

  test("the sweep reports every queued item's judgment before extraction reaches it", async () => {
    const maker = new TableMaker();
    const judged: string[] = [];
    const deps = {
      embedder: { id: "fake", embed: async (texts: string[]) => texts.map(() => [0, 0]) },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({
      maker: maker as never,
      budget: new Budget(),
      now: () => NOW,
      screen: deps,
      judge: (_scope: never, hash: string) => judged.push(hash),
    } as never);
    // thirty items: extraction's first batch is bounded well under that, but one drain's sweep covers all
    e.enqueue(
      scope,
      Array.from({ length: 30 }, (_, i) => item("s" + i, "Noise " + i, FACTOID + " " + i)),
    );
    await e.idle();
    expect(judged.length).toBe(30);
  });

  test("parseVerdicts reads index-aligned noise flags and fails open on garbage", async () => {
    const { parseVerdicts } = await import("./cards");
    expect(parseVerdicts('{"verdicts":[{"i":0,"noise":true},{"i":2,"noise":false}]}', 3)).toEqual([true, null, false]);
    expect(parseVerdicts("not json at all", 2)).toEqual([null, null]);
    expect(parseVerdicts('{"verdicts":[{"i":9,"noise":true}]}', 2)).toEqual([null, null]);
  });

  test("extraction yields while the dense backfill is uncovered, then reads", async () => {
    const maker = new TableMaker();
    let yielding = true;
    const e = new CardEnricher({
      maker: maker as never,
      budget: new Budget(),
      now: () => NOW,
      extractionYield: () => yielding,
    } as never);
    e.enqueue(scope, [item("y1", "Freeze notice", CONSTRAINT)]);
    await new Promise((r) => setTimeout(r, 100));
    expect(maker.calls).toEqual([]);
    yielding = false;
    await e.idle();
    expect(maker.calls).toEqual([1]);
  });

  test("a noise verdict re-reports the hash as confident noise through the judge channel", async () => {
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => true as boolean | null), costUsd: 0 });
    const judged: [string, number][] = [];
    const deps = {
      embedder: { id: "fake", embed: async (texts: string[]) => texts.map(() => [0, 0]) },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({
      maker: maker as never,
      budget: new Budget(),
      now: () => NOW,
      screen: deps,
      judge: (_scope: never, hash: string, score: number) => judged.push([hash, score]),
    } as never);
    e.enqueue(scope, [item("v1", "Petting zoo day", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 50));
    // the screen's score first, then the verdict's 0.02 override
    expect(judged.some(([, s]) => s === 0.02)).toBe(true);
  });

  test("a failed embed fails open: extraction decides, as without the screen", async () => {
    const maker = new TableMaker();
    const failing = {
      embedder: {
        id: "fake",
        embed: async () => {
          throw new Error("endpoint down");
        },
      },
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
      W1: [
        [1, -1],
        [0, 0],
      ],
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
      W1: [
        [1, -1],
        [0, 0],
      ],
      b1: [0, 0],
      W2: [4, 4],
      b2: -2,
    };
    const deps = {
      embedder: {
        id: "fake",
        embed: async (texts: string[]) => texts.map((t) => (t.includes("FACT") ? [1, 0] : [0, 0])),
      },
      weights: mlp,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: deps as never });
    e.enqueue(scope, [
      item("vet", "Appointment confirmation", "FACT Your appointment for Biscuit is confirmed."),
      item("junk", "Selling", "Buy our noise PRODUCT today"),
    ]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenAdmitted).toBe(1);
    expect(e.stats.screenDropped).toBe(1);
  });

  test("a wrong-width vector fails open for prefilter-passed items: a changed embedding model is no screen", async () => {
    const maker = new TableMaker();
    // Weights are dim 2; the embedder returns dim 3 — the width mismatch must not reject what the prefilter passed.
    const e = new CardEnricher({
      maker: maker as never,
      budget: new Budget(),
      now: () => NOW,
      screen: screen([1, 0, 0]),
    });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenDropped).toBe(0);
  });

  test("an item forgotten while its embed is in flight is never sent to the model", async () => {
    const maker = new TableMaker();
    let enricher!: CardEnricher;
    const forgetting = {
      embedder: {
        id: "fake",
        embed: async (texts: string[]) => {
          enricher.forget(scope, "chat");
          return texts.map(() => [2, 0]);
        },
      },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    enricher = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: forgetting });
    enricher.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await enricher.idle();
    expect(maker.calls).toEqual([]);
  });

  test("a copy forgotten while its embed fails open is never sent to the model", async () => {
    const maker = new TableMaker();
    let enricher!: CardEnricher;
    const forgetting = {
      embedder: {
        id: "fake",
        embed: async () => {
          enricher.forget(scope, "chat");
          throw new Error("endpoint down");
        },
      },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    enricher = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: forgetting });
    enricher.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await enricher.idle();
    expect(maker.calls).toEqual([]);
  });

  test("extraction proceeds when a copy survives though the enqueued copy was forgotten mid-embed", async () => {
    const maker = new TableMaker();
    let enricher!: CardEnricher;
    // The same content arrives from two sources; the enqueued copy's source is forgotten during the embed,
    // but the surviving copy means the content is still held and still worth its card.
    const surviving = { ...item("ops", "Freeze notice", CONSTRAINT), id: "other:ops", sourceId: "other" };
    const forgettingOne = {
      embedder: {
        id: "fake",
        embed: async (texts: string[]) => {
          enricher.forget(scope, "chat");
          return texts.map(() => [1, 0]);
        },
      },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    enricher = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: forgettingOne });
    enricher.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    enricher.enqueue(scope, [surviving]);
    await enricher.idle();
    expect(maker.calls).toEqual([1]);
  });

  test("an item counts as pending continuously through the screen's embed", async () => {
    const maker = new TableMaker();
    let release!: () => void;
    const blocked = {
      embedder: {
        id: "fake",
        embed: async (texts: string[]) =>
          new Promise<number[][]>((resolve) => {
            release = () => resolve(texts.map(() => [1, 0]));
          }),
      },
      weights,
      admitAbove: 0.3,
      rejectBelow: 0.15,
    };
    const e = new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, screen: blocked });
    const ops = item("ops", "Freeze notice", CONSTRAINT);
    e.enqueue(scope, [ops]);
    // Wait until the drain is inside the blocked embed, then read the pending marker in that window.
    for (let i = 0; i < 200 && release === undefined; i++) await new Promise((r) => setTimeout(r, 5));
    expect(e.cardPending(scope, ops)).toBe(true);
    release();
    await e.idle();
    expect(maker.calls).toEqual([1]);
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
