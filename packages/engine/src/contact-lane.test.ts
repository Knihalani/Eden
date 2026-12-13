import { describe, expect, test } from "bun:test";
import { StaticSource } from "@eden/sources";
import { contactTopicWords, scanContactTopic } from "./contact-topic";
import { CONTACT_ASK } from "./grounding";
import { corePartner } from "./core-partner.fixture";

// `contactLane` (D2318): the first-person contact enumeration ("which investors have I reached out to?") is
// answered by the user's own outbound mail — the contact event is structural, not vocabulary. Validated live
// on a real mailbox: the lane's candidacy scan and bonus seated a casually-worded engaged thread the
// template-matching leaders had crowded out of the frame entirely (position 14 of 20, the cross-off list
// complete), while the recipient test kept the user's self-sent notes out. The end-to-end shape is pinned
// by the eval; these pin the detection the lane keys on.

describe("CONTACT_ASK (D2318): the first-person contact enumeration's shape", () => {
  test("the first-person contact shapes read as contact asks", () => {
    for (const q of [
      "which angel investors have I already reached out to",
      "who have I contacted about the demo?",
      "who did I email last week?",
      "which recruiters have I been in touch with?",
      "who have I spoken to about the raise?",
    ]) {
      expect(CONTACT_ASK.test(q)).toBe(true);
    }
  });

  test("the inbound mirror and ordinary asks stay out", () => {
    for (const q of [
      "who reached out to me?",
      "which angel investors should I contact?",
      "what did Ellen say about investing?",
      "what meetings do I have tomorrow?",
      "how much did I spend in November?",
      "what's the wifi password?",
    ]) {
      expect(CONTACT_ASK.test(q)).toBe(false);
    }
  });
});

describe("contactTopicWords (D2323/D2326): the contact clause's own window", () => {
  test("reads the topic beside the contact verb and leaves distant intent vocabulary out", () => {
    const topic = contactTopicWords(
      "search the web across every public startup database and every public funding directory before finding angel investors I should reach out to",
    );
    expect(topic.has("angel")).toBe(true);
    expect(topic.has("investor")).toBe(true);
    for (const distant of ["search", "web", "startup"]) expect(topic.has(distant)).toBe(false);
    for (const contact of ["reach", "out"]) expect(topic.has(contact)).toBe(false);
  });

  test("reads every inflected contact verb in stem shape", () => {
    for (const q of ["who have I spoken to about the raise?", "who have I written to about the raise?"]) {
      expect([...contactTopicWords(q)]).toEqual(["rais"]);
    }
  });

  test("a bare anaphoric clause finds no scoped topic", () => {
    expect(contactTopicWords("cut any I have already reached out to").size).toBe(0);
  });

  test("modal filler and contractions are noise, so the fallback can read the cue's topic", () => {
    const modal = scanContactTopic("Which investors have I actually been able to get in touch with?");
    expect(modal.topic.size).toBe(0);
    expect(modal.noise.has("investor")).toBe(false);
    expect(scanContactTopic("Which investors have I been able at all to contact?").noise.has("able")).toBe(true);

    const contracted = scanContactTopic("cut any I’ve already reached out to");
    expect(contracted.topic.size).toBe(0);
    expect(contracted.noise.has("i've")).toBe(true);
  });

  test("command words are noise only in verb position, and a sentence ends the contact clause", () => {
    expect(contactTopicWords("Who have I emailed about the search?").has("search")).toBe(true);
    expect(contactTopicWords("Who have I emailed about the cut?").has("cut")).toBe(true);
    expect(scanContactTopic("search the web for angel investors I should reach out to").noise.has("search")).toBe(true);
    expect(
      scanContactTopic("find angel investors but skip them because I have already reached out").noise.has("skip"),
    ).toBe(true);

    const sentences = scanContactTopic("Who have I emailed about the cut? These are the names I need");
    expect(sentences.topic.has("cut")).toBe(true);
    expect(sentences.topic.has("name")).toBe(false);

    const able = scanContactTopic("Who have I emailed at Able? To whom should I write?");
    expect(able.topic.has("able")).toBe(true);
    expect(able.topic.has("whom")).toBe(false);
    expect(scanContactTopic("Who have I emailed at Able up to now?").topic.has("able")).toBe(true);

    const dualUse = scanContactTopic("skip them because I emailed about the skip");
    expect(dualUse.topic.has("skip")).toBe(true);
    expect(dualUse.noise.has("skip")).toBe(false);
  });

  test("abbreviation periods do not end the contact clause", () => {
    const titled = scanContactTopic("Who have I emailed about Dr. Lee?");
    expect(titled.topic.has("dr")).toBe(true);
    expect(titled.topic.has("lee")).toBe(true);
    expect(scanContactTopic("Who have I emailed about J. Smith?").topic.has("smith")).toBe(true);
  });
});

