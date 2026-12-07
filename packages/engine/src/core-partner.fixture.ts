import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import { ItemCache } from "./cache";
import { ContextPartner, type PartnerDeps } from "./partner";
import { CORE_CONFIG } from "./parts";

/** A partner on the core config and the usual fresh test plumbing; pass any dependency to override it. */
export function corePartner(
  deps: Required<Pick<PartnerDeps, "sources" | "config">> & Partial<Omit<PartnerDeps, "sources" | "config">>,
): ContextPartner {
  const { sources, config, sourceMap, cache, budget, model, ...rest } = deps;
  return new ContextPartner({
    ...rest,
    sources,
    sourceMap: sourceMap ?? new SourceMap(),
    cache: cache ?? new ItemCache(),
    budget: budget ?? new Budget(),
    model: model ?? null,
    config: { ...CORE_CONFIG, ...config },
  });
}
