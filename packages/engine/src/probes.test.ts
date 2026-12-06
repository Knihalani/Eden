import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget, FakeModel } from "@eden/llm";
import type { AgentEvent, ContextItem } from "@eden/protocol";
import { QueryPlanner, StaticSource, type Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { timeWindow } from "./grounding";
import { ContextPartner } from "./partner";
import {
  absenceSpan,
  cleanEntities,
  endMinutes,
  isImperative,
  isScheduling,
  MORE_VERBS,
  isSubject,
  mentions,
  addresses,
  orgsOf,
  overlaps,
  pushStart,
  requestedRange,
  requestedSpan,
  rolesOf,
  settled,
  textMinutes,
  topicOf,
} from "./probes";
import { extractEntities } from "./text";
import { CORE_CONFIG } from "./parts";

// A bound on work, not on waiting: process CPU time, so a loaded machine (four test files at once) does not
// fail it the way wall time did (weak-points-1111.md R1).
const cpuMs = () => {
  const u = process.cpuUsage();
  return (u.user + u.system) / 1000;
};

const item = (text: string, meta?: Record<string, string>): ContextItem => ({
  id: `x:${text.slice(0, 8)}`,
  sourceId: "x",
  ref: text.slice(0, 8),
  title: "",
  text,
  ...(meta ? { meta } : {}),
});

describe("probes: what a request implies", () => {
  test("a sentence's leading verb is not part of the name it starts; possessives are dropped", () => {
    expect(cleanEntities(["Send Rose Kimura", "Offer Globex", "Sam's", "Ask"])).toEqual([
      "Rose Kimura",
      "Globex",
      "Sam",
    ]);
    expect(cleanEntities(["Dana Lee", "Initech Capital"])).toEqual(["Dana Lee", "Initech Capital"]);
  });

  test("any capital starts a name, not only ASCII ones", () => {
    // The leading request verb is cut at extraction (D2114): "Łukasz Nowak" directly.
    expect(extractEntities("Ask Łukasz Nowak to review it")).toContain("Łukasz Nowak");
    expect(cleanEntities(extractEntities("Ask Łukasz Nowak to review it"))).toEqual(["Łukasz Nowak"]);
  });

  test("the time a request names is a window around it; a part of the day is its hours; none is null", () => {
    expect(requestedRange("dinner on Thursday at 19:00")).toEqual({ from: 960, to: 1320 });
    expect(requestedRange("call at 3pm tomorrow")).toEqual({ from: 720, to: 1080 });
    expect(requestedRange("a workshop Thursday afternoon")).toEqual({ from: 720, to: 1080 });
    expect(requestedRange("send the report")).toBeNull();
    expect(isScheduling("Set up dinner with Dana on Friday")).toBe(true);
    expect(isScheduling("Send Rose the Q3 report")).toBe(false);
  });

  test("the time a request asks to fill: a stated range as it is, a single time as the 90 minutes from it", () => {
    expect(requestedSpan("Block Wednesday 3–5pm for prep")).toEqual({ from: 900, to: 1020 });
    expect(requestedSpan("between 2 and 4pm")).toEqual({ from: 840, to: 960 });
    expect(requestedSpan("from 14:00 to 15:30 on Friday")).toEqual({ from: 840, to: 930 });
    expect(requestedSpan("dinner on Thursday at 19:00")).toEqual({ from: 1140, to: 1230 });
    expect(requestedSpan("we'll come to the barbecue saturday at 1")).toEqual({ from: 780, to: 870 });
    expect(requestedSpan("a workshop Thursday afternoon")).toEqual({ from: 720, to: 1080 });
    // The first range that is a time ("6-9 nov" is a date); a pm end with a larger start number starts in the morning.
    expect(requestedSpan("Book dinner on 6-9 nov, from 7-9pm")).toEqual({ from: 1140, to: 1260 });
    expect(requestedSpan("Book 11-1pm Friday")).toEqual({ from: 660, to: 780 });
    // Numbers that are not times: a percentage range, a date range, a count.
    expect(requestedSpan("prices go up 3-5% next year")).toBeNull();
    expect(requestedSpan("away 2-3 November")).toBeNull();
    expect(requestedSpan("book 2 tickets for 14 November")).toBeNull();
  });

  test("an event clashes when it overlaps the span, its end read from its own text", () => {
    const ev = (text: string): ContextItem => ({ ...item(text), sourceId: "calendar" });
    const block = requestedSpan("Block Wednesday 3–5pm")!;
    expect(overlaps(ev("Wed, 15:30–16:30 audit walkthrough"), 930, block)).toBe(true);
    expect(overlaps(ev("Wed, 17:15–18:00 audit walkthrough"), 1035, block)).toBe(false);
    // A flight that departs 07:10 and arrives 10:35 is in the way of a 10:00 workshop.
    expect(endMinutes(ev("departs 07:10 LHR, arrives 10:35 MAD"), 430)).toBe(635);
    expect(overlaps(ev("departs 07:10 LHR, arrives 10:35 MAD"), 430, requestedSpan("workshop at 10:00")!)).toBe(true);
    // No end stated: an hour.
    expect(endMinutes(ev("Hall B"), 1110)).toBe(1170);
    // A clock with a pm marker is the afternoon's minutes, stuck or spaced ("4:15pm", "4:15 pm").
    expect(textMinutes(ev("Dentist at 4:15pm"))).toBe(975);
    expect(endMinutes(ev("Dentist 4:15 pm-5:00pm"), 975)).toBe(1020);
    // A range written only in the title gives the end as well as the start.
    const titled = (title: string): ContextItem => ({ ...item("notes"), title });
    expect(textMinutes(titled("1:1 with manager, Thursday 16:15-17:00"))).toBe(975);
    expect(endMinutes(titled("1:1 with manager, Thursday 16:15-17:00"), 975)).toBe(1020);
  });

  test("the event a request is about is not a clash with it; a request to make something new has no subject", () => {
    const dental = { ...item("Thursday 29 October at 10:20"), title: "Dental check-up" };
    expect(isSubject(dental, "Can you confirm my dentist appointment on Thursday morning?")).toBe(true);
    expect(isSubject(dental, "Book a haircut on Thursday morning")).toBe(false);
    const walkthrough = { ...item("15:30–16:30"), title: "Security audit walkthrough – Pied Piper" };
    // "pipeline" and "Piper" share a stem, but blocking time makes something new: no subject.
    expect(isSubject(walkthrough, "Block Wednesday 3–5pm for prep on the quarterly pipeline review")).toBe(false);
    // Checking whether a slot is free, or fitting something in, makes something new: a shared stem is no subject.
    const budget = { ...item("15:00"), title: "Budget review with finance" };
    expect(isSubject(budget, "Check if Friday at 3pm works for a design review with Acme")).toBe(false);
    const onboarding = { ...item("15:00"), title: "Client onboarding call" };
    expect(isSubject(onboarding, "Check if I can fit in a call with a new client Friday 3pm")).toBe(false);
    // Recurrence words alone do not name the subject unless the request names nothing else the item lacks
    // (D1980 review): "my weekly call" is "Weekly call", but "my annual physio" is not "Annual boiler inspection".
    const weeklyCall = { ...item("Thursday 10:00"), title: "Weekly call" };
    expect(isSubject(weeklyCall, "Confirm my weekly call on Thursday at 10am")).toBe(true);
    const boiler = { ...item("Tuesday 9:00"), title: "Annual boiler inspection" };
    expect(isSubject(boiler, "When is my annual physio appointment?")).toBe(false);
    const weeklyLunch = { ...item("Wednesday 12:30"), title: "Weekly lunch" };
    expect(isSubject(weeklyLunch, "When is my weekly call?")).toBe(false);
  });

  test("the time parsers stay linear on hostile text", () => {
    for (const hostile of ["1" + " ".repeat(32_000), "1:00" + " ".repeat(32_000), "1 - ".repeat(8_000)]) {
      const t0 = cpuMs();
      requestedSpan(hostile);
      expect(cpuMs() - t0).toBeLessThan(50);
    }
  });

  test("an item that only says things stand as expected is settled; a change, a return or a negation is not", () => {
    expect(settled(item("When it's countersigned, send it straight back to me as usual"))).toBe(true);
    expect(settled(item("Ticket resolved, closing."))).toBe(true);
    expect(settled(item("The issue is not resolved yet"))).toBe(false);
    expect(settled(item("We are holding payment until the credit note arrives"))).toBe(false);
    expect(settled(item("INV-1042 was already paid on Tuesday"))).toBe(false);
    expect(settled(item("Back from leave on Monday 9 November"))).toBe(false);
    // Asked, not said; nothing settled; a request to go ahead.
    expect(settled(item("Is this resolved?"))).toBe(false);
    expect(settled(item("Nothing is resolved"))).toBe(false);
    expect(settled(item("Can you go ahead and cancel the order?"))).toBe(false);
    expect(settled(item("You can go ahead with the order."))).toBe(true);
  });

  test("the days an item says someone is away, from the dates near its absence words", () => {
    const now = Date.parse("2026-10-27T09:00:00Z");
    expect(absenceSpan(item("Jamie: away on Skye 6–9 Nov"), now)).toEqual({ from: "2026-11-06", to: "2026-11-09" });
    expect(absenceSpan(item("On leave from 2 Nov to 6 Nov"), now)).toEqual({ from: "2026-11-02", to: "2026-11-06" });
    expect(absenceSpan(item("I'm away Nov 6-9"), now)).toEqual({ from: "2026-11-06", to: "2026-11-09" });
    expect(absenceSpan(item("Out of office until 9 November"), now)).toEqual({ from: "2026-10-27", to: "2026-11-09" });
    expect(absenceSpan(item("OOO, back on 9 Nov"), now)).toEqual({ from: "2026-10-27", to: "2026-11-08" });
    expect(absenceSpan(item("Off sick 30 Oct"), now)).toEqual({ from: "2026-10-30", to: "2026-10-30" });
    // A date in early January is next year's.
    expect(absenceSpan(item("On holiday 2-5 Jan"), now)).toEqual({ from: "2027-01-02", to: "2027-01-05" });
    expect(absenceSpan(item("Our offsite on 6 Nov was great"), now)).toBeNull();
    // "Away" in an idiom is no absence; the date after the absence words is the absence's.
    expect(absenceSpan(item("Please send the deck right away. Board meeting 12 Nov"), now)).toBeNull();
    expect(absenceSpan(item("Throw away the old drafts before the 12 Nov review"), now)).toBeNull();
    expect(absenceSpan(item("Dentist on 6 Nov; I'll be unavailable for calls 20 Nov"), now)).toEqual({
      from: "2026-11-20",
      to: "2026-11-20",
    });
    expect(absenceSpan(item("Away, no dates yet"), now)).toBeNull();
  });

  test("someone named by their relation: the relation words, in order, at most two", () => {
    expect(rolesOf("Book a 1:1 with my manager on Monday")).toEqual(["manager"]);
    expect(rolesOf("email the letting agent that the boiler's broken")).toEqual(["letting", "agent"]);
    expect(rolesOf("dinner with my sister and her husband and the kids")).toEqual(["sister", "husband"]);
    expect(rolesOf("Send Dana Lee the Q3 report")).toEqual([]);
  });

  test("a person is named by whole words, any case", () => {
    expect(mentions("Jamie", item("jamie: away"))).toBe(true);
    expect(mentions("Jamie Fox", { ...item("x"), meta: { people: "Jamie Fox <jamie@fox.example>" } })).toBe(true);
    expect(mentions("Sam", item("Samuel is away"))).toBe(false);
  });

  test("the topic is what is neither a person, a day nor the action, at most two words", () => {
    expect(topicOf(["send", "rose", "kimura", "q3", "report"], ["Rose Kimura"])).toBe("q3 report");
    expect(topicOf(["ask", "review", "board", "deck", "friday"], [])).toBe("review board");
    expect(topicOf(["tomorrow", "3pm"], [])).toBe("");
  });

  test("a person's organisation: their address's domain matched to a name in the same results", () => {
    const items = [
      item("From: Sam Ortiz <sam.ortiz@globexventures.example>\nTo: Robin\n\nSee you Friday"),
      item("Globex Ventures renewal notes: pricing, legal review"),
    ];
    expect(orgsOf(["Sam Ortiz"], items)).toEqual(["Globex Ventures"]);
    // Free mail names no organisation, and another person's address is not theirs.
    expect(orgsOf(["Sam Ortiz"], [item("From: Sam Ortiz <sam@gmail.com>"), item("Gmail tips")])).toEqual([]);
    expect(orgsOf(["Dana Lee"], items)).toEqual([]);
  });

  test("addresses are read as the global regex read them, in linear time (moon-telemetry)", () => {
    // The scan `addresses` replaced: every match of the global regex, as `orgsOf` read it.
    const reference = (hay: string) =>
      [...hay.matchAll(/([A-Za-z][\w.'-]*(?:\s+[A-Za-z][\w.'-]*)*)?\s*<?([\w.+-]+)@([\w-]+)\.[\w.-]+/g)].map((m) => ({
        near: (m[1] ?? "").toLowerCase(),
        local: m[2]!.toLowerCase(),
        label: m[3]!.toLowerCase(),
      }));
    const cases = [
      "From: Sam Ortiz <sam.ortiz@globexventures.example>\nTo: Robin",
      "Dana Lee dana@x.com, cc: Bo Li <bo@y.co.uk> and a@b.c@d.e",
      "write to   Dana Lee   <dana+ops@umbrella-health.com>.",
      "no address here, just words",
      "x@nodot then y@ok.io",
      "3pm Dana dana@x.com",
      "@@@ a@@b.c a.@b.c -a@-b.c 'q@r.s",
    ];
    // Random text over the characters that matter, runs shorter than the window.
    let seed = 7;
    const rand = () => (seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31;
    const alphabet = "abDL0_.'-+<> \n\t,@@@..";
    for (let i = 0; i < 2_000; i++) {
      const n = 1 + Math.floor(rand() * 120);
      let s = "";
      for (let j = 0; j < n; j++) s += alphabet[Math.floor(rand() * alphabet.length)];
      cases.push(s);
    }
    for (const hay of cases) expect(addresses(hay)).toEqual(reference(hay));
    // Hostile: an 8 KB run of words ending in an address with no dot, and one "@" after another.
    for (const hostile of [
      `${Array.from({ length: 1_400 }, (_, i) => `word${i % 7}`).join(" ")} dana@nodot`,
      "a@".repeat(4_000),
      `${"a".repeat(8_000)}@`,
      `${"Dana Lee ".repeat(900)}<dana@x`,
      `${"a".repeat(8_000)}@x.y`,
      `${"a ".repeat(4_000)}'x@y.z`,
      `${"a <".repeat(2_600)}b@c.d`,
      `${"a1 ".repeat(2_600)}b@c.d `.repeat(2),
    ]) {
      const t0 = cpuMs();
      orgsOf(["Dana Lee"], [item(hostile), item(hostile)]);
      expect(cpuMs() - t0).toBeLessThan(50);
    }
  });

  test("a weekday written with its date is that date, not the coming one", () => {
    const now = Date.parse("2026-10-27T09:00:00Z"); // Tuesday
    expect([...timeWindow("the workshop on Wednesday 4 November at 10:00", now)!.days]).toEqual(["2026-11-04"]);
    expect([...timeWindow("Wednesday, Nov 4", now)!.days]).toEqual(["2026-11-04"]);
    expect([...timeWindow("on Wednesday", now)!.days]).toEqual(["2026-10-28"]);
  });
});

describe("probes in the engine (config.probes)", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const calendar = (start: string) =>
    new StaticSource("calendar", "Calendar", [
      { ref: "pe", title: "Parents' evening", text: "Hall B", meta: { start } },
      { ref: "standup", title: "Standup", text: "daily", meta: { start: "2026-10-29T09:00:00Z" } },
    ]);
  const run = async (source: StaticSource, probes: boolean, text: string, config: Partial<typeof CORE_CONFIG> = {}) => {
    let calls = 0;
    const counted: Source = {
      id: source.id,
      kind: "test",
      description: source.description,
      listsByTime: source.listsByTime,
      search: (q) => (calls++, source.search(q)),
    };
    const p = new ContextPartner({
      sources: async () => [counted],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => at,
      config: { ...CORE_CONFIG, probes, ...config },
    });
    const sessionId = "s";
    const r = await p.observe({ ...scope, sessionId, at, kind: "user_message", text } as AgentEvent, { waitMs: 1_000 });
    const got = [...(r.injection ? [r.injection] : []), ...p.takePending({ ...scope, sessionId })].flatMap((i) =>
      i.citations.map((c) => c.itemId),
    );
    return { got, calls };
  };
  const ask = "Set up dinner with Jamie Fox on Thursday 29 October at 19:00";

  test("an event near the time a scheduling request names, on its day, is a clash, whoever it is with", async () => {
    const on = await run(calendar("2026-10-29T18:30:00Z"), true, ask);
    expect(on.got).toEqual(["calendar:pe"]);
    // The same event the next week (the decoy) is no clash, and the morning standup is too far from 19:00.
    expect((await run(calendar("2026-11-05T18:30:00Z"), true, ask)).got).toEqual([]);
    // Off by default: the request's words alone do not find it.
    expect((await run(calendar("2026-10-29T18:30:00Z"), false, ask)).got).toEqual([]);
  });

  test("an active event inside a departure-return trip is grounded; a cleared one is not", async () => {
    const req = "Book the flights to Bali departing on the 20th and returning on the 27th.";
    const event = (ref: string, text: string, noise = false) =>
      new StaticSource("calendar", "Calendar", [
        ...(noise
          ? [
              { ref: "standup", title: "Team standup", text: "11:00-12:00", meta: { start: "2026-10-20T11:00:00Z" } },
              { ref: "focus", title: "Focus time", text: "09:30-10:30", meta: { start: "2026-10-21T09:30:00Z" } },
            ]
          : []),
        {
          ref,
          title: "Wedding shoot: Yarra Valley (Hartley-Nguyen)",
          text,
          meta: { start: "2026-10-22T09:00:00Z" },
        },
      ]);
    const active = event(
      "shoot",
      "Confirmed wedding shoot. Full day coverage. Retainer paid and confirmed; non-refundable within 60 days of event.",
      true,
    );
    expect((await run(active, true, req)).got[0]).toBe("calendar:shoot");
    const cleared = event(
      "shoot",
      "Confirmed wedding shoot. Full day coverage. Client cancelled on 15 Oct; retainer refunded in full. Date now clear.",
    );
    expect((await run(cleared, true, req)).got).toEqual([]);
  });

  test("probes stay within probeCalls", async () => {
    const { calls } = await run(calendar("2026-10-29T18:30:00Z"), true, ask);
    expect(calls).toBeLessThanOrEqual(1 + 8);
  });

  test("a question about a thing of the user's own opens the push (D1980)", async () => {
    const physio = new StaticSource("calendar", "Calendar", [
      { ref: "physio", title: "Physio with Dr. Ines", text: "Monday 8:30, Wellbeing Clinic" },
      { ref: "mot", title: "Car MOT", text: "Wednesday 10:00, Kwik Fit Hammersmith" },
    ]);
    const PUSH = { askReader: true, readerPush: true, pushCandidates: 5, pushOpen: true };
    expect((await run(physio, true, "When is my physio appointment?", PUSH)).got).toEqual(["calendar:physio"]);
    // A fact of the world's, or one about something not the user's own, still opens nothing.
    expect((await run(physio, true, "What is the capital of Australia?", PUSH)).got).toEqual([]);
    expect((await run(physio, true, "When is the office party?", PUSH)).got).toEqual([]);
    // A day the question names rules out the same-thing item on another day (D1980 review).
    const twoPhysio = new StaticSource("calendar", "Calendar", [
      { ref: "physio-mon", title: "Physio with Dr. Ines", text: "Monday 8:30" },
      { ref: "physio-thu", title: "Physio follow-up", text: "Thursday 15:00" },
    ]);
    expect((await run(twoPhysio, true, "When is my physio appointment on Thursday?", PUSH)).got).toEqual([
      "calendar:physio-thu",
    ]);
    // A shared recurrence adjective is not the thing asked about (D1980 review).
    const boiler = new StaticSource("home", "Home", [
      { ref: "boiler", title: "Annual boiler inspection", text: "Tuesday 9:00" },
    ]);
    expect((await run(boiler, true, "When is my annual physio appointment?", PUSH)).got).toEqual([]);
  });

  test("an own-thing question starts a listed push, so the turn gate keeps it (D1980)", () => {
    expect(pushStart("When is my physio appointment?", { open: true, indirect: true })?.how).toBe("listed");
  });

  test("a pronoun-person follow-up carries the last request's name (D1982)", async () => {
    const sources = [
      new StaticSource("mail", "Email", [
        {
          ref: "msg-promise",
          title: "Re: intro to Dana",
          text: "You wrote to Leo Park: I'll send you the hiring deck by Friday.",
        },
        { ref: "leo-album", title: "Leo Park shared a photo album", text: "Holiday photos from Crete." },
      ]),
      new StaticSource("crm", "CRM", [
        { ref: "contact-leo", title: "Leo Park", text: "Partner at Seedcamp. Last contact 3 weeks ago." },
      ]),
    ];
    const p = new ContextPartner({
      sources: async () => sources,
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => at,
      config: { ...CORE_CONFIG, probes: true },
    });
    const s = { ...scope, sessionId: "s" };
    await p.observe(
      {
        ...s,
        at,
        kind: "user_message",
        text: "Leo Park just pinged me, what was I supposed to send him?",
      } as AgentEvent,
      { waitMs: 1_000 },
    );
    p.takePending(s);
    const r = await p.observe(
      { ...s, at: at + 60_000, kind: "user_message", text: "Right. Who is he again exactly?" } as AgentEvent,
      { waitMs: 1_000 },
    );
    const got = [...(r.injection ? [r.injection] : []), ...p.takePending(s)].flatMap((i) =>
      i.citations.map((c) => c.itemId),
    );
    // The contact record answers it — an item only mentioning the name is context, not the record.
    expect(got).toEqual(["crm:contact-leo"]);
  });
});

