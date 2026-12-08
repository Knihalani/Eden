import { describe, expect, test } from "bun:test";
import { Budget } from "@eden/llm";
import type { Scope } from "@eden/protocol";
import { CardEnricher, screenScore } from "./cards";
import {
  NOW,
  scope,
  item,
  TableMaker,
  weights,
  screenWith,
  screen,
  cardEnricher,
  FACTOID,
  CONSTRAINT,
} from "./cards-screen.fixture";

describe("cardsScreen: embed failure and truncation bounds", () => {
  test("screenScore is a sigmoid over the dot product, 0 for a wrong-width vector", () => {
    expect(screenScore(weights, [0, 0])).toBeCloseTo(0.5);
    expect(screenScore(weights, [2, 0])).toBeCloseTo(0.881, 2);
    expect(screenScore(weights, [1, 0, 0])).toBe(0);
  });

  test("a prefilter-rejected factoid at the admission line is extracted", async () => {
    const maker = new TableMaker();
    const e = cardEnricher(maker, { screen: screen([2, 0]) });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenAdmitted).toBe(1);
    expect(e.stats.prefiltered).toBe(1);
  });

  test("constraint-worded noise under the reject line is dropped despite the prefilter", async () => {
    const maker = new TableMaker();
    const e = cardEnricher(maker, {
      screen: screen([-3, 0]),
    });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.screenDropped).toBe(1);
  });

  test("the sweep reports every queued item's judgment before extraction reaches it", async () => {
    const maker = new TableMaker();
    const judged: string[] = [];
    const deps = screen([0, 0]);
    const e = cardEnricher(maker, {
      screen: deps,
      judge: (_scope: Scope, hash: string) => judged.push(hash),
    });
    // thirty items: extraction's first batch is bounded well under that, but one drain's sweep covers all
    e.enqueue(
      scope,
      Array.from({ length: 30 }, (_, i) => item("s" + i, "Noise " + i, FACTOID + " " + i)),
    );
    await e.idle();
    expect(judged.length).toBe(30);
  });

  test("a clean verdict re-reports the hash as confident signal through the judge channel", async () => {
    // The symmetric correction: the reader read what the screen only embedded, so its clean verdict
    // overrides a false demotion back up — judged at 0.98, which the store reads as no noise judgment.
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => false as boolean | null), costUsd: 0 });
    const judged: [string, number][] = [];
    const deps = screen([0, 0]);
    const e = cardEnricher(maker, {
      screen: deps,
      judge: (_scope: Scope, hash: string, score: number) => judged.push([hash, score]),
    });
    e.enqueue(scope, [item("v1", "Petting zoo day", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 50));
    expect(judged.some(([, s]) => s === 0.98)).toBe(true);
  });

  test("queued content is the piggyback's read, not the sweep's", async () => {
    // Extraction priority: while the constraint waits in the extraction queue the sweep leaves it to the
    // piggyback pass — its verdict, when it comes, rides the extraction batch (sourceId of the copy, not
    // the sweep's synthetic item), so the input tokens are not paid twice.
    const maker = new TableMaker();
    const sweepTitles: string[] = [];
    maker.verdict = async (items: unknown[]) => {
      for (const it of items as { sourceId: string; title: string }[]) {
        if (it.sourceId === "sweep") sweepTitles.push(it.title);
      }
      return { verdicts: items.map(() => true as boolean | null), costUsd: 0 };
    };
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: () => {},
    });
    e.enqueue(scope, [item("c1", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 500));
    expect(sweepTitles).not.toContain("Freeze notice");
  });

  test("a failed embed fails open: extraction decides, as without the screen", async () => {
    const maker = new TableMaker();
    const failing = screenWith(async () => {
      throw new Error("endpoint down");
    });
    const e = cardEnricher(maker, { screen: failing });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
  });

  test("an item forgotten while its embed is in flight is never sent to the model", async () => {
    const maker = new TableMaker();
    const forgetting = screenWith(async (texts) => {
      enricher.forget(scope, "chat");
      return texts.map(() => [2, 0]);
    });
    const enricher = cardEnricher(maker, { screen: forgetting });
    enricher.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await enricher.idle();
    expect(maker.calls).toEqual([]);
  });

  test("a timed-out verdict batch splits like a truncation: the lane's failure is not the items'", async () => {
    // Batch generation time is the sum of per-item deliberations; under contention a wide batch outgrows
    // any fixed deadline. The items were never read, so the timeout must not consume them.
    const maker = new TableMaker();
    const shapes: number[] = [];
    maker.verdict = async (items: unknown[]) => {
      shapes.push(items.length);
      if (items.length > 1) throw new DOMException("The operation timed out.", "TimeoutError");
      return { verdicts: items.map(() => true), costUsd: 0 };
    };
    const judged = new Map<string, number>();
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: (_s: Scope, hash: string, score: number) => void judged.set(hash, score),
    } as never);
    // Width starts at 1 — the pessimistic start measured in production — so the wide batch only exists
    // after a single completes and the width regrows. Four items: a single, a wide throw, the split.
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

  test("the sweep covers what the extraction queue trims, and judges no content twice", async () => {
    // The defect the coverage fix answers: the queue trims at maxQueue, so a sweep reading the queue
    // judged at most maxQueue items — here 5 of 20. Reading the capture instead, every held item is
    // judged exactly once whichever path (sweep or extraction admission) scores it first.
    const maker = new TableMaker();
    const judged: string[] = [];
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: screen([0, 0]),
        judge: (_scope: Scope, hash: string) => judged.push(hash),
      },
      { maxQueue: 5 },
    );
    e.enqueue(
      scope,
      Array.from({ length: 20 }, (_, i) => item("s" + i, "Noise " + i, FACTOID + " " + i)),
    );
    await e.idle();
    expect(judged.length).toBe(20);
    expect(new Set(judged).size).toBe(20);
  });

  test("a seating item jumps the verdict sweep's queue", async () => {
    // Visibility is the damage: the items an answer seats are where noise costs the user, however
    // deep they sit in the screen's score order. The sweep reads them first.
    const maker = new TableMaker();
    const askOrder: string[] = [];
    maker.verdict = async (items: unknown[]) => {
      askOrder.push(...(items as { title: string }[]).map((i) => i.title));
      return { verdicts: items.map(() => true as boolean | null), costUsd: 0 };
    };
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: screen([0, 0]),
        judge: () => {},
        // Extraction held in its yield: the queue never drains, the piggyback never fires, and the
        // sweep's ordering is the only path a verdict can take — exactly the boot-scale condition
        // the priority exists for.
        extractionYield: () => true,
      },
      { maxQueue: 2 },
    );
    const items = Array.from({ length: 4 }, (_, i) => item("s" + i, "Noise " + i, CONSTRAINT + " " + i));
    e.enqueue(scope, items);
    // s0 was trimmed out of the bounded queue first: nothing reads it for hours, exactly the deep
    // item the sweep exists for. Seating it in an answer pulls its verdict ahead of every other tail.
    e.prioritizeVerdicts(scope, ["chat:s0"]);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(askOrder.length).toBeGreaterThan(0);
    expect(askOrder[0]).toBe("Noise 0");
  });

  test("a timed-out batch flag splits like a throw: the production fail-open still recovers", async () => {
    // readVerdicts never throws to the piggyback — its timeout comes back as a flag on an all-null
    // batch. If the split keyed only on the throw, the live path never split at all: measured — every
    // timed-out batch burned three null-retries of lane time, then consumed the items unread.
    const maker = new TableMaker();
    const shapes: number[] = [];
    maker.verdict = async (items: unknown[]) => {
      shapes.push(items.length);
      if (items.length > 1) return { verdicts: items.map(() => null), costUsd: 0, timedOut: true };
      return { verdicts: items.map(() => true), costUsd: 0 };
    };
    const judged = new Map<string, number>();
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: ((_s: Scope, hash: string, score: number) => void judged.set(hash, score)) as never,
    });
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

  test("extraction proceeds when a copy survives though the enqueued copy was forgotten mid-embed", async () => {
    const maker = new TableMaker();
    // The same content arrives from two sources; the enqueued copy's source is forgotten during the embed,
    // but the surviving copy means the content is still held and still worth its card.
    const surviving = { ...item("ops", "Freeze notice", CONSTRAINT), id: "other:ops", sourceId: "other" };
    const forgettingOne = screenWith(async (texts) => {
      enricher.forget(scope, "chat");
      return texts.map(() => [1, 0]);
    });
    const enricher = cardEnricher(maker, { screen: forgettingOne });
    enricher.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    enricher.enqueue(scope, [surviving]);
    await enricher.idle();
    expect(maker.calls).toEqual([1]);
  });

  test("a null verdict is re-asked, not lost: the cap stops a never-answerable item", async () => {
    // The lost-verdict defect: a pass that reads nothing back had still marked its items asked, and
    // neither the sweep nor any batch would ever read them again. Now a null unmarks — capped, so an
    // item the model never answers cannot spend the reader's budget forever.
    const maker = new TableMaker();
    const askCounts = new Map<string, number>();
    maker.verdict = async (items: unknown[]) => {
      for (const it of items as { title: string }[]) askCounts.set(it.title, (askCounts.get(it.title) ?? 0) + 1);
      return { verdicts: items.map(() => null), costUsd: 0 };
    };
    const e = cardEnricher(maker, {
      screen: screen([-2, 0]),
      judge: () => {},
    });
    e.enqueue(scope, [item("v1", "Vet appointment", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 1_500));
    const at = askCounts.get("Vet appointment") ?? 0;
    expect(at).toBeGreaterThan(1);
    expect(at).toBeLessThanOrEqual(3);
    await new Promise((r) => setTimeout(r, 1_000));
    expect(askCounts.get("Vet appointment") ?? 0).toBeLessThanOrEqual(3);
  });

  test("within seating priority the verdict order is citation order, not enqueue order", async () => {
    // A noise band's copies tie on screen score — the template stamps them identical. If the tie-break
    // is enqueue order the top-seated copies wait behind every deeper sibling; measured live: 33
    // verdicts into the band, the seated top five untouched. Citation order is the damage order.
    const maker = new TableMaker();
    const askOrder: string[] = [];
    maker.verdict = async (items: unknown[]) => {
      askOrder.push(...(items as { title: string }[]).map((i) => i.title));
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
      { maxQueue: 2 },
    );
    const items = Array.from({ length: 4 }, (_, i) => item("s" + i, "Noise " + i, CONSTRAINT + " " + i));
    e.enqueue(scope, items);
    // s1 enqueued before s3, but the answer seats s3 ahead of s1: the verdict follows the seating.
    e.prioritizeVerdicts(scope, ["chat:s3", "chat:s1"]);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(askOrder.length).toBeGreaterThan(1);
    expect(askOrder[0]).toBe("Noise 3");
    expect(askOrder[1]).toBe("Noise 1");
  });

  test("a copy forgotten while its embed fails open is never sent to the model", async () => {
    const maker = new TableMaker();
    const forgetting = screenWith(async () => {
      enricher.forget(scope, "chat");
      throw new Error("endpoint down");
    });
    const enricher = cardEnricher(maker, { screen: forgetting });
    enricher.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await enricher.idle();
    expect(maker.calls).toEqual([]);
  });
});
