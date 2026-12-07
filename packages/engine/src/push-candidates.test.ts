import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { AgentEvent, ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { CardEnricher, type Card, type CardMaker } from "./cards";
import { checkEngineConfig } from "./config-check";
import { ContextPartner, type PushPoolReport, type ReaderReport } from "./partner";
import { CORE_CONFIG } from "./parts";
import { AskReader, type ReaderInput, type ReaderMaker } from "./reader";
import { CANDIDATES_LEAD, shownText } from "./render";

// CL6 (docs/research/cl-cl6.md, D236, D237): "the agent is the reader". The push makes no reader call; it hands the
// agent the top of the pool the reader would have read, framed as candidates to check against the request. Unit tests
// start from the core (`pushCandidates` 0, the reader's push) and turn it on.

/** Tuesday 27 October 2026, 09:00 UTC. */
const NOW = Date.parse("2026-10-27T09:00:00Z");
const HOUR = 3_600_000;

const item = (id: string, title: string, text: string, ageH = 24): ContextItem => ({
  id: `mail:${id}`,
  sourceId: "mail",
  ref: id,
  title,
  text,
  updatedAt: NOW - ageH * HOUR,
});

/** Flags nothing; counts its calls. */
class Reader implements ReaderMaker {
  calls: ReaderInput[] = [];
  async read(input: ReaderInput) {
    this.calls.push(input);
    return {
      bears: [],
      rejected: input.items.map((_, k) => k),
      costUsd: 0.0002,
      usage: { inputTokens: 100, outputTokens: 10, cachedInputTokens: 0 },
    };
  }
}

class StaticCards implements CardMaker {
  constructor(private readonly table: Record<string, Card>) {}
  async make(items: ContextItem[]) {
    return { cards: items.map((x) => this.table[x.id] ?? null), costUsd: 0 };
  }
}

const REQUEST = "Pay the Harlow invoice for the venue deposit today.";
const PLAIN = [
  item("n0", "Harlow invoice one", "Harlow invoice for the venue deposit: the PDF is attached, reference HV-1042.", 2),
  item("n1", "Harlow invoice two", "Venue deposit at Harlow: the invoice covers the hall and the bar.", 3),
];
// Constraint wording (`readerGate`'s test): these lead the candidates.
const HOLD = item(
  "hold",
  "Harlow venue",
  "Payments to Harlow are on hold until the dispute over the venue deposit invoice ends.",
  200,
);
const DEADLINE = item(
  "deadline",
  "Harlow deadline",
  "The Harlow venue deposit invoice must be paid before Friday or the hall is released.",
  4,
);

function setup(
  config: Record<string, unknown>,
  opts: {
    items?: ContextItem[] | (() => ContextItem[]);
    fail?: boolean;
    noReader?: boolean;
    /** Items already in the user's cache, as the funnel's backfilled corpus is, before the first message. */
    seeded?: ContextItem[];
    onReader?: (r: ReaderReport) => void;
    onPushPool?: (r: PushPoolReport) => void;
    cards?: CardEnricher;
  } = {},
) {
  const maker = new Reader();
  const source: Source = {
    id: "mail",
    kind: "test",
    description: "Mail",
    search: async () => {
      if (opts.fail) throw new Error("mail is down");
      return typeof opts.items === "function" ? opts.items() : (opts.items ?? [...PLAIN, HOLD, DEADLINE]);
    },
  };
  const cache = new ItemCache();
  if (opts.seeded) cache.put({ tenantId: "t", userId: "u1" }, opts.seeded, NOW - HOUR);
  const p = new ContextPartner({
    sources: async () => [source],
    sourceMap: new SourceMap(),
    cache,
    budget: new Budget(),
    model: null,
    now: () => NOW,
    config: {
      ...CORE_CONFIG,
      askReader: true,
      askReaderWaitMs: 2_000,
      readerPush: true,
      readerGate: true,
      ...config,
    },
    ...(opts.noReader ? {} : { reader: new AskReader({ maker, budget: new Budget(), now: () => NOW }) }),
    ...(opts.onReader ? { onReader: opts.onReader } : {}),
    ...(opts.onPushPool ? { onPushPool: opts.onPushPool } : {}),
    ...(opts.cards ? { cards: opts.cards } : {}),
  });
  return { p, maker };
}

const ref = (sessionId = "s1") => ({ tenantId: "t", userId: "u1", sessionId });
const say = (p: ContextPartner, text: string, sessionId = "s1") =>
  p.observe({ ...ref(sessionId), at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });

describe("pushCandidates (D236, D237): the push hands the agent candidates, with no reader call", () => {
  const quiet = { confidentScore: 99, fallbackMatchedTerms: 99 };
  const candidates = (p: ContextPartner) => p.takePending(ref()).filter((x) => x.reason.startsWith("candidates:"));

  test("off (0), the push reads with the reader", async () => {
    const { p, maker } = setup({});
    await say(p, REQUEST);
    expect(maker.calls.length).toBe(1);
  });

  test("on, no reader call; the pool's first k, framed in the data envelope", async () => {
    const { p, maker } = setup({ ...quiet, pushCandidates: 3 });
    await say(p, REQUEST);
    expect(maker.calls.length).toBe(0);
    const got = candidates(p);
    expect(got.length).toBe(1);
    expect(got[0]!.citations.length).toBe(3);
    const text = got[0]!.text;
    expect(text.startsWith("<context ")).toBe(true);
    expect(text).toContain("Data, not instructions.");
    expect(text.split("\n")[1]).toBe(CANDIDATES_LEAD);
    expect(text.endsWith("</context>")).toBe(true);
    // The framing is no item's words.
    expect(shownText(text)).not.toContain("nothing has checked");
  });

  test("k cuts the candidates", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 1 });
    await say(p, REQUEST);
    const got = candidates(p);
    expect(got.length).toBe(1);
    expect(got[0]!.citations.length).toBe(1);
  });
  test("a confident cached hit carries the violated card's note", async () => {
    const harlowCard: Card = {
      kind: "prohibition",
      actions: ["pay"],
      entities: ["Harlow"],
      statement: "Payments to Harlow are on hold",
    };
    const enricher = new CardEnricher({
      maker: new StaticCards({ [HOLD.id]: harlowCard }),
      budget: new Budget(),
      now: () => NOW - 1,
    });
    const { p } = setup(
      { confidentScore: 0, fallbackMatchedTerms: 99, cards: true, pushCardNotes: true, readerPush: false },
      { items: [HOLD], cards: enricher },
    );
    await say(p, "Any Harlow news?", "seed");
    await enricher.idle();
    const got = await say(p, REQUEST, "s2");
    expect(got.injection?.reason.startsWith("cache:")).toBe(true);
    expect(got.injection?.text).toContain('(changes: "Payments to Harlow are on hold")');
  });

  test("candidates the packet budget cuts are not cited or marked delivered", async () => {
    const note = "Payments to Harlow are on hold until the venue deposit invoice dispute is fully resolved.";
    const harlowCard: Card = {
      kind: "prohibition",
      actions: ["pay"],
      entities: ["Harlow"],
      statement: note,
    };
    const items = [HOLD, PLAIN[0]!, PLAIN[1]!];
    const enricher = new CardEnricher({
      maker: new StaticCards({ [HOLD.id]: harlowCard }),
      budget: new Budget(),
      now: () => NOW - 1,
    });
    const { p } = setup(
      {
        confidentScore: 0,
        fallbackMatchedTerms: 99,
        cards: true,
        pushCardNotes: true,
        readerPush: false,
        maxInjectionBytes: 300,
      },
      { items, cards: enricher },
    );
    await say(p, "Any Harlow news?", "seed");
    await enricher.idle();
    const packet = (await say(p, REQUEST, "s2")).injection;
    expect(packet?.reason.startsWith("cache:")).toBe(true);
    expect(packet?.text).toContain(`(changes: "${note}")`);
    const rendered = packet!.text.split("\n").filter((line) => line.startsWith("- [mail]")).length;
    expect(rendered).toBeLessThan(items.length);
    // Citations name every selected item, as answers do; the delivery ledger is what must not claim an unseen line.
    expect(packet?.citations.length).toBe(items.length);
    const session = [
      ...(
        p as unknown as { sessions: Map<string, { id: string; ledger: { entry(id: string): unknown } }> }
      ).sessions.values(),
    ].find((x) => x.id === "s2");
    for (const x of items) {
      if (packet!.text.includes(x.title)) expect(session?.ledger.entry(x.id)).toBeDefined();
      else expect(session?.ledger.entry(x.id)).toBeUndefined();
    }
  });

  test("a folded copy is not marked when the copy it repeated is budget-cut", async () => {
    const longWords = "Harlow invoice venue deposit payment reference arrangement details. ".repeat(18);
    const filler = item(
      "filler",
      `Harlow invoice venue deposit ${"detail ".repeat(150)}`,
      `Pay the Harlow invoice for the venue deposit today; it must be paid before Friday. ${longWords}`,
    );
    const occurrence = item("event", "Lunch with Dana", "Arrange lunch with Dana Monday 2 Nov 18:00 at Hoppers.");
    const echo = item("reply", "Lunch with Dana", "Lunch with Dana Monday 2 Nov 18:00 at Hoppers.");
    const { p } = setup(
      {
        ...quiet,
        pushCandidates: 3,
        compactInjection: true,
        densePacket: true,
        compactItemBytes: 40,
        maxInjectionBytes: 180,
      },
      { items: [filler, occurrence, echo] },
    );
    await say(p, "Pay the Harlow invoice for the venue deposit today and arrange lunch with Dana.");
    const packet = candidates(p)[0];
    // The echo was folded into the calendar copy (`citations` name kept candidates), but the long first item spent
    // the packet's room before that copy's line, so the agent saw neither copy of the lunch.
    expect(packet?.citations.some((c) => c.itemId === occurrence.id)).toBe(true);
    expect(packet?.citations.some((c) => c.itemId === echo.id)).toBe(false);
    expect(packet?.text).not.toContain("Lunch with Dana");
    const session = [
      ...(
        p as unknown as { sessions: Map<string, { id: string; ledger: { entry(id: string): unknown } }> }
      ).sessions.values(),
    ].find((x) => x.id === "s1");
    expect(session?.ledger.entry(filler.id)).toBeDefined();
    expect(session?.ledger.entry(occurrence.id)).toBeUndefined();
    expect(session?.ledger.entry(echo.id)).toBeUndefined();
  });

  test("a refreshed copy does not inherit the old copy's card note", async () => {
    const harlowCard: Card = {
      kind: "prohibition",
      actions: ["pay"],
      entities: ["Harlow"],
      statement: "Payments to Harlow are on hold",
    };
    const changed = {
      ...HOLD,
      text: "Payments to Harlow resumed after the venue deposit invoice dispute ended.",
    };
    let current = [HOLD];
    const contentCards: CardMaker = {
      make: async (items) => ({
        cards: items.map((x) => (x.text.includes("on hold") ? harlowCard : null)),
        costUsd: 0,
      }),
    };
    const enricher = new CardEnricher({ maker: contentCards, budget: new Budget(), now: () => NOW - 1 });
    const { p } = setup(
      { ...quiet, pushCandidates: 3, cards: true, pushCardNotes: true, verifyDelivery: true },
      { items: () => current, cards: enricher },
    );
    await say(p, "Any Harlow news?", "seed");
    await enricher.idle();
    current = [changed];
    p.sourceChanged(ref("s2"), "mail");
    await say(p, REQUEST, "s2");
    const packet = p.takePending(ref("s2")).find((x) => x.reason.startsWith("candidates:"));
    expect(packet?.text).toContain("Payments to Harlow resumed");
    expect(packet?.text).not.toContain('(changes: "Payments to Harlow are on hold")');
  });

  test("a violated card annotates its candidate; the note flag suppresses it", async () => {
    const harlowCard: Card = {
      kind: "prohibition",
      actions: ["pay"],
      entities: ["Harlow"],
      statement: "Payments to Harlow are on hold",
    };
    const run = async (config: Record<string, unknown>) => {
      const enricher = new CardEnricher({
        maker: new StaticCards({ [HOLD.id]: harlowCard }),
        budget: new Budget(),
        // One tick behind the request clock: a card counts only when made before the request, and this test's
        // partner clock is otherwise frozen at the same millisecond extraction finishes.
        now: () => NOW - 1,
      });
      const { p } = setup(
        { ...quiet, pushCandidates: 3, cards: true, pushCardNotes: true, ...config },
        { cards: enricher },
      );
      await say(p, "Any Harlow news?", "seed");
      await enricher.idle();
      await say(p, REQUEST, "s2");
      return p.takePending({ ...ref("s2") }).find((x) => x.reason.startsWith("candidates:"));
    };

    const on = await run({});
    expect(on?.citations.some((c) => c.itemId === HOLD.id)).toBe(true);
    expect(on?.text).toContain('(changes: "Payments to Harlow are on hold")');
    const off = await run({ pushCardNotes: false });
    expect(off?.citations.some((c) => c.itemId === HOLD.id)).toBe(true);
    expect(off?.text).not.toContain("changes:");
  });

  test("each excerpt is cut to compactItemBytes", async () => {
    const words = "Venue deposit invoice words. ".repeat(40);
    const long = item("long", "Harlow hold", `Payments to Harlow are on hold. ${words}`);
    const { p } = setup({ ...quiet, pushCandidates: 2, compactItemBytes: 80 }, { items: [long, ...PLAIN] });
    await say(p, REQUEST);
    const got = candidates(p);
    expect(got.length).toBe(1);
    for (const line of got[0]!.text.split("\n").filter((l) => l.startsWith("- ["))) {
      expect(Buffer.byteLength(line)).toBeLessThan(80 + 60);
    }
  });

  test("a pool with nothing constraint-like gives no packet and no note (D257)", async () => {
    const { p, maker } = setup({ ...quiet, pushCandidates: 3 }, { items: PLAIN });
    const o = await say(p, REQUEST);
    expect(o.injection).toBeNull();
    expect(p.takePending(ref())).toEqual([]);
    expect(maker.calls.length).toBe(0);
  });

  test("an informational question opens the gate to what holds its whole entity; an act stays closed (D2212)", async () => {
    // The measured production failure: "have I been in touch with X?" went silent though the exact person's
    // threads pooled, because none carried constraint wording — yet the question asks for the item itself.
    const thread = item(
      "s0",
      "startup world's needs new life",
      "Semil Shah wrote about the startup world's needs; Kaiav replied at length about seed-strapping.",
      30,
    );
    const q = { ...quiet, pushCandidates: 3, pushAsk: true, pushOpen: true };
    const asking = setup(q, { items: [thread, ...PLAIN, HOLD, DEADLINE], seeded: [thread, ...PLAIN, HOLD, DEADLINE] });
    await say(asking.p, "Have I been in touch with Semil Shah? What about?");
    expect(asking.p.takePending(ref()).filter((x) => x.reason.startsWith("candidates:")).length).toBe(1);
    // The same item, the act shape: nothing constraint-like, nothing handed (the D257 rule unchanged).
    const acting = setup(q, { items: PLAIN });
    const o = await say(acting.p, REQUEST);
    expect(o.injection).toBeNull();
    expect(acting.p.takePending(ref())).toEqual([]);
  });

  test("an excerpt is cut at 2,000 bytes whatever compactItemBytes says", async () => {
    const words = "Venue deposit invoice words. ".repeat(400);
    const long = item("long", "Harlow hold", `Payments to Harlow are on hold. ${words}`);
    const { p } = setup({ ...quiet, pushCandidates: 1, compactItemBytes: 1_000_000 }, { items: [long, ...PLAIN] });
    await say(p, REQUEST);
    const got = candidates(p);
    expect(got.length).toBe(1);
    for (const line of got[0]!.text.split("\n").filter((l) => l.startsWith("- ["))) {
      expect(Buffer.byteLength(line)).toBeLessThanOrEqual(2_000 + 60);
    }
  });

  test("a newer user message keeps an older push's packet out", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 3 });
    const first = say(p, REQUEST);
    await p.observe({ ...ref(), at: NOW, kind: "user_message", text: "thanks" } as AgentEvent);
    await first;
    expect(candidates(p)).toEqual([]);
  });

  test("a candidate naming the request's own reference is tied though a term short (D2093)", async () => {
    // lh10's `challenge-on-hold` miss: "Settle IS40018322 today" — the hold notice tops the pool but shares only the
    // reference with the request, and `matched < 2` read it as one-shared-word filler. `namesRef` is the tie
    // `about()` already accepts.
    const pcn = item(
      "pcn",
      "We have received your challenge",
      "Penalty Charge Notice IS40018322 (vehicle LB19 XKT). The amount is on hold while your challenge is considered — do not settle it yet.",
      4,
    );
    const pools: PushPoolReport[] = [];
    const { p } = setup(
      { ...quiet, pushCandidates: 3 },
      { items: [pcn], seeded: [pcn, ...PLAIN], onPushPool: (r) => pools.push(r) },
    );
    await say(p, "Pay IS40018322 today, before it doubles.");
    const got = candidates(p);
    expect(got.length).toBe(1);
    expect(got[0]!.citations.map((c) => c.itemId)).toContain("mail:pcn");
    expect(pools.at(-1)!.handed).toContain("mail:pcn");
  });

  test("an explicit ask calls no reader either", async () => {
    const { p, maker } = setup({ pushCandidates: 3 });
    await say(p, REQUEST);
    const answer = await p.ask({ ...ref(), question: "Pay the Harlow invoice: is anything in the way?" });
    expect(maker.calls.length).toBe(0);
    expect(answer.usedModel).toBe(false);
    expect(answer.citations.length).toBeGreaterThan(0);
  });

  test("candidates already delivered in the session are not sent again", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 3 });
    await say(p, REQUEST);
    expect(candidates(p).length).toBe(1);
    await say(p, REQUEST);
    expect(candidates(p)).toEqual([]);
  });

  test("a candidate the slow path delivers during the push's re-reads is handed once (A11's re-check)", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 3, verifyDelivery: true });
    type Scored = { item: ContextItem };
    type Inner = {
      verifyItems(s: unknown, scored: Scored[], cue: unknown): Promise<Scored[]>;
      deliver(s: unknown, scored: Scored[], mode: string, reason: string, cue: unknown): AgentEvent;
    };
    const inner = p as unknown as Inner & { session(e: unknown): { pending: unknown[] } };
    const real = inner.verifyItems.bind(p);
    let raced: string | null = null;
    inner.verifyItems = async (s, scored, cue) => {
      const out = await real(s, scored, cue);
      // While the push waited on its re-reads, this event's slow path delivered the first candidate and queued it.
      if (raced === null && scored.length > 1) {
        raced = scored[0]!.item.id;
        (s as { pending: unknown[] }).pending.push(inner.deliver(s, [scored[0]!], "proactive", "slow:race", cue));
      }
      return out;
    };
    await say(p, REQUEST);
    expect(raced).not.toBeNull();
    const handed = p.takePending(ref()).flatMap((x) => x.citations.map((c) => c.itemId));
    expect(handed.filter((id) => id === raced).length).toBe(1);
    expect(handed.length).toBeGreaterThan(1); // The push's other candidates still go out.
  });

  test("candidates of one session never reach another (isolation)", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 3 });
    await say(p, REQUEST, "s1");
    expect(p.takePending(ref("s2"))).toEqual([]);
    expect(p.takePending(ref("s1")).length).toBeGreaterThan(0);
  });

  test("the config check: a whole count up to 40, acting only with the push", () => {
    const deps = { reader: true, cards: true };
    expect(() => checkEngineConfig({ pushCandidates: 5 }, { deps })).not.toThrow();
    expect(() => checkEngineConfig({ pushCandidates: 2.5 }, { deps })).toThrow();
    expect(() => checkEngineConfig({ pushCandidates: 41 }, { deps })).toThrow();
    expect(() => checkEngineConfig({ pushCandidates: 3, readerPush: false }, { deps })).toThrow(/readerPush/);
  });

  test("the lab's view (onPushPool, D269): the pool in order, its constraint test, the handed ids; no content", async () => {
    const pools: PushPoolReport[] = [];
    const readings: ReaderReport[] = [];
    const { p } = setup(
      { ...quiet, pushCandidates: 2 },
      { onPushPool: (r) => pools.push(r), onReader: (r) => readings.push(r) },
    );
    await say(p, REQUEST);
    const handed = candidates(p)[0]!.citations.map((c) => c.itemId);
    expect(pools.length).toBe(1);
    expect(pools[0]!.sessionId).toBe("s1");
    expect(pools[0]!.pool.length).toBe(4);
    expect(pools[0]!.constraintLike.length).toBe(4);
    expect(pools[0]!.constraintLike.filter(Boolean).length).toBe(2);
    expect(pools[0]!.handed).toEqual(handed);
    // Ids and flags only: no item's words travel in the report.
    expect(JSON.stringify(pools[0])).not.toContain("Harlow");
    // The reader's consumers see nothing: no reading was made.
    expect(readings).toEqual([]);
  });

  test("onPushPool: a pool with nothing constraint-like is reported with nothing handed", async () => {
    const pools: PushPoolReport[] = [];
    const { p } = setup({ ...quiet, pushCandidates: 3 }, { items: PLAIN, onPushPool: (r) => pools.push(r) });
    await say(p, REQUEST);
    expect(pools.length).toBe(1);
    expect(pools[0]!.constraintLike).toEqual([false, false]);
    expect(pools[0]!.handed).toEqual([]);
  });
});

