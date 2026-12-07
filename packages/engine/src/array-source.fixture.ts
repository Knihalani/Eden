import type { ContextItem, Scope } from "@eden/protocol";
import type { ListPage, SearchQuery, Source } from "@eden/sources";
import { pageOf } from "./page.fixture";

/** An in-memory connector whose listing is its array order; searching finds nothing. */
export class ArraySource implements Source {
  readonly kind = "test";
  readonly description = "test";
  readonly id: string;
  public items: ContextItem[];
  constructor(id: string, items: ContextItem[] = []) {
    this.id = id;
    // A test may keep or reuse the array it passed: the source owns its own mutable copy.
    this.items = [...items];
  }
  async search(_q: SearchQuery, _signal: AbortSignal): Promise<ContextItem[]> {
    return [];
  }
  async list(_scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    return pageOf(this.items, cursor, limit);
  }
}

/** An in-memory connector whose listing is newest first; searching finds nothing. */
export class RecentSource extends ArraySource {
  override async list(_scope: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    const sorted = [...this.items].sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return pageOf(sorted, cursor, limit);
  }
}
