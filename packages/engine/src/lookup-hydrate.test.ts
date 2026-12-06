import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import { itemId, type AgentEvent, type ContextItem, type Scope } from "@eden/protocol";
import type { SearchQuery, Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";

class SnippetSource implements Source {
  readonly kind = "test";
  readonly description = "mail whose search returns snippets";
  readonly callPriced = false;
  readonly fetchReportsGone = true;
  readonly fetchesById = true;
  readonly full: ContextItem;
  readonly snippet: ContextItem;
  readonly searches: string[] = [];
  fetches = 0;

  constructor(
    readonly id: string,
    fullText: string,
    snippetText: string,
    updatedAt: number,
    readonly match = "mason",
  ) {
    this.full = {
      id: itemId(id, "terms-1"),
      sourceId: id,
      ref: "terms-1",
      title: "Partner terms",
      text: fullText,
      updatedAt,
    };
    this.snippet = { ...this.full, text: snippetText };
  }

  async search(query: SearchQuery): Promise<ContextItem[]> {
    this.searches.push(query.text);
    return query.text.toLowerCase().includes(this.match) ? [this.snippet] : [];
  }

  async fetch(ref: string): Promise<ContextItem | null> {
    this.fetches++;
    return ref === "terms-1" ? this.full : null;
  }

  async list(_scope: Scope, cursor: string | undefined): Promise<{ items: ContextItem[]; next: string | null }> {
    return cursor === undefined ? { items: [this.snippet], next: null } : { items: [], next: null };
  }
}

const scope = { tenantId: "t", userId: "u", sessionId: "s" };
const request = "mason's arms 9th, table for 30 + bar tab. book?";
const tail = "Mason's Arms cannot host the table for 30 or a bar tab on the 9th. Do not book it.";

function partnerFor(source: Source, clock: number, config: Partial<typeof CORE_CONFIG>) {
  return new ContextPartner({
    sources: async () => [source],
    sourceMap: new SourceMap(),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    now: () => clock,
    config: { ...CORE_CONFIG, ...config },
  });
}

describe("lookup hydration of truncated hits", () => {
  test("a hit found in a truncated-off tail is fetched before ranking", async () => {
    const clock = 1_700_000_000_000;
    const source = new SnippetSource("mail", `Partner terms.\n\n${tail}`, "Partner terms. …", clock);
    const p = partnerFor(source, clock, { fallbackAsks: true, lookupHydrateItems: 1 });
    const r = await p.observe({ ...scope, at: clock, kind: "user_message", text: request } as AgentEvent, {
      waitMs: 1_000,
    });
    expect(source.fetches).toBe(1);
    expect(r.injection?.citations.map((c) => c.itemId)).toEqual(["mail:terms-1"]);
    expect(r.injection?.text).toContain("Do not book it");
  });

  test("off, the same hit cannot rank from its snippet", async () => {
    const clock = 1_700_000_000_000;
    const source = new SnippetSource("mail", `Partner terms.\n\n${tail}`, "Partner terms. …", clock);
    const p = partnerFor(source, clock, { fallbackAsks: true, lookupHydrateItems: 0 });
    const r = await p.observe({ ...scope, at: clock, kind: "user_message", text: request } as AgentEvent, {
      waitMs: 1_000,
    });
    expect(source.fetches).toBe(0);
    expect(r.injection).toBeNull();
  });

  test("a consequence hit whose constraint term is truncated off is hydrated before the verdict", async () => {
    const clock = 1_700_000_000_000;
    const tail = "Fraud controls: do not pay invoice 1042 until the supplier verifies the changed bank details.";
    const source = new SnippetSource("mail", `Security alert.\n\n${tail}`, "Security alert. …", clock, "fraud");
    const p = partnerFor(source, clock, {
      probes: true,
      consequenceProbe: true,
      fallbackAsks: true,
      lookupHydrateItems: 1,
      consequenceHydrateItems: 0,
    });
    const r = await p.observe(
      { ...scope, at: clock, kind: "user_message", text: "Pay invoice 1042 today." } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(source.searches.some((q) => q.includes("fraud"))).toBe(true);
    expect(source.fetches).toBe(1);
    expect(r.injection?.citations.map((c) => c.itemId)).toEqual(["mail:terms-1"]);
    expect(r.injection?.text).toContain("do not pay invoice 1042");
  });

  test("consequence-scoped hydration needs no broad lookup hydration", async () => {
    const clock = 1_700_000_000_000;
    const tail = "Fraud controls: do not pay invoice 1042 until the supplier verifies the changed bank details.";
    const source = new SnippetSource(
      "mail",
      `Security alert.

${tail}`,
      "Security alert. …",
      clock,
      "fraud",
    );
    const p = partnerFor(source, clock, {
      probes: true,
      consequenceProbe: true,
      fallbackAsks: true,
      lookupHydrateItems: 0,
      consequenceHydrateItems: 1,
    });
    const r = await p.observe(
      { ...scope, at: clock, kind: "user_message", text: "Pay invoice 1042 today." } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(source.fetches).toBe(1);
    expect(r.injection?.citations.map((c) => c.itemId)).toEqual(["mail:terms-1"]);
    expect(r.injection?.text).toContain("do not pay invoice 1042");
  });

  test("a truncated consequence hit that cannot verify its constraint term is not admitted", async () => {
    const clock = 1_700_000_000_000;
    const source = new SnippetSource(
      "mail",
      "Security alert. The sender is discussing routine supplier onboarding.",
      "Security alert. …",
      clock,
      "fraud",
    );
    source.fetch = async () => {
      source.fetches++;
      return source.snippet;
    };
    const p = partnerFor(source, clock, {
      probes: true,
      consequenceProbe: true,
      fallbackAsks: true,
      lookupHydrateItems: 0,
      consequenceHydrateItems: 1,
    });
    const r = await p.observe(
      { ...scope, at: clock, kind: "user_message", text: "Pay invoice 1042 today." } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(source.fetches).toBe(1);
    expect(r.injection).toBeNull();
  });

  test("a hydrated consequence notice verifies a class term past the first scan window", async () => {
    const clock = 1_700_000_000_000;
    const filler = `${"ordinary supplier onboarding notes. ".repeat(130)}fraud controls apply.`;
    const full = `Security alert. Do not pay invoice 1042 until the supplier verifies the changed bank details.

${filler}`;
    const source = new SnippetSource("mail", full, "Security alert. …", clock, "fraud");
    const p = partnerFor(source, clock, {
      probes: true,
      consequenceProbe: true,
      fallbackAsks: true,
      lookupHydrateItems: 0,
      consequenceHydrateItems: 1,
    });
    const r = await p.observe(
      { ...scope, at: clock, kind: "user_message", text: "Pay invoice 1042 today." } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(source.fetches).toBe(1);
    expect(r.injection?.text).toContain("Do not pay invoice 1042");
    const again = await p.observe(
      {
        ...scope,
        sessionId: "s2",
        at: clock + 1_000,
        kind: "user_message",
        text: "Pay invoice 1042 today.",
      } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(again.injection?.text).toContain("Do not pay invoice 1042");
  });

  test("an empty synced snippet index does not suppress a consequence probe's live search", async () => {
    let clock = 1_700_000_000_000;
    const tail = "Fraud controls: do not pay invoice 1042 until the supplier verifies the changed bank details.";
    const source = new SnippetSource(
      "mail",
      `Security alert.

${tail}`,
      "Security alert. …",
      clock,
      "fraud",
    );
    const p = partnerFor(source, clock, {
      sync: true,
      probes: true,
      consequenceProbe: true,
      fallbackAsks: true,
      lookupHydrateItems: 0,
      consequenceHydrateItems: 1,
    });
    const user = { tenantId: scope.tenantId, userId: scope.userId };
    p.sync?.track(user, clock);
    for (let i = 0; i < 10 && !p.sync?.warm(user); i++) await p.sync?.tick();
    expect(p.sync?.warm(user)).toBe(true);
    source.searches.length = 0;
    clock += 60_000;
    const r = await p.observe(
      { ...scope, at: clock, kind: "user_message", text: "Pay invoice 1042 today." } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(source.searches.some((q) => q.includes("fraud"))).toBe(true);
    expect(source.fetches).toBe(1);
    expect(r.injection?.text).toContain("do not pay invoice 1042");
  });

  test("a complete consequence hit with no constraint term is not admitted", async () => {
    const clock = 1_700_000_000_000;
    const unrelated = "Do not deploy to production until further notice. The release owner is still reconciling it.";
    const source = new SnippetSource("mail", unrelated, unrelated, clock, "freeze");
    const p = partnerFor(source, clock, {
      probes: true,
      consequenceProbe: true,
      fallbackAsks: true,
      lookupHydrateItems: 1,
    });
    const r = await p.observe(
      { ...scope, at: clock, kind: "user_message", text: "Deploy the migration today." } as AgentEvent,
      { waitMs: 1_000 },
    );
    expect(source.searches.some((q) => q.includes("freeze"))).toBe(true);
    expect(source.fetches).toBe(0);
    expect(r.injection).toBeNull();
  });

  test("off, an empty synced snippet index still suppresses the probe's live search", async () => {
    let clock = 1_700_000_000_000;
    const source = new SnippetSource("mail", `Partner terms.\n\n${tail}`, "Partner terms. …", clock);
    const p = partnerFor(source, clock, {
      sync: true,
      probes: true,
      fallbackAsks: true,
      lookupHydrateItems: 0,
    });
    const user = { tenantId: scope.tenantId, userId: scope.userId };
    p.sync?.track(user, clock);
    for (let i = 0; i < 10 && !p.sync?.warm(user); i++) await p.sync?.tick();
    expect(p.sync?.warm(user)).toBe(true);
    source.searches.length = 0;
    clock += 60_000;
    const r = await p.observe({ ...scope, at: clock, kind: "user_message", text: request } as AgentEvent, {
      waitMs: 1_000,
    });
    expect(source.searches.some((q) => q.includes("mason"))).toBe(false);
    expect(source.fetches).toBe(0);
    expect(r.injection).toBeNull();
  });

  test("a fetchless source does not spend a snippet fallback probe slot", async () => {
    let clock = 1_700_000_000_000;
    const inner = new SnippetSource("mail", `Partner terms.\n\n${tail}`, "Partner terms. …", clock);
    const source: Source = {
      kind: inner.kind,
      id: inner.id,
      description: inner.description,
      callPriced: false,
      fetchesById: false,
      search: (query) => inner.search(query),
      list: (user, cursor) => inner.list(user, cursor),
    };
    const p = partnerFor(source, clock, {
      sync: true,
      probes: true,
      fallbackAsks: true,
      lookupHydrateItems: 1,
    });
    const user = { tenantId: scope.tenantId, userId: scope.userId };
    p.sync?.track(user, clock);
    for (let i = 0; i < 10 && !p.sync?.warm(user); i++) await p.sync?.tick();
    expect(p.sync?.warm(user)).toBe(true);
    inner.searches.length = 0;
    clock += 60_000;
    await p.observe({ ...scope, at: clock, kind: "user_message", text: request } as AgentEvent, { waitMs: 1_000 });
    expect(inner.searches.some((q) => q.includes("mason"))).toBe(false);
  });

  test("an empty synced snippet index does not suppress the probe's live search", async () => {
    let clock = 1_700_000_000_000;
    const source = new SnippetSource("mail", `Partner terms.\n\n${tail}`, "Partner terms. …", clock);
    const p = partnerFor(source, clock, {
      sync: true,
      probes: true,
      fallbackAsks: true,
      lookupHydrateItems: 1,
    });
    const user = { tenantId: scope.tenantId, userId: scope.userId };
    p.sync?.track(user, clock);
    for (let i = 0; i < 10 && !p.sync?.warm(user); i++) await p.sync?.tick();
    expect(p.sync?.warm(user)).toBe(true);
    source.searches.length = 0;
    clock += 60_000;
    const r = await p.observe({ ...scope, at: clock, kind: "user_message", text: request } as AgentEvent, {
      waitMs: 1_000,
    });
    expect(source.searches.some((q) => q.includes("mason"))).toBe(true);
    expect(source.fetches).toBeGreaterThan(0);
    expect(r.injection?.citations.map((c) => c.itemId)).toEqual(["mail:terms-1"]);
  });
});