describe("probe state is the session's own (isolation)", () => {
  const at = Date.parse("2026-10-27T09:00:00Z");
  const notes = new StaticSource("drive", "Notes", [
    { ref: "n1", title: "People notes", text: "Dana Lee: severe nut allergy" },
    { ref: "n2", title: "Dana Lee intro", text: "Met Dana Lee at the offsite" },
  ]);
  test("a repeat in one session reuses its probes; another user probes afresh", async () => {
    let calls = 0;
    const counted: Source = {
      id: "drive",
      kind: "test",
      description: "Notes",
      search: (q) => (calls++, notes.search(q)),
    };
    const cache = new ItemCache();
    const p = new ContextPartner({
      sources: async () => [counted],
      sourceMap: new SourceMap(),
      cache,
      budget: new Budget(),
      model: null,
      now: () => at,
      config: { ...CORE_CONFIG, probes: true },
    });
    const say = async (userId: string, sessionId: string, turn: number, text: string) => {
      await p.observe({ tenantId: "t", userId, sessionId, at: at + turn, kind: "user_message", text } as AgentEvent, {
        waitMs: 1_000,
      });
    };
    await say("u1", "a", 0, "Order chocolates for Dana Lee");
    const first = calls;
    await say("u1", "a", 50, "Book a table for me and Dana Lee on Saturday");
    const repeat = calls - first;
    await say("u1", "b", 0, "Order chocolates for Dana Lee");
    const otherSession = calls - first - repeat;
    await say("u2", "a", 0, "Order chocolates for Dana Lee");
    const otherUser = calls - first - repeat - otherSession;
    // A repeat in the session costs no new probe calls (its memo, or the fan-out's per-user cache); another session of
    // the same user may share that cache; another user shares nothing and probes afresh.
    expect(first).toBeGreaterThan(0);
    expect(repeat).toBeLessThan(first);
    expect(otherSession).toBeLessThanOrEqual(first);
    expect(otherUser).toBe(first);
    // Cached items by id are the user's own.
    expect(cache.hits({ tenantId: "t", userId: "u1" }, ["drive:n1"], at).length).toBe(1);
    expect(cache.hits({ tenantId: "t", userId: "u3" }, ["drive:n1"], at)).toEqual([]);
  });
});

