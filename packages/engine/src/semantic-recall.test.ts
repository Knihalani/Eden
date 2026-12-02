import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget, type Embedder } from "@eden/llm";
import type { ContextItem } from "@eden/protocol";
import { StaticSource } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner, type CandidateDump } from "./partner";
import { CORE_CONFIG } from "./parts";
import { SemanticIndex } from "./semantic";

const scope = { tenantId: "t", userId: "u", sessionId: "s" };

class MapEmbedder implements Embedder {
  readonly id = "map";
  constructor(private readonly rows: [string, number[]][]) {}
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.rows.find(([key]) => text.includes(key))?.[1] ?? [0, 0]);
  }
}

describe("semantic recall", () => {
  test("a no-shared-term cached item reaches the candidate funnel with its cosine fact", async () => {
    const cache = new ItemCache();
    const item: ContextItem = {
      id: "mail:warning",
      sourceId: "mail",
      ref: "warning",
      title: "Vendor incident",
      text: "Vendor mailbox compromised; do not share launch materials externally.",
    };
    cache.put(scope, [item], Date.now());
    const embedder = new MapEmbedder([
      ["Vendor", [1, 0]],
      ["atlas", [1, 0]],
    ]);
    const dumps: CandidateDump[] = [];
    const p = new ContextPartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      sourceMap: new SourceMap(),
      cache,
      budget: new Budget(),
      model: null,
      semantic: new SemanticIndex(embedder),
      onCandidates: (dump) => dumps.push(dump),
      config: { ...CORE_CONFIG, semanticRecall: true },
    });
    await p.ask({ ...scope, question: "Can we release the Atlas expansion next week?" });
    const dump = dumps.find((d) => d.path === "ask");
    const hit = dump?.candidates.find((c) => c.id === item.id);
    expect(hit?.facts.semantic).toBeGreaterThan(0.9);
    expect(hit?.facts.matched).toBe(0);
  });
});
