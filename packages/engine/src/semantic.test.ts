import { describe, expect, test } from "bun:test";
import type { ContextItem, Scope } from "@eden/protocol";
import type { Embedder } from "@eden/llm";
import { createHash } from "node:crypto";
import { SemanticIndex, adaptVector, type EmbeddingAdapter } from "./semantic";

const scope: Scope = { tenantId: "t", userId: "u" };
const item = (id: string, text: string): ContextItem => ({ id, sourceId: "s", ref: id, title: id, text });
const uniformEmbedder = (): Embedder => ({
  id: "count",
  async embed(texts: string[]) {
    return texts.map(() => [1, 0]);
  },
});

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
  test("negative user and item caps normalize to zero instead of hanging eviction", async () => {
    const index = new SemanticIndex(uniformEmbedder(), { maxUsers: -1, maxItemsPerUser: -1 });
    index.prepare(scope, [item("x", "x")]);
    await index.idle(scope);
    expect(index.stats.embedded).toBe(0);
  });

  test("setAdapter drops stored vectors and resets coverage for re-embedding", async () => {
    const embedder = new FakeEmbedder({ travel: [1, 0], query: [1, 0] });
    const index = new SemanticIndex(embedder, { batchSize: 2 });
    const live = [item("a", "travel rules")];
    index.prepare(scope, live);
    await index.idle(scope);
    expect(index.stats.embedded).toBe(1);
    const rank2 = { Uq: [[0.1]], Vq: [[0.1]], Ui: [[0.1]], Vi: [[0.1]] };
    // shapes are dim-mismatched intentionally never here: 2-dim fake vectors, rank-1 transform
    index.setAdapter(rank2 as never);
    expect(index.coverageOf(scope)).toBeUndefined();
    index.prepare(scope, live);
    await index.idle(scope);
    // the same item embeds again under the new geometry — entries were dropped, hashes cannot match
    expect(index.stats.embedded).toBe(2);
  });

  test("a noise-weighted item loses its near-tie to an unjudged one but still surfaces", async () => {
    const embedder = new FakeEmbedder({
      vet: [0.9, 0.1],
      noise: [1, 0],
      query: [1, 0],
    });
    // judgments key on content hash, as the drain reports them — the noise item's own hash weighs 0.45
    const noiseHash = createHash("sha256")
      .update("n")
      .update("\n")
      .update("noise appointment")
      .digest("hex")
      .slice(0, 24);
    const index = new SemanticIndex(embedder, {
      batchSize: 2,
      noiseWeight: (_scope, hash) => (hash === noiseHash ? 0.45 : 1),
    });
    const live = [item("f", "vet appointment"), item("n", "noise appointment")];
    index.prepare(scope, live);
    await index.idle(scope);
    const hits = await index.search(scope, "query", live, 2);
    // unweighted the noise item (0.98 cosine) would edge the fact (1.0 nearly tied after quantisation);
    // at 0.45 weight it cannot lead — but it is still there when nothing closer exists
    expect(hits[0]!.id).toBe("f");
    expect(hits.map((h) => h.id)).toContain("n");
  });

  test("a noise weight never lifts a negative-cosine item up the ranking", async () => {
    // Both irrelevant to the query: the fact at -0.1, the judged noise at -0.2. Multiplied, the noise's
    // score would rise to -0.09 and lead — the weight scales what similarity there is, never its absence.
    const embedder = new FakeEmbedder({
      fact: [-0.1, 0.9],
      noise: [-0.2, 0.9],
      query: [1, 0],
    });
    const hashOf = (it: ContextItem) =>
      createHash("sha256").update(it.title).update("\n").update(it.text).digest("hex").slice(0, 24);
    const live = [item("f", "fact"), item("n", "noise")];
    const weights = new Map([[hashOf(live[1]!), 0.45]]);
    const index = new SemanticIndex(embedder, {
      batchSize: 2,
      noiseWeight: (_scope, hash) => weights.get(hash) ?? 1,
    });
    index.prepare(scope, live);
    await index.idle(scope);
    const hits = await index.search(scope, "query", live, 2);
    expect(hits.find((h) => h.id === "n")!.score).toBeLessThanOrEqual(hits.find((h) => h.id === "f")!.score);
  });

  test("embeds live items once and ranks by cosine, quantized", async () => {
    const embedder = new FakeEmbedder({
      travel: [1, 0],
      passport: [0.95, 0.05],
      lunch: [0, 1],
      query: [1, 0],
    });
    const index = new SemanticIndex(embedder, { batchSize: 2 });
    const live = [item("a", "travel rules"), item("b", "passport expires"), item("c", "lunch menu")];
    index.prepare(scope, live);
    await index.idle(scope);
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
    await index.idle(scope);
    const after = item("x", "x two");
    await index.search(scope, "query", [after], 1);
    await index.idle(scope);
    expect(embedder.batches).toBe(2); // query and fresh items ride one batch now
    index.forget(scope, ["x"]);
    expect(await index.search(scope, "query", [], 1)).toEqual([]);
  });

  test("the first search after an item lands embeds it inline and scores it", async () => {
    const embedder = new FakeEmbedder({
      fact: [1, 0],
      noise: [0, 1],
      query: [1, 0],
    });
    const index = new SemanticIndex(embedder, { batchSize: 4 });
    const live = [item("noise", "noise text"), item("fact", "fact text")];
    // No prepare, no idle: nothing has backfilled when the request arrives, as when an item lands moments
    // before its question on hardware where background batches queue behind the agent's own inference.
    const hits = await index.search(scope, "query", live, 2);
    expect(hits.map((h) => h.id)).toEqual(["fact", "noise"]);
    await index.idle(scope);
  });

  test("corpus overflow past the inline cap backfills instead of blocking the search", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const embedder: Embedder = {
      id: "partial",
      async embed(texts) {
        if (texts.length === 1 && texts[0]?.includes("older")) await gate; // the overflow batch stays in flight
        return texts.map((text) => (text.includes("fact") || text.includes("query") ? [1, 0] : [0, 1]));
      },
    };
    const index = new SemanticIndex(embedder, { batchSize: 2 });
    const hits = await index.search(scope, "query", [item("older", "older text"), item("fact", "fact text")], 1);
    expect(hits.map((h) => h.id)).toEqual(["fact"]);
    release();
  });

  test("a vector for an item the cache no longer holds is never scored", async () => {
    const embedder = new FakeEmbedder({ x: [1, 0], y: [0, 1], query: [1, 0] });
    const index = new SemanticIndex(embedder);
    const live = [item("x", "x text"), item("y", "y text")];
    await index.search(scope, "query", live, 2);
    await index.idle(scope);
    // x leaves the cache; an embed carrying it that lands late must not put it in the hits.
    const hits = await index.search(scope, "query", [item("y", "y text")], 2);
    expect(hits.map((h) => h.id)).toEqual(["y"]);
  });

  test("idle waits for queued backfill without a search", async () => {
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const embedder: Embedder = {
      id: "slow",
      async embed(texts) {
        await gate;
        return texts.map(() => [1, 0]);
      },
    };
    const index = new SemanticIndex(embedder);
    index.prepare(scope, [item("x", "x")]);
    const done = index.idle(scope);
    let finished = false;
    void done.then(() => (finished = true));
    await new Promise((r) => setTimeout(r, 5));
    expect(finished).toBe(false);
    release();
    await done;
    expect(finished).toBe(true);
  });

  test("endpoint failure fails open with no hits", async () => {
    const down: Embedder = { id: "down", embed: async () => Promise.reject(new Error("down")) };
    const index = new SemanticIndex(down);
    expect(await index.search(scope, "query", [item("x", "x")], 1)).toEqual([]);
    expect(index.stats.failures).toBeGreaterThan(0);
  });

  test("forget stops queued batches that have not reached the endpoint", async () => {
    const sent: string[] = [];
    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    let calls = 0;
    const embedder: Embedder = {
      id: "slow",
      async embed(texts: string[]) {
        calls++;
        sent.push(...texts);
        if (calls === 1) await gate;
        return texts.map(() => [1, 0]);
      },
    };
    const x = new SemanticIndex(embedder, { batchSize: 1 });
    const items = Array.from({ length: 2 }, (_, i) => item(`i${i}`, `doc ${i}`));
    x.prepare(scope, items);
    await Promise.resolve();
    x.forget(scope);
    release();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 5));
    expect(sent).toHaveLength(1);
  });

  test("the default cap covers the item cache's own window, so early items stay visible", async () => {
    // Measured in the train1 hidden benchmark: a 1,541-item corpus against the old 768 cap evicted the
    // pre-seeded items before the first search — dense recall structurally could not find them.
    const embedder = uniformEmbedder();
    const x = new SemanticIndex(embedder);
    const live = Array.from({ length: 800 }, (_, i) => item(`i${i}`, `text ${i}`));
    x.prepare(scope, live);
    await x.idle(scope);
    const hits = await x.search(scope, "text 0", live, 800);
    expect(hits).toHaveLength(800);
  });

  test("eviction drops the oldest content even when it embedded last (newest-first ingestion)", async () => {
    // Ingestion reads sources newest-first, so at cold scale the newest items embed first and the
    // oldest last: insertion-order eviction would drop the user's newest items exactly when the cap
    // binds. The cap must evict by the item's own age instead.
    const x = new SemanticIndex(uniformEmbedder(), { maxItemsPerUser: 2, batchSize: 3 });
    const fresh = { ...item("new", "new text"), updatedAt: 3_000 };
    const mid = { ...item("mid", "mid text"), updatedAt: 2_000 };
    const stale = { ...item("old", "old text"), updatedAt: 1_000 };
    // Newest-first, as a backfill page delivers them.
    x.prepare(scope, [fresh, mid, stale]);
    await x.idle(scope);
    const hits = await x.search(scope, "text", [fresh, mid, stale], 3);
    const ids = hits.map((h) => h.id).sort();
    expect(ids).toEqual(["mid", "new"]);
  });

  test("untimestamped items past the cap break ties toward the later cache position", async () => {
    // Sources that publish no timestamp (MCP records) tie at 0. The cache holds entries oldest-first,
    // so a stable sort alone would pin the first-cached rows in the window and shut every newer record
    // out of dense recall forever.
    const x = new SemanticIndex(uniformEmbedder(), { maxItemsPerUser: 2, batchSize: 4 });
    // No updatedAt anywhere: cache order is the only recency signal.
    const items = [item("first", "first text"), item("second", "second text"), item("third", "third text")];
    x.prepare(scope, items);
    await x.idle(scope);
    const hits = await x.search(scope, "text", items, 3);
    const ids = hits.map((h) => h.id).sort();
    expect(ids).toEqual(["second", "third"]);
  });

  test("a tied eviction drops the out-of-window vector before an eligible one", async () => {
    // A poll reorders unchanged untimestamped records without re-embedding them. Filling the gap the
    // reorder opens must not evict a vector the window still covers: the next search would re-embed
    // the victim and evict another eligible vector in turn.
    const x = new SemanticIndex(uniformEmbedder(), { maxItemsPerUser: 2, batchSize: 4 });
    const a = item("a", "a text");
    const b = item("b", "b text");
    const c = item("c", "c text");
    // All untimestamped, embedded in cache order a, b, c: the cap drops a.
    x.prepare(scope, [a, b, c]);
    await x.idle(scope);
    // The poll's reorder puts c first and a back inside the window's reach: covered is b, a.
    const hits = await x.search(scope, "text", [c, a, b], 3);
    const ids = hits.map((h) => h.id).sort();
    expect(ids).toEqual(["a", "b"]);
    // The window is full after one search: no churn re-embedding the victim on the next.
    const again = await x.search(scope, "text", [c, a, b], 3);
    expect(again.map((h) => h.id).sort()).toEqual(["a", "b"]);
    expect(x.coverageOf(scope)).toBe(1);
  });

  test("the vector cap covers one newest window instead of churning the whole cache", async () => {
    const embedded: string[] = [];
    const embedder: Embedder = {
      id: "count",
      async embed(texts: string[]) {
        embedded.push(...texts);
        return texts.map(() => [1, 0]);
      },
    };
    const x = new SemanticIndex(embedder, { maxItemsPerUser: 1, batchSize: 1 });
    const items = [
      { ...item("old", "old text"), updatedAt: 1_000 },
      { ...item("new", "new text"), updatedAt: 2_000 },
    ];
    await x.search(scope, "new text", items, 1);
    await x.idle(scope);
    await x.search(scope, "new text", items, 1);
    await x.idle(scope);
    expect(embedded.filter((text) => text.includes("old text"))).toHaveLength(0);
    expect(embedded.filter((text) => text === "new\nnew text")).toHaveLength(1);
  });
  test("a pinned item keeps its dense lane while unpinned noise evicts", async () => {
    // Memory-fact-bearing items are the user's actual life; at the cap, noise must go first even
    // when the fact is the older content.
    const x = new SemanticIndex(uniformEmbedder(), { maxItemsPerUser: 2, batchSize: 4, pinned: () => ["fact"] });
    const fact = { ...item("fact", "the user's own record"), updatedAt: 1_000 };
    const n1 = { ...item("n1", "noise one"), updatedAt: 2_000 };
    const n2 = { ...item("n2", "noise two"), updatedAt: 3_000 };
    x.prepare(scope, [fact, n1, n2]);
    await x.idle(scope);
    const hits = await x.search(scope, "record", [fact, n1, n2], 3);
    const ids = hits.map((h) => h.id).sort();
    expect(ids).toContain("fact");
  });

  test("pinned items are a bounded rescue lane, never the whole window", async () => {
    const x = new SemanticIndex(uniformEmbedder(), {
      maxItemsPerUser: 4,
      batchSize: 8,
      pinned: () => ["p1", "p2", "p3"],
    });
    const items = [
      { ...item("p1", "pin one"), updatedAt: 1_000 },
      { ...item("p2", "pin two"), updatedAt: 2_000 },
      { ...item("p3", "pin three"), updatedAt: 3_000 },
      { ...item("n1", "noise one"), updatedAt: 4_000 },
      { ...item("n2", "noise two"), updatedAt: 5_000 },
      { ...item("n3", "noise three"), updatedAt: 6_000 },
    ];
    x.prepare(scope, items);
    await x.idle(scope);
    const hits = await x.search(scope, "text", items, 6);
    // Half the cap is the pin lane: the two newest pins rescue, and the two newest unpinned items keep seats.
    expect(hits.map((h) => h.id).sort()).toEqual(["n2", "n3", "p2", "p3"]);
  });

  test("eviction still makes progress when every entry is pinned", async () => {
    const x = new SemanticIndex(uniformEmbedder(), {
      maxItemsPerUser: 2,
      batchSize: 4,
      pinned: () => ["p1", "p2", "p3"],
    });
    const items = [
      { ...item("p1", "pin one"), updatedAt: 1_000 },
      { ...item("p2", "pin two"), updatedAt: 2_000 },
      { ...item("p3", "pin three"), updatedAt: 3_000 },
    ];
    x.prepare(scope, items);
    await x.idle(scope);
    expect(x.stats.evicted).toBe(1);
    const hits = await x.search(scope, "pin", items, 3);
    expect(hits.map((h) => h.id).sort()).toEqual(["p2", "p3"]);
    expect(x.coverageOf(scope)).toBe(1);
  });

  test("pins are scoped to the user they were extracted for", async () => {
    const x = new SemanticIndex(uniformEmbedder(), {
      maxItemsPerUser: 2,
      batchSize: 4,
      pinned: (s) => (s.userId === "u" ? ["fact"] : []),
    });
    const fact = { ...item("fact", "fact text"), updatedAt: 1_000 };
    const n1 = { ...item("n1", "noise one"), updatedAt: 2_000 };
    const n2 = { ...item("n2", "noise two"), updatedAt: 3_000 };
    const items = [fact, n1, n2];
    const other = { tenantId: "t", userId: "other" };
    x.prepare(scope, items);
    x.prepare(other, items);
    await x.idle(scope);
    await x.idle(other);
    expect((await x.search(scope, "text", items, 3)).map((h) => h.id).sort()).toEqual(["fact", "n2"]);
    expect((await x.search(other, "text", items, 3)).map((h) => h.id).sort()).toEqual(["n1", "n2"]);
  });

  test("a pinned oldest entry does not make tied eviction drop an eligible vector", async () => {
    // The pinned fallback keeps the same tie discipline as the primary scan: among equal timestamps an
    // excluded vector leaves before one the reordered window covers, or every search reopens the hole.
    const x = new SemanticIndex(uniformEmbedder(), { maxItemsPerUser: 3, batchSize: 4, pinned: () => ["p"] });
    const p = item("p", "p text");
    const a = item("a", "a text");
    const b = item("b", "b text");
    const c = item("c", "c text");
    x.prepare(scope, [p, a, b, c]);
    await x.idle(scope);
    // Initially the cap drops a and keeps p, b, c. The reorder puts a back in the window with p and b;
    // filling a must evict excluded c, not eligible b.
    const hits = await x.search(scope, "text", [c, a, b, p], 4);
    expect(hits.map((h) => h.id).sort()).toEqual(["a", "b", "p"]);
    expect(x.coverageOf(scope)).toBe(1);
    const again = await x.search(scope, "text", [c, a, b, p], 4);
    expect(again.map((h) => h.id).sort()).toEqual(["a", "b", "p"]);
    expect(x.coverageOf(scope)).toBe(1);
  });
});