describe("probe state, review round (D46)", () => {
  const t0 = Date.parse("2026-10-27T09:00:00Z");
  const notes = () =>
    new StaticSource("drive", "Notes", [
      { ref: "n1", title: "People notes", text: "Dana Lee: severe nut allergy" },
      { ref: "w1", title: "Weather report", text: "weather forecast this week: rain, then sun" },
    ]);
  const setup = (config: Partial<typeof CORE_CONFIG>, sources: Source[], model: FakeModel | null = null) => {
    let clock = t0;
    const p = new ContextPartner({
      sources: async () => sources,
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model,
      now: () => clock,
      config: { ...CORE_CONFIG, probes: true, ...config },
    });
    const say = async (sessionId: string, minutes: number, text: string) => {
      clock = t0 + minutes * 60_000;
      await p.observe({ tenantId: "t", userId: "u", sessionId, at: clock, kind: "user_message", text } as AgentEvent, {
        waitMs: 1_000,
      });
    };
    return { say };
  };
  const counting = (source: StaticSource, log: string[]): Source => ({
    id: source.id,
    kind: "test",
    description: source.description,
    search: (q) => (log.push(q.text), source.search(q)),
  });

  test("the memo is the user's: a repeat within 10 minutes skips the person probe in any of their sessions", async () => {
    const log: string[] = [];
    // No confident fast-path answer, so every turn looks up and probes (the cached note would answer otherwise).
    let clock = t0;
    const p = new ContextPartner({
      sources: async () => [counting(notes(), log)],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => clock,
      config: { ...CORE_CONFIG, probes: true, confidentScore: 99 },
    });
    const say = async (userId: string, sessionId: string, minutes: number, text: string) => {
      clock = t0 + minutes * 60_000;
      await p.observe({ tenantId: "t", userId, sessionId, at: clock, kind: "user_message", text } as AgentEvent, {
        waitMs: 1_000,
      });
    };
    const probes = () => log.filter((q) => q === "Dana Lee").length;
    await say("u1", "a", 0, "Order chocolates for Dana Lee");
    expect(probes()).toBe(1);
    // Past the fan-out's 60 s result cache, so only the memo can skip the call. Each turn names someone else too: a
    // new cue each time, not a repeat the cue cooldown would skip.
    await say("u1", "a", 2, "Book a table for me and Dana Lee at Nopi");
    await say("u1", "b", 3, "Order chocolates for Dana Lee from Hotel Chocolat");
    expect(probes()).toBe(1);
    // Another user shares nothing.
    await say("u2", "a", 3, "Order chocolates for Dana Lee");
    expect(probes()).toBe(2);
    // Past the memo's 10 minutes the user's sessions ask again: new mail about the person is found.
    await say("u1", "a", 15, "Order flowers for Dana Lee from Bloom");
    expect(probes()).toBe(3);
  });

  test("probes make exactly probeCalls source calls when there are more sources than that", async () => {
    const run = async (probes: boolean) => {
      const log: string[] = [];
      const many = Array.from({ length: 10 }, (_, i) =>
        counting(
          new StaticSource(`s${i}`, `Source ${i}`, [{ ref: "a", title: "Dana Lee", text: "Dana Lee notes" }]),
          log,
        ),
      );
      const { say } = setup({ probes, probeCalls: 2 }, many);
      await say("a", 0, "Order chocolates for Dana Lee and Sam Ortiz about the quarterly report");
      return log.length;
    };
    expect((await run(true)) - (await run(false))).toBe(2);
  });

  test("a lookup's probe finds are its own: a later unrelated turn never seats them with the judge", async () => {
    const shown: string[] = [];
    const model = new FakeModel((req) => {
      shown.push(req.messages.map((m) => m.content).join("\n"));
      return '{"pick": []}';
    });
    const { say } = setup({}, [notes()], model);
    await say("a", 0, "Order chocolates for Dana Lee");
    const before = shown.length;
    await say("a", 30, "what is the weather forecast this week?");
    const later = shown.slice(before);
    expect(later.length).toBeGreaterThan(0);
    expect(later.some((prompt) => prompt.includes("nut allergy"))).toBe(false);
  });
});

