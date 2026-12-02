#!/usr/bin/env bun
/**
 * Fits the lab's outcome-aware gate over `outcome-dataset.ts` rows. The point is not to imitate the rule paths: it
 * separates two questions the older one-stage candidate fitting conflated.
 *
 * 1. Relevance — is this candidate the fact the request is about? (`relevance`, with control decoys weighted down.)
 * 2. Uptake — when context is delivered, does the real agent's answer use the needed fact? (`uptake`, trained only on
 *    treated rows; an undelivered candidate is missing data, never a false outcome.)
 *
 * The utility score is their product. This is deliberately counterfactual-honest: it does not pretend an undelivered
 * item was useless merely because the agent never saw it. Evaluation is leave-one-template-out, so a template's rows
 * are scored by models fitted without that template.
 *
 *   bun packages/sim/src/lab/outcome-fit.ts rows.jsonl [--lambda 2] [--decoy-weight 3] [--out model.json]
 */
import { writeFileSync, readFileSync } from "node:fs";
import { FACT_NAMES } from "@eden/engine";

interface Row {
  suite: string;
  template: string;
  kind: "hidden" | "control" | "neutral";
  task: string;
  condition: string;
  candidateIndex: number;
  candidateId: string;
  facts: Record<string, number>;
  relevance: boolean;
  decoy: boolean;
  delivered: boolean;
  answerUsed: boolean;
  uptake: boolean;
}

interface Model {
  intercept: number;
  weights: number[];
  mean: number[];
  scale: number[];
  rows: number;
  positives: number;
}

const args = process.argv.slice(2);
const FILE = args[0];
if (!FILE || FILE.startsWith("--")) throw new Error("usage: outcome-fit.ts rows.jsonl [--lambda n] [--out model.json]");
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1]! : fallback;
};
const LAMBDA = Number(opt("lambda", "2"));
const DECOY_WEIGHT = Number(opt("decoy-weight", "3"));
const OUT = opt("out", "");
const D = FACT_NAMES.length;

const rows = readFileSync(FILE, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as Row)
  .filter((r) => r.kind !== "neutral");
if (!rows.length) throw new Error("no outcome rows");
const x = (r: Row) => FACT_NAMES.map((k) => r.facts[k] ?? 0);

function fit(rows: Row[], y: (r: Row) => boolean, weight: (r: Row) => number): Model {
  const xs = rows.map(x);
  const mean = Array.from({ length: D }, (_, j) => xs.reduce((a, row) => a + row[j]!, 0) / xs.length);
  const scale = Array.from({ length: D }, (_, j) => {
    const v = xs.reduce((a, row) => a + (row[j]! - mean[j]!) ** 2, 0) / xs.length;
    return Math.sqrt(v) || 1;
  });
  const beta = new Array<number>(D + 1).fill(0);
  for (let iter = 0; iter < 4_000; iter++) {
    const grad = new Array<number>(D + 1).fill(0);
    rows.forEach((r, i) => {
      const z = [1, ...xs[i]!.map((v, j) => (v - mean[j]!) / scale[j]!)];
      const score = z.reduce((a, v, j) => a + v * beta[j]!, 0);
      const p = 1 / (1 + Math.exp(-score));
      const g = weight(r) * (p - Number(y(r)));
      for (let j = 0; j <= D; j++) grad[j]! += (g * z[j]!) / rows.length;
    });
    for (let j = 1; j <= D; j++) grad[j]! += (LAMBDA * beta[j]!) / rows.length;
    let step = 0;
    for (let j = 0; j <= D; j++) {
      const d = 0.4 * grad[j]!;
      beta[j]! -= d;
      step = Math.max(step, Math.abs(d));
    }
    if (step < 1e-8) break;
  }
  return {
    intercept: beta[0]!,
    weights: beta.slice(1),
    mean,
    scale,
    rows: rows.length,
    positives: rows.filter(y).length,
  };
}

const neutralModel = (): Model => ({
  intercept: 0,
  weights: new Array<number>(D).fill(0),
  mean: new Array<number>(D).fill(0),
  scale: new Array<number>(D).fill(1),
  rows: 0,
  positives: 0,
});
const fitUptake = (rows: Row[]): Model => {
  const treated = rows.filter((r) => r.delivered && r.relevance);
  // No treated relevant row is evidence missing by design, not a negative outcome; score uptake neutrally.
  return treated.length
    ? fit(
        treated,
        (r) => r.uptake,
        () => 1,
      )
    : neutralModel();
};

