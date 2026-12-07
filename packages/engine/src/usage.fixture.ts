import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { AgentEvent } from "@eden/protocol";
import { StaticSource } from "@eden/sources";
import { ItemCache } from "./cache";
import { CORE_CONFIG } from "./parts";
import { ContextPartner } from "./partner";
import type { UsageRecord } from "./trace";

export const DOC = {
  ref: "d1",
  title: "Globex renewal",
  text: "Dana Lee wants 12% off the Globex renewal, signed by 2026-11-20",
};

type UsagePartnerOptions = {
  onUsage?: (record: UsageRecord) => void;
  config?: typeof CORE_CONFIG;
  cache?: ItemCache;
};

export const usagePartner = ({ onUsage, config = CORE_CONFIG, cache = new ItemCache() }: UsagePartnerOptions = {}) =>
  new ContextPartner({
    sources: async () => [new StaticSource("crm", "deals", [DOC])],
    sourceMap: new SourceMap(),
    cache,
    budget: new Budget(),
    model: null,
    config,
    onUsage,
  });

export const setup = () => {
  const got: UsageRecord[] = [];
  const p = usagePartner({ onUsage: (u) => got.push(u) });
  return { p, got };
};

export const ref = { tenantId: "t", userId: "u", sessionId: "s" };
export const ev = (e: Record<string, unknown>) => ({ ...ref, at: Date.UTC(2026, 10, 7), ...e }) as AgentEvent;
export const QUESTION = "Globex renewal with Dana Lee";

export async function delivered(p: ContextPartner): Promise<string> {
  const r = await p.observe(ev({ kind: "user_message", text: QUESTION }), { waitMs: 1_000 });
  const inj = r.injection ?? p.takePending(ref)[0];
  if (!inj) throw new Error("nothing delivered");
  return inj.id;
}
