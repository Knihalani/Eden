import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { AgentEvent, ContextItem, Injection, ObserveResult } from "@eden/protocol";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { DEFAULT_CONFIG } from "./config";
import { ContextPartner } from "./partner";

/** Wednesday 18 November 2026, 09:00 UTC. */
export const NOW = Date.parse("2026-11-18T09:00:00Z");
export const HOUR = 3_600_000;

export const timedItem =
  (sourceId: string) =>
  (id: string, title: string, text: string, ageH = 24, start?: string): ContextItem => ({
    id: `${sourceId}:${id}`,
    sourceId,
    ref: id,
    title,
    text,
    updatedAt: NOW - ageH * HOUR,
    ...(start ? { meta: { start } } : {}),
  });

export const querySetup =
  (sourceId: string, description: string) =>
  (items: ContextItem[], config: Record<string, unknown> = {}) => {
    const source: Source = {
      id: sourceId,
      kind: "test",
      description,
      search: async () => items,
    };
    return new ContextPartner({
      sources: async () => [source],
      sourceMap: new SourceMap(),
      cache: new ItemCache(),
      budget: new Budget(),
      model: null,
      now: () => NOW,
      config: { ...DEFAULT_CONFIG, ...config },
    });
  };

export const ref = (sessionId = "s1") => ({ tenantId: "t", userId: "u1", sessionId });
export const say = (p: ContextPartner, text: string, sessionId = "s1") =>
  p.observe({ ...ref(sessionId), at: NOW, kind: "user_message", text } as AgentEvent, { waitMs: 2_000 });
export const hear = (p: ContextPartner, text: string, sessionId = "s1") =>
  p.observe({ ...ref(sessionId), at: NOW, kind: "agent_message", text } as AgentEvent, { waitMs: 2_000 });

// A delivery comes back on the observe result's `injection`; work left in flight queues packets on takePending.
export const ids = (p: ContextPartner, result: ObserveResult, sessionId = "s1") => {
  const all: Injection[] = result.injection
    ? [result.injection, ...p.takePending(ref(sessionId))]
    : p.takePending(ref(sessionId));
  return all.flatMap((x) => x.citations.map((c) => c.itemId));
};
