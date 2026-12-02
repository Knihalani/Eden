#!/usr/bin/env bun
/**
 * Builds a content-free outcome dataset from an `agent-ab` run and its `--candidate-dump`.
 *
 * The lab's older candidate dumps answer "which items looked relevant?" This file adds the missing outcome side:
 * which item the rules delivered, whether the planted fact was delivered on the first prompt, and whether the real
 * agent's graded answer actually used the needed fact. Rows carry ids, rule facts and labels only — never item or
 * answer text — so the dataset can be shared and replayed without becoming a corpus.
 *
 * One task contributes the candidates of its last slow-path decision (`lookup`/`served`), or its last fast-path
 * decision when it never reached the slow path. Labels are deliberately separated:
 *
 * - `relevance`: the hidden task's planted item (the retrieval label);
 * - `decoy`: the control task's planted look-alike (the precision label);
 * - `delivered`: the decision's treatment;
 * - `answerUsed`: every needed graded fact appeared in the final answer;
 * - `uptake`: relevance ∧ delivered ∧ answerUsed (observed only under treatment; undelivered rows are not false
 *   counterfactuals).
 *
 *   bun packages/sim/src/lab/outcome-dataset.ts results.json candidates.jsonl rows.jsonl
 */
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import type { Facts } from "@eden/engine";

interface CandidateDumpLine {
  condition: string;
  sessionId: string;
  turn: number;
  path: "fast" | "lookup" | "served" | "ask";
  candidates: { id: string; facts: Facts }[];
  delivered: string[];
  how: string;
}

interface Result {
  task: string;
  condition: string;
  facts?: Record<string, boolean>;
  plantedInjected: number;
  firstPlantedInjected: number;
  runId?: string;
}

interface Task {
  id: string;
  suite: string;
  kind: "hidden" | "control" | "neutral";
  type: string;
  planted?: string;
}

const [resultsFile, candidatesFile, outFile] = process.argv.slice(2);
if (!resultsFile || !candidatesFile || !outFile)
  throw new Error("usage: outcome-dataset.ts results.json candidates.jsonl rows.jsonl");

const benchmark = JSON.parse(readFileSync(resultsFile, "utf8")) as { results: Result[]; tasks: Task[] };
const tasks = new Map(benchmark.tasks.map((t) => [t.id, t]));
const results = benchmark.results.filter((r) => r.facts && tasks.has(r.task));
const wanted = new Set(results.map((r) => `${r.condition}\0${r.task}`));

const dumps = new Map<string, CandidateDumpLine>();
for (const line of readFileSync(candidatesFile, "utf8").split("\n").filter(Boolean)) {
  const d = JSON.parse(line) as CandidateDumpLine;
  const key = `${d.condition}\0${d.sessionId}`;
  if (!wanted.has(key) || d.path === "ask") continue;
  const rank = (path: CandidateDumpLine["path"]) => (path === "lookup" || path === "served" ? 1 : 0);
  const old = dumps.get(key);
  if (!old || rank(d.path) > rank(old.path) || (rank(d.path) === rank(old.path) && d.turn >= old.turn))
    dumps.set(key, d);
}

writeFileSync(outFile, "");
let rows = 0;
let missing = 0;
for (const r of results) {
  const task = tasks.get(r.task)!;
  if (!task.planted || task.kind === "neutral") continue;
  const dump = dumps.get(`${r.condition}\0${r.task}`);
  if (!dump) {
    missing++;
    continue;
  }
  const answerUsed = Object.values(r.facts!).length > 0 && Object.values(r.facts!).every(Boolean);
  dump.candidates.forEach((candidate, candidateIndex) => {
    const relevance = task.kind === "hidden" && candidate.id === task.planted;
    const decoy = task.kind === "control" && candidate.id === task.planted;
    const delivered = dump.delivered.includes(candidate.id);
    const row = {
      schema: "eden-context-outcome-v1",
      condition: r.condition,
      suite: task.suite,
      template: task.type,
      kind: task.kind,
      task: task.id,
      runId: r.runId ?? null,
      path: dump.path,
      how: dump.how,
      candidateIndex,
      candidateId: candidate.id,
      facts: candidate.facts,
      relevance,
      decoy,
      delivered,
      answerUsed,
      uptake: relevance && delivered && answerUsed,
      plantedDelivered: r.plantedInjected === 1,
      firstPlantedDelivered: r.firstPlantedInjected === 1,
    };
    appendFileSync(outFile, `${JSON.stringify(row)}\n`);
    rows++;
  });
}
console.error(`outcome rows ${rows}; graded tasks ${results.length}; tasks without a candidate decision ${missing}`);