describe("EmbeddingAdapter", () => {
  test("adaptVector applies x + x @ (U @ V)", () => {
    // dim 2, rank 1: U = [[1],[0]], V = [[0.5, 0]] means x @ U = x0 and delta = [0.5*x0, 0].
    const out = adaptVector([2, 3], [[1], [0]], [[0.5, 0]]);
    expect(out[0]).toBeCloseTo(3, 8);
    expect(out[1]).toBeCloseTo(3, 8);
    // Zero rows in U contribute nothing; the residual always keeps the base vector.
    expect(adaptVector([0, 4], [[1], [0]], [[0.5, 0]])).toEqual([0, 4]);
  });

  test("the index scores in the adapted space when one is given, the base space without", async () => {
    const embedder = new FakeEmbedder({
      fact: [0.8, 0.6],
      noise: [1, 0.05],
      query: [1, 0],
    });
    const live = [item("f", "fact"), item("n", "noise")];
    const base = new SemanticIndex(embedder, { batchSize: 2 });
    base.prepare(scope, live);
    await base.idle(scope);
    const baseHits = await base.search(scope, "query", live, 2);

    // An adapter that zeroes the first dimension's contribution and amplifies the second:
    // scores must move, which proves the transform is in the search path.
    const adapter: EmbeddingAdapter = {
      Uq: [[0], [2]],
      Vq: [[0, 1]],
      Ui: [[0], [2]],
      Vi: [[0, 1]],
    };
    const adapted = new SemanticIndex(embedder, { batchSize: 2, adapter });
    adapted.prepare(scope, live);
    await adapted.idle(scope);
    const hits = await adapted.search(scope, "query", live, 2);
    expect(hits.map((h) => h.id).sort()).toEqual(["f", "n"]);
    const baseScore = baseHits.find((h) => h.id === "f")!.score;
    const adaptedScore = hits.find((h) => h.id === "f")!.score;
    expect(adaptedScore).not.toBeCloseTo(baseScore, 2);
  });
});

