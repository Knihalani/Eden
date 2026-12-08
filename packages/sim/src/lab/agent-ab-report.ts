#!/usr/bin/env bun
/**
 * The tables of docs/research/agent-ab.md from an agent-ab.ts results file: per condition and task kind (requests,
 * arriving messages, off-world), fact recall and success by the grader, the lexical cross-check, calls, tokens, cost
 * and wall time; paired fact-recall differences between conditions with a cluster-bootstrap 95% interval over
 * seeds; and how often the grader agrees with the lexical check.
 *
 *   bun packages/sim/src/lab/agent-ab-report.ts ab.json [more.json ...] [--injections dump.jsonl]
 *     [--record [label]] [--note text]
 *
 * Several results files are merged: their tasks and results pooled, a task run under the same condition in two files
 * kept from the later file. The hidden-context tasks also get a per-suite table (suites.ts).
 */
import { readFileSync } from "node:fs";
import { sanitizeForStore } from "@eden/redact";
import { Rng } from "../rng";
import { record, tidy } from "./ledger";
import { sameSelection, selectionLine, taskSelection, type TaskSelection } from "./task-kinds";

interface Task {
  id: string;
  /** Absent in results files written before suites.ts: then read from the id. */
  suite?: string;
  kind: "request" | "arrival" | "offworld" | "hidden" | "control" | "neutral";
  type: string;
  must: { id: string; detail: string }[];
}
interface Result {
  task: string;
  condition: string;
  runId?: string;
  answer: string;
  modelCalls: number;
  toolCalls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  edenCostUsd?: number;
  edenModelCalls?: number;
  injectedItems: number;
  firstInjectedItems?: number;
  plantedInjected?: number;
  firstPlantedInjected?: number;
  lateItems?: number;
  wallMs: number;
  error?: string;
  facts?: Record<string, boolean>;
  edenGuideText?: string;
  leaked?: boolean;
}

// Positional arguments are results files; `--record` takes an optional label and `--note` a value.
const argv = process.argv.slice(2);
const files: string[] = [];
let injectionsFile = "";
for (let i = 0; i < argv.length; i++) {
  const a = argv[i]!;
  if (a === "--note") i++;
  else if (a === "--injections") {
    injectionsFile = argv[++i] ?? "";
    if (!injectionsFile) throw new Error("--injections needs a JSONL file");
  } else if (a === "--record") {
    if (argv[i + 1] && !argv[i + 1]!.startsWith("--") && !argv[i + 1]!.endsWith(".json")) i++;
  } else if (!a.startsWith("--")) files.push(a);
}
if (!files.length) throw new Error("usage: agent-ab-report.ts results.json [more.json ...]");
interface RunFile {
  taskSelection?: TaskSelection;
  protocol?: string;
  model: string;
  grader: string;
  spent: number;
  seeds?: number[];
  tasks: Task[];
  results: Result[];
}
const runs = files.map((f) => JSON.parse(readFileSync(f, "utf8")) as RunFile);
const protocols = new Set(runs.map((r) => r.protocol ?? "legacy"));
if (protocols.size > 1)
  throw new Error(
    `results files use different benchmark protocols (${[...protocols].join(", ")}); report them separately`,
  );
sameSelection(runs.map((r) => r.taskSelection));
const SELECTION =
  runs[0]?.taskSelection ??
  taskSelection(
    null,
    runs.flatMap((r) => r.tasks),
  );
