import { describe, expect, test } from "bun:test";
import { FACT_NAMES, type Facts } from "./decide";
import { OutcomeGate, type OutcomeGateModel } from "./outcome-gate";

const facts = (conflict: number): Facts =>
  ({
    ...Object.fromEntries(FACT_NAMES.map((k) => [k, 0])),
    conflict,
  }) as Facts;
const logistic = (weights: Record<string, number> = {}) => ({
  intercept: 0,
  weights: FACT_NAMES.map((k) => weights[k] ?? 0),
  mean: FACT_NAMES.map(() => 0),
  scale: FACT_NAMES.map(() => 1),
});
const model = (relevance = logistic({ conflict: 4 }), uptake = logistic()): OutcomeGateModel => ({
  schema: "eden-context-gate-v1",
  factNames: [...FACT_NAMES],
  relevance,
  uptake,
});

describe("OutcomeGate", () => {
  test("utility is relevance × uptake over the fixed fact vector", () => {
    const gate = new OutcomeGate(model());
    expect(gate.utility(facts(1))).toBeGreaterThan(0.49);
    expect(gate.utility(facts(0))).toBeCloseTo(0.25, 3);
  });

  test("seats only eligible, high-utility, non-duplicate candidates", () => {
    const gate = new OutcomeGate(model(), { threshold: 0.4, maxSeats: 2 });
    const a = { id: "a" };
    const b = { id: "b" };
    const excluded = { id: "x" };
    const got = gate.seats(
      [
        { x: excluded, facts: facts(1) },
        { x: b, facts: facts(1) },
        { x: a, facts: facts(0) },
        { x: { id: "b-copy" }, facts: facts(1) },
      ],
      new Set([a, b, excluded]),
      new Set([excluded]),
      (x) => x.id,
    );
    expect(got).toEqual([b]);
  });

  test("a model from another fact order cannot score this engine", () => {
    expect(() => new OutcomeGate({ ...model(), factNames: [...FACT_NAMES].reverse() })).toThrow("factNames");
  });
});
