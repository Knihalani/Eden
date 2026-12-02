/**
 * Outcome-aware candidate utility (`eden-context-gate-v1`): a small, explicitly supplied model over the facts a
 * decision already computes (`decide.ts`). It is not retrieval and never reads content: relevance estimates whether
 * the candidate is the needed fact, uptake estimates whether a delivered fact is used, and their product is the
 * utility a high-utility seat is chosen by. The dependency is opt-in; without it the deterministic rules are exact.
 */
import { FACT_NAMES, vectorOf, type Facts } from "./decide";

export interface OutcomeLogistic {
  intercept: number;
  weights: readonly number[];
  mean: readonly number[];
  scale: readonly number[];
}

export interface OutcomeGateModel {
  schema: string;
  factNames: readonly string[];
  relevance: OutcomeLogistic;
  uptake: OutcomeLogistic;
}

export interface OutcomeSeatRow<T> {
  x: T;
  facts: Facts;
}

const finite = (xs: readonly number[], n: number) => xs.length === n && xs.every((x) => Number.isFinite(x));

function checkSide(name: string, m: OutcomeLogistic): void {
  const d = FACT_NAMES.length;
  if (
    typeof m.intercept !== "number" ||
    !Number.isFinite(m.intercept) ||
    !finite(m.weights, d) ||
    !finite(m.mean, d) ||
    !finite(m.scale, d) ||
    m.scale.some((x) => x === 0)
  )
    throw new Error(`outcome gate ${name} must hold ${d} finite weights, means and nonzero scales`);
}

function probability(m: OutcomeLogistic, facts: Facts): number {
  const x = vectorOf(facts);
  let z = m.intercept;
  for (let j = 0; j < x.length; j++) z += m.weights[j]! * ((x[j]! - m.mean[j]!) / m.scale[j]!);
  return 1 / (1 + Math.exp(-z));
}

/** A validated portable gate model. `threshold` is the utility at which a candidate earns a supplemental seat. */
export class OutcomeGate {
  readonly threshold: number;
  readonly maxSeats: number;

  constructor(
    readonly model: OutcomeGateModel,
    opts: { threshold?: number; maxSeats?: number } = {},
  ) {
    if (model.schema !== "eden-context-gate-v1") throw new Error(`outcome gate schema must be eden-context-gate-v1`);
    if (model.factNames.length !== FACT_NAMES.length || model.factNames.some((k, i) => k !== FACT_NAMES[i]))
      throw new Error("outcome gate factNames do not match this engine");
    checkSide("relevance", model.relevance);
    checkSide("uptake", model.uptake);
    this.threshold = opts.threshold ?? 0.2;
    this.maxSeats = Math.max(0, Math.floor(opts.maxSeats ?? 2));
    if (!(this.threshold >= 0 && this.threshold <= 1)) throw new Error("outcome gate threshold must be in [0, 1]");
  }

  /** `P(relevant) × P(used | relevant and delivered)`, in [0, 1]. */
  utility(facts: Facts): number {
    return probability(this.model.relevance, facts) * probability(this.model.uptake, facts);
  }

  /**
   * The best rows at or over the threshold, highest utility first. `excluded` names candidates already seated by a
   * structural path; ties keep the rows' existing order so the gate cannot reorder what it does not understand.
   */
  seats<T>(
    rows: readonly OutcomeSeatRow<T>[],
    eligible: ReadonlySet<T>,
    excluded: ReadonlySet<T>,
    idOf: (x: T) => string,
  ): T[] {
    if (this.maxSeats === 0) return [];
    const seen = new Set<string>();
    return rows
      .filter((r) => eligible.has(r.x) && !excluded.has(r.x))
      .map((r, i) => ({ r, i, utility: this.utility(r.facts) }))
      .filter(({ r, utility }) => {
        if (utility < this.threshold) return false;
        const id = idOf(r.x);
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      })
      .sort((a, b) => b.utility - a.utility || a.i - b.i)
      .slice(0, this.maxSeats)
      .map(({ r }) => r.x);
  }
}