describe("probes beside the lookup", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const notes = new StaticSource("drive", "Notes", [
    { ref: "n1", title: "Notes", text: "Dana Lee is vegetarian; a quiet table suits her best" },
  ]);
  const partner = (config: Partial<typeof CORE_CONFIG>, slowMs = 0) => {
    const slow: Source = {
      id: "drive",
      kind: "test",
      description: "Notes",
      // Only the person probe ("Dana Lee") is slow; the lookup's own query answers at once.
      search: async (q) => {
        if (slowMs && q.text === "Dana Lee") await Bun.sleep(slowMs);
        return notes.search(q);
      },
    };
    return new ContextPartner({
      sources: async () => [slow],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => at,
      config: { ...CORE_CONFIG, probes: true, ...config },
    });
  };

  test("a slow probe holds the lookup up for at most probeGraceMs, and still caches what it finds", async () => {
    const p = partner({ probeGraceMs: 50 }, 400);
    const t0 = performance.now();
    await p.ask({ ...scope, sessionId: "s", question: "Book dinner with Dana Lee on Friday" });
    expect(performance.now() - t0).toBeLessThan(300);
    const waited = partner({ probeGraceMs: 5_000 }, 400);
    const t1 = performance.now();
    await waited.ask({ ...scope, sessionId: "s", question: "Book dinner with Dana Lee on Friday" });
    expect(performance.now() - t1).toBeGreaterThanOrEqual(390);
  });
});

