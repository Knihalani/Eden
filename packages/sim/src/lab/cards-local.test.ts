import { expect, test } from "bun:test";
import type { ChatRequest, Model } from "@eden/llm";
import { CompactCardMaker } from "./cards-local";

test("compact card extraction asks local servers for schema-constrained JSON", async () => {
  let seen: ChatRequest | null = null;
  const model: Model = {
    id: "fake",
    async chat(request) {
      seen = request;
      return {
        text: '{"cards":[{"i":0,"kind":"deadline","actions":["pay"],"entities":["Acme"],"end":"2026-11-30","statement":"Pay Acme by 2026-11-30."}]}',
        usage: { inputTokens: 1, outputTokens: 1, cachedInputTokens: 0 },
        costUsd: 0,
        model: "fake",
        latencyMs: 1,
      };
    },
  };
  const made = await new CompactCardMaker(model).make(
    [{ id: "x", sourceId: "gmail", ref: "r", title: "Invoice", text: "Pay Acme by 30 November." }],
    "2026-11-01",
    new AbortController().signal,
  );
  expect(made.cards[0]).toMatchObject({ kind: "deadline", actions: ["pay"], entities: ["Acme"] });
  const format = seen!.jsonSchema as { properties?: { cards?: { items?: { properties?: Record<string, unknown> } } } };
  expect(seen!.json).toBe(true);
  expect(format.properties?.cards?.items?.properties?.kind).toMatchObject({
    enum: expect.arrayContaining(["deadline", "prohibition"]),
  });
  expect(format.properties?.cards?.items?.properties?.actions).toMatchObject({
    items: { enum: expect.arrayContaining(["pay", "schedule"]) },
  });
});