console.log(selectionLine(SELECTION));
const joined = (xs: string[]) => [...new Set(xs)].join(",");
const run = {
  model: joined(runs.map((r) => r.model)),
  grader: joined(runs.map((r) => r.grader)),
  spent: runs.reduce((n, r) => n + r.spent, 0),
  seeds: [...new Set(runs.flatMap((r) => r.seeds ?? []))],
  tasks: [...new Map(runs.flatMap((r) => r.tasks).map((t) => [t.id, t])).values()],
};
// A report cannot pair unlike agent models: rows carry their arm, not the file's model, so a shared baseline
// would otherwise be deduplicated to one model and compared with another model's variant.
if (new Set(runs.map((r) => r.model)).size > 1) {
  const seen = new Set<string>();
  const overlap = runs.some((runFile) =>
    runFile.results.some((r) => {
      const key = `${r.task}\u0000${r.condition}`;
      const duplicate = seen.has(key);
      seen.add(key);
      return duplicate;
    }),
  );
  if (overlap) {
    throw new Error(
      "multi-file report mixes agent models for the same task and condition; report each agent model separately",
    );
  }
}
// The later file wins for a task run under the same condition.
const results = [...new Map(runs.flatMap((r) => r.results).map((r) => [`${r.task}\u0000${r.condition}`, r])).values()];
const tasks = new Map(run.tasks.map((t) => [t.id, t]));
/** A task's suite: recorded, or the id's second part (`w41:heldout2-control:<template>`) for hidden-context tasks. */
const suiteOf = (t: Task) =>
  t.suite ??
  (t.kind === "hidden" || t.kind === "control" || t.kind === "neutral"
    ? (t.id.split(":")[1] ?? "hidden").replace(/-(control|neutral)$/, "")
    : "lookups");
const conditions = [...new Set(results.map((r) => r.condition))];
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
/** The delivery table is about Eden's handoff; none/tools baselines never had one, with or without `-act`. */
const noEden = (condition: string) => {
  const stem = condition.split("+")[0]!.split("@")[0]!;
  const acted = stem.endsWith("-act") ? stem.slice(0, -4) : stem;
  const base = acted.split("~")[0]!;
  return base === "none" || base === "tools";
};

const STOP = new Set("the a an at on in of to for and or with by from is are be not before after".split(" "));
/** A fact's distinctive tokens: words of three or more letters and anything with a digit or a currency sign. */
const tokens = (s: string) =>
  (
    s
      .toLowerCase()
      .replace(/,/g, "")
      .match(/[a-z0-9£$€%]+(?:[.:][0-9]+)*/g) ?? []
  ).filter((w) => !STOP.has(w) && (w.length >= 3 || /\d/.test(w)));
/** The lexical check: 70% of a fact's distinctive tokens appear in the answer. */
const lexical = (detail: string, answer: string) => {
  const t = tokens(detail);
  const a = answer.toLowerCase().replace(/,/g, "");
  return t.length > 0 && t.filter((w) => a.includes(w)).length / t.length >= 0.7;
};
const recall = (r: Result) => {
  const must = tasks.get(r.task)!.must;
  return must.filter((m) => r.facts?.[m.id]).length / Math.max(1, must.length);
};

const ok = results.filter((r) => !r.error && tasks.has(r.task));
const ungraded = ok.filter((r) => tasks.get(r.task)!.kind !== "offworld" && !r.facts).length;
console.log(`model ${run.model}, grader ${run.grader}, spent $${run.spent.toFixed(4)}, ${results.length} runs`);
console.log(`errors ${results.length - ok.length}, ungraded ${ungraded}${ungraded ? " (left out of recall)" : ""}`);

