import type { ContextItem } from "@eden/protocol";
import type { SearchQuery } from "@eden/sources";

/** Items holding one query word of at least `minLength`, capped as the query or caller asks; null means uncapped. */
export function matchingItems(
  items: ContextItem[],
  q: SearchQuery,
  minLength = 1,
  limit: number | null | undefined = q.limit,
): ContextItem[] {
  const words = q.text
    .toLowerCase()
    .split(/\W+/)
    .filter((w) => w.length >= minLength);
  const out = items.filter((i) => words.some((w) => `${i.title} ${i.text}`.toLowerCase().includes(w)));
  return limit === undefined || limit === null || limit >= out.length ? out : out.slice(0, limit);
}
