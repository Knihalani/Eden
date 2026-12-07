import { describe, expect, test } from "bun:test";
import { delivered, ev, ref, setup, usagePartner } from "./usage.fixture";

// D293: `onUsage` reports, content-free, whether the agent used each injection (inferred, D18; or explicit feedback,
// D13), so an integrator's digest can say how often Eden's context was used. Ids, counts and source ids only.

describe("onUsage (D293)", () => {
  test("inferred use: the agent repeats the injection's distinctive terms", async () => {
    const { p, got } = setup();
    const id = await delivered(p);
    await p.observe(ev({ kind: "agent_message", text: "Dana Lee wants 12% off; it must be signed by 2026-11-20." }));
    expect(got).toEqual([
      {
        sessionId: "s",
        injectionId: id,
        used: true,
        how: "inferred",
        sourceIds: ["crm"],
        injectionBytes: expect.any(Number),
      },
    ]);
    // The handed injection's UTF-8 size rides the record (C1): the digest prices the agent's re-reads off it.
    expect(got[0]!.injectionBytes).toBeGreaterThan(0);
    // No content in a record: only ids, a flag, a byte count and the way it was learned.
    expect(JSON.stringify(got)).not.toContain("Dana");
  });

  test("not used by session end; explicit feedback afterwards corrects it and is reported too", async () => {
    const { p, got } = setup();
    const id = await delivered(p);
    await p.observe(ev({ kind: "session_end" }));
    expect(got.map((g) => [g.used, g.how])).toEqual([[false, "ended"]]);
    expect(p.feedback({ ...ref, sessionId: "s2", injectionId: id, used: true, how: "explicit" })).toBe(true);
    expect(got.map((g) => [g.used, g.how])).toEqual([
      [false, "ended"],
      [true, "explicit"],
    ]);
    // Feedback sent from another session names the session the injection was delivered in.
    expect(got[1]!.sessionId).toBe("s");
    // The same answer again changes nothing and reports nothing.
    p.feedback({ ...ref, injectionId: id, used: true, how: "explicit" });
    expect(got.length).toBe(2);
  });

  test("explicit feedback while outstanding is reported once; a sink that throws never breaks the partner", async () => {
    const { p, got } = setup();
    const id = await delivered(p);
    p.feedback({ ...ref, injectionId: id, used: false, how: "explicit" });
    expect(got).toEqual([
      {
        sessionId: "s",
        injectionId: id,
        used: false,
        how: "explicit",
        sourceIds: ["crm"],
        injectionBytes: expect.any(Number),
      },
    ]);
    const bad = usagePartner({
      onUsage: () => {
        throw new Error("sink down");
      },
    });
    const id2 = await delivered(bad);
    expect(bad.feedback({ ...ref, injectionId: id2, used: true, how: "explicit" })).toBe(true);
  });
});
