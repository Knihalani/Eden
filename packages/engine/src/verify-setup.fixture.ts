import type { EngineConfig } from "./config";
import { SourceMap } from "@eden/graph";
import { Budget } from "@eden/llm";
import type { Source } from "@eden/sources";
import { ItemCache } from "./cache";
import { ContextPartner } from "./partner";
import { CORE_CONFIG } from "./parts";

export const HOUR = 3_600_000;
export const T0 = Date.UTC(2026, 10, 2, 9);

/** A warmed partner watching one notifying source, with a clock tests move themselves. */
export async function verifySetup(src: Source, config: Partial<EngineConfig> = {}) {
  let clock = T0;
  const p = new ContextPartner({
    sources: async () => [src],
    sourceMap: new SourceMap(":memory:", { seed: 1 }),
    cache: new ItemCache(),
    budget: new Budget(),
    model: null,
    now: () => clock,
    config: {
      ...CORE_CONFIG,
      sync: true,
      syncPush: true,
      syncOnDemand: true,
      syncPageSize: 1,
      syncPollPageSize: 1,
      syncCallsPerMin: 600,
      verifyDelivery: true,
      ...config,
    },
  });
  const user = { tenantId: "t1", userId: "u1" };
  p.sync!.track(user, clock);
  // A second a tick: the fan-out's rate limit refills between backfill pages.
  while (!p.sync!.warm(user)) {
    clock += 1_000;
    await p.sync!.tick();
  }
  clock += 10 * 60_000;
  const ask = () => p.ask({ ...user, sessionId: "s1", question: "Is the Harlow invoice on hold?" });
  return { p, user, ask, advance: (ms: number) => void (clock += ms) };
}
