import type { ContextItem } from "@eden/protocol";
import type { Source } from "@eden/sources";

export const item = (id: string, title: string, text: string, sourceId = "chat"): ContextItem => ({
  id: `${sourceId}:${id}`,
  sourceId,
  ref: id,
  title,
  text,
});

/** A source that answers any query with every item holding one of its words. */
export const anySource = (items: ContextItem[]): Source => ({
  id: "chat",
  kind: "test",
  description: "Team chat",
  search: async (q) => {
    const words = q.text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    return items.filter((i) => words.some((w) => `${i.title} ${i.text}`.toLowerCase().includes(w)));
  },
});
