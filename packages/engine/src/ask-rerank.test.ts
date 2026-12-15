import { describe, expect, test } from "bun:test";
import type { CrossEncoder, Embedder } from "@eden/llm";
import type { ContextItem } from "@eden/protocol";
import { StaticSource } from "@eden/sources";
import { corePartner } from "./core-partner.fixture";
import { ItemCache } from "./cache";
import { SemanticIndex } from "./semantic";

const scope = { tenantId: "t", userId: "u", sessionId: "s" };

const mk = (ref: string, title: string, text: string): ContextItem => ({
  id: `mail:${ref}`,
  sourceId: "mail",
  ref,
  title,
  text,
});

// Both mention the pipeline contract; the lexical order favours the one that repeats the words, the encoder the one
// that answers.
const noise = mk("noise", "Pipeline contract agreed", "Pipeline contract: the agreed terms, pipeline contract draft.");
const answer = mk("answer", "Re: transport", "Dana signed the pipeline deal on March 3.");

/** A cross-encoder scoring a passage by whether it holds "signed"; records what it read. */
function encoder(read: { query: string; passages: readonly string[] }[] = []): CrossEncoder {
  return {
    id: "fake-ce",
    async score(query, passages) {
      read.push({ query, passages });
      return passages.map((p) => (p.includes("signed") ? 5 : -5));
    },
  };
}

function partner(config: Record<string, unknown>, crossEncoder?: CrossEncoder) {
  const cache = new ItemCache();
  cache.put(scope, [noise, answer], Date.now());
  return corePartner({
    sources: async () => [new StaticSource("mail", "Mail", [])],
    cache,
    ...(crossEncoder ? { crossEncoder } : {}),
    config,
  });
}

const QUESTION = "Who agreed to the transport pipeline contract?";

describe("askRerank (D2366)", () => {
  test("the cross-encoder reads the question and each candidate together and its order leads the answer", async () => {
    const read: { query: string; passages: readonly string[] }[] = [];
    const p = partner({ askRerank: 20 }, encoder(read));
    const res = await p.ask({ ...scope, question: QUESTION });
    expect(res.citations[0]?.itemId).toBe("mail:answer");
    expect(read[0]?.query).toBe(QUESTION);
    expect(read[0]?.passages).toContain("Re: transport\nDana signed the pipeline deal on March 3.");
  });

  test("off, or with no cross-encoder, the fused order stands", async () => {
    const lexical = (await partner({ askRerank: 0 }, encoder()).ask({ ...scope, question: QUESTION })).citations;
    const none = (await partner({ askRerank: 20 }).ask({ ...scope, question: QUESTION })).citations;
    expect(lexical[0]?.itemId).toBe("mail:noise");
    expect(none.map((c) => c.itemId)).toEqual(lexical.map((c) => c.itemId));
  });

  test("an encoder that fails leaves the order as it was", async () => {
    const failing: CrossEncoder = {
      id: "broken",
      score: () => Promise.reject(new Error("runtime missing")),
    };
    const res = await partner({ askRerank: 20 }, failing).ask({ ...scope, question: QUESTION });
    expect(res.citations[0]?.itemId).toBe("mail:noise");
  });
});

describe("askRerankDense (D2366)", () => {
  test("with a cross-encoder the dense lane nominates past semanticCandidates; without one it does not", async () => {
    const items = [
      mk("a", "Freight invoice", "The freight invoice from Rotterdam arrived."),
      mk("b", "Board minutes", "Minutes of the March board meeting."),
      mk("c", "Payroll run", "Payroll ran early because of the holiday."),
      mk("d", "Office move", "The office moves to the fourth floor."),
    ];
    const embedder: Embedder = { id: "flat", embed: async (texts) => texts.map(() => [1, 0]) };
    const cited = async (crossEncoder?: CrossEncoder) => {
      const cache = new ItemCache();
      cache.put(scope, items, Date.now());
      const p = corePartner({
        sources: async () => [new StaticSource("mail", "Mail", [])],
        cache,
        semantic: new SemanticIndex(embedder),
        ...(crossEncoder ? { crossEncoder } : {}),
        config: { semanticRecall: true, semanticCandidates: 1, askRerankDense: 3 },
      });
      return (await p.ask({ ...scope, question: "What changed in the accounts?" })).citations.length;
    };
    expect(await cited()).toBe(1);
    expect(await cited(encoder())).toBe(3);
  });
});

describe("the encoder-read ask keeps a name's look-alike title (D2367)", () => {
  const amendment = mk(
    "simon",
    "Simon DASH Amendment",
    "The amendment to the Simon Property Group buyout increases the value of the transaction by $620,000.",
  );
  const ask = (crossEncoder?: CrossEncoder) => {
    const cache = new ItemCache();
    cache.put(scope, [amendment], Date.now());
    return corePartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      cache,
      ...(crossEncoder ? { crossEncoder } : {}),
      config: { askRerank: 20 },
    }).ask({ ...scope, question: "By how much did the Simon Property Group amendment change the transaction?" });
  };
  const reads: CrossEncoder = { id: "fake-ce", score: async (_q, passages) => passages.map(() => 1) };

  test("with a cross-encoder the title's 'Simon DASH' is read, not dropped as another Simon", async () => {
    expect((await ask(reads)).citations.map((c) => c.itemId)).toEqual(["mail:simon"]);
  });

  test("with none, the name check still drops it", async () => {
    expect((await ask()).citations).toEqual([]);
  });
});