describe("the upgrade fallback: pre-addressing judgments still reach addressed copies", () => {
  const legacyKey = (it: ContextItem): string =>
    createHash("sha256").update(it.title).update("\n").update(it.text).digest("hex").slice(0, 24);

  test("a judgment written under the pre-upgrade content-only key still weights the addressed copy", async () => {
    // The journal-replay pin: existing installs persisted judgments keyed on the plain content hash.
    // After the upgrade the item's digest carries addressing, and the old key is unrecoverable by
    // recompute — but lookup falls back to it, so reader corrections and verdicts survive.
    const addressed: ContextItem = { ...item("m1", "travel policy text"), meta: { to: "user@example.com" } };
    const judgments = new Map([[legacyKey(addressed), 0.6]]);
    const index = new SemanticIndex(uniformEmbedder(), {
      noiseWeight: (_s: Scope, hash: string) => judgments.get(hash),
    });
    index.prepare(scope, [addressed]);
    await index.idle(scope);
    expect(index.noiseWeightOf(scope, "m1")).toBe(0.6);
  });

  test("a per-copy judgment under the new key overrides the legacy one", async () => {
    const addressed: ContextItem = { ...item("m2", "travel policy text"), meta: { to: "user@example.com" } };
    const { contentDigest } = await import("./cards");
    const judgments = new Map([
      [legacyKey(addressed), 0.1],
      [contentDigest(addressed).slice(0, 24), 0.9],
    ]);
    const index = new SemanticIndex(uniformEmbedder(), {
      noiseWeight: (_s: Scope, hash: string) => judgments.get(hash),
    });
    index.prepare(scope, [addressed]);
    await index.idle(scope);
    expect(index.noiseWeightOf(scope, "m2")).toBe(0.9);
  });

  test("an item outside the dense window — never embedded — still resolves its noise judgment", async () => {
    // The measured root cause of the multi-day live anomaly: file-ingested items carry mtime as their
    // timestamp, and the adversarial fixtures' mtimes made them the corpus's oldest — outside the
    // newest-first dense window, never embedded, so noiseWeightOf returned 1 forever and verdicts at
    // 0.02 never demoted anything. The judgment binds content, not geometry: resolution must not
    // depend on the item ever entering the embedding window.
    const target = item("old1", "ancient noise the reader already judged");
    const judgments = new Map([[legacyKey(target), 0.02]]);
    const index = new SemanticIndex(uniformEmbedder(), {
      noiseWeight: (_s: Scope, hash: string) => judgments.get(hash),
    });
    index.prepare(scope, [target]);
    // Deliberately no idle() and no search: nothing embeds, entries stay empty — the resolution is
    // the corpus-wide hash walk or it is nothing.
    expect(index.noiseWeightOf(scope, "old1")).toBe(0.02);
  });

  test("an unaddressed item keeps the one key it always had — no fallback needed", async () => {
    const plain = item("p1", "plain text");
    const { contentDigest } = await import("./cards");
    expect(contentDigest(plain).slice(0, 24)).toBe(legacyKey(plain));
  });

  test("a failed backfill batch requeues, halves its width, and completes when the endpoint recovers", async () => {
    // Measured live on the XL corpus: a 16-wide batch at 50s+ on a contended CPU embedder dies at the client
    // timeout every time; dropping the queue froze boot-scale coverage exactly where it stood. The items must
    // go back, the width must shrink to what the endpoint can answer, and recovery must complete the backlog.
    let down = true;
    const widths: number[] = [];
    const embedder: Embedder = {
      id: "flaky",
      async embed(texts: string[]) {
        widths.push(texts.length);
        if (down) throw new Error("timeout");
        return texts.map(() => [1, 0]);
      },
    };
    const index = new SemanticIndex(embedder, { batchSize: 2, retryMs: 5 });
    const live = [1, 2, 3, 4].map((n) => item(`i${n}`, `text ${n}`));
    index.prepare(scope, live);
    await new Promise((r) => setTimeout(r, 60));
    expect(index.stats.embedded).toBe(0);
    expect(widths[0]).toBe(2);
    down = false;
    await index.idle(scope);
    // recovery completes every item — nothing was dropped — through narrower batches
    expect(index.stats.embedded).toBe(4);
    expect(widths).toContain(1);
  });
});
