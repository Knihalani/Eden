import { itemId, type ContextItem, type Scope } from "@eden/protocol";
import type { ListPage, SearchQuery, Source } from "@eden/sources";
import { pageOf } from "./page.fixture";

/** A notes connector whose documents are keyed by reference and listed newest first. */
export class MappedSource implements Source {
  readonly kind = "test";
  readonly description = "notes";
  docs = new Map<string, { text: string; at: number }>();
  lists = 0;
  constructor(readonly id: string) {}
  item(ref: string): ContextItem {
    const d = this.docs.get(ref)!;
    return { id: itemId(this.id, ref), sourceId: this.id, ref, title: ref, text: d.text, updatedAt: d.at };
  }
  async search(_q: SearchQuery): Promise<ContextItem[]> {
    return [];
  }
  async list(_s: Scope, cursor: string | undefined, limit: number): Promise<ListPage> {
    this.lists++;
    return this.page(cursor, limit);
  }
  protected page(cursor: string | undefined, limit: number): ListPage {
    const all = [...this.docs.keys()].map((r) => this.item(r)).sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0));
    return pageOf(all, cursor, limit);
  }
}
