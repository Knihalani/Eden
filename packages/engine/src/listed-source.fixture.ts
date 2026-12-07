import { itemId, type ContextItem, type Scope } from "@eden/protocol";
import type { SearchQuery, Source } from "@eden/sources";

/** A connector that lists and notifies; its items can change between calls. */
export class ListedSource implements Source {
  readonly kind = "test";
  readonly description = "notes";
  readonly notifies = true;
  searches = 0;
  lists = 0;
  fetches = 0;
  /** Listing answers with nothing (an index that has not caught up): no failure, no breaker. */
  blind = false;
  /** When set, a listing waits for it (a call still on the wire). */
  gate: Promise<void> | null = null;
  docs = new Map<string, { title: string; text: string; meta?: Record<string, string> }>();
  constructor(readonly id: string) {}
  item(ref: string): ContextItem {
    const d = this.docs.get(ref)!;
    return {
      id: itemId(this.id, ref),
      sourceId: this.id,
      ref,
      title: d.title,
      text: d.text,
      ...(d.meta ? { meta: d.meta } : {}),
    };
  }
  async search(q: SearchQuery): Promise<ContextItem[]> {
    this.searches++;
    const words = q.text
      .toLowerCase()
      .split(/\W+/)
      .filter((w) => w.length > 3);
    return [...this.docs.keys()]
      .map((r) => this.item(r))
      .filter((i) => words.some((w) => `${i.title} ${i.text}`.toLowerCase().includes(w)));
  }
  async fetch(ref: string): Promise<ContextItem | null> {
    this.fetches++;
    return this.docs.has(ref) ? this.item(ref) : null;
  }
  async list(_s: Scope, cursor: string | undefined, limit: number) {
    this.lists++;
    if (this.gate) await this.gate;
    if (this.blind) return { items: [], next: null };
    const all = [...this.docs.keys()].map((r) => this.item(r));
    const at = cursor ? Number(cursor) : 0;
    return { items: all.slice(at, at + limit), next: at + limit < all.length ? String(at + limit) : null };
  }
}
