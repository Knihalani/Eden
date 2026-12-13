import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import { itemId, type AgentEvent, type ContextItem, type ObserveResult, type Scope } from "@eden/protocol";
import { StaticSource, type ListPage, type SearchQuery, type Source, type SourceFanout } from "@eden/sources";
import { matchingItems } from "./matching-items.fixture";
import { pageOf } from "./page.fixture";
import { ItemCache } from "./cache";
import { CardEnricher } from "./cards";
import { ContextPartner } from "./partner";
import { SyncManager, type SyncOptions } from "./sync";
import type { Trace } from "./trace";

const HOUR = 3_600_000;
const T0 = Date.UTC(2026, 9, 20, 9);

/** A connector with a recent-first list call; every call is counted, and its items can change between calls. */
class ListSource implements Source {
  readonly kind = "test";
  readonly description = "test";
  searches = 0;
  lists = 0;
  /** The `limit` of every list call, in order. */
  limits: number[] = [];
  failLists = false;
  /** While set, every list call waits for it (a read held open, to overlap another with it). */
  gate: Promise<void> | null = null;
  items: ContextItem[];
  constructor(
    readonly id: string,
    docs: { ref: string; title: string; text: string; at: number }[],
  ) {
    this.items = docs.map((d) => this.make(d.ref, d.title, d.text, d.at));
  }
  make(ref: string, title: string, text: string, at: number): ContextItem {
    return { id: itemId(this.id, ref), sourceId: this.id, ref, title, text, updatedAt: at };
  }
  async search(q: SearchQuery): Promise<ContextItem[]> {
    this.searches++;
    return matchingItems(this.items, q, 1, null);
  }
  async list(_scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    this.lists++;
    this.limits.push(limit);
    if (this.gate) await this.gate;
    if (this.failLists) throw new Error("500 Internal Server Error");
    const sorted = [...this.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return pageOf(sorted, cursor, limit);
  }
}

function setup(sources: Source[], config: Record<string, unknown> = {}, cache = new ItemCache(), cards?: CardEnricher) {
  let clock = T0;
  const traces: Trace[] = [];
  const partner = new ContextPartner({
    sources: async () => sources,
    sourceMap: new SourceMap(":memory:", { seed: 1 }),
    cache,
    budget: new Budget(),
    model: null,
    cards,
    now: () => clock,
    config: { sync: true, syncPageSize: 2, syncCallsPerMin: 600, ...config },
    onTrace: (t) => traces.push(t),
  });
  return {
    partner,
    cache,
    traces,
    advance: (ms: number) => (clock += ms),
    now: () => clock,
  };
}

const scope = { tenantId: "t1", userId: "u1" };
const say = (p: ContextPartner, text: string, s: Scope = scope, sessionId = "s1", at = T0) =>
  p.observe({ ...s, sessionId, at, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });

type PendingRef = Parameters<ContextPartner["takePending"]>[0];
const deliveredIds = (r: ObserveResult, p: ContextPartner, ref: PendingRef) =>
  [r.injection, ...p.takePending(ref)].flatMap((x) => x?.citations.map((c) => c.itemId) ?? []);

function mail(n: number, base = T0) {
  return Array.from({ length: n }, (_, i) => ({
    ref: `m${i}`,
    title: `Mail ${i}`,
    text: `Note number ${i} about the quarterly plan`,
    at: base - i * HOUR,
  }));
}

describe("background sync (D57)", () => {
  test("off (the default minus sync): no sync, no list call, the lookup searches live", async () => {
    const src = new ListSource("mail", mail(3));
    const p = new ContextPartner({
      sources: async () => [src],
      sourceMap: new SourceMap(":memory:", { seed: 1 }),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      config: { sync: false },
    });
    expect(p.sync).toBeNull();
    await say(p, "What about the quarterly plan from Dana Lee?");
    expect(src.lists).toBe(0);
    expect(src.searches).toBeGreaterThan(0);
  });

  test("the backfill reads the newest items across sources, merged by recency, up to syncMaxItems", async () => {
    // Mail is busy (an item an hour), the CRM quiet (a day apart): the newest five overall are four mails and one
    // CRM record, not two pages of mail first.
    const mailSrc = new ListSource("mail", mail(10));
    const crm = new ListSource(
      "crm",
      Array.from({ length: 4 }, (_, i) => ({
        ref: `c${i}`,
        title: `Acct ${i}`,
        text: "account",
        at: T0 - i * 24 * HOUR,
      })),
    );
    const { partner, cache } = setup([mailSrc, crm], { syncMaxItems: 5 });
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    expect(cache.syncedCount(scope)).toBe(5);
    const held = ["m0", "m1", "m2", "m3"].map((r) => cache.isSynced(scope, itemId("mail", r)));
    expect(held).toEqual([true, true, true, true]);
    expect(cache.isSynced(scope, itemId("crm", "c0"))).toBe(true);
    expect(cache.isSynced(scope, itemId("mail", "m5"))).toBe(false);
    expect(cache.isSynced(scope, itemId("crm", "c1"))).toBe(false);
  });

  test("D2303: the backfill warms at the recency horizon, and depth grows one lazy page at a time", async () => {
    // Six items ten days apart, two a page: the second page's frontier passes the 30-day horizon, so the backfill
    // warms there instead of walking the whole listing; the lazy continuation then reads one page a rest interval.
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 6 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: `body ${i}`,
        at: T0 - (i * 10 + 1) * day,
      })),
    );
    const { partner, cache, advance } = setup([src], {
      syncBackfillHorizonMs: 30 * day,
      syncRestMs: 5 * 60_000,
    });
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    // Warm after the first two pages (4 items), not the whole listing of three: the horizon cut the walk early.
    expect(src.lists).toBe(2);
    expect(cache.isSynced(scope, itemId("mail", "m3"))).toBe(true);
    expect(cache.isSynced(scope, itemId("mail", "m4"))).toBe(false);
    const phase = partner.sync!.backfillIncomplete(scope);
    expect(phase).toBe(false);
    // No continuation inside the rest interval.
    await partner.sync!.tick();
    expect(src.lists).toBe(2);
    // Past it: one lazy page a tick, then stillness until the interval passes again.
    advance(5 * 60_000 + 1);
    await partner.sync!.tick();
    expect(src.lists).toBe(3);
    expect(cache.isSynced(scope, itemId("mail", "m4"))).toBe(true);
    await partner.sync!.tick();
    expect(src.lists).toBe(3);
    // The continuation's page was the listing's last (m4, m5): the copy is whole, nothing trimmed.
    expect(cache.isSynced(scope, itemId("mail", "m5"))).toBe(true);
  });

  test("D2330: an ask needing more than the copy's depth hears how far back it reaches", async () => {
    // The same horizon-cut shape as D2303: four items held, the oldest 31 days back, two still unread.
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 6 }, (_, i) => ({
        ref: `m${i}`,
        title: i === 0 ? "Nothing settled on zorblex" : `Note ${i}`,
        text: i === 0 ? "The zorblex decision is recorded here" : `body ${i}`,
        at: T0 - (i * 10 + 1) * day,
      })),
    );
    const { partner, advance } = setup([src], {
      syncBackfillHorizonMs: 30 * day,
      syncRestMs: 5 * 60_000,
    });
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    const frontier = T0 - 31 * day;
    expect(partner.sync!.depthOf(scope, ["mail"])).toBe(frontier);
    const depthLine = `Eden: some connected sources reach back only to ${new Date(frontier).toISOString().slice(0, 10)} — anything older may be missing.`;

    const before = await partner.ask({
      ...scope,
      sessionId: "depth-before",
      question: "What happened on 15 January 2020?",
    });
    expect(before.answer).toContain(depthLine);

    // The packet's own text can say "Nothing"; a found answer does not earn the depth line unless its window does.
    const found = await partner.ask({
      ...scope,
      sessionId: "depth-found",
      question: "What is the zorblex decision?",
    });
    expect(found.citations.map((c) => c.itemId)).toContain(itemId("mail", "m0"));
    expect(found.answer).not.toContain("reach back only");

    // Once the lazy continuation has read the listing out, nothing bounds the copy and the line ages away.
    advance(5 * 60_000 + 1);
    await partner.sync!.tick();
    expect(partner.sync!.depthOf(scope, ["mail"])).toBeUndefined();
    const whole = await partner.ask({
      ...scope,
      sessionId: "depth-whole",
      question: "What happened on 15 January 2020?",
    });
    expect(whole.answer).not.toContain("reach back only");
  });

  test("D2330: evidence older than the copy's depth silences the line", async () => {
    // The horizon cut leaves m4 unread, but the ask's direct source search can still find it there. An answer
    // already carrying evidence older than the frontier must not say nothing older is here.
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 6 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: i === 4 ? "The oldfact is recorded here" : `body ${i}`,
        at: T0 - (i * 10 + 1) * day,
      })),
    );
    const { partner } = setup([src], {
      syncBackfillHorizonMs: 30 * day,
      askBehind: false,
    });
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    const frontier = T0 - 31 * day;
    expect(partner.sync!.depthOf(scope, ["mail"])).toBe(frontier);

    const found = await partner.ask({
      ...scope,
      sessionId: "depth-covered",
      question: "What oldfact happened on 19 September 2026?",
    });
    expect(found.citations.map((c) => c.itemId)).toContain(itemId("mail", "m4"));
    expect(found.answer).not.toContain("reach back only");
  });

  test("D2332: the rest pace reads the extraction queue — clear is a tenth, backed-up is the whole interval", async () => {
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 8 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: `deadline body ${i}`,
        at: T0 - (i * 10 + 1) * day,
      })),
    );
    let releaseExtraction!: () => void;
    const extractionGate = new Promise<void>((resolve) => (releaseExtraction = resolve));
    let markExtractionStarted!: () => void;
    const extractionStarted = new Promise<void>((resolve) => (markExtractionStarted = resolve));
    const cards = new CardEnricher(
      {
        maker: {
          make: async (items) => {
            markExtractionStarted();
            await extractionGate;
            return { cards: items.map(() => null), costUsd: 0 };
          },
        },
        budget: new Budget(),
        now: () => T0,
      },
      { batch: 2 },
    );
    const { partner, advance } = setup(
      [src],
      {
        syncBackfillHorizonMs: 30 * day,
        syncRestMs: 100 * 60_000,
        cardHydrateItems: 0,
        cardsLanes: 1,
      },
      new ItemCache(),
      cards,
    );
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    await extractionStarted;
    // Four items warmed; two are in the blocked extraction batch, so two wait — under the two-page bound of four.
    expect(cards.backlog(scope)).toBe(2);
    const readAtWarm = src.lists;
    // A clear queue: a tenth of the interval passes and the next lazy page is read.
    advance(10 * 60_000 + 1);
    await partner.sync!.tick();
    expect(src.lists).toBe(readAtWarm + 1);
    // The page's two items join the two already waiting: exactly two pages deep, the whole interval governs again.
    expect(cards.backlog(scope)).toBe(4);
    advance(10 * 60_000 + 1);
    await partner.sync!.tick();
    expect(src.lists).toBe(readAtWarm + 1);
    advance(90 * 60_000);
    await partner.sync!.tick();
    expect(src.lists).toBe(readAtWarm + 2);
    releaseExtraction();
  });

  test("D2333: a shallow extraction queue without room for the page waits the whole interval", async () => {
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 8 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: `deadline body ${i}`,
        at: T0 - (i * 10 + 1) * day,
      })),
    );
    let releaseExtraction!: () => void;
    const extractionGate = new Promise<void>((resolve) => (releaseExtraction = resolve));
    let markExtractionStarted!: () => void;
    const extractionStarted = new Promise<void>((resolve) => (markExtractionStarted = resolve));
    const cards = new CardEnricher(
      {
        maker: {
          make: async (items) => {
            markExtractionStarted();
            await extractionGate;
            return { cards: items.map(() => null), costUsd: 0 };
          },
        },
        budget: new Budget(),
        now: () => T0,
      },
      { batch: 2, maxQueue: 3 },
    );
    const { partner, advance } = setup(
      [src],
      {
        syncBackfillHorizonMs: 30 * day,
        syncRestMs: 100 * 60_000,
        cardHydrateItems: 0,
        cardsLanes: 1,
      },
      new ItemCache(),
      cards,
    );
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    await extractionStarted;
    // Four items warmed; two are in the blocked extraction batch, so two of the queue's three slots are taken.
    expect(cards.backlog(scope)).toBe(2);
    expect(cards.room(scope)).toBe(1);
    const readAtWarm = src.lists;
    // One slot is room for only half the two-item page: shallow or not, reading it fast would drop an extraction.
    advance(10 * 60_000 + 1);
    await partner.sync!.tick();
    expect(src.lists).toBe(readAtWarm);
    advance(90 * 60_000);
    await partner.sync!.tick();
    expect(src.lists).toBe(readAtWarm + 1);
    releaseExtraction();
  });

  test("D2316: a trim's boundary stops the drip only while the copy is at the cap", async () => {
    // Ten items a day apart, two a page, cap four: the horizon's cut warms the copy full, and a trim's boundary
    // (the cut the cap's trim made) suppresses the lazy continuation — its depth would be dropped as it landed.
    // Raising the cap (or the source shrinking) gives the copy room: the walk resumes, since what it reads is kept.
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 10 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: `body ${i}`,
        at: T0 - (i + 1) * day,
      })),
    );
    const { partner, cache, advance } = setup([src], {
      syncMaxItems: 4,
      syncBackfillHorizonMs: 2.5 * day,
      syncRestMs: 5 * 60_000,
    });
    partner.sync!.track(scope);
    for (let i = 0; i < 12 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    expect(cache.syncedCount(scope)).toBe(4);
    expect(cache.isSynced(scope, itemId("mail", "m4"))).toBe(false);
    // The trim's boundary, as a copy that hit its cap carries it: depth at or past it is trimmed away, so the
    // continuation is suppressed while the copy is full.
    const u = (partner.sync as never as { users: Map<string, { cutAt: number }> }).users.get("t1/u1")!;
    u.cutAt = T0 - 4 * day;
    const atCap = src.lists;
    advance(5 * 60_000 + 1);
    await partner.sync!.tick();
    expect(src.lists).toBe(atCap);
    // The cap raised (an operator's change, a bigger machine): the room is real now, and the walk resumes into it.
    (partner.sync as never as { o: { maxItems: number } }).o.maxItems = 40;
    for (let i = 0; i < 12 && !cache.isSynced(scope, itemId("mail", "m9")); i++) {
      advance(5 * 60_000 + 1);
      await partner.sync!.tick();
    }
    expect(cache.isSynced(scope, itemId("mail", "m9"))).toBe(true);
  });

  test("D2338: progress reports the depth frontier, exhaustion and only a binding trim boundary", async () => {
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 10 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: `body ${i}`,
        at: T0 - (i + 1) * day,
      })),
    );
    const { partner, cache, advance } = setup([src], {
      syncMaxItems: 4,
      syncBackfillHorizonMs: 2.5 * day,
      syncRestMs: 5 * 60_000,
    });
    partner.sync!.track(scope);
    for (let i = 0; i < 12 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    const frontier = T0 - 4 * day;
    expect(partner.sync!.progress()).toEqual([
      {
        key: "t1/u1",
        items: 4,
        cap: 4,
        sources: { mail: { items: 4, frontier } },
      },
    ]);

    const internal = partner.sync as never as {
      users: Map<string, { cutAt: number }>;
      o: { maxItems: number };
    };
    internal.users.get("t1/u1")!.cutAt = frontier;
    expect(partner.sync!.progress()[0]).toMatchObject({ cutAt: frontier });
    internal.o.maxItems = 40;
    expect(partner.sync!.progress()[0]).not.toHaveProperty("cutAt");

    for (let i = 0; i < 12 && !cache.isSynced(scope, itemId("mail", "m9")); i++) {
      advance(5 * 60_000 + 1);
      await partner.sync!.tick();
    }
    expect(partner.sync!.progress()[0]).toMatchObject({
      items: 10,
      cap: 40,
      sources: { mail: { items: 10, exhausted: true, frontier: T0 - 10 * day } },
    });
  });

  test("D2339: a phased walk's coverage report, not its deepest stray item, sets the depth frontier", async () => {
    // The page's items reach forty days back but its coverage honestly reaches only two (a phased walk filling
    // one sparse slice of the calendar first): everything the frontier feeds — the depth line, the horizon, the
    // stats — reads the source's number, and a page without one derives the depth from its items as before.
    const day = 24 * HOUR;
    const docs = Array.from({ length: 4 }, (_, i) => ({
      ref: `m${i}`,
      title: `Note ${i}`,
      text: `body ${i}`,
      at: T0 - (i === 0 ? 1 : 39 + i) * day,
    }));
    const horizon = { syncBackfillHorizonMs: 1.5 * day };
    const covered = T0 - 2 * day;
    const src = new ListSource("mail", docs);
    const listing = src.list.bind(src);
    src.list = async (sc, cursor, limit) => ({ ...(await listing(sc, cursor, limit)), coveredTo: covered });
    const { partner } = setup([src], horizon);
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    // The first page's items reach forty days back; the horizon cut on the coverage report (two days), and the
    // depth answers two days — not the forty a stray deep item would have claimed.
    expect(partner.sync!.depthOf(scope, ["mail"])).toBe(covered);

    const plain = new ListSource(
      "crm",
      docs.map((d) => ({ ...d, ref: `c${d.ref.slice(1)}` })),
    );
    const control = setup([plain], horizon);
    control.partner.sync!.track(scope);
    for (let i = 0; i < 10 && !control.partner.sync!.warm(scope); i++) await control.partner.sync!.tick();
    expect(control.partner.sync!.depthOf(scope, ["crm"])).toBe(T0 - 40 * day);
  });

  test("D2339: an undated continuation page does not clobber the depth the walk reached", async () => {
    // The continuation reads on past the horizon-cut page; its items carrying no timestamps establish nothing,
    // and the frontier keeps the depth the dated pages reached (a timeless page is not proof of shallowness —
    // at a binding cap the clobbered frontier would suppress every later page the trim would not even drop).
    const day = 24 * HOUR;
    const src = new ListSource("mail", [
      { ref: "m0", title: "Note 0", text: "body 0", at: T0 - day },
      { ref: "m1", title: "Note 1", text: "body 1", at: T0 - 2 * day },
      { ref: "m2", title: "Note 2", text: "body 2", at: undefined as never as number },
      { ref: "m3", title: "Note 3", text: "body 3", at: undefined as never as number },
      { ref: "m4", title: "Note 4", text: "body 4", at: undefined as never as number },
      { ref: "m5", title: "Note 5", text: "body 5", at: undefined as never as number },
    ]);
    const { partner, advance } = setup([src], {
      syncBackfillHorizonMs: 1.5 * day,
      syncRestMs: 5 * 60_000,
    });
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    advance(5 * 60_000 + 1);
    await partner.sync!.tick();
    expect(partner.sync!.depthOf(scope, ["mail"])).toBe(T0 - 2 * day);
  });

  test("D2303: without the horizon the backfill walks the whole listing in one pass", async () => {
    const day = 24 * HOUR;
    const src = new ListSource(
      "mail",
      Array.from({ length: 6 }, (_, i) => ({
        ref: `m${i}`,
        title: `Note ${i}`,
        text: `body ${i}`,
        at: T0 - (i * 10 + 1) * day,
      })),
    );
    const { partner } = setup([src], { syncBackfillHorizonMs: 0 });
    partner.sync!.track(scope);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(src.lists).toBe(3);
    expect(partner.sync!.warm(scope)).toBe(true);
  });

  test("a warm, current source answers the lookup locally: no search call, and the fact is delivered", async () => {
    const src = new ListSource("mail", [
      { ref: "a", title: "Dana Lee: budget", text: "Dana Lee says the budget review moved to Friday", at: T0 - HOUR },
      ...mail(4, T0 - 2 * HOUR),
    ]);
    const { partner, traces } = setup([src], { syncStaleChance: 0.99, syncMaxStaleMs: 24 * HOUR });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    const lists = src.lists;
    const r = await say(partner, "Dana Lee budget review: when is it?");
    const got = deliveredIds(r, partner, { ...scope, sessionId: "s1" });
    expect(src.searches).toBe(0);
    expect(src.lists).toBe(lists);
    expect(got).toContain(itemId("mail", "a"));
    // The fast path delivered it from the synced copy: no trace of this turn made a source call.
    expect(traces.length).toBeGreaterThan(0);
    expect(traces.map((t) => t.sourceCalls)).toEqual(traces.map(() => 0));
    // An ask always runs a lookup: it is answered from the local index (a source counted as local) at no call.
    const asked = await partner.ask({ ...scope, sessionId: "s1", question: "When is the Dana Lee budget review?" });
    expect(asked.citations.map((c) => c.itemId)).toContain(itemId("mail", "a"));
    const lookup = traces.find((t) => t.event === "ask");
    expect(lookup?.localSources).toBe(1);
    expect(lookup?.sourceCalls).toBe(0);
    expect(src.searches).toBe(0);
    expect(src.lists).toBe(lists);
  });

  test("a stale source is polled on demand (one listing call), and a new item it brings is answered locally", async () => {
    const src = new ListSource("mail", mail(4));
    const { partner, advance, now } = setup([src], { syncMaxStaleMs: 4 * HOUR });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    advance(5 * HOUR); // Past the longest a synced copy stands in.
    src.items.push(src.make("new", "Zed Quinn: contract", "Zed Quinn signed the contract renewal today", now()));
    expect(partner.sync!.current(scope, "mail")).toBe(false);
    const lists = src.lists;
    const r = await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s1", now());
    const got = deliveredIds(r, partner, { ...scope, sessionId: "s1" });
    expect(src.lists - lists).toBe(1);
    expect(src.searches).toBe(0);
    expect(got).toContain(itemId("mail", "new"));
    expect(partner.sync!.current(scope, "mail")).toBe(true);
  });

  test("a listable source added since the sync's last step reads as ingesting before registration", async () => {
    const sources: Source[] = [new ListSource("mail", mail(2))];
    const { partner } = setup(sources, { syncPageSize: 10 });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    const warm = await partner.ask({ ...scope, sessionId: "s1", question: "What is in the quarterly plan?" });
    expect(warm.indexing).toBeUndefined();

    sources.push(
      new ListSource("files", [
        { ref: "f1", title: "Files note", text: "The file answers the quarterly plan", at: T0 },
      ]),
    );
    const asked = await partner.ask({ ...scope, sessionId: "s1", question: "What is in the quarterly plan?" });
    expect(asked.indexing?.ingesting).toBe(true);
    // No embedder is wired in this configuration: ingestion is reported without inventing dense coverage.
    expect(asked.indexing?.coverage).toBeUndefined();
  });

  test("a search-only source added since the sync's last step does not read as ingesting", async () => {
    const sources: Source[] = [new ListSource("mail", mail(2))];
    const { partner } = setup(sources, { syncPageSize: 10 });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();

    sources.push(new StaticSource("docs", "Reference docs", [{ ref: "d1", title: "Policy", text: "Policy text" }]));
    const asked = await partner.ask({ ...scope, sessionId: "s1", question: "What is in the quarterly plan?" });
    expect(asked.indexing).toBeUndefined();
  });

  describe("syncPollPageSize: polls sized to what changed", () => {
    // 40 mails an hour apart, one backfill page: the learned rate is about one change in four hours.
    const stale = async (config: Record<string, unknown>) => {
      const src = new ListSource("mail", mail(40));
      const env = setup([src], { syncPageSize: 100, syncMaxStaleMs: 4 * HOUR, ...config });
      env.partner.sync!.track(scope);
      while (!env.partner.sync!.warm(scope)) await env.partner.sync!.tick();
      env.advance(5 * HOUR);
      return { src, ...env };
    };
    const added = (src: ListSource, n: number, at: number) => {
      for (let i = 0; i < n; i++) {
        src.items.push(src.make(`new${i}`, `Zed Quinn ${i}`, `Zed Quinn contract renewal note ${i}`, at - i * 60_000));
      }
    };

    test("three changed items: one list call of at most five items, and the new item is delivered", async () => {
      const { src, partner, now } = await stale({ syncPollPageSize: 5 });
      added(src, 3, now());
      const before = src.limits.length;
      const r = await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s1", now());
      const calls = src.limits.slice(before);
      expect(calls).toEqual([5]);
      expect(partner.sync!.stats.demandItems).toBe(5);
      expect(partner.sync!.current(scope, "mail")).toBe(true);
      const got = deliveredIds(r, partner, { ...scope, sessionId: "s1" });
      expect(got.some((id) => id.startsWith("mail:new"))).toBe(true);
    });

    test("thirty changed items: two calls (5, then 95), and the drained poll holds all thirty", async () => {
      const { src, partner, cache, now } = await stale({ syncPollPageSize: 5 });
      added(src, 30, now());
      const before = src.limits.length;
      await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s1", now());
      // The lookup may answer while the poll it started is still landing. One loop turn lets any continuation start,
      // then drain the reads and stores themselves; a wall-clock allowance is scheduler load, not evidence.
      await new Promise((resolve) => setImmediate(resolve));
      for (let p = partner.sync!.pending(); p; p = partner.sync!.pending()) await p;
      // The second page tops the first up to one full page: the same 100 items one full page lists, in two calls.
      expect(src.limits.slice(before)).toEqual([5, 95]);
      // The source holds 70 items (40 + 30): the 5 and the other 65.
      expect(partner.sync!.stats.demandItems).toBe(70);
      for (let i = 0; i < 30; i++) expect(cache.isSynced(scope, itemId("mail", `new${i}`))).toBe(true);
      expect(partner.sync!.current(scope, "mail")).toBe(true);
    });

    test("more changes than a page: at most one call more than full pages, and as many items caught up", async () => {
      const run = async (syncPollPageSize: number) => {
        const { src, partner, cache, now } = await stale({ syncPollPageSize, syncCatchupPages: 2 });
        added(src, 250, now());
        const before = src.limits.length;
        const stats = partner.sync!.stats;
        const calls0 = stats.demandCalls;
        await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s1", now());
        const heldNow = () => {
          let n = 0;
          for (let i = 0; i < 250; i++) if (cache.isSynced(scope, itemId("mail", `new${i}`))) n++;
          return n;
        };
        // The store's slices yield between them (STORE_SLICE_MS): a slice may still be landing when the lookup
        // answers. One loop turn lets the background continuation start, then drain the reads and stores themselves;
        // a wall-clock allowance is scheduler load, not evidence the sync finished or failed.
        await new Promise((resolve) => setImmediate(resolve));
        for (let p = partner.sync!.pending(); p; p = partner.sync!.pending()) await p;
        const held = heldNow();
        // The rest is read in the background, from where the lookup's poll stopped (audit A5: it restarted from the
        // top, met what the lookup had just stored, and marked the source current with 50 changes never read).
        const settled = { all: heldNow(), current: partner.sync!.current(scope, "mail") };
        return { limits: src.limits.slice(before, before + 3), calls: stats.demandCalls - calls0, held, settled };
      };
      // Full pages: two calls of 100, at least 200 of the 250 changes held when the lookup answers.
      const full = await run(0);
      expect(full.calls).toBe(2);
      expect(full.limits.slice(0, 2)).toEqual([100, 100]);
      expect(full.held).toBeGreaterThanOrEqual(200);
      expect(full.settled).toEqual({ all: 250, current: true });
      // Adaptive: 5, 95, 100 - the same 200 items in three calls, never the 5, 10, 20, 40, ... of doubling pages.
      const adaptive = await run(5);
      expect(adaptive.calls).toBe(3);
      expect(adaptive.limits).toEqual([5, 95, 100]);
      expect(adaptive.held).toBeGreaterThanOrEqual(200);
      expect(adaptive.settled).toEqual({ all: 250, current: true });
    });

    test("off (0): a poll reads full pages; the backfill's page size is unchanged either way", async () => {
      for (const pollPageSize of [0, 5]) {
        const src = new ListSource("mail", mail(25));
        const { partner, advance, now } = setup([src], {
          syncPageSize: 10,
          syncPollPageSize: pollPageSize,
          syncMaxStaleMs: 4 * HOUR,
        });
        partner.sync!.track(scope);
        while (!partner.sync!.warm(scope)) await partner.sync!.tick();
        expect(src.limits).toEqual([10, 10, 10]);
        advance(5 * HOUR);
        await say(partner, "Where is the quarterly plan?", scope, "s1", now());
        expect(src.limits.slice(3)).toEqual([pollPageSize === 0 ? 10 : 5]);
      }
    });
  });

  test("with on-demand polls off, a stale source is searched live as before", async () => {
    const src = new ListSource("mail", mail(4));
    const { partner, advance, now } = setup([src], { syncOnDemand: false, syncMaxStaleMs: 4 * HOUR });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    advance(5 * HOUR);
    await say(partner, "Where is the quarterly plan?", scope, "s1", now());
    expect(src.searches).toBeGreaterThan(0);
  });

  test("two sweeps in a row that miss an item drop it (delete propagation)", async () => {
    const src = new ListSource("mail", mail(5));
    const { partner, cache, advance, now } = setup([src], { syncSweepMs: HOUR });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    expect(cache.get(scope, itemId("mail", "m3"), now())).not.toBeNull();
    src.items = src.items.filter((i) => i.ref !== "m3");
    advance(2 * HOUR);
    partner.sync!.track(scope); // Still active: sweeps run for active users only.
    for (let i = 0; i < 5; i++) await partner.sync!.tick();
    // One sweep's miss may be an offset listing shifting between pages: kept until the next sweep misses it too.
    expect(cache.get(scope, itemId("mail", "m3"), now())).not.toBeNull();
    expect(partner.sync!.stats.deleted).toBe(0);
    advance(2 * HOUR);
    partner.sync!.track(scope);
    for (let i = 0; i < 5; i++) await partner.sync!.tick();
    expect(cache.get(scope, itemId("mail", "m3"), now())).toBeNull();
    expect(cache.isSynced(scope, itemId("mail", "m2"))).toBe(true);
    expect(partner.sync!.stats.deleted).toBe(1);
  });

  test("a failing listing drops nothing and backs off", async () => {
    const src = new ListSource("mail", mail(5));
    const { partner, cache, advance } = setup([src], { syncSweepMs: HOUR });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    src.failLists = true;
    advance(2 * HOUR);
    partner.sync!.track(scope);
    await partner.sync!.tick();
    const calls = src.lists;
    await partner.sync!.tick(); // Within the back-off: no call.
    expect(src.lists).toBe(calls);
    expect(cache.syncedCount(scope)).toBe(5);
  });

  test("isolation: each user's sync is their own; forget drops one user's synced items and state only", async () => {
    const a = new ListSource("mail", [{ ref: "x", title: "Secret plan", text: "Alpha's secret plan", at: T0 }]);
    const b = new ListSource("mail", [{ ref: "y", title: "Other plan", text: "Beta's other plan", at: T0 }]);
    const cache = new ItemCache();
    let clock = T0;
    const partner = new ContextPartner({
      sources: async (s) => (s.userId === "a" ? [a] : [b]),
      sourceMap: new SourceMap(":memory:", { seed: 1 }),
      cache,
      budget: new Budget(),
      model: null,
      now: () => clock,
      config: { sync: true },
    });
    const ua = { tenantId: "t", userId: "a" };
    const ub = { tenantId: "t", userId: "b" };
    partner.sync!.track(ua);
    partner.sync!.track(ub);
    for (let i = 0; i < 3; i++) await partner.sync!.tick();
    expect(cache.isSynced(ua, itemId("mail", "x"))).toBe(true);
    expect(cache.get(ua, itemId("mail", "y"), clock)).toBeNull();
    expect(cache.get(ub, itemId("mail", "x"), clock)).toBeNull();
    expect(cache.get(ub, itemId("mail", "y"), clock)).not.toBeNull();
    partner.forget(ua);
    expect(cache.syncedCount(ua)).toBe(0);
    expect(partner.sync!.warm(ua)).toBe(false);
    expect(cache.isSynced(ub, itemId("mail", "y"))).toBe(true);
    clock += HOUR;
    await partner.sync!.tick(); // A forgotten user is not synced again until they come back.
    expect(cache.syncedCount(ua)).toBe(0);
  });

  test("a page that lands after the user was forgotten (and came back) is not stored", async () => {
    const src = new ListSource("mail", mail(3));
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const list = src.list.bind(src);
    src.list = async (...args) => {
      await gate;
      return list(...args);
    };
    const { partner, cache } = setup([src]);
    partner.sync!.track(scope);
    const ticking = partner.sync!.tick();
    await new Promise((r) => setTimeout(r, 5));
    partner.forget(scope);
    partner.sync!.track(scope); // Back at once: a new sync for them, which the old page must not feed.
    release();
    await ticking;
    expect(cache.syncedCount(scope)).toBe(0);
  });

  test("retention: a user idle past syncDropMs stops being synced and their synced items go", async () => {
    const src = new ListSource("mail", mail(3));
    const { partner, cache, advance } = setup([src], { syncDropMs: 2 * HOUR });
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    expect(cache.syncedCount(scope)).toBe(3);
    advance(3 * HOUR);
    await partner.sync!.tick();
    expect(cache.syncedCount(scope)).toBe(0);
    expect(partner.sync!.userCount).toBe(0);
  });

  test("users per tenant are capped: the least recently active stops being synced, another tenant is untouched", async () => {
    const src = new ListSource("mail", mail(2));
    const { partner, advance } = setup([src], { syncMaxUsersPerTenant: 2 });
    partner.sync!.track({ tenantId: "other", userId: "o" });
    for (const u of ["u1", "u2", "u3"]) {
      partner.sync!.track({ tenantId: "t1", userId: u });
      advance(1_000);
    }
    await partner.sync!.tick();
    expect(partner.sync!.userCount).toBe(3);
    expect(partner.sync!.warm({ tenantId: "t1", userId: "u1" })).toBe(false);
    expect(partner.sync!.warm({ tenantId: "other", userId: "o" })).toBe(true);
  });

  test("synced text is redacted before it is held", async () => {
    const key = "AKIAIOSFODNN7EXAMPLE";
    const src = new ListSource("mail", [{ ref: "k", title: "keys", text: `aws key ${key} for the deploy`, at: T0 }]);
    const { partner, cache, now } = setup([src]);
    partner.sync!.track(scope);
    while (!partner.sync!.warm(scope)) await partner.sync!.tick();
    const held = cache.get(scope, itemId("mail", "k"), now());
    expect(held).not.toBeNull();
    expect(held!.text).not.toContain(key);
  });

  test("a source without a list call is not synced and is searched live", async () => {
    const plain: Source = {
      id: "docs",
      kind: "test",
      description: "",
      search: async () => [],
    };
    const { partner } = setup([plain]);
    partner.sync!.track(scope);
    await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(false);
    expect(partner.sync!.current(scope, "docs")).toBe(false);
  });
});

