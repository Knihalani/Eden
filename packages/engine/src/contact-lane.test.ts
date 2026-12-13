import { describe, expect, test } from "bun:test";
import { CONTACT_ASK } from "./grounding";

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
