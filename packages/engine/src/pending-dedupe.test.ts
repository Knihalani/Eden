import { describe, expect, test } from "bun:test";
import { Budget } from "@eden/llm";
import type { AgentEvent } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { AskReader, type ReaderInput, type ReaderMaker } from "./reader";
import { item, NOW } from "./mail-item.fixture";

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
  test("a queued packet whose every item the request's own reply handed is not polled out again", async () => {
    const source: Source = {
      id: "mail",
      kind: "test",
      description: "Mail",
      search: async () => [HOLD],
    };
    const p = corePartner({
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
    // The reply's own injection renders HOLD (the agent has it) while the push's candidates packet — HOLD alone —
    // is still settling and queues behind it.
    const r = await p.observe(
      { ...ref, at: NOW, kind: "user_message", text: "Pay the Harlow invoice for the venue deposit today." } as AgentEvent,
      { waitMs: 2_000 },
    );
    const handed = r.injection?.citations.map((c) => c.itemId) ?? [];
    const pending = p.takePending(ref).flatMap((x) => x.citations.map((c) => c.itemId));
    // Whatever the reply handed is never handed again in the poll.
    for (const id of handed) expect(pending).not.toContain(id);
    // And when the reply did hand HOLD, nothing is left of it anywhere in the drain.
    if (handed.includes(HOLD.id)) expect(pending).not.toContain(HOLD.id);
  });
});