describe("item cache: synced items (D57)", () => {
  const it = (id: string, text = id): ContextItem => ({ id: `s:${id}`, sourceId: "s", ref: id, title: "", text });

  test("synced and looked-up items have separate caps: neither evicts the other", () => {
    const cache = new ItemCache({ maxItemsPerUser: 2, maxSyncedPerUser: 3 });
    cache.put(scope, [it("a"), it("b"), it("c")], T0, false, true);
    cache.put(scope, [it("x"), it("y"), it("z")], T0 + 1);
    expect(["a", "b", "c"].map((x) => cache.isSynced(scope, `s:${x}`))).toEqual([true, true, true]);
    expect(cache.get(scope, "s:x", T0 + 1)).toBeNull();
    expect(cache.get(scope, "s:z", T0 + 1)).not.toBeNull();
    cache.put(scope, [it("d")], T0 + 2, false, true);
    expect(cache.get(scope, "s:a", T0 + 2)).toBeNull();
    expect(cache.syncedCount(scope)).toBe(3);
  });

  test("a synced item outlives the lookup TTL, up to syncTtlMs; a lookup's copy keeps it synced", () => {
    const cache = new ItemCache({ ttlMs: HOUR, syncTtlMs: 10 * HOUR });
    cache.put(scope, [it("a")], T0, false, true);
    cache.put(scope, [it("a")], T0); // the same item, returned by a lookup
    cache.put(scope, [it("b")], T0);
    expect(cache.isSynced(scope, "s:a")).toBe(true);
    expect(cache.get(scope, "s:a", T0 + 5 * HOUR)).not.toBeNull();
    expect(cache.get(scope, "s:b", T0 + 5 * HOUR)).toBeNull();
    expect(cache.get(scope, "s:a", T0 + 11 * HOUR)).toBeNull();
  });

  test("searchIn answers per source, every word or ranked", () => {
    const cache = new ItemCache();
    const m = (src: string, id: string, text: string): ContextItem => ({
      id: `${src}:${id}`,
      sourceId: src,
      ref: id,
      title: "",
      text,
    });
    cache.put(scope, [m("mail", "1", "dana lee budget"), m("mail", "2", "dana budget"), m("chat", "3", "dana lee")]);
    const vocab = cache.vocabOf(scope);
    const ids = ["dana", "lee"].map((w) => vocab.lookup(w));
    const all = cache.searchIn(scope, ids, 2, 5, new Set(["mail"]), true).map((h) => h.item.id);
    expect(all).toEqual(["mail:1"]);
    const any = cache.searchIn(scope, ids, 2, 5, new Set(["mail", "chat"]), false).map((h) => h.item.id);
    expect(new Set(any)).toEqual(new Set(["mail:1", "mail:2", "chat:3"]));
  });
});

