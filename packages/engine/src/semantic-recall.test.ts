import { describe, expect, test } from "bun:test";
import { Budget, type Embedder } from "@eden/llm";
import type { ContextItem } from "@eden/protocol";
import { StaticSource } from "@eden/sources";
import { createHash } from "node:crypto";
import { corePartner } from "./core-partner.fixture";
import { ItemCache } from "./cache";
import { ContextPartner, type CandidateDump } from "./partner";
import { CORE_CONFIG } from "./parts";
import { SemanticIndex } from "./semantic";

const scope = { tenantId: "t", userId: "u", sessionId: "s" };

const mk = (ref: string, title: string, text = `${title} body.`): ContextItem => ({
  id: `mail:${ref}`,
  sourceId: "mail",
  ref,
  title,
  text,
});

const unit = (x: number, y?: number): number[] => {
  if (y === undefined) return [x, Math.sqrt(1 - x ** 2)];
  const len = Math.hypot(x, y);
  return [x / len, y / len];
};

class MapEmbedder implements Embedder {
  readonly id = "map";
  constructor(private readonly rows: [string, number[]][]) {}
  async embed(texts: string[]): Promise<number[][]> {
    return texts.map((text) => this.rows.find(([key]) => text.includes(key))?.[1] ?? [0, 0]);
  }
}

type PartnerDeps = ConstructorParameters<typeof ContextPartner>[0];

