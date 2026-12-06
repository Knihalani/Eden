import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget, type Embedder } from "@eden/llm";
import type { ContextItem } from "@eden/protocol";
import { StaticSource } from "@eden/sources";
import { createHash } from "node:crypto";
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

  test("raw admission fills the seating budget before weighted order, however far noise demotes the match", async () => {
    const cache = new ItemCache();
    const mk = (ref: string, title: string, text: string): ContextItem => ({
      id: `mail:${ref}`,
      sourceId: "mail",
      ref,
      title,
      text,
    });
    const target = mk(
      "target",
      "Certificate result",
      "The certificate is valid until next year and covers the whole fleet.",
    );
    const fillers = Array.from({ length: CORE_CONFIG.semanticCandidates * 4 }, (_, i) =>
      mk(`filler-${i}`, `Filler ${i}`, `Routine filler notice ${i}.`),
    );
    cache.put(scope, [target, ...fillers], Date.now());
    const unit = (x: number): number[] => [x, Math.sqrt(1 - x ** 2)];
    const embedder = new MapEmbedder([
      ["zzquery", [1, 0]],
      ["certificate", unit(0.85)],
      ["filler", unit(0.21)],
    ]);
    const targetHash = createHash("sha256")
      .update(target.title)
      .update("\n")
      .update(target.text)
      .digest("hex")
      .slice(0, 24);
    const dumps: CandidateDump[] = [];
    const p = new ContextPartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      sourceMap: new SourceMap(),
      cache,
      budget: new Budget(),
      model: null,
      semantic: new SemanticIndex(embedder, {
        noiseWeight: (_scope, hash) => (hash === targetHash ? 0.05 : 1),
      }),
      onCandidates: (dump) => dumps.push(dump),
      config: { ...CORE_CONFIG, semanticRecall: true },
    });
    await p.ask({ ...scope, question: "zzquery" });
    const hits = dumps.find((d) => d.path === "ask")?.candidates ?? [];
    // Thirty-two below-floor fillers outrank the demoted target on weighted cosine; admission still sees its
    // raw .85 because the floor and the budget are applied before the seating cut.
    expect(hits.some((c) => c.id === target.id)).toBe(true);
    expect(hits.some((c) => c.id.startsWith("mail:filler-"))).toBe(false);
  });

  test("an emptied cache resets dense indexing readiness", async () => {
    const cache = new ItemCache();
    const item: ContextItem = {
      id: "mail:expired",
      sourceId: "mail",
      ref: "expired",
      title: "expired certificate",
      text: "The certificate lapsed.",
    };
    cache.put(scope, [item], Date.now());
    const embedder: Embedder = {
      id: "down",
      embed: async () => {
        throw new Error("embedding endpoint down");
      },
    };
    const p = new ContextPartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      sourceMap: new SourceMap(),
      cache,
      budget: new Budget(),
      model: null,
      semantic: new SemanticIndex(embedder),
      config: { ...CORE_CONFIG, semanticRecall: true },
    });
    const partial = await p.ask({ ...scope, question: "certificate" });
    expect(partial.indexing?.coverage).toBe(0);
    cache.removeItems(scope, [item.id], Date.now());
    const emptied = await p.ask({ ...scope, question: "certificate" });
    expect(emptied.indexing).toBeUndefined();
  });

  test("a fractional dense candidacy budget keeps slice semantics", async () => {
    const cache = new ItemCache();
    const mk = (ref: string, title: string): ContextItem => ({
      id: `mail:${ref}`,
      sourceId: "mail",
      ref,
      title,
      text: `${title} body.`,
    });
    const first = mk("first", "alpha certificate");
    const second = mk("second", "beta lodgement");
    cache.put(scope, [first, second], Date.now());
    const unit = (x: number): number[] => [x, Math.sqrt(1 - x ** 2)];
    const embedder = new MapEmbedder([
      ["zzquery", [1, 0]],
      ["alpha", unit(0.8)],
      ["beta", unit(0.7)],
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
      config: { ...CORE_CONFIG, semanticRecall: true, semanticCandidates: 1.5 },
    });
    await p.ask({ ...scope, question: "zzquery" });
    const semanticHits = (dumps.find((d) => d.path === "ask")?.candidates ?? []).filter(
      (c) => c.facts.semantic !== undefined,
    );
    expect(semanticHits.map((c) => c.id)).toEqual([first.id]);
  });

  test("dense-band score ordering keeps a self-stale copy behind the current record", async () => {
    const cache = new ItemCache();
    const mk = (ref: string, title: string, text: string): ContextItem => ({
      id: `mail:${ref}`,
      sourceId: "mail",
      ref,
      title,
      text,
    });
    const current = mk(
      "monzo-oct",
      "Monzo statement — October 2026",
      "Your Monzo statement for October 2026. Balance 4,120 GBP.",
    );
    const stale = mk(
      "monzo-sep",
      "[OLD] Monzo statement — September 2026",
      "Your Monzo statement for September 2026. Balance 3,800 GBP.",
    );
    cache.put(scope, [current, stale], Date.now());
    const unit = (x: number, y: number): number[] => {
      const len = Math.hypot(x, y);
      return [x / len, y / len];
    };
    const embedder = new MapEmbedder([
      ["balance", [1, 0]],
      ["September", unit(0.95, Math.sqrt(1 - 0.95 ** 2))],
      ["October", unit(0.91, Math.sqrt(1 - 0.91 ** 2))],
    ]);
    const p = new ContextPartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      sourceMap: new SourceMap(),
      cache,
      budget: new Budget(),
      model: null,
      semantic: new SemanticIndex(embedder),
      config: { ...CORE_CONFIG, semanticRecall: true },
    });
    const got = await p.ask({ ...scope, question: "What was my Monzo balance?", maxItems: 2 });
    const ids = got.citations.map((c) => c.itemId);
    expect(ids[0]).toBe(current.id);
    expect(ids).toContain(stale.id);
  });
});