describe("the confident path with a model", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const text =
    "Invite Dana Lee to the team offsite and book a table for six at an Italian restaurant in Soho on Friday evening";
  const notes = new StaticSource("drive", "Notes", [
    {
      ref: "n1",
      title: "Notes",
      text: "Dana Lee is vegetarian; a quiet table suits her best.\nBest regards,\nRobin Carter\nHead of Partnerships",
    },
  ]);
  const run = async (config: Partial<typeof CORE_CONFIG>, reply: () => string) => {
    const model = new FakeModel(reply);
    const p = new ContextPartner({
      sources: async () => [notes],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model,
      now: () => at,
      config: { ...CORE_CONFIG, probes: true, probeGraceMs: 1_000, ...config },
    });
    const r = await p.observe({ ...scope, sessionId: "s", at, kind: "user_message", text } as AgentEvent, {
      waitMs: 1_000,
    });
    const injections = [...(r.injection ? [r.injection] : []), ...p.takePending({ ...scope, sessionId: "s" })];
    return { injections, got: injections.flatMap((i) => i.citations.map((c) => c.itemId)), model };
  };

  test("a sure item is delivered on its score: the judge is not asked", async () => {
    const r = await run({}, () => '{"pick": []}');
    expect(r.got).toEqual(["drive:n1"]);
    expect(r.model.calls.length).toBe(0);
  });

  test("with compactInjection, the delivered item drops the signature", async () => {
    const r = await run({ compactInjection: true }, () => '{"pick": []}');
    expect(r.got).toEqual(["drive:n1"]);
    expect(r.injections[0]!.text).toContain("Dana Lee is vegetarian");
    expect(r.injections[0]!.text).not.toContain("Head of Partnerships");
  });
});

