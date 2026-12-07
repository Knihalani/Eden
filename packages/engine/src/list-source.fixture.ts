import { itemId, type ContextItem, type Scope } from "@eden/protocol";
import type { ListPage, SearchQuery, Source } from "@eden/sources";

/** A connector with generated recent-first items and counted calls. */
export function listSourceClass(T0: number) {
  const HOUR = 3_600_000;
  return class ListSource implements Source {
    readonly kind = "test";
    readonly description = "test";
    lists = 0;
    searches = 0;
    items: ContextItem[];
    constructor(
      readonly id: string,
      n: number,
    ) {
      this.items = Array.from({ length: n }, (_, i) => ({
        id: itemId(id, `m${i}`),
        sourceId: id,
        ref: `m${i}`,
        title: i === 0 ? "Dana Lee: budget" : `Mail ${i}`,
        text: i === 0 ? "Dana Lee says the budget review moved to Friday" : `Note ${i} about the quarterly plan`,
        updatedAt: T0 - i * HOUR,
      }));
    }
    async search(q: SearchQuery): Promise<ContextItem[]> {
      this.searches++;
      const words = q.text.toLowerCase().split(/\W+/).filter(Boolean);
      return this.items.filter((i) => words.some((w) => `${i.title} ${i.text}`.toLowerCase().includes(w)));
    }
    async list(_scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
      this.lists++;
      const sorted = [...this.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
      const at = cursor ? Number(cursor) : 0;
      return { items: sorted.slice(at, at + limit), next: at + limit < sorted.length ? String(at + limit) : null };
    }
  };
}
