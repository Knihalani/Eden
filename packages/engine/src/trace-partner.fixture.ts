import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner, type PartnerDeps } from "./partner";
import { CORE_CONFIG } from "./parts";
import type { Trace } from "./trace";

export function tracePartner(sources: Source[], extra: Partial<PartnerDeps> = {}) {
  const traces: Trace[] = [];
  const p = new ContextPartner({
    sources: async () => sources,
    sourceMap: new SourceMap(),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    onTrace: (t) => traces.push(t),
    ...extra,
    config: { ...CORE_CONFIG, ...extra.config },
  });
  return { p, traces };
}