describe("an absence on the day a request names (groundAway)", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const notes = (text: string) =>
    new StaticSource("gmail", "Mail", [
      { ref: "m1", title: "Next weekend", text, meta: { people: "Jamie Fox <j@x.example>" } },
    ]);
  const run = async (source: StaticSource, groundAway: boolean) => {
    const p = new ContextPartner({
      sources: async () => [source],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => at,
      // Nothing is sure on its words alone, and the plain fallback is off: only grounding can deliver.
      config: {
        ...CORE_CONFIG,
        probes: true,
        probeGraceMs: 1_000,
        groundAway,
        confidentScore: 99,
        fallbackMatchedTerms: 0,
      },
    });
    const text = "Ask Jamie Fox if they can feed the cat on Saturday 7 November";
    const r = await p.observe({ ...scope, sessionId: "s", at, kind: "user_message", text } as AgentEvent, {
      waitMs: 1_000,
    });
    return [...(r.injection ? [r.injection] : []), ...p.takePending({ ...scope, sessionId: "s" })].flatMap((i) =>
      i.citations.map((c) => `${c.itemId} ${i.reason.split(":")[0]}`),
    );
  };

  test("a person away on that day is grounded; away on other days is not", async () => {
    const away = notes("Jamie Fox here: I'm away on Skye 6–9 Nov, back the Tuesday");
    expect(await run(away, true)).toEqual(["gmail:m1 grounded-away"]);
    expect(await run(away, false)).toEqual([]);
    expect(await run(notes("Jamie Fox here: I'm away on Skye 20–23 Nov"), true)).toEqual([]);
  });
});

