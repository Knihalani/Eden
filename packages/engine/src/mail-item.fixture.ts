import type { ContextItem } from "@eden/protocol";

/** Tuesday 27 October 2026, 09:00 UTC. */
export const NOW = Date.parse("2026-10-27T09:00:00Z");
export const HOUR = 3_600_000;

export const item = (id: string, title: string, text: string, ageH = 24): ContextItem => ({
  id: `mail:${id}`,
  sourceId: "mail",
  ref: id,
  title,
  text,
  updatedAt: NOW - ageH * HOUR,
});
