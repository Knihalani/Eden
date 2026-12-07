import type { ContextItem } from "@eden/protocol";
import type { ListPage } from "@eden/sources";

/** One numbered page of an in-memory connector. */
export function pageOf(items: ContextItem[], cursor: string | undefined, limit: number): ListPage {
  const at = cursor ? Number(cursor) : 0;
  const end = at + limit;
  return { items: items.slice(at, end), next: end < items.length ? String(end) : null };
}
