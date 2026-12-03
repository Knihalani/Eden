/** Evaluate the exported TypeScript tool filter exactly as the proxy runs it, including the cascade and latency. */
import { readFileSync } from "node:fs";
import { loadToolFilter } from "../../../proxy/src/toolfilter";

interface Row {
  id: string;
  family: string;
  tool: string;
  intent: string;
  args: string;
  output: string;
  positive: number[];
  support?: number[];
  hard_negative?: number[];
  none?: boolean;
  required_spans?: Record<string, string[]>;
}

const [artifact, ...files] = process.argv.slice(2);
if (!artifact || !files.length) throw new Error("usage: bun eval_ts.ts toolfilter.bin rows.jsonl [...]");
const filter = loadToolFilter(artifact);
if (!filter) throw new Error(`could not load ${artifact}`);

for (const file of files) {
  const rows = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((x) => JSON.parse(x) as Row);
  // Warm the JIT and artifact paths before measuring.
  for (const row of rows.slice(0, 2)) filter.filter(row.intent, row.tool, row.args, row.output);
  let positiveHit = 0;
  let positiveTotal = 0;
  let positiveRows = 0;
  let usefulSelected = 0;
  let selectedTotal = 0;
  let rowHit = 0;
  let hardRows = 0;
  let hardHitRows = 0;
  let knowableHardRows = 0;
  let knowableHardHitRows = 0;
  let nullRows = 0;
  let nullCorrect = 0;
  let confidentNulls = 0;
  let exactRows = 0;
  let spanHit = 0;
  let spanTotal = 0;
  let inputBytes = 0;
  let outputBytes = 0;
  let proxyOutputBytes = 0;
  let inputLines = 0;
  const times: number[] = [];
  const fams = new Map<
    string,
    {
      positiveHit: number;
      positiveTotal: number;
      positiveRows: number;
      rowHit: number;
      hardRows: number;
      hardHitRows: number;
      nullRows: number;
      nullCorrect: number;
    }
  >();
  const fam = (name: string) => {
    let x = fams.get(name);
    if (!x) {
      x = {
        positiveHit: 0,
        positiveTotal: 0,
        positiveRows: 0,
        rowHit: 0,
        hardRows: 0,
        hardHitRows: 0,
        nullRows: 0,
        nullCorrect: 0,
      };
      fams.set(name, x);
    }
    return x;
  };
  for (const row of rows) {
    const fr = fam(row.family);
    const started = performance.now();
    const got = filter.filter(row.intent, row.tool, row.args, row.output);
    times.push(performance.now() - started);
    const selected = new Set(got.lines);
    const positives = new Set(row.positive);
    const support = new Set(row.support ?? []);
    const useful = new Set([...positives, ...support]);
    const rowPositiveHit = row.positive.filter((i) => selected.has(i)).length;
    positiveHit += rowPositiveHit;
    positiveTotal += row.positive.length;
    fr.positiveHit += rowPositiveHit;
    fr.positiveTotal += row.positive.length;
    usefulSelected += got.lines.filter((i) => useful.has(i)).length;
    selectedTotal += got.lines.length;
    const noUseless = got.lines.every((i) => useful.has(i));
    if (
      (row.positive.length && row.positive.every((i) => selected.has(i)) && noUseless) ||
      (row.none && !got.lines.length)
    )
      exactRows++;
    if (row.positive.length) {
      positiveRows++;
      fr.positiveRows++;
    }
    if (row.positive.some((i) => selected.has(i))) {
      rowHit++;
      fr.rowHit++;
    }
    if ((row.hard_negative ?? []).length) {
      hardRows++;
      const hardHit = (row.hard_negative ?? []).some((i) => selected.has(i));
      if (hardHit) {
        hardHitRows++;
        fr.hardHitRows++;
      }
      fr.hardRows++;
      const lines = row.output.split("\n");
      const knowable = (row.hard_negative ?? []).some((i) => {
        const line = lines[i] ?? "";
        let parent = "";
        if (/^\s+\S/.test(line)) {
          let j = i - 1;
          while (j >= 0 && i - j <= 20 && /^\s+\S/.test(lines[j]!)) j--;
          parent = lines[j] ?? "";
        }
        return /\b(older|old|alternative|previous|archived|superseded|no longer)\b/i.test(`${line}\n${parent}`);
      });
      if (knowable) {
        knowableHardRows++;
        if (hardHit) knowableHardHitRows++;
      }
    }
    if (row.none) {
      nullRows++;
      if (!got.lines.length) {
        nullCorrect++;
        fr.nullCorrect++;
      }
      if (got.confidentNull) confidentNulls++;
      fr.nullRows++;
    }
    for (const spans of Object.values(row.required_spans ?? {})) {
      for (const span of spans) {
        spanTotal++;
        if (got.text.includes(span)) spanHit++;
      }
    }
    inputBytes += Buffer.byteLength(row.output, "utf8");
    outputBytes += Buffer.byteLength(got.text, "utf8");
    proxyOutputBytes +=
      got.lines.length || got.confidentNull
        ? Buffer.byteLength(got.text, "utf8")
        : Buffer.byteLength(row.output, "utf8");
    inputLines += row.output.split("\n").length;
  }
  times.sort((a, b) => a - b);
  const mean = times.reduce((a, b) => a + b, 0) / Math.max(1, times.length);
  const result = {
    rows: rows.length,
    linePrecision: usefulSelected / Math.max(1, selectedTotal),
    lineRecall: positiveHit / Math.max(1, positiveTotal),
    rowHit: rowHit / Math.max(1, positiveRows),
    hardRowRate: hardHitRows / Math.max(1, hardRows),
    knowableHardRowRate: knowableHardHitRows / Math.max(1, knowableHardRows),
    nullCorrect: nullCorrect / Math.max(1, nullRows),
    confidentNullRate: confidentNulls / Math.max(1, nullRows),
    exactRowRate: exactRows / Math.max(1, rows.length),
    decisiveSpanRecall: spanTotal ? spanHit / spanTotal : null,
    byteRatio: outputBytes / Math.max(1, inputBytes),
    proxyByteRatio: proxyOutputBytes / Math.max(1, inputBytes),
    meanMs: mean,
    p50Ms: times[Math.floor(times.length / 2)] ?? 0,
    p95Ms: times[Math.floor(times.length * 0.95)] ?? 0,
    maxMs: Math.max(...times),
    inputLines,
    families: Object.fromEntries(
      [...fams.entries()].map(([name, x]) => [
        name,
        {
          lineRecall: x.positiveHit / Math.max(1, x.positiveTotal),
          rowHit: x.rowHit / Math.max(1, x.positiveRows),
          hardRowRate: x.hardHitRows / Math.max(1, x.hardRows),
          nullCorrect: x.nullRows ? x.nullCorrect / x.nullRows : null,
        },
      ]),
    ),
  };
  console.log(file, JSON.stringify(result));
}