// Audit 2026-11-03b (corr-shared-poll-counts-as-fresh): a lookup whose on-demand poll finds the source already being
// read waits for that read and counts what it stored, not one, so a static world's waiter triggers no follow-up.
describe("freshen: a waiter counts what the read it waited on stored", () => {
  const held = () => {
    let free = () => {};
    const gate = new Promise<void>((r) => (free = r));
    return { gate, free: () => free() };
  };
  async function stale(config: Record<string, unknown> = {}) {
    const src = new ListSource("mail", mail(4));
    const t = setup([src], { syncMaxStaleMs: 4 * HOUR, syncActiveMs: 48 * HOUR, ...config });
    const sync = t.partner.sync!;
    sync.track(scope);
    while (!sync.warm(scope)) await sync.tick();
    t.advance(5 * HOUR); // Past syncMaxStaleMs: a lookup polls.
    return { src, sync, ...t };
  }
  const signal = () => new AbortController().signal;

  test("static world: the poller and the waiter both count 0, and only the poller counts the call", async () => {
    const { src, sync } = await stale();
    const h = held();
    src.gate = h.gate;
    const lists = src.lists;
    const first = { fresh: 0 };
    const second = { fresh: 0 };
    const a = sync.freshen(scope, [src], signal(), first);
    const b = sync.freshen(scope, [src], signal(), second);
    src.gate = null;
    h.free();
    const calls = [await a, await b];
    expect(src.lists - lists).toBe(1);
    expect(first.fresh).toBe(0);
    expect(second.fresh).toBe(0);
    // Each freshen returns its own calls: the call was the poller's, so the two sum to what the connector received.
    expect(calls).toEqual([1, 0]);
  });

  test("one stored item: the waiter counts it as the poller does", async () => {
    const { src, sync, now } = await stale();
    src.items.push(src.make("new", "Mail new", "A new note about the quarterly plan", now()));
    const h = held();
    src.gate = h.gate;
    const first = { fresh: 0 };
    const second = { fresh: 0 };
    const a = sync.freshen(scope, [src], signal(), first);
    const b = sync.freshen(scope, [src], signal(), second);
    src.gate = null;
    h.free();
    await Promise.all([a, b]);
    expect(first.fresh).toBe(1);
    expect(second.fresh).toBe(1);
  });

  test("a background sweep that stores an item: the lookup waiting on it counts it", async () => {
    const { src, sync, now } = await stale({ syncSweepMs: HOUR });
    src.items.push(src.make("new", "Mail new", "A new note about the quarterly plan", now()));
    const h = held();
    src.gate = h.gate;
    const lists = src.lists;
    const ticking = sync.tick(); // The sweep is due: it holds the source.
    for (let n = 0; src.lists === lists; n++) {
      if (n > 1_000) throw new Error("the sweep never started");
      await Bun.sleep(0);
    }
    const tally = { fresh: 0 };
    const waited = sync.freshen(scope, [src], signal(), tally);
    src.gate = null;
    h.free();
    await ticking;
    expect(await waited).toBe(0); // The sweep's calls are background calls, not this lookup's.
    expect(tally.fresh).toBe(1);
  });

  test("a waiter whose lookup gives up counts 0, whatever the read then stores", async () => {
    const { src, sync, now } = await stale();
    src.items.push(src.make("new", "Mail new", "A new note about the quarterly plan", now()));
    const h = held();
    src.gate = h.gate;
    const a = sync.freshen(scope, [src], signal(), { fresh: 0 });
    const stop = new AbortController();
    const tally = { fresh: 0 };
    const b = sync.freshen(scope, [src], stop.signal, tally);
    stop.abort();
    await b;
    src.gate = null;
    h.free();
    await a;
    expect(tally.fresh).toBe(0);
  });
});

