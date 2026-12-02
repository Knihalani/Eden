/**
 * D2187's review: a bare change notice names no items, so the incremental poll it starts cannot see what the
 * listing no longer holds — a deletion — nor one deep enough in it that the unchanged boundary ends the read
 * first — a move that kept its date. The notice therefore arms the reconciliation sweep: the walk finds both,
 * where before this the sweep never ran for a notifying source at all.
 */
import { expect, test } from "bun:test";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { ContextItem, Scope } from "@eden/protocol";
import type { ListPage, Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";

const T0 = Date.UTC(2026, 10, 7, 9);
const scope: Scope = { tenantId: "t", userId: "u" };

class MutableSource implements Source {
  readonly kind = "test";
  readonly description = "test";
  readonly notifies = true;
  readonly id = "files";
  items: ContextItem[] = [];
  async search(): Promise<ContextItem[]> {
    return [];
  }
  async list(_s: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    const at = cursor ? Number(cursor) : 0;
    return {
      items: this.items.slice(at, at + limit),
      next: at + limit < this.items.length ? String(at + limit) : null,
    };
  }
}

async function setup() {
  const cache = new ItemCache();
  cache.close();
  const source = new MutableSource();
  const partner = new ContextPartner({
    sources: async () => [source],
    sourceMap: new SourceMap(),
    cache,
    budget: new Budget(),
    model: null,
    now: () => T0,
    config: { ...CORE_CONFIG, sync: true, syncPush: true, syncBackfillLanes: 4, syncCallsPerMin: 1e6 },
  });
  partner.sync!.track(scope, T0);
  const item = (id: string, updatedAt: number): ContextItem => ({
    id: `files:${id}`,
    sourceId: "files",
    ref: id,
    title: id,
    text: `${id} text`,
    updatedAt,
  });
  // Twenty quiet items atop the list, then the one the tests move or delete far below them: an incremental poll
  // stops at the unchanged first page and never reaches it.
  source.items = [
    item("deep", T0 - 60_000 * 60),
    ...Array.from({ length: 20 }, (_, i) => item(`top${i}`, T0 - i * 1000)),
  ];
  for (let i = 0; i < 50 && cache.syncedCount(scope) < 21; i++) await partner.sync!.tick();
  expect(cache.syncedCount(scope)).toBe(21);
  return { partner, source, cache, item };
}

test("a deletion the poll cannot see reconciles after the notice", async () => {
  const { partner, source, cache } = await setup();
  source.items = source.items.filter((it) => it.ref !== "deep");
  expect(partner.sync!.changed(scope, "files", true)).toBe(true);
  // Two sweeps to a verdict (the listing-shift guard): the first marks the miss, the second drops it.
  for (let i = 0; i < 30 && cache.syncedCount(scope) === 21; i++) await partner.sync!.tick();
  expect(cache.syncedCount(scope)).toBe(20);
  partner.stopSync();
});

test("a move that kept its date is found despite the unchanged boundary", async () => {
  const { partner, source, cache, item } = await setup();
  // `deep` becomes `moved` at the same old date: deep in the listing, past the boundary a poll stops at.
  source.items = source.items.filter((it) => it.ref !== "deep");
  source.items.push(item("moved", T0 - 60_000 * 60));
  expect(partner.sync!.changed(scope, "files", true)).toBe(true);
  for (let i = 0; i < 30 && !cache.isSynced(scope, "files:moved"); i++) await partner.sync!.tick();
  expect(cache.isSynced(scope, "files:moved")).toBe(true);
  partner.stopSync();
});
