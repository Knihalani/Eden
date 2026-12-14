import { describe, expect, test } from "bun:test";
import type { ContextItem } from "@eden/protocol";
import { namesParticipant, startDay, timeWindow, titleNames, userOffset } from "./grounding";

// Thursday 29 October 2026, noon UTC.
const NOW = Date.parse("2026-10-29T12:00:00Z");
const days = (text: string) => [...(timeWindow(text, NOW)?.days ?? [])].sort();
const item = (title: string, meta: Record<string, string> = {}): ContextItem => ({
  id: `x:${title}`,
  sourceId: "x",
  ref: title,
  title,
  text: "",
  meta,
});

describe("timeWindow", () => {
  test("relative days resolve against the event's clock", () => {
    expect(days("what's on today?")).toEqual(["2026-10-29"]);
    expect(days("dinner tomorrow")).toEqual(["2026-10-30"]);
    expect(days("what's on my calendar this Sunday?")).toEqual(["2026-11-01"]);
    expect(days("on Thursday")).toEqual(["2026-10-29"]);
    expect(days("next Thursday")).toEqual(["2026-11-05"]);
    expect(days("book a call next week")).toEqual([
      "2026-11-02",
      "2026-11-03",
      "2026-11-04",
      "2026-11-05",
      "2026-11-06",
      "2026-11-07",
      "2026-11-08",
    ]);
    expect(days("this weekend")).toEqual(["2026-10-31", "2026-11-01"]);
  });

  test("explicit dates, either order, the nearest year", () => {
    expect(days("our call on 12 November")).toEqual(["2026-11-12"]);
    expect(days("Nov 5th at 4pm")).toEqual(["2026-11-05"]);
    expect(days("back on the 3rd of January")).toEqual(["2027-01-03"]);
  });

  test("firm bare ordinals resolve as upcoming dates", () => {
    const before = Date.parse("2026-10-19T12:00:00Z");
    expect([...(timeWindow("book dinner on the 20th", before)?.days ?? [])]).toEqual(["2026-10-20"]);
    expect([...(timeWindow("book dinner on the 20th", NOW)?.days ?? [])]).toEqual(["2026-11-20"]);
    expect([...(timeWindow("move the meeting from the 20th to the 21st", NOW)?.days ?? [])].sort()).toEqual([
      "2026-11-20",
      "2026-11-21",
    ]);
    expect(timeWindow("the 20th anniversary edition is out", NOW)).toBeNull();
  });

  test("trip endpoints keep their travel roles over mention order and other dates", () => {
    const before = Date.parse("2026-10-19T12:00:00Z");
    const reversed = [
      ...(timeWindow("Book the flights returning on the 27th after departing on the 20th.", before)?.days ?? []),
    ].sort();
    expect(reversed[0]).toBe("2026-10-20");
    expect(reversed.at(-1)).toBe("2026-10-27");
    const deadline = [
      ...(timeWindow(
        "Book the flights departing on the 20th and returning on the 27th. Pay the deposit by the 1st.",
        before,
      )?.days ?? []),
    ].sort();
    expect(deadline).toContain("2026-11-01");
    expect(deadline).not.toContain("2026-10-28");
  });

  test("bare return endpoints follow an explicit or month-crossing departure", () => {
    const before = Date.parse("2026-10-19T12:00:00Z");
    const named = [
      ...(timeWindow("Book flights departing on 30 November and returning on the 2nd.", before)?.days ?? []),
    ].sort();
    expect(named).toEqual(["2026-11-30", "2026-12-01", "2026-12-02"]);
    const bare = [
      ...(timeWindow("Book flights departing on the 28th and returning on the 3rd.", before)?.days ?? []),
    ].sort();
    expect(bare[0]).toBe("2026-10-28");
    expect(bare.at(-1)).toBe("2026-11-03");
  });

  test("booking verbs do not backdate trips; last weekday ordinals read backward", () => {
    const before = Date.parse("2026-10-19T09:30:00Z");
    const trip = [
      ...(timeWindow("We got flights departing on the 20th and returning on the 27th.", before)?.days ?? []),
    ].sort();
    expect(trip[0]).toBe("2026-10-20");
    expect(trip.at(-1)).toBe("2026-10-27");
    const now = Date.parse("2026-10-27T09:30:00Z");
    expect([...(timeWindow("Pull up my notes from last Friday the 13th", now)?.days ?? [])]).toEqual(["2026-03-13"]);
  });

  test("past travel reads back; travel words do not move unrelated past dates forward", () => {
    const after = Date.parse("2026-11-10T09:30:00Z");
    const done = [
      ...(timeWindow("We were flying out on the 20th and coming back on the 27th.", after)?.days ?? []),
    ].sort();
    expect(done[0]).toBe("2026-10-20");
    expect(done.at(-1)).toBe("2026-10-27");
    const now = Date.parse("2026-10-27T09:30:00Z");
    const days = [
      ...(timeWindow("We are going back next week. What happened at the meeting on the 20th?", now)?.days ?? []),
    ].sort();
    expect(days).toContain("2026-10-20");
    expect(days).not.toContain("2026-11-20");
  });

  test("an explicit future deadline stays future after earlier past-tense words", () => {
    const now = Date.parse("2026-10-27T09:30:00Z");
    const days = [
      ...(timeWindow("We are going back next week. I told Sam I'll pay by the 15th.", now)?.days ?? []),
    ].sort();
    expect(days).toContain("2026-11-15");
    expect(days).not.toContain("2026-10-15");
  });

  test("a future auxiliary does not move historical questions forward", () => {
    const now = Date.parse("2026-10-27T09:30:00Z");
    expect([...(timeWindow("I'll check what happened on the 15th", now)?.days ?? [])]).toEqual(["2026-10-15"]);
    expect([...(timeWindow("I'll check the notes from last Friday the 13th", now)?.days ?? [])]).toEqual([
      "2026-03-13",
    ]);
  });

  test("the nearest tense marker owns a bare ordinal", () => {
    const now = Date.parse("2026-10-27T09:30:00Z");
    expect([...(timeWindow("I told Sam I'll meet Alex on the 15th", now)?.days ?? [])]).toEqual(["2026-11-15"]);
    const days = [
      ...(timeWindow("I need to book the venue, but first tell me what happened on the 15th", now)?.days ?? []),
    ];
    expect(days).toContain("2026-10-15");
    expect(days).not.toContain("2026-11-15");
    expect([...(timeWindow("I called Sam. Can we meet on the 15th?", now)?.days ?? [])]).toEqual(["2026-11-15"]);
    expect([...(timeWindow("What happened at the 9 a.m. meeting on the 15th?", now)?.days ?? [])]).toEqual([
      "2026-10-15",
    ]);
    expect([...(timeWindow("I called Sam at 9 a.m. Can we meet on the 15th?", now)?.days ?? [])]).toEqual([
      "2026-11-15",
    ]);
  });

  test("out-and-back wording and capped long trips keep a probeable window", () => {
    const now = Date.parse("2026-10-27T09:30:00Z");
    const outBack = [...(timeWindow("Book us out 7 December and back on the 11th", now)?.days ?? [])].sort();
    expect(outBack).toEqual(["2026-12-07", "2026-12-08", "2026-12-09", "2026-12-10", "2026-12-11"]);
    const longTrip = [...(timeWindow("We are departing on the 1st and returning on the 20th", now)?.days ?? [])].sort();
    expect(longTrip.length).toBeLessThanOrEqual(14);
    expect(longTrip.at(-1)).toBe("2026-11-20");
    expect(longTrip[0]).toBe("2026-11-01");
  });

  test("weekday ordinals and month-end returns resolve as dates, not nearer weekdays", () => {
    const now = Date.parse("2026-06-20T12:00:00Z");
    const weekdayTrip = [
      ...(timeWindow("Book flights departing Friday the 23rd and returning Monday the 26th.", now)?.days ?? []),
    ].sort();
    expect(weekdayTrip).toEqual(["2026-10-23", "2026-10-24", "2026-10-25", "2026-10-26"]);
    const monthEnd = [
      ...(timeWindow("Book flights departing on 28 July and returning on the 31st.", now)?.days ?? []),
    ].sort();
    expect(monthEnd[0]).toBe("2026-07-28");
    expect(monthEnd.at(-1)).toBe("2026-07-31");
    expect([...(timeWindow("pay it on the 31st", now)?.days ?? [])]).toEqual(["2026-07-31"]);
  });

  test("a split trip asked on its return day reads the departure just gone", () => {
    const onReturn = Date.parse("2026-10-27T12:10:00Z");
    const got = [
      ...(timeWindow("Book the flights to Bali departing on the 20th and returning on the 27th.", onReturn)?.days ??
        []),
    ].sort();
    expect(got[0]).toBe("2026-10-20");
    expect(got).toContain("2026-10-22");
    expect(got.at(-1)).toBe("2026-10-27");
  });

  test("departing and returning dates name the days of the trip", () => {
    const before = Date.parse("2026-10-19T12:00:00Z");
    expect(
      [
        ...(timeWindow("Book the flights to Bali departing on the 20th and returning on the 27th.", before)?.days ??
          []),
      ].sort(),
    ).toEqual([
      "2026-10-20",
      "2026-10-21",
      "2026-10-22",
      "2026-10-23",
      "2026-10-24",
      "2026-10-25",
      "2026-10-26",
      "2026-10-27",
    ]);
  });

  test("'the next X' asks for the earliest upcoming; no time named is null", () => {
    expect(timeWindow("When is the next Priya Raman talk?", NOW)).toEqual({ days: new Set(), next: true });
    expect(timeWindow("next week", NOW)!.next).toBe(false);
    expect(timeWindow("Write a haiku about autumn leaves", NOW)).toBeNull();
    expect(timeWindow("What's 15% of 240?", NOW)).toBeNull();
  });
});

