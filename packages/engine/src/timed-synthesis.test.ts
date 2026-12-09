import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { item, NOW } from "./mail-item.fixture";

// `timedSynthesis` (D2219): an enumeration over a named window ("what does my schedule look like this week?")
// is answered by the window's events, not the mail sharing the question's thin words. Measured on the real
// corpus: scheduling noise filled the packet and the ask honestly reported no calendar access while the week's
// events sat in the cache.

/** An event carrying its start, as a calendar connector reports it. */
const event = (id: string, title: string, start: string, ageH = 24): ContextItem => ({
  ...item(id, title, `Event: ${title}\nWhen: ${start}`, ageH),
  meta: { start },
});

// NOW is Tuesday 27 October 2026 09:00 UTC; "this week" runs today through Sunday 1 November.
const WED = event("ev-wed", "1:1 with Dana Lee", "2026-10-28T14:00:00Z");
const FRI = event("ev-fri", "Team standup", "2026-10-30T09:30:00Z");
const NOISE = item(
  "noise",
  "Schedule of meetings for the offsite",
  "The schedule this week: meetings and times to list for the offsite are in the attached spreadsheet.",
  2,
);
const NEXT_WEEK = event("ev-later", "Dentist", "2026-11-04T10:00:00Z");

const ASK = "What does my schedule look like this week? List my meetings with times.";

function setup(items: ContextItem[], config: Record<string, unknown> = {}) {
  const source: Source = {
    id: "mail",
    kind: "test",
    description: "Mail",
    search: async () => items,
  };
  return corePartner({
    sources: async () => [source],
    now: () => NOW,
    config: {
      askReader: false,
      readerPush: false,
      pushCandidates: 3,
      pushCheck: false,
      confidentScore: 99,
      fallbackMatchedTerms: 99,
      ...config,
    },
  });
}

const ref = () => ({ tenantId: "t", userId: "u1", sessionId: "s1" });

describe("timedSynthesis (D2219): a windowed enumeration is answered by the window's events", () => {
  test("the week's events lead the packet over word-sharing noise, in chronological order", async () => {
    const p = setup([NOISE, FRI, WED]);
    const answer = await p.ask({ ...ref(), question: ASK });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:ev-wed");
    expect(cites).toContain("mail:ev-fri");
    expect(cites.indexOf("mail:ev-wed")).toBeLessThan(cites.indexOf("mail:ev-fri"));
    expect(cites.indexOf("mail:ev-wed")).toBeLessThan(
      cites.indexOf("mail:noise") < 0 ? 99 : cites.indexOf("mail:noise"),
    );
  });

  test("events outside the window stay out", async () => {
    const p = setup([NOISE, WED, NEXT_WEEK]);
    const answer = await p.ask({ ...ref(), question: ASK });
    expect(answer.citations.map((c) => c.itemId)).not.toContain("mail:ev-later");
  });

  test("off, the noise answers as before (D44's order)", async () => {
    const p = setup([NOISE, WED, FRI], { timedSynthesis: false });
    const answer = await p.ask({ ...ref(), question: ASK });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites.indexOf("mail:noise") < 0 ? 99 : cites.indexOf("mail:noise")).toBeLessThan(
      cites.indexOf("mail:ev-wed") < 0 ? 99 : cites.indexOf("mail:ev-wed"),
    );
  });

  test("a one-day window enumerates the same way (D2222): tomorrow's meetings, not the noise", async () => {
    const p = setup([NOISE, WED, FRI]);
    const answer = await p.ask({ ...ref(), question: "What meetings do I have tomorrow?" });
    const cites = answer.citations.map((c) => c.itemId);
    // NOW is Tuesday 27 October: tomorrow is Wednesday alone — the one-day window seats Wednesday's event
    // over the noise exactly as the week's window does, and Friday's stays out of it.
    expect(cites).toContain("mail:ev-wed");
    expect(cites).not.toContain("mail:ev-fri");
  });

  test("a question naming an entity is no enumeration: the shape stays lexical", async () => {
    const p = setup([NOISE, WED, FRI]);
    const answer = await p.ask({ ...ref(), question: "What meetings do I have with Dana Lee this week?" });
    // The entity-bearing event answers on its own words either way; the shape test is that the standup,
    // which shares nothing with the question, is not pulled in by the window.
    expect(answer.citations.map((c) => c.itemId)).not.toContain("mail:ev-fri");
  });
});

