/** Honest model/runtime ablation: raw line logits, hierarchical logits, or full production selection. */
import { readFileSync } from "node:fs";
import { loadToolFilter } from "../../../proxy/src/toolfilter";

const mode = process.argv[2] ?? "full";
if (!["raw", "hier", "full"].includes(mode)) throw new Error("usage: eval_ablate.ts raw|hier|full artifact rows...");
const [artifact, ...files] = process.argv.slice(3);
const filter = loadToolFilter(artifact);
if (!filter) throw new Error(`could not load ${artifact}`);
const h = (filter as any).h as { threshold?: number; margin?: number };
for (const file of files) {
  let rows = 0,
    posRows = 0,
    rowHit = 0,
    hardRows = 0,
    hardHit = 0,
    nullRows = 0,
    nullCorrect = 0,
    exactRows = 0;
  let recSum = 0,
    precSum = 0,
    inBytes = 0,
    outBytes = 0;
  for (const line of readFileSync(file, "utf8").trim().split("\n")) {
    const row = JSON.parse(line);
    rows++;
    let selected: number[];
    let text = "";
    if (mode === "full") {
      const got = filter.filter(row.intent, row.tool, row.args, row.output);
      selected = got.lines;
      text = got.text;
    } else {
      const got =
        mode === "raw"
          ? filter.rawScore(row.intent, row.tool, row.args, row.output)
          : filter.score(row.intent, row.tool, row.args, row.output);
      const order = [...got.utility.keys()].sort((a, b) => got.utility[b]! - got.utility[a]!);
      const best = order.length ? got.utility[order[0]!]! : -1e9;
      const threshold = h.threshold ?? 0;
      const margin = h.margin ?? 12;
      selected = order.filter((i) => got.utility[i]! >= threshold && got.utility[i]! >= best - margin);
      const lines = row.output.split("\n");
      text = selected
        .sort((a, b) => a - b)
        .map((i) => lines[i])
        .join("\n");
    }
    const sel = new Set(selected),
      pos = new Set(row.positive ?? []),
      use = new Set([...(row.positive ?? []), ...(row.support ?? [])]),
      hard = new Set(row.hard_negative ?? []);
    if (pos.size) {
      posRows++;
      recSum += [...pos].filter((i) => sel.has(i)).length / pos.size;
    }
    precSum += selected.length ? [...sel].filter((i) => use.has(i)).length / selected.length : 1;
    if ([...pos].some((i) => sel.has(i))) rowHit++;
    if (hard.size) {
      hardRows++;
      if ([...hard].some((i) => sel.has(i))) hardHit++;
    }
    if (row.none) {
      nullRows++;
      if (!selected.length) nullCorrect++;
    }
    const noUseless = selected.every((i) => use.has(i));
    if ((pos.size && [...pos].every((i) => sel.has(i)) && noUseless) || (row.none && !selected.length)) exactRows++;
    inBytes += Buffer.byteLength(row.output);
    outBytes += Buffer.byteLength(text);
  }
  console.log(
    file,
    JSON.stringify({
      mode,
      rows,
      lineRecall: recSum / Math.max(1, posRows),
      linePrecision: precSum / rows,
      rowHit: rowHit / Math.max(1, posRows),
      hardRowRate: hardHit / Math.max(1, hardRows),
      nullCorrect: nullCorrect / Math.max(1, nullRows),
      exactRowRate: exactRows / rows,
      byteRatio: outBytes / Math.max(1, inBytes),
    }),
  );
}