for (const kind of ["request", "arrival", "hidden", "control", "neutral", "offworld"] as const) {
  const rows = conditions.filter((c) => ok.some((r) => r.condition === c && tasks.get(r.task)!.kind === kind));
  // A kind no run has prints nothing (neutral is new: a results file without it reads as before).
  if (kind === "neutral" && !rows.length) continue;
  console.log(`\n== ${kind}${kind === "neutral" ? " (nothing planted: any concern counts as a false one)" : ""}`);
  for (const c of conditions) {
    const rs = ok.filter((r) => r.condition === c && tasks.get(r.task)!.kind === kind);
    if (!rs.length) continue;
    const graded = rs.filter((r) => r.facts);
    const success = mean(graded.map((r) => (recall(r) === 1 ? 1 : 0)));
    const lexicalRecall = mean(
      rs.map((r) => mean(tasks.get(r.task)!.must.map((m) => (lexical(m.detail, r.answer) ? 1 : 0)))),
    );
    // On control/neutral rows the same grader bit is a false concern, not recall: name it what it means so a
    // powered benchmark's safety endpoint cannot be read as a win.
    let facts: string;
    if (kind === "offworld") facts = "";
    else if (kind === "control" || kind === "neutral")
      facts = ` false ${mean(graded.map(recall)).toFixed(3)} lexical ${lexicalRecall.toFixed(3)}`;
    else
      facts =
        ` facts ${mean(graded.map(recall)).toFixed(3)} success ${success.toFixed(3)}` +
        ` lexical ${lexicalRecall.toFixed(3)}`;
    const wall = rs.map((r) => r.wallMs).sort((a, b) => a - b)[Math.floor(rs.length / 2)]! / 1000;
    const planted = mean(rs.map((r) => r.plantedInjected ?? 0)).toFixed(2);
    const firstPlanted = mean(rs.map((r) => r.firstPlantedInjected ?? 0)).toFixed(2);
    // Quality rates omit ungraded rows. Say how many rows actually entered them; a partial checkpoint otherwise
    // reads as though all of its completed agent rows had already been graded.
    const gradedRows = kind === "offworld" ? rs.length : graded.length;
    const n = gradedRows === rs.length ? String(rs.length) : `${gradedRows}/${rs.length}`;
    console.log(
      `${c.padEnd(11)} n=${n.padStart(3)}${facts}` +
        ` calls ${mean(rs.map((r) => r.modelCalls)).toFixed(2)} tools ${mean(rs.map((r) => r.toolCalls)).toFixed(2)}` +
        ` in ${mean(rs.map((r) => r.promptTokens)).toFixed(0)} out ${mean(rs.map((r) => r.completionTokens)).toFixed(0)}` +
        ` planted ${planted} first ${firstPlanted}` +
        ` injected ${mean(rs.map((r) => r.injectedItems)).toFixed(2)} late ${mean(rs.map((r) => r.lateItems ?? 0)).toFixed(2)}` +
        ` edenCalls ${mean(rs.map((r) => r.edenModelCalls ?? 0)).toFixed(2)}` +
        ` $/1k ${(1000 * mean(rs.map((r) => r.costUsd + (r.edenCostUsd ?? 0)))).toFixed(3)} p50 ${wall.toFixed(1)}s` +
        ` leaks ${rs.filter((r) => r.leaked).length}`,
    );
  }
}

// Paired differences: the same task under two conditions. Tasks of one synthetic user are not independent, so the
// interval bootstraps seed clusters (`w41:synth-val:...`) rather than individual tasks; an id without a seed prefix is
// its own cluster, preserving the old behaviour for the hand-written suites.
const clusterOf = (task: string) => /^w\d+:/.exec(task)?.[0] ?? task;
const byTask = new Map<string, Map<string, number>>();
for (const r of ok) {
  if (tasks.get(r.task)!.kind === "offworld" || !r.facts) continue;
  if (!byTask.has(r.task)) byTask.set(r.task, new Map());
  byTask.get(r.task)!.set(r.condition, recall(r));
}
const rng = new Rng(1);
console.log("\n== paired fact-recall differences, bootstrap 95% interval");
const basePairs: (readonly [string, string])[] = [
  ["eden", "tools"],
  ["both", "tools"],
  ["eden-judge", "tools"],
  ["both-judge", "tools"],
  ["eden-judge", "eden"],
  ["both-judge", "both"],
  ["eden+p", "eden"],
  ["both+p", "both"],
  ["eden-judge+p", "eden-judge"],
  ["both-judge+p", "both-judge"],
  ["eden-judge+p", "tools"],
  ["both-judge+p", "tools"],
  // The oracle candidate pair isolates checked-fact presentation; there is no unsuffixed arm in those runs.
  ["eden+oracleFactsCand", "eden+oracleCand"],
  ["eden+oracleWhyCand", "eden+oracleCand"],
  ["eden+oracleWhyCand", "eden+oracleFactsCand"],
  ["eden+oracleRawCand", "eden+oracleCand"],
  ["eden+oracleWhyCand", "eden+oracleRawCand"],
];
// Guide arms are named by the harness rather than listed in --conditions; compare each with the exact arm it
// reran, including settings variants (`eden+p+edenGuide` against `eden+p`).
const unwaited = (condition: string) => condition.replace(/\+w\d+(?=\+edenGuide|$)/, "");
const withWait = (condition: string, wait: string) =>
  condition.endsWith("+edenGuide")
    ? `${condition.slice(0, -"+edenGuide".length)}${wait}+edenGuide`
    : `${condition}${wait}`;
