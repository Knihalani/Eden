import { describe, expect, test } from "bun:test";
import type { AgentEvent } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { corePartner } from "./core-partner.fixture";
import type { Session } from "./partner";
import { item, NOW } from "./mail-item.fixture";

const HOLD = item(
  "hold",
  "Harlow venue",
  "Payments to Harlow are on hold until the dispute over the venue deposit invoice and catering ends.",
  20,
);
const OTHER = item("other", "Catering notes", "The catering tasting notes are attached.", 3);

describe("pending dedupe (D2214)", () => {
  test("a queued packet whose every item was already handed is not polled out again", async () => {
    const source: Source = { id: "mail", kind: "test", description: "Mail", search: async () => [HOLD] };
    const cache = new ItemCache();
    cache.put({ tenantId: "t", userId: "u1" }, [HOLD], NOW);
    const p = corePartner({
      cache,
      sources: async () => [source],
      now: () => NOW,
      config: { confidentScore: 0.1, minMatchedTerms: 1 },
    });
    const ref = { tenantId: "t", userId: "u1", sessionId: "s1" };
    const r = await p.observe(
      {
        ...ref,
        at: NOW,
        kind: "user_message",
        text: "Pay the Harlow invoice for the venue deposit today.",
      } as AgentEvent,
      { waitMs: 2_000 },
    );
    expect(r.injection?.citations.map((c) => c.itemId)).toContain(HOLD.id);

    // The race this pins is a candidates packet queued before or beside the reply above, still untaken
    // when the agent polls. One packet is wholly covered by what the reply handed; the others still carry news:
    // a second item, a corrected copy of the same item, or a plan alert whose one repeat is intentional (D2010).
    const session = [...(p as unknown as { sessions: Map<string, Session> }).sessions.values()][0]!;
    const P = p as any;
    const cue = { raw: "harlow", terms: new Uint32Array(0), entities: [], span: 0 };
    const built = (items: (typeof HOLD)[], reason = "candidates:test") =>
      P.build(
        session,
        items.map((it) => ({ item: it, score: 1 })),
        "proactive",
        reason,
        cue,
        0,
      );
    const corrected = { ...HOLD, text: `${HOLD.text} The deposit dispute escalated today.` };
    session.pending.push(built([HOLD]), built([HOLD, OTHER]), built([corrected]), built([HOLD], "plan:test"));

    const pending = p.takePending(ref);
    expect(pending.map((x) => x.reason)).toEqual(["candidates:test", "candidates:test", "plan:test"]);
    expect(pending[0]!.citations.map((c) => c.itemId)).toEqual([HOLD.id, OTHER.id]);
    expect(pending[1]!.text).toContain("escalated today");
  });
});
