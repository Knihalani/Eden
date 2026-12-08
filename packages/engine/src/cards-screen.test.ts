import { describe, expect, test } from "bun:test";
import type { Scope } from "@eden/protocol";
import { screenScore } from "./cards";
import { scope, item, TableMaker, screenWith, screen, cardEnricher, FACTOID, CONSTRAINT } from "./cards-screen.fixture";

describe("cardsScreen: the embedding screen at extraction admission", () => {
  test("extraction yields while the dense backfill is uncovered, then reads", async () => {
    const maker = new TableMaker();
    let yielding = true;
    const e = cardEnricher(maker, {
      extractionYield: () => yielding,
    });
    e.enqueue(scope, [item("y1", "Freeze notice", CONSTRAINT)]);
    await new Promise((r) => setTimeout(r, 100));
    expect(maker.calls).toEqual([]);
    yielding = false;
    await e.idle();
    expect(maker.calls).toEqual([1]);
  });

  test("the sweep narrows its embed batches to what the endpoint can answer instead of starving", async () => {
    // Fixed-width embed batches are the dense backfill's measured failure shape: a wide batch on a
    // contended endpoint outgrows the client timeout every time, and a sweep that retries the same
    // width forever scores nothing — xlhc12 measured scores=1 forty minutes into boot ingestion.
    const widths: number[] = [];
    const embedder = async (texts: string[]) => {
      widths.push(texts.length);
      if (texts.length > 4) throw new Error("endpoint timeout");
      return texts.map(() => [0, 0]);
    };
    const judged = new Map<string, number>();
    const e = cardEnricher(new TableMaker(), {
      screen: screenWith(embedder),
      judge: ((_s: Scope, hash: string, score: number) => void judged.set(hash, score)) as never,
      now: () => Date.now(),
    });
    const items = Array.from({ length: 6 }, (_, i) => item("w" + i, "Item " + i, CONSTRAINT + " " + i));
    e.enqueue(scope, items, () => true);
    for (let k = 0; k < 150 && judged.size < 6; k++) await new Promise((r) => setTimeout(r, 100));
    expect(judged.size).toBe(6);
    // Width halved from 32 down to what answers, never wider than the failure.
    expect(widths.some((w) => w > 4)).toBe(true);
    expect(Math.max(...widths.filter((w) => w <= 4))).toBeLessThanOrEqual(4);
  }, 25_000);

  test("a prefilter-rejected item under the line is dropped unread", async () => {
    const maker = new TableMaker();
    const e = cardEnricher(maker, {
      screen: screen([-2, 0]),
    });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.screenDropped).toBe(1);
    expect(e.stats.screenAdmitted).toBe(0);
  });

  test("a noise verdict re-reports the hash as confident noise through the judge channel", async () => {
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => true as boolean | null), costUsd: 0 });
    const judged: [string, number][] = [];
    const deps = screen([0, 0]);
    const e = cardEnricher(maker, {
      screen: deps,
      judge: (_scope: Scope, hash: string, score: number) => judged.push([hash, score]),
    });
    e.enqueue(scope, [item("v1", "Petting zoo day", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 50));
    // the screen's score first, then the verdict's 0.02 override
    expect(judged.some(([, s]) => s === 0.02)).toBe(true);
  });

  test("the verdict sweep reads what extraction never reaches: a false demotion is restored", async () => {
    // The decoupling's core case: the screen DROPS this factoid (score under rejectBelow), so no extraction
    // batch ever reads it and the piggyback pass never sees it. Only the sweep can correct the false
    // demotion — a clean verdict re-reports the hash at 0.98.
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => false as boolean | null), costUsd: 0 });
    const judged: [string, number][] = [];
    const e = cardEnricher(maker, {
      screen: screen([-2, 0]),
      judge: (_scope: Scope, hash: string, score: number) => judged.push([hash, score]),
    });
    e.enqueue(scope, [item("v1", "Vet appointment", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 400));
    expect(maker.calls).toEqual([]);
    expect(judged.some(([, s]) => s === 0.98)).toBe(true);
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

  test("a truncated verdict batch splits until the items read", async () => {
    // The reasoning model deliberates longest on exactly the confident-band ties that most need verdicts;
    // a truncated batch is a total loss. The split must recover every item the whole batch lost.
    const maker = new TableMaker();
    const shapes: number[] = [];
    maker.verdict = async (items: unknown[]) => {
      shapes.push(items.length);
      if (items.length > 1) return { verdicts: items.map(() => null), costUsd: 0, truncated: true };
      return { verdicts: items.map(() => true), costUsd: 0 };
    };
    const judged = new Map<string, number>();
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: (_s: Scope, hash: string, score: number) => void judged.set(hash, score),
    } as never);
    // Deferred items are never extraction's read: scored and captured but not queued, they are exactly
    // the sweep's candidacy under extraction-first — the piggyback path never sees them. Width starts
    // at 1 — the pessimistic start — so four items: a single, regrowth, the wide truncation, the split.
    e.enqueue(
      scope,
      [
        item("v1", "Petting zoo day", FACTOID),
        item("v2", "Petting zoo visit", FACTOID),
        item("v3", "Petting zoo hours", FACTOID),
        item("v4", "Petting zoo tickets", FACTOID),
      ],
      () => true,
    );
    await e.idle();
    await new Promise((r) => setTimeout(r, 400));
    expect(shapes.some((n) => n === 2)).toBe(true);
    expect(shapes.filter((n) => n === 1).length).toBeGreaterThanOrEqual(3);
    expect([...judged.values()].filter((s) => s === 0.02).length).toBe(4);
  });

  test("without a screen wired the prefilter-rejected factoid is dropped as before", async () => {
    const maker = new TableMaker();
    const e = cardEnricher(maker);
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.prefiltered).toBe(1);
  });
});