const prob = (m: Model, row: Row) => {
  const xv = x(row);
  let s = m.intercept;
  for (let j = 0; j < D; j++) s += m.weights[j]! * ((xv[j]! - m.mean[j]!) / (m.scale[j]! || 1));
  return 1 / (1 + Math.exp(-s));
};

const templates = [...new Set(rows.map((r) => r.template))].sort();
const oof = new Map<Row, { relevance: number; uptake: number; utility: number }>();
const fitted: Record<string, { relevance: Model; uptake: Model }> = {};
for (const template of templates) {
  const train = rows.filter((r) => r.template !== template);
  const relevanceRows = train;
  const uptakeRows = train.filter((r) => r.delivered && r.relevance);
  const models = {
    relevance: fit(
      relevanceRows,
      (r) => r.relevance,
      (r) => (r.decoy ? DECOY_WEIGHT : 1),
    ),
    uptake: fitUptake(train),
  };
  fitted[template] = models;
  for (const r of rows.filter((r) => r.template === template)) {
    const relevance = prob(models.relevance, r);
    const uptake = prob(models.uptake, r);
    oof.set(r, { relevance, uptake, utility: relevance * uptake });
  }
}

const tasks = new Map<string, Row[]>();
for (const r of rows) {
  const key = `${r.condition}\0${r.task}`;
  tasks.set(key, [...(tasks.get(key) ?? []), r]);
}

function scorePolicy(threshold: number, mode: "add" | "gate") {
  let hidden = 0;
  let hiddenN = 0;
  let decoy = 0;
  let controlN = 0;
  let delivered = 0;
  for (const group of tasks.values()) {
    const kind = group[0]!.kind;
    const chosen = new Set<string>();
    if (mode === "add") for (const r of group.filter((r) => r.delivered)) chosen.add(r.candidateId);
    const ranked = group
      .map((r) => ({ r, p: oof.get(r)!.utility }))
      .filter(({ r, p }) => p >= threshold && (mode === "gate" || !chosen.has(r.candidateId)))
      .sort((a, b) => b.p - a.p)
      .slice(0, mode === "gate" ? 3 : 1);
    for (const { r } of ranked) chosen.add(r.candidateId);
    delivered += chosen.size;
    if (kind === "hidden") {
      hiddenN++;
      const planted = group.find((r) => r.relevance)?.candidateId;
      if (planted && chosen.has(planted)) hidden++;
    } else if (kind === "control") {
      controlN++;
      const planted = group.find((r) => r.decoy)?.candidateId;
      if (planted && chosen.has(planted)) decoy++;
    }
  }
  return { hidden, hiddenN, decoy, controlN, delivered };
}

const baselineRows = [...tasks.values()];
let baseHidden = 0;
let baseHiddenN = 0;
let baseDecoy = 0;
let baseControlN = 0;
for (const group of baselineRows) {
  const delivered = new Set(group.filter((r) => r.delivered).map((r) => r.candidateId));
  if (group[0]!.kind === "hidden") {
    baseHiddenN++;
    const planted = group.find((r) => r.relevance)?.candidateId;
    if (planted && delivered.has(planted)) baseHidden++;
  } else if (group[0]!.kind === "control") {
    baseControlN++;
    const planted = group.find((r) => r.decoy)?.candidateId;
    if (planted && delivered.has(planted)) baseDecoy++;
  }
}

console.log(
  `rows ${rows.length}; tasks ${tasks.size}; templates ${templates.length}; lambda ${LAMBDA}; decoy weight ${DECOY_WEIGHT}`,
);
console.log(`rules alone: hidden ${baseHidden}/${baseHiddenN}, control decoys ${baseDecoy}/${baseControlN}`);
console.log("\nthreshold  mode  hidden      decoys     items/task");
for (const mode of ["add", "gate"] as const) {
  for (const threshold of [0.8, 0.6, 0.4, 0.2, 0.1, 0.05]) {
    const r = scorePolicy(threshold, mode);
    const hidden = `${r.hidden}/${r.hiddenN}`.padEnd(10);
    const decoys = `${r.decoy}/${r.controlN}`.padEnd(9);
    const items = (r.delivered / tasks.size).toFixed(2);
    console.log(`${threshold.toFixed(2).padStart(9)}  ${mode}  ${hidden}  ${decoys}  ${items}`);
  }
}
if (OUT) {
  const merged = {
    schema: "eden-context-gate-v1",
    factNames: FACT_NAMES,
    relevance: fit(
      rows,
      (r) => r.relevance,
      (r) => (r.decoy ? DECOY_WEIGHT : 1),
    ),
    uptake: fitUptake(rows),
  };
  writeFileSync(OUT, `${JSON.stringify(merged, null, 2)}\n`);
  console.error(`wrote ${OUT}`);
}
