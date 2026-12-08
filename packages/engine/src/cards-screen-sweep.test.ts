import { describe, expect, test } from "bun:test";
import { Budget, type ChatRequest } from "@eden/llm";
import type { ContextItem, Scope } from "@eden/protocol";
import { CardEnricher, unionAddressing } from "./cards";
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

describe("cardsScreen: the verdict sweep and batch lanes", () => {
  test("parseVerdicts reads index-aligned noise flags and fails open on garbage", async () => {
    const { parseVerdicts } = await import("./cards");
    expect(parseVerdicts('{"verdicts":[{"i":0,"noise":true},{"i":2,"noise":false}]}', 3)).toEqual([true, null, false]);
    expect(parseVerdicts("not json at all", 2)).toEqual([null, null]);
    expect(parseVerdicts('{"verdicts":[{"i":9,"noise":true}]}', 2)).toEqual([null, null]);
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

  test("a constraint item over the reject line is extracted as before", async () => {
    const maker = new TableMaker();
    const e = cardEnricher(maker, { screen: screen([1, 0]) });
    e.enqueue(scope, [item("ops", "Freeze notice", CONSTRAINT)]);
    await e.idle();
    expect(maker.calls).toEqual([1]);
    expect(e.stats.screenDropped).toBe(0);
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
});