describe("syncPush: a source that notifies is polled when told it changed", () => {
  /** A connector whose integrator forwards its change notifications. */
  class NotifyingSource extends ListSource {
    readonly notifies = true;
  }
  const warm = async (src: ListSource, config: Record<string, unknown> = {}) => {
    // One backfill page: the clock stands still here, so the sync's rate limit would never refill for more.
    const env = setup([src], { syncPush: true, syncMaxStaleMs: 6 * HOUR, syncPageSize: 100, ...config });
    env.partner.sync!.track(scope);
    while (!env.partner.sync!.warm(scope)) await env.partner.sync!.tick();
    return env;
  };

  test("no notification: current between lookups, however busy its learned rate says it is", async () => {
    const src = new NotifyingSource("mail", mail(20));
    const { partner, advance } = await warm(src);
    advance(3 * HOUR); // 20 mails an hour apart would make it stale by its rate alone.
    expect(partner.sync!.current(scope, "mail")).toBe(true);
    // The same copy without push goes by its rate.
    const plain = new ListSource("mail", mail(20));
    const other = await warm(plain, { syncPush: false });
    other.advance(3 * HOUR);
    expect(other.partner.sync!.current(scope, "mail")).toBe(false);
  });

  test("a notification makes it stale; the next lookup polls once, and a burst of notifications costs one poll", async () => {
    const src = new NotifyingSource("mail", mail(4));
    const { partner, advance, now } = await warm(src);
    advance(HOUR);
    src.items.push(src.make("new", "Zed Quinn: contract", "Zed Quinn signed the contract renewal today", now()));
    for (let i = 0; i < 5; i++) expect(partner.sourceChanged(scope, "mail")).toBe(true);
    expect(partner.sync!.current(scope, "mail")).toBe(false);
    const lists = src.lists;
    const r = await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s1", now());
    expect(src.lists - lists).toBe(1);
    const got = deliveredIds(r, partner, { ...scope, sessionId: "s1" });
    expect(got).toContain(itemId("mail", "new"));
    expect(partner.sync!.current(scope, "mail")).toBe(true);
    // Another lookup with no notification since: no call.
    await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s2", now());
    expect(src.lists - lists).toBe(1);
  });

  test("with span tracing on, push still decides polls (no poll without a notification)", async () => {
    const src = new NotifyingSource("mail", mail(20));
    const { partner, advance, now } = await warm(src, { spans: true });
    advance(3 * HOUR);
    const lists = src.lists;
    await say(partner, "Did Zed Quinn sign the contract renewal?", scope, "s1", now());
    expect(src.lists).toBe(lists);
    expect(partner.sync!.current(scope, "mail")).toBe(true);
  });

  test("past syncPushMaxStaleMs a notifying source is polled anyway (a lost notification is bounded)", async () => {
    const src = new NotifyingSource("mail", mail(4));
    const { partner, advance } = await warm(src, { syncPushMaxStaleMs: 24 * HOUR });
    advance(7 * HOUR); // Past syncMaxStaleMs, which bounds sources that do not notify: still current.
    expect(partner.sync!.current(scope, "mail")).toBe(true);
    advance(18 * HOUR);
    expect(partner.sync!.current(scope, "mail")).toBe(false);
  });

  test("items a notification carried are redacted and held as synced, with no source call; per user", async () => {
    const src = new NotifyingSource("mail", mail(4));
    const { partner, cache, now } = await warm(src);
    const lists = src.lists;
    const key = "sk-ant-api03-" + "b".repeat(40);
    const item = {
      id: itemId("mail", "pushed"),
      sourceId: "mail",
      ref: "pushed",
      title: "Zed Quinn: contract",
      text: `Zed Quinn signed the renewal. Token ${key}`,
      updatedAt: now(),
    };
    expect(await partner.sourceItems(scope, "mail", [item, { ...item, id: "other:x", sourceId: "other" }])).toBe(1);
    expect(src.lists).toBe(lists);
    const held = cache.get(scope, itemId("mail", "pushed"), now());
    expect(held?.text).toContain("Zed Quinn signed the renewal");
    expect(held?.text).not.toContain(key);
    expect(cache.get(scope, "other:x", now())).toBeFalsy();
    expect(cache.get({ tenantId: "t1", userId: "u2" }, itemId("mail", "pushed"), now())).toBeFalsy();
    expect(partner.sync!.current(scope, "mail")).toBe(true);
  });

  test("push off: notifications do nothing; push on: a source that does not notify is told so, and goes by its rate", async () => {
    const src = new NotifyingSource("mail", mail(4));
    const { partner } = await warm(src, { syncPush: false });
    expect(partner.sourceChanged(scope, "mail")).toBe(false);
    expect(await partner.sourceItems(scope, "mail", [src.make("x", "X", "x", T0)])).toBe(0);
    const plain = new ListSource("mail", mail(20));
    const on = await warm(plain);
    expect(on.partner.sourceChanged(scope, "nope")).toBe(false);
    // Not declared as notifying: the notification is refused (the integrator sees false) and changes nothing.
    expect(on.partner.sourceChanged(scope, "mail")).toBe(false);
    on.advance(3 * HOUR);
    expect(on.partner.sync!.current(scope, "mail")).toBe(false);
  });

  test("pushed items are not taken for the poll's boundary: an unannounced item older than them is still listed", async () => {
    const src = new NotifyingSource("mail", mail(4));
    const { partner, advance, now, cache } = await warm(src, { syncPollPageSize: 5 });
    advance(HOUR);
    const fresh = Array.from({ length: 6 }, (_, i) =>
      src.make(`n${i}`, `New ${i}`, `New mail ${i} about the plan`, now() - (6 - i) * 60_000),
    );
    src.items.push(...fresh);
    // The integrator pushes the newest five; the sixth (the oldest new one) came with no payload.
    expect(await partner.sourceItems(scope, "mail", fresh.slice(1))).toBe(5);
    expect(partner.sourceChanged(scope, "mail")).toBe(true);
    const signal = new AbortController().signal;
    await partner.sync!.freshen(scope, [src], signal);
    expect(partner.sync!.current(scope, "mail")).toBe(true);
    expect(cache.get(scope, itemId("mail", "n0"), now())?.title).toBe("New 0");
  });

  test("a notification before the backfill's last page is read by it; one during that page is not", async () => {
    /** Holds its `hold`-th list call open until released. */
    class Held extends NotifyingSource {
      hold = 0;
      release: () => void = () => {};
      override async list(scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
        if (this.lists + 1 === this.hold) {
          const opened = new Promise<void>((r) => (this.release = r));
          this.gate = opened;
          const page = super.list(scope, cursor, limit);
          this.gate = null;
          return page;
        }
        return super.list(scope, cursor, limit);
      }
    }
    for (const [hold, current] of [
      [1, true], // During page 1 of 2: page 2 begins after it and reads it.
      [2, false], // During the last page: nothing after it reads it, so the copy is behind once warm.
    ] as const) {
      const src = new Held("mail", mail(4));
      src.hold = hold;
      const env = setup([src], { syncPush: true, syncPageSize: 2 });
      env.partner.sync!.track(scope);
      const tick = env.partner.sync!.tick();
      while (src.lists < hold) await new Promise((r) => setTimeout(r, 1));
      expect(env.partner.sourceChanged(scope, "mail")).toBe(true);
      src.release();
      await tick;
      while (!env.partner.sync!.warm(scope)) await env.partner.sync!.tick();
      expect(env.partner.sync!.current(scope, "mail")).toBe(current);
    }
  });
});

