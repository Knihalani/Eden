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

describe("askSpellModels (D2368)", () => {
  const TYPO = "Who agreed to the transport pipeline contarct?";

  test("the cross-encoder reads the question with the copy's spelling of a word it misspells", async () => {
    const read: { query: string; passages: readonly string[] }[] = [];
    await partner({ askRerank: 20 }, encoder(read)).ask({ ...scope, question: TYPO });
    expect(read[0]?.query).toBe("Who agreed to the transport pipeline contract?");
  });

  test("off, it reads the question as written", async () => {
    const read: { query: string; passages: readonly string[] }[] = [];
    await partner({ askRerank: 20, askSpellModels: false }, encoder(read)).ask({ ...scope, question: TYPO });
    expect(read[0]?.query).toBe(TYPO);
  });
});

describe("the encoder-read ask seats every member of a thread (D2369)", () => {
  const asked: ContextItem = {
    id: "mail:asked",
    sourceId: "mail",
    ref: "asked",
    title: "Budget review",
    text: "Can we settle the budget review numbers for the offsite agenda before Friday?",
    updatedAt: Date.parse("2026-11-02T10:00:00Z"),
    meta: { from: "Ana <ana@example.com>", to: "Ben <ben@example.com>" },
  };
  const reply: ContextItem = {
    id: "mail:reply",
    sourceId: "mail",
    ref: "reply",
    title: "Re: Budget review",
    text: "Approved at 40k.",
    updatedAt: Date.parse("2026-11-03T10:00:00Z"),
    meta: { from: "Ben <ben@example.com>", to: "Ana <ana@example.com>" },
  };
  const ask = (crossEncoder?: CrossEncoder) => {
    const cache = new ItemCache();
    cache.put(scope, [asked, reply], Date.now());
    return corePartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      cache,
      ...(crossEncoder ? { crossEncoder } : {}),
      config: { askRerank: 20 },
    }).ask({ ...scope, question: "What was decided on the budget review numbers?" });
  };
  const approves: CrossEncoder = {
    id: "fake-ce",
    score: async (_q, passages) => passages.map((p) => (p.includes("Approved") ? 5 : -5)),
  };

  test("with a cross-encoder the reply that answers leads", async () => {
    expect((await ask(approves)).citations[0]?.itemId).toBe("mail:reply");
  });

  test("with none, the thread seats once, by its best word match", async () => {
    expect((await ask()).citations.map((c) => c.itemId)).not.toContain("mail:reply");
  });
});

describe("askUnsureItems (D2370)", () => {
  const topics = [
    "Rotterdam freight insurance renewal",
    "Houston compressor maintenance schedule",
    "Calgary storage capacity auction",
    "Denver metering audit findings",
    "Tulsa invoice dispute settlement",
    "Omaha right-of-way easement survey",
    "Boston legal review of indemnity",
    "Austin credit limit increase",
    "Seattle tariff filing deadline",
    "Miami hurricane force majeure notice",
  ];
  const many = topics.map((t, i) =>
    mk(`m${i}`, `Pipeline contract: ${t}`, `Transport pipeline contract terms on ${t}.`),
  );
  const ask = (best: number, maxItems?: number) => {
    const cache = new ItemCache();
    cache.put(scope, many, Date.now());
    const crossEncoder: CrossEncoder = {
      id: "fake-ce",
      score: async (_q, passages) => passages.map((_, i) => (i === 0 ? best : best - 1)),
    };
    return corePartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      cache,
      crossEncoder,
      config: { askRerank: 20 },
    }).ask({
      ...scope,
      question: "What are the transport pipeline contract terms?",
      ...(maxItems ? { maxItems } : {}),
    });
  };

  test("an encoder that reads its best as relevant keeps five items", async () => {
    expect((await ask(6)).citations).toHaveLength(5);
  });

  test("an encoder that doubts its best widens the answer to askUnsureItems", async () => {
    expect((await ask(-3)).citations).toHaveLength(8);
  });

  test("a request's own maxItems is never widened", async () => {
    expect((await ask(-3, 3)).citations).toHaveLength(3);
  });
});
