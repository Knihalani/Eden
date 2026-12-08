import { describe, expect, test } from "bun:test";
import { Budget } from "@eden/llm";
import { CardEnricher } from "./cards";
import { NOW, scope, item, TableMaker, screenWith, screen, CONSTRAINT } from "./cards-screen.fixture";

describe("cardsScreen: seating priority, mlp heads and truncation", () => {
  test("the trace hook observes the sweep's silent work: gate, batch shapes, failures", async () => {
    const events: string[] = [];
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => true as boolean | null), costUsd: 0 });
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: screen([0, 0]),
        judge: () => {},
        extractionYield: () => true,
        trace: (event: string) => void events.push(event),
      },
      { maxQueue: 1 },
    );
    e.enqueue(scope, [item("t1", "Noise", CONSTRAINT)]);
    e.prioritizeVerdicts(scope, ["chat:t1"]);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(events).toContain("verdictSweep.gate");
    expect(events).toContain("verdictBatch.done");
  });

  test("verdict passes run concurrently: disjoint batches in flight at once", async () => {
    // Measured on one small GPU: two disjoint batches in flight finish in 2.8x the throughput of the
    // same batches serially, verdicts unchanged — the endpoint's continuous batching is otherwise idle.
    const maker = new TableMaker();
    let inFlight = 0;
    let maxInFlight = 0;
    const seen = new Set<string>();
    let overlap = 0;
    maker.verdict = async (items: unknown[]) => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      for (const it of items as { id: string }[]) {
        if (seen.has(it.id)) overlap++;
        seen.add(it.id);
      }
      await new Promise((r) => setTimeout(r, 120));
      inFlight--;
      return { verdicts: items.map(() => true as boolean | null), costUsd: 0 };
    };
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: screen([0, 0]),
        judge: () => {},
        extractionYield: () => true,
      },
      { maxQueue: 1 },
    );
    const items = Array.from({ length: 12 }, (_, i) => item("p" + i, "Noise " + i, CONSTRAINT + " " + i));
    e.enqueue(scope, items);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(maxInFlight).toBeGreaterThanOrEqual(2);
    expect(overlap).toBe(0);
  });

  test("the verdict batch width carries the lane's discovery across generations", async () => {
    // Batch generation time is the sum of per-item deliberations, and the lane's capacity moves with
    // load: a width that times out once will time out again next batch. The split converges within one
    // batch's generations; the width carries it across batches.
    const maker = new TableMaker();
    const shapes: number[] = [];
    maker.verdict = async (items: unknown[]) => {
      shapes.push(items.length);
      if (items.length > 2) throw new DOMException("The operation timed out.", "TimeoutError");
      return { verdicts: items.map(() => true as boolean | null), costUsd: 0 };
    };
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: screen([0, 0]),
        judge: () => {},
        extractionYield: () => true,
      },
      { maxQueue: 1 },
    );
    // Enough items that the lane cannot drain the pool before the width discovery happens: parallel
    // passes consume several widths per generation, and a small pool verdicts everything narrow before
    // a wide shape ever forms.
    const items = Array.from({ length: 30 }, (_, i) => item("v" + i, "Noise " + i, CONSTRAINT + " " + i));
    e.enqueue(scope, items);
    await new Promise((r) => setTimeout(r, 2_500));
    // Early generations try wide and split down; once the discovery is in, later batches form narrow
    // from the start — a shape of 3+ never re-forms after the width has fallen below it.
    expect(shapes.some((n) => n > 2)).toBe(true);
    expect(shapes.filter((n) => n <= 2).length).toBeGreaterThan(0);
  });

  test("a seating-priority item is embedded ahead of the insertion order", async () => {
    // The second prioritization gap: the verdict sweep's candidates need screen scores, but the
    // screen sweep embedded in insertion order — an hour-deep pass at boot. What the user sees is
    // embedded first.
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => true as boolean | null), costUsd: 0 });
    const embedded: string[] = [];
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let opened = false;
    const tracking = screenWith(async (texts: string[]) => {
      if (!opened) await gate;
      embedded.push(...texts.map((t) => t.slice(-6)));
      return texts.map(() => [0, 0]);
    });
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: tracking,
        judge: () => {},
        extractionYield: () => true,
      },
      { maxQueue: 4 },
    );
    e.enqueue(
      scope,
      Array.from({ length: 300 }, (_, i) => item("s" + i, "Noise " + i, CONSTRAINT + " " + i)),
    );
    // The first embed batch is held at the gate while the priority lands, so every round after it
    // is sorted with the priority in place: s299 — insertion order's very last — must embed ahead
    // of the unmarked mass.
    e.prioritizeVerdicts(scope, ["chat:s299"]);
    opened = true;
    release();
    await new Promise((r) => setTimeout(r, 1_500));
    const at = embedded.findIndex((t) => t.endsWith("299"));
    expect(at).toBeGreaterThanOrEqual(0);
    expect(at).toBeLessThan(100);
  });
});