describe("syncKeepRules", () => {
  async function retained(on: boolean, rules: number, cap = 8, engaged = false) {
    const docs = [
      ...mail(8),
      ...Array.from({ length: rules }, (_, i) => ({
        ref: `rule${i}`,
        title: "Legal reminder",
        text: "Do not commit delivery dates until the MSA is countersigned.",
        at: T0 - (20 + i) * HOUR,
      })),
    ];
    const sources = docs.map((doc) => new ListSource(doc.ref, [doc]));
    const env = setup(sources, {
      syncMaxItems: cap,
      syncPageSize: 64,
      syncBackfillLanes: 64,
      syncKeepRules: on,
      syncEngagedDeep: engaged,
    });
    env.partner.sync!.track(scope);
    if (engaged) {
      for (const src of sources) {
        const list = src.list.bind(src);
        src.list = async (...args) => {
          env.partner.sync!.engage(
            scope,
            sources.map((s) => s.id),
          );
          return list(...args);
        };
      }
    }
    while (!env.partner.sync!.warm(scope)) await env.partner.sync!.tick();
    const internal = env.partner.sync as unknown as {
      users: Map<string, unknown>;
      trim(user: unknown, now: number): number;
    };
    internal.trim(internal.users.values().next().value, env.now());
    return env.cache;
  }

  test("keeps older constraints instead of newer noise without growing the cap; off preserves recency", async () => {
    for (const on of [false, true]) {
      const cache = await retained(on, 1);
      expect(cache.syncedCount(scope)).toBe(8);
      expect(cache.isSynced(scope, itemId("rule0", "rule0"))).toBe(on);
      expect(cache.isSynced(scope, itemId("m7", "m7"))).toBe(!on);
    }
  });

  test("a mailbox of constraints cannot pin more than a quarter, even with engaged-source retention", async () => {
    for (const engaged of [false, true]) {
      const cache = await retained(true, 24, 8, engaged);
      expect(cache.syncedCount(scope)).toBe(8);
      const held = Array.from({ length: 24 }, (_, i) => cache.isSynced(scope, itemId(`rule${i}`, `rule${i}`)));
      expect(held.filter(Boolean)).toHaveLength(2);
      expect(held.slice(0, 3)).toEqual([true, true, false]);
    }
  });

  test("no matching rules leaves newest-item selection unchanged, and tiny caps have no reserve", async () => {
    const plain = await retained(true, 0);
    expect(plain.syncedCount(scope)).toBe(8);
    expect(plain.isSynced(scope, itemId("m7", "m7"))).toBe(true);
    const tiny = await retained(true, 3, 1);
    expect(tiny.syncedCount(scope)).toBe(1);
    expect(tiny.isSynced(scope, itemId("rule0", "rule0"))).toBe(false);
    expect(tiny.isSynced(scope, itemId("m0", "m0"))).toBe(true);
  });

  test("an empty or failed listing protects nothing; recovery still respects the cap", async () => {
    const src = new ListSource("empty", []);
    const env = setup([src], { syncKeepRules: true, syncMaxItems: 8 });
    src.failLists = true;
    env.partner.sync!.track(scope);
    await env.partner.sync!.tick();
    expect(env.cache.syncedCount(scope)).toBe(0);
    src.failLists = false;
    env.advance(HOUR);
    while (!env.partner.sync!.warm(scope)) await env.partner.sync!.tick();
    expect(env.cache.syncedCount(scope)).toBe(0);
    expect(env.partner.sync!.warm(scope)).toBe(true);
  });
});