describe("namesParticipant", () => {
  test("a full name matches a participant's display name or email address, not one word of it", () => {
    const event = item("Robin / Dana", { people: "dana@danalee.example", start: "2026-11-05T16:00:00Z" });
    expect(namesParticipant("Dana Lee", event)).toBe(true);
    expect(namesParticipant("Dana", event)).toBe(false); // One name is too common to stand for a person.
    expect(namesParticipant("Dana Smith", event)).toBe(false);
    const mail = item("Re: plans", { people: "Sam Ortiz <sortiz@globex.example>" });
    expect(namesParticipant("Sam Ortiz", mail)).toBe(true);
    expect(namesParticipant("sortiz@globex.example", mail)).toBe(true);
    expect(namesParticipant("Sam Patel", mail)).toBe(false);
  });

  test("an event's title naming the person counts; a message's title does not", () => {
    const event = item("Robin Hale and Priya Raman", { start: "2026-10-26T14:00:00Z" });
    expect(namesParticipant("Priya Raman", event)).toBe(true);
    expect(namesParticipant("Priya Raman", item("Notes on Priya Raman's paper"))).toBe(false);
  });

  test("helpers: start day from the item's own timestamp, and shared title names", () => {
    expect(startDay(item("a", { start: "2026-11-01T17:00:00+01:00" }))).toBe("2026-11-01");
    expect(startDay(item("a"))).toBeNull();
    expect(titleNames(["Priya Raman"], item("Priya Raman talk"))).toBe("whole");
    expect(titleNames(["Globex Ventures"], item("Globex <> Robin"))).toBe("word");
    expect(titleNames(["Initech Capital"], item("Globex <> Robin"))).toBeNull();
    // Common title words name no event: "Weekly Report" is not "Weekly mentoring".
    expect(titleNames(["Weekly Report"], item("Weekly mentoring"))).toBeNull();
    expect(titleNames(["The Team"], item("Team all hands"))).toBeNull();
  });
});