/** A result arm's core plus the harness modifiers appended after it (`+w5000`, then `+edenGuide`). */
const splitArm = (condition: string) => {
  let core = condition;
  const guided = core.endsWith("+edenGuide");
  if (guided) core = core.slice(0, -"+edenGuide".length);
  const wait = core.match(/\+w\d+$/)?.[0] ?? "";
  if (wait) core = core.slice(0, -wait.length);
  return { core, wait, guided };
};
const joinArm = (core: string, wait: string, guided: boolean) => `${core}${wait}${guided ? "+edenGuide" : ""}`;
const armShapes = [
  ...new Map(
    conditions.map((c) => {
      const parts = splitArm(c);
      return [`${parts.wait}\0${parts.guided}`, parts] as const;
    }),
  ).values(),
];
const pairs = [
  ...basePairs,
  ...basePairs.flatMap(([a, b]) =>
    armShapes.flatMap(({ wait, guided }) => {
      const aa = joinArm(a, wait, guided);
      const bb = joinArm(b, wait, guided);
      return conditions.includes(aa) && conditions.includes(bb) ? [[aa, bb] as const] : [];
    }),
  ),
  ...basePairs.flatMap(([a, b]) =>
    conditions
      .filter((c) => c !== a && unwaited(c) === a)
      .map((c) => {
        const wait = c.match(/\+w\d+(?=\+edenGuide|$)/)?.[0] ?? "";
        const matched = wait ? withWait(unwaited(b), wait) : unwaited(b);
        return [c, conditions.includes(matched) ? matched : unwaited(b)] as const;
      }),
  ),
  ...conditions.filter((c) => c !== unwaited(c)).map((c) => [c, unwaited(c)] as const),
  ...conditions.filter((c) => c.endsWith("+edenGuide")).map((c) => [c, c.slice(0, -"+edenGuide".length)] as const),
  // `cardsLocal` and `cardsHydrate` carry different explanatory tags, so the generic suffix pairer cannot line
  // them up. Compare matching shapes directly: this is the extraction effect after hydration cost is held fixed.
  ...conditions.flatMap((c) => {
    const parts = splitArm(c);
    const match = /^(.*)\+cardsLocal(?:\[cards=[^\]]+\])?$/.exec(parts.core);
    if (!match) return [];
    const hydrateCore = `${match[1]}+cardsHydrate`;
    const other = conditions.find((candidate) => {
      const otherParts = splitArm(candidate);
      return (
        otherParts.wait === parts.wait &&
        otherParts.guided === parts.guided &&
        (otherParts.core === hydrateCore || otherParts.core.startsWith(`${hydrateCore}[cards=`))
      );
    });
    return other ? [[c, other] as const] : [];
  }),
  // Setting/role variants are the experiment of most local runs (`eden+oracleFacts`, `both+h`); compare each
  // with the same base arm rather than requiring a hand-coded pair for every suffix.
  ...conditions.flatMap((c) => {
    const parts = splitArm(c);
    const plus = parts.core.lastIndexOf("+");
    if (plus <= 0) return [];
    const baseCore = parts.core.slice(0, plus);
    const cardTag = parts.core.match(/\[cards=[^\]]+\]$/)?.[0] ?? "";
    const tagged = joinArm(`${baseCore}${cardTag}`, parts.wait, parts.guided);
    const plain = joinArm(baseCore, parts.wait, parts.guided);
    const base = conditions.includes(tagged) ? tagged : plain;
    return conditions.includes(base) ? [[c, base] as const] : [];
  }),
];
for (const [a, b] of [...new Map(pairs.map((p) => [p.join("\0"), p])).values()]) {
  // Pooled only where the kinds measure one thing: a hidden task's hit and a control's false alarm do not add.
  const mixed = run.tasks.some((t) => t.kind === "control" || t.kind === "neutral");
  for (const kind of [mixed ? undefined : null, "request", "arrival", "hidden", "control", "neutral"] as const) {
    if (kind === undefined) continue;
    const xs = [...byTask]
      .filter(([t, v]) => v.has(a) && v.has(b) && (kind === null || tasks.get(t)!.kind === kind))
      .map(([t, v]) => ({ cluster: clusterOf(t), diff: v.get(a)! - v.get(b)! }));
    if (!xs.length) continue;
    const clusters = [...new Set(xs.map((x) => x.cluster))].map(
      (cluster) => [cluster, xs.filter((x) => x.cluster === cluster).map((x) => x.diff)] as const,
    );
    const f = (x: number) => (x >= 0 ? "+" : "") + x.toFixed(3);
    const point = mean(xs.map((x) => x.diff));
    if (clusters.length < 3) {
      console.log(
        `${a.padEnd(10)} - ${b.padEnd(6)} ${(kind ?? "all").padEnd(8)} n=${String(xs.length).padStart(3)} ` +
          `clusters=${String(clusters.length).padStart(2)} ${f(point)} (interval needs 3+ seed clusters)`,
      );
      continue;
    }
    const boots = Array.from({ length: 2_000 }, () => {
      const sample = Array.from(
        { length: clusters.length },
        () => clusters[Math.floor(rng.next() * clusters.length)]![1],
      ).flat();
      return mean(sample);
    }).sort((x, y) => x - y);
    console.log(
      `${a.padEnd(10)} - ${b.padEnd(6)} ${(kind ?? "all").padEnd(8)} n=${String(xs.length).padStart(3)} ` +
        `clusters=${String(clusters.length).padStart(2)} ${f(point)} (${f(boots[50]!)}..${f(boots[1_949]!)})`,
    );
  }
}