describe("storeHeld: a deletion notified between the store's slices", () => {
  test("the deleted id never re-enters s.ids, so the source is not left cut (PR #398 review)", async () => {
    const clock = { t: T0 };
    const now = () => clock.t;
    const cache = new ItemCache();
    // Ten items against a first slice of eight (STORE_SLICE_FIRST): the put runs in two slices with a yield between.
    const src = new ListSource("mail", mail(10));
    const fanout = {
      list: async (source: Source, s: Scope, cursor: string | undefined, limit: number) =>
        source.list!(s, cursor, limit, new AbortController().signal),
    } as unknown as SourceFanout;
    const sync = new SyncManager({ sources: async () => [src], fanout, cache, now }, {
      maxItems: 100,
      pageSize: 10,
      callsPerMin: 1e6,
      staleChance: 0.5,
      maxStaleMs: 24 * HOUR,
      activeMs: 24 * HOUR,
      sweepMs: HOUR,
      dropMs: 24 * HOUR,
      catchupPages: 1,
      maxUsersPerTenant: 10,
      timeoutMs: 5_000,
    } satisfies SyncOptions);
    // A deletion notification (`sourceRemoved`) drops the id from the sync's bookkeeping and holds it gone in the
    // cache. Land it inside the first `put` slice — after `own` was filtered, before the bookkeeping pass: without
    // the held-gone recheck there, the bookkeeping loop re-added the id to s.ids while s.held lost it, latching s.cut.
    const victim = itemId("mail", "m0");
    const put = cache.put.bind(cache);
    cache.put = ((s: Scope, items: ContextItem[], at: number, ...rest: unknown[]) => {
      const out = (put as (...a: unknown[]) => ContextItem[])(s, items, at, ...rest);
      sync.removed(s, "mail", [victim]);
      cache.removeItems(s, [victim], now(), HOUR);
      return out;
    }) as typeof cache.put;
    sync.track(scope);
    while (!sync.warm(scope)) await sync.tick();
    expect(cache.isHeldGone(scope, victim, now())).toBe(true);
    expect(cache.get(scope, victim, now())).toBeFalsy();
    expect(cache.syncedCount(scope)).toBe(9);
    // Complete: s.ids and s.held agree. Without the fix this latches s.cut and forces live searches instead.
    expect(sync.complete(scope, "mail")).toBe(true);
  });
});

