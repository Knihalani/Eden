import { describe, expect, test } from "bun:test";
import type { ContextItem, Scope } from "@eden/protocol";
import type { Embedder } from "@eden/llm";
import { SemanticIndex } from "./semantic";

const scope: Scope = { tenantId: "t", userId: "u" };
const item = (id: string, text: string): ContextItem => ({ id, sourceId: "s", ref: id, title: id, text });

class FakeEmbedder implements Embedder {
  readonly id = "fake";
  batches = 0;
  constructor(private readonly vectors: Record<string, number[]>) {}
  async embed(texts: string[]): Promise<number[][]> {
    this.batches++;
    return texts.map((text) => {
      const key = Object.keys(this.vectors).find((k) => text.includes(k)) ?? "?";
      return this.vectors[key] ?? [0, 0];
    });
  }
}

describe("SemanticIndex", () => {
  test("embeds live items once and ranks by cosine, quantized", async () => {
    const embedder = new FakeEmbedder({
      travel: [1, 0],
      passport: [0.95, 0.05],
      lunch: [0, 1],
      query: [1, 0],
    });
    const index = new SemanticIndex(embedder, { batchSize: 2 });
    const live = [item("a", "travel rules"), item("b", "passport expires"), item("c", "lunch menu")];
    const hits = await index.search(scope, "query", live, 2);
    expect(hits.map((h) => h.id)).toEqual(["a", "b"]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[0]!.score).toBeLessThanOrEqual(1);
    expect(embedder.batches).toBe(3); // two item batches and the query
    await index.search(scope, "query", live, 2);
    expect(embedder.batches).toBe(4); // only the repeated query is embedded again
  });

  test("re-embeds changed text and forgets dropped ids", async () => {
    const embedder = new FakeEmbedder({ x: [1, 0], query: [1, 0] });
    const index = new SemanticIndex(embedder);
    const before = item("x", "x one");
    await index.search(scope, "query", [before], 1);
    const after = item("x", "x two");
    await index.search(scope, "query", [after], 1);
    expect(embedder.batches).toBe(4);
    index.forget(scope, ["x"]);
    expect(await index.search(scope, "query", [], 1)).toEqual([]);
  });

  test("endpoint failure fails open with no hits", async () => {
    const down: Embedder = { id: "down", embed: async () => Promise.reject(new Error("down")) };
    const index = new SemanticIndex(down);
    expect(await index.search(scope, "query", [item("x", "x")], 1)).toEqual([]);
    expect(index.stats.failures).toBeGreaterThan(0);
  });
});