describe("review negatives (D44)", () => {
  test("names never match inside an address or its domain", () => {
    const with_ = (people: string) => item("x", { people });
    expect(namesParticipant("Mark Hall", with_("marketing@townhall.example"))).toBe(false);
    expect(namesParticipant("Ann Lee", with_("Annabel Leeds <hello@annleeds.example>"))).toBe(false);
    expect(namesParticipant("Sam Ross", with_("samantha@rossi.example"))).toBe(false);
    for (const address of ["dana.lee@globex.example", "dlee@globex.example", "danalee@globex.example"]) {
      expect(namesParticipant("Dana Lee", with_(address))).toBe(true);
    }
  });

  test("past references are the last such day; 'next' that names no event, and 'may' as a verb, are no time", () => {
    expect(days("I met them last Friday")).toEqual(["2026-10-23"]);
    expect(days("what happened on Monday?")).toEqual(["2026-10-26"]);
    expect(days("lunch on Monday")).toEqual(["2026-11-02"]);
    expect(timeWindow("what are the next steps?", NOW)).toBeNull();
    expect(timeWindow("see you next time", NOW)).toBeNull();
    expect(timeWindow("the cafe next to the station", NOW)).toBeNull();
    expect(timeWindow("the 2 may be late", NOW)).toBeNull();
    expect(days("on 2 May")).toEqual(["2026-05-02"]); // 180 days ago: within half a year, so this year's
    expect(days("on 2 March")).toEqual(["2027-03-02"]); // over half a year gone: next year's
  });

  test("'next' asks for an event only when one follows it; past verbs move only the weekday they govern", () => {
    for (const text of [
      "your next payment is due",
      "what's next for our product",
      "who's next in the queue",
      "what's next quarter's plan",
      "next round of funding",
    ]) {
      expect(timeWindow(text, NOW)).toBeNull();
    }
    expect(timeWindow("my upcoming meetings", NOW)?.next).toBe(true);
    expect(timeWindow("what's next on my calendar?", NOW)?.next).toBe(true);
    expect(days("Was the meeting moved to Friday?")).toEqual(["2026-10-30"]);
    expect(days("Has Dana sent the slides for Friday?")).toEqual(["2026-10-30"]);
    expect(days("Did Dana confirm Friday's dinner?")).toEqual(["2026-10-30"]);
    expect(days("I met them Friday")).toEqual(["2026-10-23"]);
  });

  test("impossible days, explicit years, short months after a number, next weekend", () => {
    expect(timeWindow("the 31st of February", NOW)).toBeNull();
    expect(days("12 November 2025")).toEqual(["2025-11-12"]);
    expect(timeWindow("I had 2 dec ideas", NOW)).toBeNull();
    expect(days("on 2 Dec")).toEqual(["2026-12-02"]);
    expect(days("next weekend")).toEqual(["2026-11-07", "2026-11-08"]);
  });

  test("a year written beside the month pins its window (D2329)", () => {
    // The nearest-instance reading applies only when no year is written.
    expect(days("spending in january")).toContain("2027-01-01");
    const jan24 = days("what did I send in january 2024?");
    expect(jan24.length).toBe(31);
    expect(jan24[0]).toBe("2024-01-01");
    expect(jan24.at(-1)).toBe("2024-01-31");
    // Every pinned month windows, and a month carrying its own day is that one date, not the window.
    expect(days("march 2025 compared to april 2025").length).toBe(61);
    expect(days("our call on 12 november 2025")).toEqual(["2025-11-12"]);
    expect(days("the 12th of november 2025")).toEqual(["2025-11-12"]);
    // A comma or "of" does not move the year away from the month (D2331).
    expect(days("invoices for november, 2025").length).toBe(30);
    expect(days("invoices for november of 2025").length).toBe(30);
    const join = days("november 2024 versus november of 2025");
    expect(join).toContain("2025-11-15");
    expect(join).toContain("2024-11-15");
    // A digit run's tail is no day: the order number does not disarm the pin.
    expect(days("list invoices for order #1234 november 2025").length).toBe(30);
    // A yearless month beside its pinned instance still windows its own nearest reading (review).
    expect(days("spending in november compared to november 2024").length).toBe(60);
    // A count is not a day: the ranked enumeration reads the whole month, not the tenth of it (review).
    expect(days("list my payments, top 10 of november 2025").length).toBe(30);
  });

  test("`monthWindows` off: a month gives no window, days and weeks read as before (the lane ablation, D2350)", () => {
    const off = (text: string) => [...(timeWindow(text, NOW, 0, { months: false })?.days ?? [])].sort();
    expect(days("how much did I spend in november?").length).toBe(30);
    expect(off("how much did I spend in november?")).toEqual([]);
    expect(off("what did I send in january 2024?")).toEqual([]);
    expect(off("october compared to november")).toEqual([]);
    expect(off("what did I spend last month?")).toEqual([]);
    expect(off("dinner tomorrow")).toEqual(days("dinner tomorrow"));
    expect(off("book a call next week")).toEqual(days("book a call next week"));
    expect(off("our call on 12 November")).toEqual(["2026-11-12"]);
  });

  test("days are the user's days: a UTC-7 evening is still that day, not tomorrow", () => {
    const evening = Date.parse("2026-10-30T03:00:00Z"); // Thursday 20:00 at UTC-7
    expect([...timeWindow("what's on tonight?", evening, -420)!.days]).toEqual(["2026-10-29"]);
    expect([...timeWindow("what's on tonight?", evening, 0)!.days]).toEqual(["2026-10-30"]);
    expect(userOffset(["2026-11-01T09:00:00-07:00", "2026-11-02T09:00:00-07:00", "2026-11-03T09:00:00Z"])).toBe(-420);
    expect(userOffset([])).toBe(0);
  });
});
