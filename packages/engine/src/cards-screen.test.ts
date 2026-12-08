import { describe, expect, test } from "bun:test";
import { Budget, type ChatRequest } from "@eden/llm";
import type { ContextItem, Scope } from "@eden/protocol";
import { CardEnricher, screenScore, unionAddressing, type CardScreenDeps } from "./cards";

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
const screenWith = (embed: (texts: string[]) => Promise<number[][]>): CardScreenDeps => ({
  embedder: { id: "fake", embed },
  weights,
  admitAbove: 0.3,
  rejectBelow: 0.15,
});
const screen = (vector: number[]) => screenWith(async (texts) => texts.map(() => [...vector]));
type EnricherDeps = ConstructorParameters<typeof CardEnricher>[0];
const cardEnricher = (maker: TableMaker, deps: Partial<Omit<EnricherDeps, "maker" | "budget">> = {}) =>
  new CardEnricher({ maker: maker as never, budget: new Budget(), now: () => NOW, ...deps });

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
    const e = cardEnricher(maker, { screen: screen([2, 0]) });
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenAdmitted).toBe(1);
    expect(e.stats.prefiltered).toBe(1);
  });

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

  test("a constraint item over the reject line is extracted as before", async () => {
    const maker = new TableMaker();
    const e = cardEnricher(maker, { screen: screen([1, 0]) });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenDropped).toBe(0);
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

  test("parseVerdicts reads index-aligned noise flags and fails open on garbage", async () => {
    const { parseVerdicts } = await import("./cards");
    expect(parseVerdicts('{"verdicts":[{"i":0,"noise":true},{"i":2,"noise":false}]}', 3)).toEqual([true, null, false]);
    expect(parseVerdicts("not json at all", 2)).toEqual([null, null]);
    expect(parseVerdicts('{"verdicts":[{"i":9,"noise":true}]}', 2)).toEqual([null, null]);
  });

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

  test("a truncated verdict reply is counted, and the fail-open still stands", async () => {
    // The XL failure mode: the reply is cut at the output cap and every verdict parses null — the
    // chain never fires, and before the count nothing said so. Behaviour is unchanged (no override),
    // but the operator's counters move.
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({
      verdicts: items.map(() => null),
      costUsd: 0,
      truncated: true,
    });
    const judged: [string, number][] = [];
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: (_scope: Scope, hash: string, score: number) => judged.push([hash, score]),
    });
    e.enqueue(scope, [item("v1", "Petting zoo day", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 50));
    // Null verdicts are re-asked now (the lost-verdict fix), so a stubbornly truncating reply counts
    // more than once — the behavior that matters is unchanged: nothing overrides the screen.
    expect(e.stats.verdictTruncated).toBeGreaterThanOrEqual(1);
    expect(e.stats.verdictUnread).toBeGreaterThanOrEqual(1);
    expect(judged.some(([, s]) => s === 0.02 || s === 0.98)).toBe(false);
  });

  test("a verdict reply that reads is neither truncated nor unread", async () => {
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => true as boolean | null), costUsd: 0 });
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: () => {},
    });
    e.enqueue(scope, [item("v1", "Petting zoo day", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 50));
    expect(e.stats.verdictTruncated).toBe(0);
    expect(e.stats.verdictUnread).toBe(0);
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

  test("no content is verdicted twice across the sweep and the piggyback pass", async () => {
    const maker = new TableMaker();
    const askedTitles: string[] = [];
    maker.verdict = async (items: unknown[]) => {
      askedTitles.push(...(items as { title: string }[]).map((i) => i.title));
      return { verdicts: items.map(() => true as boolean | null), costUsd: 0 };
    };
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: () => {},
    });
    e.enqueue(scope, [item("c1", "Freeze notice", CONSTRAINT), item("v1", "Vet appointment", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 500));
    expect(new Set(askedTitles).size).toBe(askedTitles.length);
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

  test("the verdict sweep fires in the extraction yield window despite a non-empty queue", async () => {
    // Boot-scale starvation: the extraction queue is non-empty for the whole of a large ingestion,
    // and a sweep that waits for it waits hours — zero verdicts measured in the first fifty minutes
    // of the XL boot. The yield pauses extraction with the GPU otherwise idle; the sweep's reader
    // passes belong exactly there. The queue's own items stay the piggyback's (candidacy excludes
    // them); the trimmed tail, which nothing else will read for hours, is the sweep's.
    const maker = new TableMaker();
    maker.verdict = async (items: unknown[]) => ({ verdicts: items.map(() => true as boolean | null), costUsd: 0 });
    const judged: [string, number][] = [];
    const e = new CardEnricher(
      {
        maker: maker as never,
        budget: new Budget(),
        now: () => NOW,
        screen: screen([0, 0]),
        judge: (_scope: Scope, hash: string, score: number) => judged.push([hash, score]),
        extractionYield: () => true,
      },
      { maxQueue: 3 },
    );
    e.enqueue(
      scope,
      Array.from({ length: 6 }, (_, i) => item("s" + i, "Noise " + i, CONSTRAINT + " " + i)),
    );
    await new Promise((r) => setTimeout(r, 2_500));
    // extraction never read (the yield holds it), yet verdicts fired for the trimmed tail
    expect(maker.calls).toEqual([]);
    expect(judged.some(([, s]) => s === 0.02)).toBe(true);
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

  test("seating priority reaches a queued item the piggyback would read hours from now", async () => {
    // The prioritization hole: the visible noise item is top-scored, which puts it IN the extraction
    // queue — and the sweep's queue exclusion exists for extraction's soon-ness, which boot scale
    // inverts. Priority carries the item through the exclusion; extraction's own skip of verdicted
    // hashes keeps the input unpaid twice.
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
      { maxQueue: 4 },
    );
    e.enqueue(scope, [item("q1", "Queued noise", CONSTRAINT)]);
    // q1 is inside the queue — the piggyback's by the old rule — but it is also what the user sees.
    await new Promise((r) => setTimeout(r, 300));
    e.prioritizeVerdicts(scope, ["chat:q1"]);
    await new Promise((r) => setTimeout(r, 2_500));
    expect(askOrder).toContain("Queued noise");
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

  test("seating priority verdicts even while extraction is mid-batch", async () => {
    // Post-backfill boot: extraction's queue never empties and the yield windows are gone, so a
    // sweep that waits is piggyback-paced for hours. What answers seat overrides the wait — the
    // overlap cost is bounded by visibility.
    const maker = new TableMaker();
    const askOrder: string[] = [];
    maker.verdict = async (items: unknown[]) => {
      askOrder.push(...(items as { title: string }[]).map((i) => i.title));
      return { verdicts: items.map(() => true as boolean | null), costUsd: 0 };
    };
    // The maker hangs on its first extraction read: extraction is genuinely mid-batch, making
    // non-empty, the strict extraction-first world in which the sweep never fired.
    let releaseMake: () => void = () => {};
    const makeGate = new Promise<void>((r) => (releaseMake = r));
    const realMake = maker.make.bind(maker);
    maker.make = async (items: ContextItem[], today: string, opts: object, request: ChatRequest) => {
      await makeGate;
      return realMake(items, today, opts, request);
    };
    const e = cardEnricher(maker, {
      screen: screen([0, 0]),
      judge: () => {},
    });
    e.enqueue(scope, [item("q1", "Queued noise", CONSTRAINT)]);
    await new Promise((r) => setTimeout(r, 400));
    e.prioritizeVerdicts(scope, ["chat:q1"]);
    await new Promise((r) => setTimeout(r, 2_000));
    expect(askOrder).toContain("Queued noise");
    releaseMake();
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
    const e = cardEnricher(maker, { screen: deps as never });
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
    const e = cardEnricher(maker, {
      screen: screen([1, 0, 0]),
    });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenDropped).toBe(0);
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

  test("an item counts as pending continuously through the screen's embed", async () => {
    const maker = new TableMaker();
    let release!: () => void;
    const blocked = screenWith(
      async (texts) =>
        new Promise<number[][]>((resolve) => {
          release = () => resolve(texts.map(() => [1, 0]));
        }),
    );
    const e = cardEnricher(maker, { screen: blocked });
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
    const e = cardEnricher(maker);
    e.enqueue(scope, [item("vet", "Appointment confirmation", FACTOID)]);
    await e.idle();
    expect(maker.calls).toEqual([]);
    expect(e.stats.prefiltered).toBe(1);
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

  test("a lone item that still truncates is re-asked a bounded number of times, never forever", async () => {
    const maker = new TableMaker();
    let verdictCalls = 0;
    maker.verdict = async () => {
      verdictCalls++;
      return { verdicts: [null], costUsd: 0, truncated: true };
    };
    const e = cardEnricher(maker, { screen: screen([-2, 0]), judge: (() => {}) as never });
    e.enqueue(scope, [item("v1", "Petting zoo day", FACTOID)]);
    await e.idle();
    await new Promise((r) => setTimeout(r, 400));
    // Null-retry semantics bound the re-asks at the try cap: a lone truncation cannot split, so each
    // retry is the same read again — stochastic, occasionally successful — and the cap ends it.
    expect(verdictCalls).toBe(3);
    expect(e.stats.verdictTruncated).toBe(3);
    expect(e.stats.verdictUnread).toBe(3);
  });

  test("addressing unions across copies: a later copy never narrows what the first carried", () => {
    expect(unionAddressing(undefined, undefined)).toBeUndefined();
    const first = unionAddressing(undefined, { to: "a@x.com", "delivered-to": "a@x.com" });
    expect(first).toEqual({ to: "a@x.com", "delivered-to": "a@x.com" });
    const both = unionAddressing(first, { to: "list@y.com", cc: "a@x.com" });
    expect(both!.to).toContain("a@x.com");
    expect(both!.to).toContain("list@y.com");
    expect(both!.cc).toBe("a@x.com");
    expect(both!["delivered-to"]).toBe("a@x.com");
    // Deduped: the same recipient arriving again votes once.
    expect(unionAddressing(both, { to: "a@x.com" })!.to).toBe(both!.to);
  });
});