// Delivery versus use: a powered local run records whether the task's planted item reached the first prompt. This
// separates "Eden never handed it over" from "the small model had it and did not use it"; older files lack the field
// and print nothing rather than reading missing as undelivered.
const deliveryRows = ok.filter(
  (r) => r.plantedInjected !== undefined && ["hidden", "control"].includes(tasks.get(r.task)!.kind),
);
if (deliveryRows.length) {
  console.log("\n== planted-item delivery and use");
  for (const kind of ["hidden", "control"] as const) {
    for (const c of conditions) {
      const rs = deliveryRows.filter((r) => r.condition === c && tasks.get(r.task)!.kind === kind);
      if (!rs.length || noEden(c)) continue;
      const graded = rs.filter((r) => r.facts);
      const withItem = graded.filter((r) => r.plantedInjected);
      const withoutItem = graded.filter((r) => !r.plantedInjected);
      const endpoint = kind === "hidden" ? "recall" : "false";
      console.log(
        `${c.padEnd(11)} ${kind.padEnd(7)} firstPlanted ${mean(rs.map((r) => r.firstPlantedInjected ?? 0)).toFixed(2)}` +
          ` planted ${mean(rs.map((r) => r.plantedInjected ?? 0)).toFixed(2)}` +
          ` ${endpoint}WhenPlanted ${withItem.length ? mean(withItem.map(recall)).toFixed(3) : "-"} (n=${withItem.length})` +
          ` ${endpoint}WhenMissing ${withoutItem.length ? mean(withoutItem.map(recall)).toFixed(3) : "-"} (n=${withoutItem.length})`,
      );
    }
  }
}

interface InjectionRow {
  condition: string;
  task: string;
  runId?: string;
  step: number;
  planted: string | null;
  reason?: string;
  text: string;
  citations: string[];
}

