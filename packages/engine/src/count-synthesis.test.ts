import { describe, expect, test } from "bun:test";
import type { AgentEvent, ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import type { ContextPartner } from "./partner";
import { item, NOW } from "./mail-item.fixture";
import { pushSetup, ref as pushRef } from "./push-check.fixture";

// `countNote` (D2267, widened to the zero signal D2268): a windowed count or schedule ask is answered by the
// window's own measurement in the packet's lead — the seats can never carry a count (the byte budget holds 1-3
// chunky items of a 39-event window), and an empty window reads as noise otherwise. Measured on the real corpus:
// "how many meetings in November?" was counted off the seats as 3 or 5 with perfect confidence, and a December
// Friday standing empty answered with a school event mailed in October.

/** An event carrying its start, as a calendar connector reports it. */
const event = (id: string, title: string, start: string): ContextItem => ({
  ...item(id, title, `Event: ${title}\nWhen: ${start}`),
  meta: { start },
});

const payment = (id: string, title: string, text: string, when: number): ContextItem => ({
  ...item(id, title, text),
  updatedAt: when,
});

// NOW is Tuesday 27 October 2026 09:00 UTC; "this week" runs today through Sunday 1 November.
const WED = event("ev-wed", "1:1 with Dana Lee", "2026-10-28T14:00:00Z");
const FRI = event("ev-fri", "Team standup", "2026-10-30T09:30:00Z");
const LATER = event("ev-later", "Dentist", "2026-11-04T10:00:00Z");
const NOISE = item("noise", "Meetings schedule notes", "Meetings and meetings notes for planning.", 2);
const INVOICE = payment(
  "inv-1",
  "Your receipt from Example Co",
  "Receipt\nAmount: $10.00\nDate: October 29, 2026",
  Date.UTC(2026, 9, 29),
);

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

describe("countNote (D2267): a windowed count ask is answered by the window's measurement", () => {
  test("the count leads the packet and the window's events seat as the sample", async () => {
    const p = setup([NOISE, WED, FRI, LATER]);
    const answer = await p.ask({ ...ref(), question: "how many meetings do I have this week?" });
    expect(answer.answer).toContain("holds 2 events");
    expect(answer.answer).toContain("1:1 with Dana Lee");
    expect(answer.answer).toContain("Team standup");
    expect(answer.answer).not.toContain("Dentist");
  });

  test("`windowCount` off: no count leads the packet, the seats answer alone (the lane ablation, D2350)", async () => {
    const question = "how many meetings do I have this week?";
    const on = await setup([NOISE, WED, FRI, LATER]).ask({ ...ref(), question });
    const off = await setup([NOISE, WED, FRI, LATER], { windowCount: false }).ask({ ...ref(), question });
    expect(on.answer).toContain("holds 2 events");
    expect(off.answer).not.toContain("holds");
    // The zero too: an empty window says nothing of its own.
    const empty = await setup([NOISE], { windowCount: false }).ask({ ...ref(), question });
    expect(empty.answer).not.toContain("holds no events");
  });

  test("`monthWindows` off: a month names no window, so no count (the lane ablation, D2350)", async () => {
    const question = "how many meetings do I have in November?";
    const on = await setup([NOISE, WED, FRI, LATER]).ask({ ...ref(), question });
    const off = await setup([NOISE, WED, FRI, LATER], { monthWindows: false }).ask({ ...ref(), question });
    expect(on.answer).toContain("holds 1 event");
    expect(off.answer).not.toContain("holds");
  });

  test("a payment count names the window's payment records", async () => {
    const p = setup([NOISE, INVOICE]);
    const answer = await p.ask({ ...ref(), question: "how many payments did I make this week?" });
    expect(answer.answer).toContain("holds 1 payment record");
  });

  test("no window, no count: the measurement never fires windowless", async () => {
    const p = setup([NOISE, WED]);
    const answer = await p.ask({ ...ref(), question: "how many meetings do I have?" });
    expect(answer.answer).not.toContain("holds");
  });
});

describe("the zero signal (D2268): an empty window is the answer too", () => {
  test("a schedule ask over an empty window holds no events, said so", async () => {
    const p = setup([NOISE, LATER]);
    const answer = await p.ask({ ...ref(), question: "do I have any meetings this week?" });
    expect(answer.answer).toContain("holds no events");
    expect(answer.answer).not.toContain("Dentist");
  });

  test("a count ask over an empty window answers zero truthfully", async () => {
    const p = setup([NOISE]);
    const answer = await p.ask({ ...ref(), question: "how many meetings do I have this week?" });
    expect(answer.answer).toContain("holds no events");
  });

  test("a window with events carries no zero signal", async () => {
    const p = setup([NOISE, WED]);
    const answer = await p.ask({ ...ref(), question: "do I have any meetings this week?" });
    expect(answer.answer).not.toContain("holds no events");
  });
});

describe("enumeration digest (D2272): an ask for the list itself gets the window's items as lines", () => {
  const P1 = payment(
    "p1",
    "Your receipt from Modal Labs",
    "Receipt\nAmount: $10.00\nDate: October 28, 2026",
    Date.UTC(2026, 9, 28),
  );
  const P2 = payment(
    "p2",
    "Your receipt from OpenRouter",
    "Receipt\nAmount: $25.32\nDate: October 29, 2026",
    Date.UTC(2026, 9, 29),
  );
  const P3 = payment(
    "p3",
    "Invoice from Cloudflare",
    "Invoice\nAmount: $4.84\nDate: October 30, 2026",
    Date.UTC(2026, 9, 30),
  );

  test("an itemize ask's lead carries a digest line for every payment in the window", async () => {
    const p = setup([NOISE, P1, P2, P3]);
    const answer = await p.ask({ ...ref(), question: "everything I paid this week, itemized" });
    expect(answer.answer).toContain("holds 3 payment records");
    expect(answer.answer).toContain("Your receipt from Modal Labs");
    expect(answer.answer).toContain("$25.32");
    expect(answer.answer).toContain("$4.84");
    expect(answer.answer).toMatch(/- 2026-10-2[89] · /);
  });

  test("a non-enumeration count ask carries no digest lines", async () => {
    const p = setup([NOISE, P1, P2]);
    const answer = await p.ask({ ...ref(), question: "how much did I spend this week?" });
    expect(answer.answer).not.toContain("· $");
  });

  test("an event enumeration digests the window's events", async () => {
    const p = setup([NOISE, WED, FRI]);
    const answer = await p.ask({ ...ref(), question: "list all my meetings this week" });
    expect(answer.answer).toContain("- 2026-10-28 · 1:1 with Dana Lee");
    expect(answer.answer).toContain("- 2026-10-30 · Team standup");
  });
});

describe("windowless payment enumeration (D2273): an ever/total ask is measured across everything read", () => {
  const OLD = payment(
    "op1",
    "Your receipt from OpenRouter",
    "Receipt\nAmount: $21.10\nDate: September 3, 2026",
    Date.UTC(2026, 8, 3),
  );
  const NEW = payment(
    "op2",
    "Your receipt from OpenRouter",
    "Receipt\nAmount: $25.32\nDate: October 29, 2026",
    Date.UTC(2026, 9, 29),
  );
  const OTHERV = payment(
    "cf1",
    "Invoice from Cloudflare",
    "Invoice\nAmount: $4.84\nDate: October 30, 2026",
    Date.UTC(2026, 9, 30),
  );

  test("a total ask across everything counts the entity's payments windowless", async () => {
    const p = setup([NOISE, OLD, NEW, OTHERV]);
    const answer = await p.ask({ ...ref(), question: "how much did I pay OpenRouter in total across everything?" });
    expect(answer.answer).toContain("2 payment records");
    expect(answer.answer).toContain("$21.10");
    expect(answer.answer).toContain("$25.32");
    expect(answer.answer).not.toContain("3 payment records");
  });

  test("an entity with no payment records is answered honestly either way", async () => {
    // The windowless zero rides the packet's lead, so it surfaces exactly when something else seats; when nothing
    // seats at all the ask's own nothing-found short-circuit is the same honesty in other words.
    const p = setup([NOISE, NEW]);
    const answer = await p.ask({ ...ref(), question: "did I ever pay Anthropic anything?" });
    const honest =
      answer.answer.includes("no payment records naming Anthropic") ||
      answer.answer.includes("Nothing in the connected sources");
    expect(honest).toBe(true);
    expect(answer.answer).not.toContain("$");
  });

  test("a how-many-times-ever ask enumerates windowless too", async () => {
    const p = setup([NOISE, OLD, NEW]);
    const answer = await p.ask({ ...ref(), question: "how many times have I ever paid OpenRouter?" });
    expect(answer.answer).toContain("2 payment records");
  });
});

describe("empty-window zero injection on the push path (D2291)", () => {
  const zeroSetup = pushSetup([], { pushCheck: false });
  const zeroConfig = { pushOpen: true, pushIndirect: true, pushGate: true, pushCandidates: 5, pushAsk: true };
  const UNRELATED = item("unrel", "Lunch menu", "The canteen serves soup on alternating Tuesdays.");
  const MEETING_WED: ContextItem = {
    ...item("ev-wed-push", "1:1 with Dana Lee", "Event: 1:1 with Dana Lee\nWhen: 2026-10-28T14:00:00Z"),
    meta: { start: "2026-10-28T14:00:00Z" },
  };

  const observed = async (p: ContextPartner, text: string) => {
    await p.observe({ ...pushRef, at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });
    return p.takePending(pushRef).find((x) => x.reason.startsWith("candidates:"));
  };

  test("a count ask over an empty window injects the zero with no citations", async () => {
    const p = zeroSetup(zeroConfig, null, undefined, [UNRELATED]);
    const got = await observed(p, "how many meetings do I have this week?");
    expect(got).toBeDefined();
    expect(got!.citations).toEqual([]);
    expect(got!.text).toContain("holds no events");
  });

  test("a window holding events injects no zero", async () => {
    const p = zeroSetup(zeroConfig, null, undefined, [UNRELATED, MEETING_WED]);
    const got = await observed(p, "how many meetings do I have this week?");
    expect(got?.text ?? "").not.toContain("holds no events");
  });

  test("a non-measurement question over an empty window stays silent", async () => {
    const p = zeroSetup(zeroConfig, null, undefined, [UNRELATED]);
    const got = await observed(p, "what is the canteen's soup rotation?");
    expect(got?.text ?? "").not.toContain("holds no events");
  });

  test("a windowless count ask injects no zero", async () => {
    const p = zeroSetup(zeroConfig, null, undefined, [UNRELATED]);
    const got = await observed(p, "how many meetings do I have?");
    expect(got).toBeUndefined();
  });
});
