import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { ContextItem } from "@eden/protocol";
import { StaticSource } from "@eden/sources";
import { ItemCache } from "./cache";
import { CardEnricher, type Card, type CardBatch, type CardMaker } from "./cards";
import { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";

const scope = { tenantId: "t", userId: "u", sessionId: "s" };

describe("memory seat lane", () => {
  test("a constraint fact whose item is buried past the lexical cap still reaches the push pool", async () => {
    // The long-horizon dormancy measurement: a constraint read once keeps surfacing after its document
    // stops ranking. The card's statement shares the request's words while the item itself does not, so
    // only the memory lane — never the pool's own lexical order — can seat it.
    const NOW = Date.parse("2026-10-27T09:00:00Z");
    const mk = (id: string, title: string, text: string): ContextItem => ({
      id: `mail:${id}`,
      sourceId: "mail",
      ref: id,
      title,
      text,
      updatedAt: NOW - 30 * 3_600_000,
    });
    const target = mk(
      "target",
      "Account update 4471",
      "Account terms: you must not exceed the schedule limits; restrictions apply to outgoing payments.",
    );
    const noise = Array.from({ length: 12 }, (_, i) =>
      mk(
        `noise${i}`,
        `ISA transfer noise ${i}`,
        `ISA allowance transfer cash savings noise document number ${i} with overlapping request words.`,
      ),
    );
    const card: Card = {
      kind: "limit",
      actions: ["pay"],
      entities: ["Marlow"],
      statement:
        "Marlow Cash ISA allowance nearly used: eighteen thousand of twenty thousand transferred this year; limits apply",
    };
    const maker: CardMaker = {
      async make(items: ContextItem[]): Promise<CardBatch> {
        return {
          cards: items.map((it) => (it.id === target.id ? card : null)),
          costUsd: 0,
        } as CardBatch;
      },
    };
    const cards = new CardEnricher({ maker, budget: new Budget(), now: () => NOW });
    cards.enqueue(scope, [target, ...noise]);
    await cards.idle();

    const { PushChecker } = await import("./push-check");
    const { FakeModel, Budget: LLMBudget } = await import("@eden/llm");
    const numbers = (req: { messages: { content: string }[] }): Map<string, number> => {
      const out = new Map<string, number>();
      for (const m of req.messages.at(-1)!.content.matchAll(/<item n="(\d+)"[^>]*>([^:]*):/g))
        out.set(m[2]!, Number(m[1]));
      return out;
    };
    const model = new FakeModel((req: { messages: { content: string }[] }) => {
      const n = numbers(req);
      const hit = [...n.keys()].find((title) => title.includes("allowance") || title.includes("Account update"));
      const entries = hit ? `{"i":${n.get(hit)},"on":"${hit}","hits":"the request","act":true}` : "";
      return `{"items":[${entries}]}`;
    });
    const cache = new ItemCache();
    cache.put(scope, [target, ...noise], NOW);
    const p = new ContextPartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      sourceMap: new SourceMap(),
      cache,
      budget: new LLMBudget(),
      model: null,
      now: () => NOW,
      cards,
      checker: new PushChecker({ model, budget: new LLMBudget() }),
      config: {
        ...CORE_CONFIG,
        cards: true,
        askReader: true,
        readerPush: true,
        readerGate: true,
        confidentScore: 99,
        fallbackMatchedTerms: 99,
        pushCandidates: 2,
        pushCheck: true,
        pushOpen: true,
        pushIndirect: true,
        pushGate: true,
        pushAsk: true,
      },
    });
    await p.observe(
      {
        ...scope,
        at: NOW,
        kind: "user_message",
        text: "Can I transfer five thousand into my Marlow Cash ISA allowance?",
      } as never,
      { waitMs: 2_000 },
    );
    const got = p.takePending(scope).find((x) => x.reason.startsWith("candidates:"));
    const ids = got?.citations.map((c) => c.itemId) ?? [];
    expect(ids.some((id) => id === target.id || id.startsWith("memory:"))).toBe(true);
  });

  test("no facts, no lane: the memory seat lane stays silent without cards", async () => {
    const NOW = Date.parse("2026-10-27T09:00:00Z");
    const maker: CardMaker = {
      async make(items: ContextItem[]): Promise<CardBatch> {
        return { cards: items.map(() => null), costUsd: 0 } as CardBatch;
      },
    };
    const cards = new CardEnricher({ maker, budget: new Budget(), now: () => NOW });
    expect(cards.memoryFacts(scope)).toEqual([]);
  });
});