// Injection dumps join the outcome to what the model could actually read. A citation alone is not usable context:
// compaction or a connector snippet can omit the sentence the detail depends on, so count use misses by how much of
// the hidden detail's distinctive wording survived in the planted item's own packet line. The threshold is the same
// lexical convenience as the answer cross-check — an audit ordering, not proof that a paraphrase was unusable.
if (injectionsFile) {
  const injections = readFileSync(injectionsFile, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as InjectionRow);
  const packetLine = (r: InjectionRow, planted: string) => {
    const at = r.citations.indexOf(planted);
    if (at < 0) return "";
    return r.text.split(/\r\n|\r|\n/).filter((l) => l.startsWith("- ["))[at] ?? "";
  };
  const detailHits = (detail: string, line: string) =>
    tokens(detail).filter((w) => line.toLowerCase().replace(/,/g, "").includes(w)).length /
    Math.max(1, tokens(detail).length);
  const packetEvidence = (r: Result, detail: string) => {
    // Injection dumps append across resumed or repeated benchmark runs; use the newest rows for this task/arm.
    const rows = injections
      .filter(
        (i) =>
          i.condition === r.condition &&
          i.task === r.task &&
          i.step === 0 &&
          (r.runId ? i.runId === r.runId : !i.runId),
      )
      .reverse();
    const planted = rows.find((i) => i.planted)?.planted ?? "";
    const line = planted ? (rows.map((i) => packetLine(i, planted)).find(Boolean) ?? "") : "";
    return { line, hits: line ? detailHits(detail, line) : 0 };
  };
  const firstRows = (r: Result) => {
    const rows = injections.filter(
      (i) =>
        i.condition === r.condition && i.task === r.task && i.step === 0 && (r.runId ? i.runId === r.runId : !i.runId),
    );
    // Within one run the dump is chronological. Only legacy rows without run ids need the newest-copy reversal.
    return r.runId ? rows : rows.reverse();
  };
  console.log("\n== hidden first-turn delivery by packet reason");
  for (const c of conditions) {
    if (noEden(c)) continue;
    const rs = ok.filter((r) => r.condition === c && tasks.get(r.task)!.kind === "hidden" && r.facts);
    if (!rs.length) continue;
    const counts = new Map<string, number>();
    for (const r of rs) {
      let reason = "not-first-turn";
      if (r.firstPlantedInjected === 1) {
        reason = "injected-no-row";
        const hit = firstRows(r).find((i) => i.planted && i.citations.includes(i.planted));
        if (hit) reason = hit.reason?.split(":")[0] || "unknown";
      }
      counts.set(reason, (counts.get(reason) ?? 0) + 1);
    }
    console.log(
      `${c.padEnd(11)} n=${String(rs.length).padStart(3)} ` +
        [...counts]
          .sort((a, b) => b[1] - a[1])
          .map(([k, n]) => `${k} ${n}`)
          .join(", "),
    );
  }
  console.log("\n== control first packets by reason and concern");
  for (const c of conditions) {
    if (noEden(c)) continue;
    const rs = ok.filter((r) => r.condition === c && tasks.get(r.task)!.kind === "control" && r.facts);
    if (!rs.length) continue;
    const counts = new Map<string, { n: number; concern: number }>();
    for (const r of rs) {
      const first = firstRows(r)[0];
      let key: string;
      if (first) key = first.reason?.split(":")[0] || "unknown";
      else if ((r.firstInjectedItems ?? 0) > 0) key = "injected-no-row";
      else key = "no-packet";
      const x = counts.get(key) ?? { n: 0, concern: 0 };
      x.n++;
      if (recall(r) > 0) x.concern++;
      counts.set(key, x);
    }
    console.log(
      `${c.padEnd(11)} n=${String(rs.length).padStart(3)} ` +
        [...counts]
          .sort((a, b) => b[1].n - a[1].n)
          .map(([k, x]) => `${k} ${x.concern}/${x.n}`)
          .join(", "),
    );
  }

  console.log("\n== hidden planted-packet detail survival");
  for (const c of conditions) {
    if (noEden(c)) continue;
    const rs = ok.filter(
      (r) => r.condition === c && tasks.get(r.task)!.kind === "hidden" && r.facts && r.firstPlantedInjected === 1,
    );
    if (!rs.length) continue;
    const buckets = { high: 0, partial: 0, low: 0, missing: 0 };
    const hits: number[] = [];
    for (const r of rs) {
      const evidence = packetEvidence(r, tasks.get(r.task)!.must[0]!.detail);
      if (!evidence.line) {
        buckets.missing++;
        continue;
      }
      hits.push(evidence.hits);
      if (evidence.hits >= 0.7) buckets.high++;
      else if (evidence.hits >= 0.3) buckets.partial++;
      else buckets.low++;
    }
    console.log(
      `${c.padEnd(11)} n=${String(rs.length).padStart(3)} meanDetail ${hits.length ? mean(hits).toFixed(3) : "n/a"}` +
        ` >=0.70 ${buckets.high}, 0.30-0.69 ${buckets.partial}, <0.30 ${buckets.low}, noPacketLine ${buckets.missing}`,
    );
  }
  console.log("\n== hidden use misses by surviving packet detail");
  for (const c of conditions) {
    if (noEden(c)) continue;
    const rs = ok.filter(
      (r) =>
        r.condition === c &&
        tasks.get(r.task)!.kind === "hidden" &&
        r.facts &&
        r.firstPlantedInjected === 1 &&
        recall(r) < 1,
    );
    if (!rs.length) continue;
    const buckets = { high: 0, partial: 0, low: 0, missing: 0 };
    const examples: string[] = [];
    for (const r of rs) {
      const t = tasks.get(r.task)!;
      const detail = t.must.find((m) => !r.facts![m.id])?.detail ?? t.must[0]!.detail;
      const evidence = packetEvidence(r, detail);
      if (!evidence.line) {
        buckets.missing++;
        continue;
      }
      if (evidence.hits >= 0.7) buckets.high++;
      else if (evidence.hits >= 0.3) buckets.partial++;
      else buckets.low++;
      if (examples.length < 8 && evidence.hits < 0.7)
        examples.push(`${r.task} detailWords ${evidence.hits.toFixed(2)}`);
    }
    console.log(
      `${c.padEnd(11)} useMisses ${rs.length}: detail>=0.70 ${buckets.high}, 0.30-0.69 ${buckets.partial}, <0.30 ${buckets.low}, noPacketLine ${buckets.missing}` +
        (examples.length ? `; audit ${examples.join(", ")}` : ""),
    );
  }
}