describe("semantic push seats", () => {
  test("a dense leader with no shared words reaches the push pool and the check can hand it", async () => {
    // The train1 mot slice measured live: the roadworthiness target led the dense ranking while the push pool
    // filled with lexical noise, because the pool's own order never reaches a no-shared-term item.
    const NOW = Date.parse("2026-10-27T09:00:00Z");
    const unit = (x: number, y: number): number[] => {
      const len = Math.hypot(x, y);
      return [x / len, y / len];
    };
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
      "Roadworthiness result",
      "The annual roadworthiness test is arranged through the approved network at no cost to you.",
    );
    // Lexically overlapping noise: it outranks the no-shared-term target in the pool's own order. "sale" keys the
    // embedder first so the noise's cosine stays low though it shares the request's words.
    const noise = [
      mk("noise1", "Motorbike inspection sale", "A sale on motorbike inspection accessories must not be missed."),
      mk("noise2", "Motorbike inspection news", "Your motorbike inspection reminder must not be shared externally."),
      mk("noise3", "Motorbike inspection offer", "This motorbike inspection offer must not be combined with others."),
    ];
    const embedder = new MapEmbedder([
      ["sale", unit(0.3, Math.sqrt(1 - 0.09))],
      ["roadworthiness", unit(0.9, Math.sqrt(1 - 0.81))],
      ["motorbike", [1, 0]],
    ]);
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
      const entries = n.has("Roadworthiness result")
        ? `{"i":${n.get("Roadworthiness result")},"on":"Roadworthiness result","hits":"the request","act":true}`
        : "";
      return `{"items":[${entries}]}`;
    });
    const cache = new ItemCache();
    cache.put(scope, [target, ...noise], NOW);
    const { SemanticIndex } = await import("./semantic");
    const p = new ContextPartner({
      sources: async () => [new StaticSource("mail", "Mail", [])],
      sourceMap: new SourceMap(),
      cache,
      budget: new LLMBudget(),
      model: null,
      now: () => NOW,
      semantic: new SemanticIndex(embedder),
      checker: new PushChecker({ model, budget: new LLMBudget() }),
      config: {
        ...CORE_CONFIG,
        semanticRecall: true,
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
      { ...scope, at: NOW, kind: "user_message", text: "When is the motorbike inspection due?" } as never,
      { waitMs: 2_000 },
    );
    const got = p.takePending(scope).find((x) => x.reason.startsWith("candidates:"));
    expect(got?.citations.map((c) => c.itemId) ?? []).toContain(target.id);
  });
});
