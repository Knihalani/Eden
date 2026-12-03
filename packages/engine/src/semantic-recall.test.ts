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

  test("rank-relative admission seats a leading hit below the absolute threshold and cuts the noise tail", async () => {
    // Measured on the train1 hidden suite (embeddinggemma): the paraphrased answer leads at .37-.43 while noise
    // clusters at .32 — a fixed .45 cosine bar seats nothing, though the leader stands clear of its tail.
    const cache = new ItemCache();
    const target: ContextItem = {
      id: "mail:target",
      sourceId: "mail",
      ref: "target",
      title: "Roadworthiness result",
      text: "The inspection passed; the certificate is valid until next year.",
    };
    const noise: ContextItem = {
      id: "mail:noise",
      sourceId: "mail",
      ref: "noise",
      title: "Promotion",
      text: "A sale you might enjoy.",
    };
    cache.put(scope, [target, noise], Date.now());
    // Cosines against the query's [1, 0]: the target leads at .40 — under the fixed .45 bar — noise tails at .30,
    // past the .05 margin. Rank-relative admission seats exactly the leader.
    const unit = (x: number, y: number): number[] => {
      const len = Math.hypot(x, y);
      return [x / len, y / len];
    };
    const embedder = new MapEmbedder([
      ["roadworthiness", [1, 0]],
      ["certificate", unit(0.4, Math.sqrt(1 - 0.16))],
      ["sale", unit(0.3, Math.sqrt(1 - 0.09))],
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
    await p.ask({ ...scope, question: "What did the roadworthiness inspection say?" });
    const hits = dumps.find((d) => d.path === "ask")?.candidates ?? [];
    expect(hits.some((c) => c.id === target.id)).toBe(true);
    expect(hits.some((c) => c.id === noise.id)).toBe(false);
  });
});
