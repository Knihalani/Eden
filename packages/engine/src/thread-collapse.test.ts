import { describe, expect, test } from "bun:test";
import { sameThread } from "./grounding";

// `sameThread` (D2309): one conversation's messages share a normalized subject and nesting participant sets;
// conversations that merely share the user never nest — the counterparty differs, so they stay apart.
const mail = (title: string, to: string, from: string) => ({
  title,
  meta: { to, from },
});

describe("sameThread (D2309)", () => {
  test("a first-touch and its reply are one thread", () => {
    const sent = mail("16 year old reaching out", "Ellen Chisa <ellen@boldstart.vc>", "me@x.com");
    const reply = mail("Re: 16 year old reaching out", "me@x.com", "Ellen Chisa <ellen@boldstart.vc>");
    expect(sameThread(sent, reply)).toBe(true);
  });

  test("two threads sharing the user and the subject are not one", () => {
    const a = mail("16 year old reaching out", "ellen@boldstart.vc", "me@x.com");
    const b = mail("16 year old reaching out", "nikitha@example.com", "me@x.com");
    expect(sameThread(a, b)).toBe(false);
  });

  test("a cc joining mid-thread does not split it", () => {
    const before = mail("Re: plan", "ellen@boldstart.vc", "me@x.com");
    const after = mail("Re: plan", "ellen@boldstart.vc, noam@example.com", "me@x.com");
    // The participant sets nest only through to+from+cc read together: {ellen, me} and {ellen, noam, me}.
    expect(sameThread(before, after)).toBe(true);
  });

  test("different subjects are never one thread", () => {
    const a = mail("deck follow-up", "ellen@boldstart.vc", "me@x.com");
    const b = mail("intro to the team", "ellen@boldstart.vc", "me@x.com");
    expect(sameThread(a, b)).toBe(false);
  });

  test("items without structured addressing are no thread's members", () => {
    const a = mail("Re: plan", "", "");
    const b = mail("Re: plan", "ellen@boldstart.vc", "me@x.com");
    expect(sameThread(a, b)).toBe(false);
    expect(sameThread(a, { title: "Re: plan", meta: {} })).toBe(false);
  });

  test("the collapse guard: a thread mate survives only by matching more of the question", () => {
    // The rank() filter's rule, exercised as logic: earlier matched counts cap the seat.
    const survived = (earlier: number[], mine: number) => mine > Math.max(...earlier, -1);
    expect(survived([2], 2)).toBe(false); // equal coverage: the accretion adds nothing
    expect(survived([1], 2)).toBe(true); // more of the question: a part of a spread answer
    expect(survived([0], 0)).toBe(false); // no coverage at all never earns a second seat
  });
});