describe("backfillTimeoutMs (D2271)", () => {
  test("backfill reads carry the backfill deadline, not the serving one", async () => {
    const clock = { t: T0 };
    const now = () => clock.t;
    const cache = new ItemCache();
    const src = new ListSource("mail", mail(10));
    const seen: number[] = [];
    const fanout = {
      list: async (
        source: Source,
        s: Scope,
        cursor: string | undefined,
        limit: number,
        options?: { timeoutMs?: number },
      ) => {
        if (options?.timeoutMs !== undefined) seen.push(options.timeoutMs);
        return source.list!(s, cursor, limit, new AbortController().signal);
      },
    } as unknown as SourceFanout;
    const sync = new SyncManager({ sources: async () => [src], fanout, cache, now }, {
      maxItems: 100,
      pageSize: 10,
      callsPerMin: 1e6,
      staleChance: 0.5,
      maxStaleMs: 24 * HOUR,
      activeMs: 24 * HOUR,
      sweepMs: HOUR,
      dropMs: 24 * HOUR,
      catchupPages: 1,
      maxUsersPerTenant: 10,
      timeoutMs: 5_000,
      backfillTimeoutMs: 180_000,
    } satisfies SyncOptions);
    sync.track(scope);
    while (!sync.warm(scope)) await sync.tick();
    // A rate-limit-shaped page cost (Gmail's paced hydration, D2271) is minutes, not the serving deadline's
    // seconds: the read must carry the backfill deadline or the cursor never advances.
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t === 180_000)).toBe(true);
  });

  test("without the option, backfill reads carry the serving deadline as before", async () => {
    const clock = { t: T0 };
    const now = () => clock.t;
    const cache = new ItemCache();
    const src = new ListSource("mail", mail(10));
    const seen: number[] = [];
    const fanout = {
      list: async (
        source: Source,
        s: Scope,
        cursor: string | undefined,
        limit: number,
        options?: { timeoutMs?: number },
      ) => {
        if (options?.timeoutMs !== undefined) seen.push(options.timeoutMs);
        return source.list!(s, cursor, limit, new AbortController().signal);
      },
    } as unknown as SourceFanout;
    const sync = new SyncManager({ sources: async () => [src], fanout, cache, now }, {
      maxItems: 100,
      pageSize: 10,
      callsPerMin: 1e6,
      staleChance: 0.5,
      maxStaleMs: 24 * HOUR,
      activeMs: 24 * HOUR,
      sweepMs: HOUR,
      dropMs: 24 * HOUR,
      catchupPages: 1,
      maxUsersPerTenant: 10,
      timeoutMs: 5_000,
    } satisfies SyncOptions);
    sync.track(scope);
    while (!sync.warm(scope)) await sync.tick();
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((t) => t === 5_000)).toBe(true);
  });
});