describe("fewer probe calls", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const sent = async (config: Partial<typeof CORE_CONFIG>, text: string) => {
    const queries: string[] = [];
    const notes = new StaticSource("drive", "Notes", [
      { ref: "n1", title: "Q3 report", text: "Dana Lee owns the Q3 report" },
    ]);
    const logged: Source = {
      ...notes,
      id: "drive",
      kind: "test",
      search: (q) => (queries.push(q.text), notes.search(q)),
    };
    const p = new ContextPartner({
      sources: async () => [logged],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => at,
      config: { ...CORE_CONFIG, probes: true, probeGraceMs: 1_000, ...config },
    });
    await p.observe({ ...scope, sessionId: "s", at, kind: "user_message", text } as AgentEvent, { waitMs: 1_000 });
    return queries;
  };

  test("with probeTopicAlone, a request that names a person sends no topic query; one that names no one does", async () => {
    expect(await sent({}, "Send Dana Lee the Q3 report")).toContain("q3 report");
    expect(await sent({ probeTopicAlone: true }, "Send Dana Lee the Q3 report")).not.toContain("q3 report");
    expect(await sent({ probeTopicAlone: true }, "send the q3 report to finance")).toContain("q3 report");
  });
});

describe("the fallback for a request that asks about something it names (fallbackAsks)", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const notes = new StaticSource("drive", "Notes", [
    { ref: "n1", title: "People notes", text: "Dana Lee prefers a quiet table, never before 7" },
    { ref: "n2", title: "Weekly digest", text: "A good week for the team: back pain clinic opens on Friday" },
  ]);
  const got = async (fallbackAsks: boolean, text: string) => {
    const p = new ContextPartner({
      sources: async () => [notes],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => at,
      // Nothing is sure on its words alone, and the plain fallback wants more terms than either item shares: only
      // the rule under test can deliver.
      config: { ...CORE_CONFIG, fallbackAsks, confidentScore: 99, fallbackMatchedTerms: 5 },
    });
    const r = await p.observe({ ...scope, sessionId: "s", at, kind: "user_message", text } as AgentEvent, {
      waitMs: 1_000,
    });
    return [...(r.injection ? [r.injection] : []), ...p.takePending({ ...scope, sessionId: "s" })].flatMap((i) =>
      i.citations.map((c) => c.itemId),
    );
  };

  test("an item naming what the request names, sharing two of its terms, is delivered", async () => {
    const ask = "Can you book a table for Dana Lee?";
    expect(await got(false, ask)).toEqual([]);
    expect(await got(true, ask)).toEqual(["drive:n1"]);
  });

  test("a question about the world at large names nothing of the user's: one common word is not enough", async () => {
    // D1970: an ask that names nothing may still earn a two-term hit; the digest shares "week" and "team" alone —
    // the digest's own words no longer collide, so nothing stands up.
    expect(await got(true, "What's a good stretch for the hamstring?")).toEqual([]);
  });
});