describe("timedSynthesis through the push path (D2219): the candidates tie filter admits the window's events", () => {
  // The full activation chain is model-gated in production; what this pins is the filter the events hit once
  // the gate is open — measured live before the marker: leading the pool at the floor, `matched` zero by
  // construction, and dropped by the tie filter that reads exactly that.
  test("a timedSynthesis-marked item passes the tie filter that requires two matched words", () => {
    const p = setup([NOISE, WED, FRI]);
    const anyP = p as unknown as {
      candidatesOf: (s: unknown, cue: unknown, gate: unknown, check: null) => { items: { item: { id: string } }[] };
    };
    const ev = { ...WED, id: "mail:ev-wed" };
    const marked = {
      item: ev,
      score: 1.1,
      matched: 0,
      sketch: null,
      timedSynthesis: true as const,
    };
    const unmarked = {
      item: FRI,
      score: 1.0,
      matched: 0,
      sketch: null,
    };
    const cue = {
      text: "schedule week meetings times",
      entities: [],
      key: "k",
      id: "cue:x",
      time: null,
      at: NOW,
      raw: "What does my schedule look like this week?",
      offset: 0,
    };
    const gate = {
      pool: [marked, unmarked],
      like: [true, true],
      cards: new Map(),
      unchecked: true,
    };
    const session = { ledger: { isFresh: () => true }, scope: { tenantId: "t", userId: "u1" } };
    const out = anyP.candidatesOf(session, cue, gate, null);
    const ids = out.items.map((x) => x.item.id);
    expect(ids).toContain("mail:ev-wed");
    expect(ids).not.toContain("mail:ev-fri");
  });

  test("the lane's own evidence opens the delivery gate (D2256): nothing constraint-like, the events still hand", () => {
    // Measured on the real corpus through the push path: "what meetings do I have in December?" seats the
    // window's events in the ask's composition while the push handed nothing at all — the events share at
    // most "meetings" with the question, their ISO dates never match the month name, so nothing in the pool
    // was constraint-like and the relevance gate never opened; the agent honestly disclaimed calendar access.
    const p = setup([NOISE, WED, FRI]);
    const anyP = p as unknown as {
      candidatesOf: (s: unknown, cue: unknown, gate: unknown, check: null) => { items: { item: { id: string } }[] };
    };
    const ev = { ...WED, id: "mail:ev-wed" };
    const marked = {
      item: ev,
      score: 1.1,
      matched: 0,
      sketch: null,
      timedSynthesis: true as const,
    };
    const noise = {
      item: NOISE,
      score: 1.0,
      matched: 1,
      sketch: null,
    };
    const cue = {
      text: "meetings december",
      entities: [],
      key: "k",
      id: "cue:x",
      time: null,
      at: NOW,
      raw: "What meetings do I have in December?",
      offset: 0,
    };
    // Nothing constraint-like (`like` false throughout), no check and no reranker: before the marker the
    // gate stayed shut whatever the lanes floored.
    const gate = {
      pool: [marked, noise],
      like: [false, false],
      cards: new Map(),
    };
    const session = { ledger: { isFresh: () => true }, scope: { tenantId: "t", userId: "u1" } };
    const out = anyP.candidatesOf(session, cue, gate, null);
    const ids = out.items.map((x) => x.item.id);
    expect(ids).toContain("mail:ev-wed");
    // The noise is no lane's item and ties nothing: it stays out exactly as before.
    expect(ids).not.toContain("mail:noise");
  });

  test("without a lane's evidence the gate stays shut exactly as before (D2256's control)", () => {
    const p = setup([NOISE, WED, FRI]);
    const anyP = p as unknown as {
      candidatesOf: (s: unknown, cue: unknown, gate: unknown, check: null) => { items: { item: { id: string } }[] };
    };
    const plain = { item: { ...WED, id: "mail:ev-wed" }, score: 1.1, matched: 0, sketch: null };
    const noise = { item: NOISE, score: 1.0, matched: 1, sketch: null };
    const cue = {
      text: "meetings december",
      entities: [],
      key: "k",
      id: "cue:x",
      time: null,
      at: NOW,
      raw: "What meetings do I have in December?",
      offset: 0,
    };
    const gate = {
      pool: [plain, noise],
      like: [false, false],
      cards: new Map(),
    };
    const session = { ledger: { isFresh: () => true }, scope: { tenantId: "t", userId: "u1" } };
    const out = anyP.candidatesOf(session, cue, gate, null);
    expect(out.items.length).toBe(0);
  });
});