describe("the enumeration roster's scan (D2324)", () => {
  test("the answer names lane contacts past the seating", async () => {
    const outreach = (ref: string, name: string, email: string, year = 2025) => ({
      ref,
      title: `angel note to ${name}`,
      text: `Hi ${name.split(" ")[0]}, about the angel investor round in ${year}.`,
      meta: {
        people: `Robin Hale; ${name}`,
        from: "Robin Hale <robin@example.com>",
        to: `${name} <${email}>`,
      },
    });
    const filler = (ref: string) => ({
      ref,
      title: `ordinary investor note ${ref}`,
      text: "Angel investor noise that is inbound, not contact.",
      meta: {
        people: "Robin Hale; Casey Ray",
        from: "Casey Ray <casey@example.com>",
        to: "Robin Hale <robin@example.com>",
      },
    });
    const source = new StaticSource("mail", "Mail", [
      outreach("mara", "Mara Voss", "mara@example.com"),
      outreach("theo", "Theo Aldan", "theo@example.com"),
      outreach("iris", "Iris Halden", "iris@example.com"),
      filler("one"),
      filler("two"),
    ]);
    const p = corePartner({ sources: async () => [source], config: {} });
    const r = await p.ask({
      tenantId: "acme-assistant",
      userId: "u1",
      sessionId: "contact-roster",
      question: "which angel investors have I already reached out to?",
      maxItems: 1,
    });
    expect(r.citations.length).toBe(1);
    expect(r.answer.match(/^- \[mail\]/gm)?.length).toBe(1);
    const roster = r.answer.match(/^Eden: Threads with: (.+)\.$/m)?.[1] ?? "";
    for (const name of ["Mara Voss", "Theo Aldan", "Iris Halden"]) expect(roster).toContain(name);
  });

  test("a year the request names bounds the scan's roster", async () => {
    const outreach = (ref: string, name: string, email: string, year: number) => ({
      ref,
      title: `angel note to ${name}`,
      text: `Hi ${name.split(" ")[0]}, about the angel investor round in ${year}.`,
      meta: {
        people: `Robin Hale; ${name}`,
        from: "Robin Hale <robin@example.com>",
        to: `${name} <${email}>`,
      },
    });
    const filler = (ref: string) => ({
      ref,
      title: `ordinary investor note ${ref}`,
      text: "Angel investor noise that is inbound, not contact.",
      meta: {
        people: "Robin Hale; Casey Ray",
        from: "Casey Ray <casey@example.com>",
        to: "Robin Hale <robin@example.com>",
      },
    });
    const source = new StaticSource("mail", "Mail", [
      outreach("mara", "Mara Voss", "mara@example.com", 2024),
      outreach("theo", "Theo Aldan", "theo@example.com", 2025),
      outreach("iris", "Iris Halden", "iris@example.com", 2025),
      outreach("june", "June Park", "june@example.com", 2025),
      filler("one"),
      filler("two"),
    ]);
    const p = corePartner({ sources: async () => [source], config: {} });
    const r = await p.ask({
      tenantId: "acme-assistant",
      userId: "u1",
      sessionId: "contact-roster-year",
      question: "which angel investors have I already reached out to in 2025?",
      maxItems: 1,
    });
    const roster = r.answer.match(/^Eden: Threads with: (.+)\.$/m)?.[1] ?? "";
    expect(roster).toContain("Theo Aldan");
    expect(roster).toContain("Iris Halden");
    expect(roster).toContain("June Park");
    expect(roster).not.toContain("Mara Voss");
  });
});