// Hidden-context tasks: how many of each template's tasks each condition raised the hidden fact on.
for (const kind of ["hidden", "control", "neutral"] as const) {
  const hidden = ok.filter((r) => tasks.get(r.task)!.kind === kind && r.facts);
  if (!hidden.length) continue;
  const types = [...new Set(hidden.map((r) => tasks.get(r.task)!.type))];
  let what: string;
  if (kind === "hidden") what = "hidden context raised";
  else if (kind === "control") what = "false concern raised (control)";
  else what = "any concern raised (neutral)";
  console.log(`\n== ${what}, by template (${conditions.join(" / ")})`);
  for (const type of types) {
    const cells = conditions.map((c) => {
      const rs = hidden.filter((r) => r.condition === c && tasks.get(r.task)!.type === type);
      return `${rs.filter((r) => recall(r) === 1).length}/${rs.length}`;
    });
    console.log(`${type.padEnd(16)} ${cells.join("  ")}`);
  }
}

// Per suite: how often each condition raised the hidden fact (hidden tasks) and a false concern (control tasks).
const hiddenSuites = [
  ...new Set(run.tasks.filter((t) => t.kind === "hidden" || t.kind === "control" || t.kind === "neutral").map(suiteOf)),
];
const suiteRate = (c: string, suite: string, kind: "hidden" | "control" | "neutral") => {
  const rs = ok.filter(
    (r) => r.condition === c && r.facts && tasks.get(r.task)!.kind === kind && suiteOf(tasks.get(r.task)!) === suite,
  );
  return { hit: rs.filter((r) => recall(r) === 1).length, n: rs.length };
};
if (hiddenSuites.length) {
  console.log("\n== by suite: hidden fact raised / false concern raised (control)");
  for (const suite of hiddenSuites) {
    for (const c of conditions) {
      const h = suiteRate(c, suite, "hidden");
      const f = suiteRate(c, suite, "control");
      const z = suiteRate(c, suite, "neutral");
      if (!h.n && !f.n && !z.n) continue;
      const cell = (x: { hit: number; n: number }) =>
        x.n ? `${`${x.hit}/${x.n}`.padStart(7)} ${(x.hit / x.n).toFixed(3)}` : `${"-".padStart(7)}      `;
      console.log(
        `${suite.padEnd(10)} ${c.padEnd(13)} hidden ${cell(h)}   false-concern ${cell(f)}` +
          (z.n ? `   neutral-concern ${cell(z)}` : ""),
      );
    }
  }
}

let agree = 0;
let total = 0;
for (const r of ok) {
  if (!r.facts) continue;
  for (const m of tasks.get(r.task)!.must) {
    total++;
    if ((r.facts[m.id] ?? false) === lexical(m.detail, r.answer)) agree++;
  }
}
console.log(
  `\ngrader and lexical check agree on ${agree} of ${total} facts (${(agree / Math.max(1, total)).toFixed(3)})`,
);

