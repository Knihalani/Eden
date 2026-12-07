import { describe, expect, test } from "bun:test";
import { HOUR, HOLD, cited, say, setup, until, user } from "./push-behind.fixture";

// `pushCandidates` (D236) under `readerPushBehind`: the poll's second pass re-picks the candidates; its packet replaces
// an untaken first one only when it has candidates of its own (review of CL6: a second pass with nothing
// constraint-like withdrew the first packet and left the agent with none).

describe("pushCandidates under readerPushBehind (D236)", () => {
  test("a second pass with the same constraint item re-delivers it once, with no reader call", async () => {
    const { p, src, maker, traces, warm, advance, now } = setup({ pushCandidates: 2, readerGate: true });
    await warm(user);
    advance(5 * HOUR);
    src.add("lunch", "Lunch orders", "Note about lunch orders for Friday", now());
    src.hold();
    await say(p, now());
    src.release();
    await until(() => traces.filter((t) => t.decision === "reader-push").length >= 2);
    await Bun.sleep(20);
    const packets = p.takePending({ ...user, sessionId: "s1" }).filter((x) => x.reason.startsWith("candidates:"));
    expect(packets.length).toBe(1);
    expect(cited(packets)).toContain(HOLD);
    expect(maker.calls.length).toBe(0);
  });

  test("a second pass with nothing constraint-like keeps the untaken first packet", async () => {
    const { p, src, traces, warm, advance, now } = setup({ pushCandidates: 2, askReaderPool: 1, readerGate: true });
    await warm(user);
    advance(5 * HOUR);
    for (let i = 0; i < 3; i++) {
      src.add(`inv${i}`, `Harlow invoice ${i}`, `Harlow invoice today: pay the Harlow invoice ${i} PDF`, now());
    }
    src.hold();
    await say(p, now());
    src.release();
    await until(() => traces.filter((t) => t.decision === "reader-push").length >= 2, 5_000);
    await Bun.sleep(20);
    const packets = p.takePending({ ...user, sessionId: "s1" });
    expect(cited(packets)).toContain(HOLD);
  });

  test("a candidates push is traced with no model call", async () => {
    const { p, traces, warm, advance, now } = setup({ pushCandidates: 2, readerGate: true });
    await warm(user);
    advance(5 * HOUR);
    await say(p, now());
    await until(() => traces.some((t) => t.decision === "reader-push"));
    for (const t of traces.filter((x) => x.decision === "reader-push")) expect(t.modelCalls).toBe(0);
  });
});
