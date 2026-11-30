#!/usr/bin/env bun
/**
 * Direct compact-card extraction/matching probe. Unlike the powered agent benchmark, this isolates the cardmaker and
 * the no-model card matcher. For each generated synth-val task it cards the planted hidden item beside strict-prefilter
 * neutral items, then repeats the control variant for its planted decoy. Fact matches are desired recall; decoy and
 * neutral matches are the noise that can become false candidates or false concerns. Batches are deliberately smaller
 * than production warm-up batches, so this is a lower-bound diagnostic, not benchmark evidence.
 *
 *   bun packages/sim/src/lab/cards-local-eval.ts --seeds 41 --tasks 3 --model qwen3:4b-instruct --out /tmp/cards.jsonl
 */
import { appendFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cardVerdict, extractEntities, requestActions, timeWindow, worthCardingStrict, type Card } from "@eden/engine";
import { LocalModel } from "@eden/llm";
import { sanitizeForStore } from "@eden/redact";
import type { ContextItem } from "@eden/protocol";
import { frameOf } from "../../../engine/src/conflict";
import { worldOf as worldVia, type Task } from "./ab-common";
import { CompactCardMaker } from "./cards-local";
import { parseSuites } from "./suites";

const args = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1]! : fallback;
};
const MODEL = opt("model", "qwen3:4b-instruct");
const GIVEN_OUT = opt("out", "");
const OUT = GIVEN_OUT || join(mkdtempSync(join(tmpdir(), "eden-cards-")), "report.jsonl");
const TASKS = Number(opt("tasks", "3"));
const NEUTRALS = Number(opt("neutrals", "2"));
const BASE_URL = process.env.EDEN_MODEL_BASE_URL ?? "http://127.0.0.1:11434/v1";
const seeds = opt("seeds", "41")
  .split(",")
  .flatMap((part) => {
    const m = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!m) throw new Error("--seeds needs integers or ranges like 41-50");
    const lo = Number(m[1]);
    const hi = Number(m[2] ?? m[1]);
    return Array.from({ length: hi - lo + 1 }, (_, i) => lo + i);
  });

const maker = new CompactCardMaker(
  new LocalModel({
    baseUrl: BASE_URL,
    model: MODEL,
    apiKey: process.env.EDEN_MODEL_API_KEY,
    freeCalls: true,
    timeoutMs: 120_000,
  }),
);
if (args.includes("--fresh")) rmSync(OUT, { force: true });
parseSuites("synth-val");

const totals = {
  batches: 0,
  truncated: 0,
  errors: 0,
  factMatched: 0,
  factViolated: 0,
  decoyMatched: 0,
  decoyViolated: 0,
  neutralMatched: 0,
  neutralViolated: 0,
  facts: 0,
  decoys: 0,
  neutrals: 0,
  latencyMs: 0,
};

const itemOf = (it: {
  id: string;
  sourceId: string;
  ref: string;
  title: string;
  text: string;
  updatedAt: number;
}): ContextItem => ({
  id: it.id,
  sourceId: it.sourceId,
  ref: it.ref,
  title: it.title,
  text: it.text,
  updatedAt: it.updatedAt,
});

async function probe(
  seed: number,
  variant: "hidden" | "control",
  task: Task,
  plantedId: string | undefined,
  neutrals: ContextItem[],
  at: number,
) {
  const world = worldVia(seed, "synth-val", variant, { maxTasks: 30, maxOffworld: 0 }).world;
  const planted = world.items.find((it) => it.id === plantedId);
  if (!planted) return;
  const items = [itemOf(planted), ...neutrals];
  const labels = [variant === "hidden" ? "fact" : "decoy", ...neutrals.map(() => "neutral")];
  const ids = items.map((it) => it.id);
  const today = new Date(at).toISOString().slice(0, 10);
  const started = performance.now();
  try {
    const batch = await maker.make(items, today, new AbortController().signal);
    const elapsed = performance.now() - started;
    totals.batches++;
    totals.latencyMs += elapsed;
    if (batch.truncated) totals.truncated++;
    const frame = frameOf(task.text, timeWindow(task.text, at)?.days ?? null, at, extractEntities(task.text));
    const actions = requestActions(task.text);
    batch.cards.forEach((card: Card | null, i) => {
      const label = labels[i]!;
      const match = card ? cardVerdict(card, frame, actions) : null;
      if (label === "fact") {
        totals.facts++;
        if (match) totals.factMatched++;
        if (match?.violated) totals.factViolated++;
      } else if (label === "decoy") {
        totals.decoys++;
        if (match) totals.decoyMatched++;
        if (match?.violated) totals.decoyViolated++;
      } else {
        totals.neutrals++;
        if (match) totals.neutralMatched++;
        if (match?.violated) totals.neutralViolated++;
      }
      appendFileSync(
        OUT,
        JSON.stringify({
          seed,
          variant,
          task: task.id,
          type: task.type,
          request: sanitizeForStore(task.text),
          label,
          item: ids[i],
          card,
          match,
          truncated: batch.truncated === true,
          latencyMs: Math.round(elapsed),
        }) + "\n",
      );
    });
  } catch (error) {
    totals.errors++;
    appendFileSync(
      OUT,
      JSON.stringify({ seed, variant, task: task.id, type: task.type, error: sanitizeForStore(String(error)) }) + "\n",
    );
  }
}

for (const seed of seeds) {
  const hidden = worldVia(seed, "synth-val", "hidden", { maxTasks: 30, maxOffworld: 0 });
  const control = worldVia(seed, "synth-val", "control", { maxTasks: 30, maxOffworld: 0 });
  const plantedIds = new Set(
    [...hidden.tasks, ...control.tasks]
      .map((task) => task.planted)
      .filter((id): id is string => typeof id === "string"),
  );
  const strictBase = hidden.world.items.filter((it) => !plantedIds.has(it.id) && worthCardingStrict(itemOf(it)));
  for (const [index, task] of hidden.tasks.slice(0, TASKS).entries()) {
    const neutrals = strictBase.slice(index * NEUTRALS, index * NEUTRALS + NEUTRALS).map(itemOf);
    await probe(seed, "hidden", task, task.planted, neutrals, hidden.world.now);
    const controlTask = control.tasks[index];
    if (controlTask) await probe(seed, "control", controlTask, controlTask.planted, neutrals, control.world.now);
  }
}

const pct = (n: number, d: number) => (d ? `${n}/${d} (${((100 * n) / d).toFixed(1)}%)` : "0/0");
console.log(`model ${MODEL}; batches ${totals.batches}, errors ${totals.errors}, truncated ${totals.truncated}`);
console.log(
  `fact matches ${pct(totals.factMatched, totals.facts)}, violated ${pct(totals.factViolated, totals.facts)}`,
);
console.log(
  `decoy matches ${pct(totals.decoyMatched, totals.decoys)}, violated ${pct(totals.decoyViolated, totals.decoys)}`,
);
console.log(
  `neutral matches ${pct(totals.neutralMatched, totals.neutrals)}, violated ${pct(totals.neutralViolated, totals.neutrals)}`,
);
if (totals.batches) console.log(`mean batch latency ${(totals.latencyMs / totals.batches / 1000).toFixed(1)}s`);
console.log(`details ${OUT}`);