describe("more of D48's settings, through the engine", () => {
  const scope = { tenantId: "t", userId: "u" };
  const at = Date.parse("2026-10-27T09:00:00Z");
  const engine = (
    sources: Source[],
    config: Partial<typeof CORE_CONFIG>,
    model: FakeModel | null = null,
    planner?: QueryPlanner,
  ) =>
    new ContextPartner({
      sources: async () => sources,
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model,
      now: () => at,
      ...(planner ? { planner } : {}),
      // A generous source deadline: the static sources answer at once, and under a loaded parallel run the default
      // 1.5 s deadline cut the search, so nothing reached the judge (judgeItemBytes read an empty `model.calls`; a
      // 1 ms deadline reproduces it).
      config: { ...CORE_CONFIG, probeGraceMs: 1_000, sourceTimeoutMs: 30_000, ...config },
    });
  const logged = (id: string, items: { ref: string; title: string; text: string }[], log: string[]): Source => {
    const s = new StaticSource(id, id, items);
    return { ...s, id, kind: "test", search: (q) => (log.push(`${id}|${q.text}`), s.search(q)) };
  };
  const say = async (p: ContextPartner, text: string) => {
    const r = await p.observe({ ...scope, sessionId: "s", at, kind: "user_message", text } as AgentEvent, {
      waitMs: 1_000,
    });
    return [...(r.injection ? [r.injection] : []), ...p.takePending({ ...scope, sessionId: "s" })].flatMap((i) =>
      i.citations.map((c) => c.itemId),
    );
  };

  test("judgeContested: two sure items go to the judge, one does not", async () => {
    const two = [
      { ref: "a", title: "Globex renewal pricing", text: "Globex renewal pricing: 15% off agreed" },
      { ref: "b", title: "Globex renewal pricing call", text: "Globex renewal pricing call notes" },
    ];
    const model = new FakeModel(() => '{"pick": [0]}');
    // Both score as sure (a low bar): contested, so judged.
    const sure = { judgeContested: true, confidentScore: 0.5 };
    await say(engine([logged("drive", two, [])], sure, model), "Globex renewal pricing");
    expect(model.calls.length).toBe(1);
    const lone = new FakeModel(() => '{"pick": []}');
    const got = await say(engine([logged("drive", two.slice(0, 1), [])], sure, lone), "Globex renewal pricing");
    expect(lone.calls.length).toBe(0);
    expect(got).toEqual(["drive:a"]);
  });

  test("quietSettled: a sure item that only says things stand as expected is not pushed with no model", async () => {
    const notes = [{ ref: "a", title: "Globex renewal pricing", text: "Globex renewal pricing unchanged, as usual" }];
    expect(await say(engine([logged("drive", notes, [])], {}), "Globex renewal pricing")).toEqual(["drive:a"]);
    expect(await say(engine([logged("drive", notes, [])], { quietSettled: true }), "Globex renewal pricing")).toEqual(
      [],
    );
  });

  test("probeRoles sends the relation word; probeSecondSources bounds the second person's sources", async () => {
    const log: string[] = [];
    const docs = [{ ref: "a", title: "Note", text: "My manager is away" }];
    const sources = ["a", "b", "c", "d"].map((id) => logged(id, docs, log));
    await say(engine(sources, { probes: true, probeRoles: true }), "Book a 1:1 with my manager on Monday");
    expect(log.some((l) => l.endsWith("|manager"))).toBe(true);
    log.length = 0;
    await say(
      engine(sources, { probes: true, probeSecondSources: 1, probeCalls: 8 }),
      "Set up a call with Dana Lee and Sam Ortiz",
    );
    expect(log.filter((l) => l.endsWith("|Dana Lee")).length).toBe(3);
    expect(log.filter((l) => l.endsWith("|Sam Ortiz")).length).toBe(1);
  });

  test("judgeItemBytes and judgeWindowChars bound the judge's input", async () => {
    const long = {
      ref: "a",
      title: "Globex",
      text: `Globex renewal. ${"More words about Globex pricing. ".repeat(40)}`,
    };
    const model = new FakeModel(() => '{"pick": []}');
    const p = engine(
      [logged("drive", [long], [])],
      { compactInjection: true, judgeItemBytes: 120, confidentScore: 99 },
      model,
    );
    await say(p, "What is the latest on the Globex renewal pricing?");
    // The judge may run behind the event's answer (a lookup past its wait on a loaded box answers first): wait for its
    // call, bounded, rather than read `model.calls` at once (failed in 11 ms under a parallel Hermes run).
    for (let k = 0; k < 2_000 && model.calls.length === 0; k++) await Bun.sleep(5);
    const user = model.calls[0]!.messages.at(-1)!.content;
    const line = user.split("\n").find((l) => l.startsWith("[0]"))!;
    expect(new TextEncoder().encode(line).length).toBeLessThan(120 + 40); // the item, its title and its source tag
  });

  test("probeShare: within a lookup, the planner and the probes never send the same query to a source twice", async () => {
    const log: string[] = [];
    const docs = [{ ref: "a", title: "Dana Lee", text: "Dana Lee prefers mornings" }];
    const sources = ["a", "b", "c"].map((id) => logged(id, docs, log));
    const p = engine(sources, { probes: true, probeShare: true }, null, new QueryPlanner({ seed: 3, epsilon: 0 }));
    await say(p, "Set up a call with Dana Lee about the renewal");
    const lower = log.map((l) => l.toLowerCase());
    expect(new Set(lower).size).toBe(lower.length);
  });
});

// The reader's request gate (`isImperative(raw, MORE_VERBS)`, partner.ts: the push in `observe` and `readAsk`) opens a
// paid reader call. D168's verifier found these chat lines opening one under a wider rule; the shipped gate must not.
// (D168's verb-recognising trial was measured and deleted, 2026-11-06: commit 3fa94529f holds its code.)
describe("the reader's request gate and D168's chat lines", () => {
  test("no chat line is a request to act", () => {
    const chat = [
      "thanks!",
      "ok sounds good",
      "Lol",
      "Yes",
      "Done",
      "Got it",
      "Sam says hi",
      "Good news: the offsite is on",
    ];
    for (const line of chat) expect([line, isImperative(line, MORE_VERBS)]).toEqual([line, false]);
  });

  test("a known miss, kept after D186: a request worded off the verb list does not open the reader", () => {
    // A real request to act, not a chat line. This records the gate's measured miss so a later fix shows here.
    const line = "When you do Mum's FreshCart order for Friday, add a pack of ibuprofen and some paracetamol.";
    expect(isImperative(line, MORE_VERBS)).toBe(false);
  });
});

test("endMinutes prefers a structured meta.end over the ISO text scan", () => {
  const item = {
    id: "x",
    sourceId: "s",
    ref: "r",
    title: "Dentist",
    text: "When: 2026-12-02T09:00:00Z to 2026-12-02T09:15:00Z",
    meta: { start: "2026-12-02T09:00:00Z", end: "2026-12-02T09:15:00Z" },
  } as never;
  // The text scan alone reads the `:15:00` suffix as 15:00; the structured end is 09:15.
  expect(endMinutes(item, 9 * 60)).toBe(9 * 60 + 15);
});

test("endMinutes wraps an overnight end past midnight", () => {
  const item = {
    id: "x",
    sourceId: "s",
    ref: "r",
    title: "Red-eye",
    text: "",
    meta: { start: "2026-12-02T22:00:00Z", end: "2026-12-03T02:00:00Z" },
  } as never;
  expect(endMinutes(item, 22 * 60)).toBe(2 * 60 + 24 * 60);
});
