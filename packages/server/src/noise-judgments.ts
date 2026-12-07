import { reinsert } from "@eden/primitives";

/** Bounded noise judgments per process, across screen priors and reader verdicts. */
export const NOISE_JUDGMENT_CAP = 50_000;

/**
 * Keeps the judgment map within its cap. Machine judgments are evicted before reader verdicts:
 * the sweep recomputes a machine judgment in minutes, while nothing ever reads the item again for
 * a verdict. Evicting a verdict also drops its protection; protection without the judgment would
 * leave the item unweighted yet prevent every later re-screen.
 */
export function capNoiseJudgments(noiseJudgments: Map<string, number>, verdictedKeys: Set<string>): void {
  while (noiseJudgments.size > NOISE_JUDGMENT_CAP) {
    let oldestVerdict: string | undefined;
    let evicted: string | undefined;
    for (const key of noiseJudgments.keys()) {
      if (!verdictedKeys.has(key)) {
        evicted = key;
        break;
      }
      if (oldestVerdict === undefined) oldestVerdict = key;
    }
    evicted ??= oldestVerdict;
    if (evicted === undefined) return;
    noiseJudgments.delete(evicted);
    verdictedKeys.delete(evicted);
  }
}

/**
 * Records one screen or reader judgment. Verdicts stay in the map even when clean: their weight is
 * clamped to 1 either way, and keeping the entry makes their protection bounded and evictable with it.
 * Returns false when a screen judgment was dropped because the reader's verdict protects the key.
 */
export function recordNoiseJudgment(
  noiseJudgments: Map<string, number>,
  verdictedKeys: Set<string>,
  key: string,
  score: number,
  verdict: boolean,
): boolean {
  if (!verdict && verdictedKeys.has(key)) return false;
  if (verdict) {
    verdictedKeys.add(key);
    reinsert(noiseJudgments, key, score);
  } else if (score < 0.5) reinsert(noiseJudgments, key, score);
  else noiseJudgments.delete(key);
  capNoiseJudgments(noiseJudgments, verdictedKeys);
  return true;
}
