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

  test("a question naming an entity is no enumeration: the shape stays lexical", async () => {
    const p = setup([NOISE, WED, FRI]);
    const answer = await p.ask({ ...ref(), question: "What meetings do I have with Dana Lee this week?" });
    // The entity-bearing event answers on its own words either way; the shape test is that the standup,
    // which shares nothing with the question, is not pulled in by the window.
    expect(answer.citations.map((c) => c.itemId)).not.toContain("mail:ev-fri");
  });
});