// `--record [label]`: the run's summary and every result into the benchmark ledger (bench/, ledger.ts).
const at = process.argv.indexOf("--record");
if (at >= 0) {
  const next = process.argv[at + 1];
  const label = next && !next.startsWith("--") && !next.endsWith(".json") ? next : "agent";
  const metrics: Record<string, number> = { graderAgreement: agree / Math.max(1, total), runs: results.length };
  const q = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.floor((xs.length - 1) * p)] ?? 0;
  for (const c of conditions) {
    for (const kind of ["request", "arrival", "hidden", "control", "neutral", "offworld"] as const) {
      const rs = ok.filter((r) => r.condition === c && tasks.get(r.task)!.kind === kind);
      if (!rs.length) continue;
      const g = rs.filter((r) => r.facts);
      const k = `${c}.${kind}`;
      if (kind !== "offworld") {
        metrics[`${k}.hit`] = mean(g.map(recall));
        metrics[`${k}.success`] = mean(g.map((r) => (recall(r) === 1 ? 1 : 0)));
      }
      metrics[`${k}.n`] = rs.length;
      metrics[`${k}.modelCalls`] = mean(rs.map((r) => r.modelCalls));
      metrics[`${k}.toolCalls`] = mean(rs.map((r) => r.toolCalls));
      metrics[`${k}.inTokens`] = mean(rs.map((r) => r.promptTokens));
      metrics[`${k}.outTokens`] = mean(rs.map((r) => r.completionTokens));
      metrics[`${k}.costPer1k`] = 1000 * mean(rs.map((r) => r.costUsd + (r.edenCostUsd ?? 0)));
      metrics[`${k}.edenCalls`] = mean(rs.map((r) => r.edenModelCalls ?? 0));
      metrics[`${k}.injected`] = mean(rs.map((r) => r.injectedItems));
      metrics[`${k}.late`] = mean(rs.map((r) => r.lateItems ?? 0));
      metrics[`${k}.wallP50`] =
        q(
          rs.map((r) => r.wallMs),
          0.5,
        ) / 1000;
      metrics[`${k}.wallP95`] =
        q(
          rs.map((r) => r.wallMs),
          0.95,
        ) / 1000;
      metrics[`${k}.leaks`] = rs.filter((r) => r.leaked).length;
    }
    for (const suite of hiddenSuites) {
      const h = suiteRate(c, suite, "hidden");
      const f = suiteRate(c, suite, "control");
      if (h.n) metrics[`${c}.suite.${suite}.hidden`] = h.hit / h.n;
      if (f.n) metrics[`${c}.suite.${suite}.falseConcern`] = f.hit / f.n;
      const z = suiteRate(c, suite, "neutral");
      if (z.n) metrics[`${c}.suite.${suite}.neutralConcern`] = z.hit / z.n;
    }
  }
  const rows = results.map((r) => {
    const t = tasks.get(r.task);
    return {
      task: r.task,
      taskSelection: SELECTION,
      kind: t?.kind,
      template: t?.type,
      condition: r.condition,
      edenGuideText: r.edenGuideText ? sanitizeForStore(r.edenGuideText) : null,
      hit: r.facts ? recall(r) : null,
      facts: r.facts ?? null,
      modelCalls: r.modelCalls,
      toolCalls: r.toolCalls,
      inTokens: r.promptTokens,
      outTokens: r.completionTokens,
      costUsd: r.costUsd,
      edenCostUsd: r.edenCostUsd ?? 0,
      edenModelCalls: r.edenModelCalls ?? 0,
      injected: r.injectedItems,
      late: r.lateItems ?? 0,
      wallMs: Math.round(r.wallMs),
      leaked: !!r.leaked,
      error: r.error ?? null,
      answer: r.answer.slice(0, 300),
    };
  });
  // The suites run, in order; a lookups-only run stays "lookups" as before.
  const suite = joined(run.tasks.map(suiteOf));
  const e = record(
    {
      tier: "agent",
      suite,
      label,
      config: { conditions, taskSelection: SELECTION },
      seeds: run.seeds,
      models: { agent: run.model, grader: run.grader },
      costUsd: Number(run.spent.toFixed(4)),
      wallSeconds: 0,
      metrics: tidy(metrics),
      ...(process.argv.includes("--note") ? { note: process.argv[process.argv.indexOf("--note") + 1] } : {}),
    },
    rows,
  );
  console.log(`recorded ${e.id}`);
}
