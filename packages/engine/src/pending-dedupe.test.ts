import { describe, expect, test } from "bun:test";
import type { AgentEvent, Injection } from "@eden/protocol";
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

const packet = (
  ref: { tenantId: string; userId: string; sessionId: string },
  id: string,
  itemIds: string[],
): Injection => ({
  ...ref,
  id,
  mode: "proactive",
  text: "<context>queued candidates</context>",
  citations: itemIds.map((itemId) => ({ itemId, sourceId: "mail", title: itemId })),
  reason: "candidates:test",
  score: 1,
  createdAt: NOW,
});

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
    // when the agent polls. One packet is wholly covered by what the reply handed; the other still carries news.
    const session = [...(p as unknown as { sessions: Map<string, Session> }).sessions.values()][0]!;
    session.pending.push(packet(ref, "inj_covered", [HOLD.id]), packet(ref, "inj_partly_new", [HOLD.id, OTHER.id]));

    const pending = p.takePending(ref);
    expect(pending.map((x) => x.id)).toEqual(["inj_partly_new"]);
  });
});
