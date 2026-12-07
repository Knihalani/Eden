import { reinsert } from "@eden/primitives";

/** Bounded noise judgments per process, across screen priors and reader verdicts. */
export const NOISE_JUDGMENT_CAP = 50_000;

/** Insertion-ordered judgment state. `machineKeys` is exactly the non-verdict keys in `judgments`. */
export type NoiseJudgmentStore = {
  judgments: Map<string, number>;
  verdicted: Set<string>;
  machineKeys: Set<string>;
};

export function noiseJudgmentStore(): NoiseJudgmentStore {
  return { judgments: new Map(), verdicted: new Set(), machineKeys: new Set() };
}

const reinsertSet = <T>(set: Set<T>, value: T): void => {
  set.delete(value);
  set.add(value);
};

/**
 * Keeps the judgment map within its cap. Machine judgments are evicted before reader verdicts:
 * the sweep recomputes a machine judgment in minutes, while nothing ever reads the item again for
 * a verdict. Evicting a verdict also drops its protection; protection without the judgment would
 * leave the item unweighted yet prevent every later re-screen.
 */
export function capNoiseJudgments(store: NoiseJudgmentStore): void {
  while (store.judgments.size > NOISE_JUDGMENT_CAP) {
    const evicted = store.machineKeys.keys().next().value ?? store.judgments.keys().next().value;
    if (evicted === undefined) return;
    store.judgments.delete(evicted);
    store.verdicted.delete(evicted);
    store.machineKeys.delete(evicted);
  }
}

/**
 * Records one screen or reader judgment. Verdicts stay in the map even when clean: their weight is
 * clamped to 1 either way, and keeping the entry makes their protection bounded and evictable with it.
 * Returns false when a screen judgment was dropped because the reader's verdict protects the key.
 * Journal replay passes `capNow` false and caps once at the end: eviction must not drop a correction
 * before a later tombstone or rewrite that would have freed its place.
 */
export function recordNoiseJudgment(
  store: NoiseJudgmentStore,
  key: string,
  score: number,
  verdict: boolean,
  capNow = true,
): boolean {
  if (!verdict && store.verdicted.has(key)) return false;
  if (verdict) {
    store.verdicted.add(key);
    store.machineKeys.delete(key);
    reinsert(store.judgments, key, score);
  } else if (score < 0.5) {
    reinsert(store.judgments, key, score);
    reinsertSet(store.machineKeys, key);
  } else {
    store.judgments.delete(key);
    store.machineKeys.delete(key);
  }
  if (capNow) capNoiseJudgments(store);
  return true;
}

/**
 * Continuous evidence, not step bands: the judgment's own odds are the demotion strength, so a 0.29
 * judgment shades gently while a 0.02 verdict sinks hard — no cliff at the band edge where
 * near-identical items used to get different treatment. Only the reader's verdict buries: the screen
 * is a weak instrument at its confident end — measured on a real corpus, broadcast-shaped truths of
 * the user's life (school term dates, the employer's own policy blast) score at the noise floor
 * beside genuine mass mail because a vector cannot carry who the mail is for. A screen judgment
 * therefore demotes no deeper than the uncertain band's edge: below it the screen is claiming a
 * certainty only the reader has, and what it cannot resolve is exactly what the verdict settles.
 */
export function noiseWeightFrom(score: number, verdicted: boolean): number {
  const p = Math.min(0.999, Math.max(0.001, score));
  return Math.max(verdicted ? 0.05 : 0.25, Math.min(1, (p / (1 - p)) ** 0.75));
}
