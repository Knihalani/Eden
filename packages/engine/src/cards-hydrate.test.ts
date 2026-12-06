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
  fetchGate: Promise<void> | null = null;
  onSearch: (() => void | Promise<void>) | null = null;
  searchFull = false;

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

  async search(query: SearchQuery): Promise<ContextItem[]> {
    await this.onSearch?.();
    const words = query.text.toLowerCase().split(/\W+/).filter(Boolean);
    const item = this.searchFull ? this.full : this.snippet;
    const text = `${item.title} ${item.text}`.toLowerCase();
    return words.some((word) => text.includes(word)) ? [item] : [];
  }

  async fetch(ref: string): Promise<ContextItem | null> {
    this.fetches++;
    if (this.fetchGate) await this.fetchGate;
    return ref === "terms-1" ? this.full : null;
  }

  async list(_scope: Scope, cursor: string | undefined): Promise<{ items: ContextItem[]; next: string | null }> {
    return cursor === undefined ? { items: [this.snippet], next: null } : { items: [], next: null };
  }
}

const scope = { tenantId: "t", userId: "u" };
const tail = "Mason's Arms cannot host the table for 30 or a bar tab on the 9th. Do not book it.";
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const until = async (cond: () => boolean, turns = 1_000) => {
  for (let n = 0; !cond(); n++) {
    if (n >= turns) throw new Error("condition never held");
    await tick();
  }
};

function setup(
  clock: number,
  cardHydrateItems: number,
  givenMaker?: CardMaker,
  config: Partial<typeof CORE_CONFIG> = {},
) {
  const source = new SnippetSource(`Partner terms.\n\n${tail}`, "Partner terms. …", clock);
  const seen: ContextItem[] = [];
  const maker: CardMaker = givenMaker ?? {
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
    config: { ...CORE_CONFIG, sync: true, cards: true, cardHydrateItems, ...config },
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

  test("a snippet hydration in flight reads as extracting in ask readiness", async () => {
    const clock = 1_700_000_000_000;
    const { source, cards, partner } = setup(clock, 1);
    let releaseFetch!: () => void;
    source.fetchGate = new Promise<void>((resolve) => (releaseFetch = resolve));
    partner.sync!.track(scope, clock);
    for (let i = 0; i < 10 && !partner.sync!.warm(scope); i++) await partner.sync!.tick();
    expect(partner.sync!.warm(scope)).toBe(true);
    await until(() => source.fetches === 1);

    const asked = await partner.ask({ ...scope, sessionId: "s1", question: "Where can we book the table?" });
    expect(asked.indexing?.extracting).toBe(true);
    releaseFetch();
    await cards.idle();
  });

  test("extraction pending when the ask began still marks the answer after finishing mid-lookup", async () => {
    const clock = 1_700_000_000_000;
    let makerCalls = 0;
    let releaseMaker: (() => void) | undefined;
    const maker: CardMaker = {
      async make(items) {
        makerCalls++;
        const done = new Promise<void>((resolve) => (releaseMaker = resolve));
        await done;
        return { cards: items.map(() => null), costUsd: 0 };
      },
    };
    const { source, cards, partner } = setup(clock, 0, maker, { sync: false });
    source.searchFull = true;
    await partner.ask({ ...scope, sessionId: "s1", question: "What are the partner terms?" });
    await until(() => makerCalls === 1);
    source.onSearch = async () => {
      releaseMaker?.();
      await tick();
      await tick();
    };

    const asked = await partner.ask({ ...scope, sessionId: "s1", question: "What are the partner conditions?" });
    expect(asked.indexing?.extracting).toBe(true);
    await cards.idle();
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