describe("timedSynthesis forward windows (D2223): 'coming up' enumerates the week ahead", () => {
  test("the coming week's events lead, in chronological order; beyond the window stays out", async () => {
    const p = setup([NOISE, NEXT_WEEK, FRI, WED]);
    const answer = await p.ask({ ...ref(), question: "What meetings are coming up?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:ev-wed");
    expect(cites).toContain("mail:ev-fri");
    expect(cites.indexOf("mail:ev-wed")).toBeLessThan(cites.indexOf("mail:ev-fri"));
    expect(cites).not.toContain("mail:ev-later");
    if (cites.includes("mail:noise")) {
      expect(cites.indexOf("mail:noise")).toBeGreaterThan(cites.indexOf("mail:ev-fri"));
    }
  });

  test("the bare agenda ask 'what\'s coming up?' enumerates the week ahead", async () => {
    const p = setup([NOISE, NEXT_WEEK, FRI, WED]);
    const answer = await p.ask({ ...ref(), question: "What's coming up?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:ev-wed");
    expect(cites).toContain("mail:ev-fri");
    expect(cites).not.toContain("mail:ev-later");
  });

  test("a payment coming up names no event: no window, noise answers as before", async () => {
    const p = setup([NOISE, WED]);
    const answer = await p.ask({ ...ref(), question: "Is the payment coming up soon?" });
    expect(answer.citations.map((c) => c.itemId)).not.toContain("mail:ev-wed");
  });
});

describe("timedSynthesis forward (D2245): the next-event ask enumerates the week ahead", () => {
  test('"when is my next meeting?" seats the coming events ahead of word-sharing noise, chronologically', async () => {
    const p = setup([NOISE, FRI, WED]);
    const answer = await p.ask({ ...ref(), question: "When is my next meeting?" });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:ev-wed");
    expect(cites).toContain("mail:ev-fri");
    expect(cites.indexOf("mail:ev-wed")).toBeLessThan(cites.indexOf("mail:ev-fri"));
    expect(cites.indexOf("mail:ev-wed")).toBeLessThan(
      cites.indexOf("mail:noise") < 0 ? 99 : cites.indexOf("mail:noise"),
    );
  });

  test("a next ask naming no event word stays lexical (next payment, next quarter)", async () => {
    const p = setup([NOISE, WED, FRI]);
    const answer = await p.ask({ ...ref(), question: "When is your next payment due?" });
    expect(answer.citations.map((c) => c.itemId)).not.toContain("mail:ev-wed");
  });

  test("a next ask naming the person stays the entity lanes' own", async () => {
    const dana = event("ev-dana", "1:1 with Dana Lee", "2026-10-28T14:00:00Z");
    const p = setup([NOISE, dana]);
    const answer = await p.ask({ ...ref(), question: "When is my next meeting with Dana Lee?" });
    // The entity is present, so the forward lane does not fire; the event may still answer by its words.
    expect(answer.citations.length).toBeGreaterThan(0);
  });
});

describe("inverse availability (D2269): a when-am-I-free ask enumerates the window exactly as a schedule ask does", () => {
  const FREE_ASK = "when am I free this week?";
  test("the window's events seat over the noise sharing the ask's thin words", async () => {
    const p = setup([NOISE, WED, FRI, NEXT_WEEK]);
    const answer = await p.ask({ ...ref(), question: FREE_ASK });
    const cites = answer.citations.map((c) => c.itemId);
    expect(cites).toContain("mail:ev-wed");
    expect(cites).toContain("mail:ev-fri");
    expect(cites).not.toContain("mail:ev-later");
    expect(cites.indexOf("mail:ev-wed")).toBeLessThan(
      cites.indexOf("mail:noise") < 0 ? 99 : cites.indexOf("mail:noise"),
    );
  });
});
