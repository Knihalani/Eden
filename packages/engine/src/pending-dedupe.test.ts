import { describe, expect, test } from "bun:test";
import { Budget } from "@eden/llm";
import type { AgentEvent } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { AskReader, type ReaderInput, type ReaderMaker } from "./reader";
import { item, NOW } from "./mail-item.fixture";

// The inverse of audit A5's cut case: the ask's answer RENDERS the queued packet's only item in full, so the agent
// has every word the packet would show — the drain hands nothing for it (D2214).

class Reader implements ReaderMaker {
  async read(input: ReaderInput) {
    return { bears: [], costUsd: 0, usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 } };
  }
}

const HOLD = item(
  "hold",
  "Harlow venue",
  "Payments to Harlow are on hold until the dispute over the venue deposit invoice and catering ends.",
  20,
);

describe("pending dedupe (D2214)", () => {
  test("a queued candidates packet whose item an answer rendered in full is dropped", async () => {
    const source: Source = {
      id: "mail",
      kind: "test",
      description: "Mail",
      search: async () => [HOLD],
    };
    const pushed: string[] = [];
    const p = corePartner({
      onTrace: (t) => {
        if (t.decision === "reader-push") pushed.push(...t.itemIds);
      },
      sources: async () => [source],
      now: () => NOW,
      config: {
        askReader: true,
        askReaderWaitMs: 2_000,
        readerPush: true,
        readerGate: true,
        pushCandidates: 1,
        compactAsk: true,
        askDedup: true,
        confidentScore: 99,
        fallbackMatchedTerms: 99,
        candidateScore: 0,
      },
      reader: new AskReader({ maker: new Reader(), budget: new Budget(), now: () => NOW }),
    });
    const ref = { tenantId: "t", userId: "u1", sessionId: "s1" };
    await p.observe(
      {
        ...ref,
        at: NOW,
        kind: "user_message",
        text: "Pay the Harlow invoice for the venue deposit today.",
      } as AgentEvent,
      { waitMs: 2_000 },
    );
    // The push queued a candidates packet with HOLD alone (untaken).
    expect(pushed).toEqual([HOLD.id]);
    // The ask's answer renders HOLD in full: the agent has every word the packet would show.
    const answer = await p.ask({ ...ref, question: "Harlow venue deposit", maxItems: 5 });
    expect(answer.answer).toContain("[mail] Harlow venue");
    expect(answer.answer).toContain("catering ends");
    const pending = p.takePending(ref).flatMap((x) => x.citations.map((c) => c.itemId));
    expect(pending).not.toContain(HOLD.id);
  });
});