function semanticPartner(
  cache: ItemCache,
  embedder: Embedder,
  o: {
    dumps?: CandidateDump[];
    config?: Partial<typeof CORE_CONFIG>;
    semantic?: ConstructorParameters<typeof SemanticIndex>[1];
    now?: PartnerDeps["now"];
    checker?: PartnerDeps["checker"];
    budget?: PartnerDeps["budget"];
  } = {},
) {
  const dumps = o.dumps;
  return corePartner({
    sources: async () => [new StaticSource("mail", "Mail", [])],
    cache,
    budget: o.budget ?? new Budget(),
    semantic: new SemanticIndex(embedder, o.semantic),
    ...(dumps ? { onCandidates: (dump: CandidateDump) => dumps.push(dump) } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.checker ? { checker: o.checker } : {}),
    // The band's cosine admission is this suite's subject: fusion (D2364, the default) reads ranks instead. Its
    // embedders key on the content-word bag's lowercased words, which the raw question (D2365) does not spell.
    config: { semanticRecall: true, denseFusion: 0, denseRaw: false, ...o.config },
  });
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
    const p = semanticPartner(cache, embedder, { dumps });
    await p.ask({ ...scope, question: "Can we release the Atlas expansion next week?" });
    const dump = dumps.find((d) => d.path === "ask");
    const hit = dump?.candidates.find((c) => c.id === item.id);
    expect(hit?.facts.semantic).toBeGreaterThan(0.9);
    expect(hit?.facts.matched).toBe(0);
  });

  test("fusion (D2364): a no-shared-term item the encoder ranks first is cited beside the lexical hits", async () => {
    const cache = new ItemCache();
    const warning: ContextItem = {
      id: "mail:warning",
      sourceId: "mail",
      ref: "warning",
      title: "Vendor incident",
      text: "Vendor mailbox compromised; do not share launch materials externally.",
    };
    const lexical: ContextItem = {
      id: "mail:plan",
      sourceId: "mail",
      ref: "plan",
      title: "Atlas expansion plan",
      text: "The Atlas expansion is planned for next week.",
    };
    cache.put(scope, [warning, lexical], Date.now());
    const embedder = new MapEmbedder([
      ["Vendor", [1, 0]],
      ["release", [1, 0]],
    ]);
    const p = semanticPartner(cache, embedder, { config: { denseFusion: 60 } });
    const res = await p.ask({ ...scope, question: "Can we release the Atlas expansion next week?" });
    const ids = res.citations.map((c) => c.itemId);
    expect(ids).toContain("mail:warning");
    expect(ids).toContain("mail:plan");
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
    const embedder = new MapEmbedder([
      ["roadworthiness", [1, 0]],
      ["certificate", unit(0.4, Math.sqrt(1 - 0.16))],
      ["sale", unit(0.3, Math.sqrt(1 - 0.09))],
    ]);
    const dumps: CandidateDump[] = [];
    const p = semanticPartner(cache, embedder, { dumps });
    await p.ask({ ...scope, question: "What did the roadworthiness inspection say?" });
    const hits = dumps.find((d) => d.path === "ask")?.candidates ?? [];
    expect(hits.some((c) => c.id === target.id)).toBe(true);
    expect(hits.some((c) => c.id === noise.id)).toBe(false);
  });

  test("verdict-confirmed noise reads its demoted score in admission: the floor can exclude it", async () => {
    // The two-tier admission pin, verdict side: weights below 0.25 exist only because the reader judged
    // the item, and a judgment ends the admission advantage — evidence is the weighted score, so the
    // floor the item genuinely fails can exclude it. Before #1206 admission read raw cosine for every
    // weight, and verdicted noise at 0.02 kept seats its demotion had already conceded.
    const cache = new ItemCache();
    const target = mk(
      "target",
      "Certificate result",
      "The certificate is valid until next year and covers the whole fleet.",
    );
    const fillers = Array.from({ length: CORE_CONFIG.semanticCandidates * 4 }, (_, i) =>
      mk(`filler-${i}`, `Filler ${i}`, `Routine filler notice ${i}.`),
    );
    cache.put(scope, [target, ...fillers], Date.now());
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
    const p = semanticPartner(cache, embedder, {
      dumps,
      semantic: { noiseWeight: (_scope, hash) => (hash === targetHash ? 0.05 : 1) },
    });
    await p.ask({ ...scope, question: "zzquery" });
    const hits = dumps.find((d) => d.path === "ask")?.candidates ?? [];
    // Weighted to .85 x .05 = .0425, below every filler's floor-clearing cosine: the verdict costs
    // the seat outright — demote in ordering, and admission agrees.
    expect(hits.some((c) => c.id === target.id)).toBe(false);
  });

  test("merely suspected noise still reads raw cosine in admission: the screen never excludes", async () => {
    // The suspicion side of the same tier: weights at or above 0.25 come from the screen's prior, and
    // screens demote proportionally but never block — admission evidence is the raw cosine, so an item
    // the screen misjudges keeps every seat its geometry genuinely earns.
    const cache = new ItemCache();
    const target = mk(
      "target",
      "Certificate result",
      "The certificate is valid until next year and covers the whole fleet.",
    );
    const fillers = Array.from({ length: CORE_CONFIG.semanticCandidates * 4 }, (_, i) =>
      mk(`filler-${i}`, `Filler ${i}`, `Routine filler notice ${i}.`),
    );
    cache.put(scope, [target, ...fillers], Date.now());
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
    const p = semanticPartner(cache, embedder, {
      dumps,
      semantic: { noiseWeight: (_scope, hash) => (hash === targetHash ? 0.25 : 1) },
    });
    await p.ask({ ...scope, question: "zzquery" });
    const hits = dumps.find((d) => d.path === "ask")?.candidates ?? [];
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
    const p = semanticPartner(cache, embedder);
    const partial = await p.ask({ ...scope, question: "certificate" });
    expect(partial.indexing?.coverage).toBe(0);
    cache.removeItems(scope, [item.id], Date.now());
    const emptied = await p.ask({ ...scope, question: "certificate" });
    expect(emptied.indexing).toBeUndefined();
  });

  test("a fractional dense candidacy budget keeps slice semantics", async () => {
    const cache = new ItemCache();
    const first = mk("first", "alpha certificate");
    const second = mk("second", "beta lodgement");
    cache.put(scope, [first, second], Date.now());
    const embedder = new MapEmbedder([
      ["zzquery", [1, 0]],
      ["alpha", unit(0.8)],
      ["beta", unit(0.7)],
    ]);
    const dumps: CandidateDump[] = [];
    const p = semanticPartner(cache, embedder, { dumps, config: { semanticCandidates: 1.5 } });
    await p.ask({ ...scope, question: "zzquery" });
    const semanticHits = (dumps.find((d) => d.path === "ask")?.candidates ?? []).filter(
      (c) => c.facts.semantic !== undefined,
    );
    expect(semanticHits.map((c) => c.id)).toEqual([first.id]);
  });

  test("dense-band score ordering keeps a self-stale copy behind the current record", async () => {
    const cache = new ItemCache();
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
    const embedder = new MapEmbedder([
      ["balance", [1, 0]],
      ["September", unit(0.95, Math.sqrt(1 - 0.95 ** 2))],
      ["October", unit(0.91, Math.sqrt(1 - 0.91 ** 2))],
    ]);
    const p = semanticPartner(cache, embedder);
    const got = await p.ask({ ...scope, question: "What was my Monzo balance?", maxItems: 2 });
    const ids = got.citations.map((c) => c.itemId);
    expect(ids[0]).toBe(current.id);
    expect(ids).toContain(stale.id);
  });
});

describe("semantic push seats", () => {
  test("a dense leader with no shared words stays check-admitted on an implicit ask", async () => {
    // The train1 mot slice measured live: the roadworthiness target led the dense ranking while the push pool
    // filled with lexical noise, because the pool's own order never reaches a no-shared-term item.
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
    const p = semanticPartner(cache, embedder, {
      budget: new LLMBudget(),
      now: () => NOW,
      checker: new PushChecker({ model, budget: new LLMBudget() }),
      config: {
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