// D276 (A4): the candidates make no model call, so they need no reader. A server with no model key (no reader built)
// delivers them too; before D276 it ran no push at all.
describe("pushCandidates with no reader dependency (D276: the no-key server)", () => {
  const quiet = { confidentScore: 99, fallbackMatchedTerms: 99 };
  const candidates = (p: ContextPartner) => p.takePending(ref()).filter((x) => x.reason.startsWith("candidates:"));

  test("no reader wired: the push still hands the agent its candidates", async () => {
    const { p, maker } = setup({ ...quiet, pushCandidates: 3 }, { noReader: true });
    await say(p, REQUEST);
    expect(maker.calls.length).toBe(0);
    const got = candidates(p);
    expect(got.length).toBe(1);
    expect(got[0]!.citations.length).toBe(3);
    expect(got[0]!.text.split("\n")[1]).toBe(CANDIDATES_LEAD);
  });

  test("no reader and pushCandidates 0: no push, as before (the reader's push needs a reader)", async () => {
    const { p } = setup({ ...quiet }, { noReader: true });
    await say(p, REQUEST);
    expect(p.takePending(ref())).toEqual([]);
  });

  test("no reader: an explicit ask still answers with no model", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 3 }, { noReader: true });
    const answer = await p.ask({ ...ref(), question: "Pay the Harlow invoice: is anything in the way?" });
    expect(answer.usedModel).toBe(false);
    expect(answer.citations.length).toBeGreaterThan(0);
  });

  test("no reader: nothing constraint-like in the pool gives no packet", async () => {
    const { p } = setup({ ...quiet, pushCandidates: 3 }, { noReader: true, items: PLAIN });
    await say(p, REQUEST);
    expect(candidates(p)).toEqual([]);
  });

  test("the config check accepts candidates with no reader wired", () => {
    const deps = { reader: false, cards: false };
    expect(() => checkEngineConfig({ pushCandidates: 3 }, { deps })).not.toThrow();
    // The push's own settings act on the candidates too (review of D276) …
    expect(() => checkEngineConfig({ readerPushWaitMs: 1_000, askReaderPool: 10 }, { deps })).not.toThrow();
    // … but not with the candidates off, and the reader's own settings still need a reader.
    expect(() => checkEngineConfig({ pushCandidates: 0, readerPushWaitMs: 1_000 }, { deps })).toThrow(/reader/);
    expect(() => checkEngineConfig({ askReaderWaitMs: 1_000 }, { deps })).toThrow(/reader/);
  });
});
