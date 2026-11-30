import { describe, expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import { itemId, type ContextItem, type Scope } from "@eden/protocol";
import type { SearchQuery, Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { CardEnricher, cardHydrationRank, type CardMaker } from "./cards";
import { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";

class SnippetSource implements Source {
  readonly kind = "test";
  readonly description = "mail whose listings return snippets";
  readonly callPriced = false;
  readonly fetchReportsGone = true;
  readonly fetchesById = true;
  readonly full: ContextItem;
  readonly snippet: ContextItem;
  fetches = 0;

  constructor(fullText: string, snippetText: string, updatedAt: number) {
    this.full = {
      id: itemId("mail", "terms-1"),
      sourceId: "mail",
      ref: "terms-1",
      title: "Partner terms",
      text: fullText,
      updatedAt,
    };
    this.snippet = { ...this.full, text: snippetText };
  }

  readonly id = "mail";

  async search(_query: SearchQuery): Promise<ContextItem[]> {
    return [];
  }

  async fetch(ref: string): Promise<ContextItem | null> {
    this.fetches++;
    return ref === "terms-1" ? this.full : null;
  }

  async list(_scope: Scope, cursor: string | undefined): Promise<{ items: ContextItem[]; next: string | null }> {
    return cursor === undefined ? { items: [this.snippet], next: null } : { items: [], next: null };
  }
}

const scope = { tenantId: "t", userId: "u" };
const tail = "Mason's Arms cannot host the table for 30 or a bar tab on the 9th. Do not book it.";

function setup(clock: number, cardHydrateItems: number) {
  const source = new SnippetSource(`Partner terms.\n\n${tail}`, "Partner terms. …", clock);
  const seen: ContextItem[] = [];
  const maker: CardMaker = {
    async make(items) {
      seen.push(...items);
      return { cards: items.map(() => null), costUsd: 0 };
    },
  };
  const cards = new CardEnricher({ maker, budget: new Budget(), now: () => clock }, { batch: 1 });
  const partner = new ContextPartner({
    sources: async () => [source],
    sourceMap: new SourceMap(),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    cards,
    now: () => clock,
    config: { ...CORE_CONFIG, sync: true, cards: true, cardHydrateItems },
  });
  return { source, seen, cards, partner };
}

describe("background card hydration", () => {
  test("a constraint-like truncated sync item is re-read before extraction", async () => {
    const clock = 1_700_000_000_000;
    const { source, seen, cards, partner } = setup(clock, 1);
    partner.sync!.track(scope, clock);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    await cards.idle();
    expect(source.fetches).toBe(1);
    expect(seen.map((item) => item.text)).toEqual([`Partner terms.\n\n${tail}`]);
  });

  test("off, the same snippet is not re-read and the prefilter drops it", async () => {
    const clock = 1_700_000_000_000;
    const { source, seen, cards, partner } = setup(clock, 0);
    partner.sync!.track(scope, clock);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    await cards.idle();
    expect(source.fetches).toBe(0);
    expect(seen).toEqual([]);
  });

  test("constraint-worded truncated titles rank ahead of strict body matches", () => {
    const clock = 1_700_000_000_000;
    const base = {
      id: "mail:x",
      sourceId: "mail",
      ref: "x",
      text: "No constraint cue here. …",
      updatedAt: clock,
    };
    expect(cardHydrationRank({ ...base, title: "Partner terms" })).toBe(3);
    expect(cardHydrationRank({ ...base, title: "Update", text: "Deadline soon. …" })).toBe(2);
    expect(cardHydrationRank({ ...base, title: "Update", text: "The requirement is below. …" })).toBe(1);
    expect(cardHydrationRank({ ...base, title: "Update" })).toBe(0);
  });
});
