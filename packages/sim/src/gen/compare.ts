/**
 * `bun packages/sim/src/gen/compare.ts BASE ARM [ARM…]` — paired differences between benchmark runs
 * (EDEN_GEN_DIR/runs/<name>.json), question by question: for each split and source kind, the arm's mean `cited` over
 * wordings minus the base's, with a 95% bootstrap interval over questions, and the same for `shown` and for the worst
 * wording. A difference whose interval excludes 0 is reported with a `*`.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { genDir } from "./corpus";
import type { Row } from "./run";
import { meanCi } from "./score";

type Field = "cited" | "shown" | "answered";

function perQuestion(
  rows: Row[],
): Map<string, { split: string; kind: string; src: string; mean: Record<Field, number>; worst: number }> {
  const by = new Map<string, Row[]>();
  for (const r of rows) by.set(`${r.corpus}#${r.question}`, [...(by.get(`${r.corpus}#${r.question}`) ?? []), r]);
  const out = new Map();
  for (const [k, rs] of by) {
    out.set(k, {
      split: rs[0]!.split,
      kind: rs[0]!.kind,
      src: rs[0]!.sourceKind,
      mean: {
        cited: rs.reduce((a, r) => a + r.cited, 0) / rs.length,
        shown: rs.reduce((a, r) => a + r.shown, 0) / rs.length,
        answered: rs.reduce((a, r) => a + (r.answered ?? r.shown), 0) / rs.length,
      },
      worst: Math.min(...rs.map((r) => r.cited)),
    });
  }
  return out;
}

type PerQuestion = ReturnType<typeof perQuestion>;

const load = (name: string) =>
  perQuestion((JSON.parse(readFileSync(join(genDir(), "runs", `${name}.json`), "utf8")) as { rows: Row[] }).rows);

/** The questions both runs hold, keyed by split and by split and source kind. */
function groupsOf(base: PerQuestion, other: PerQuestion): Map<string, string[]> {
  const groups = new Map<string, string[]>();
  for (const [k, q] of base) {
    if (!other.has(k)) continue;
    for (const g of [q.split, `${q.split} ${q.src}`]) groups.set(g, [...(groups.get(g) ?? []), k]);
  }
  return groups;
}

const fmt = (c: ReturnType<typeof meanCi>) => {
  const p = (x: number) => `${x >= 0 ? "+" : ""}${(100 * x).toFixed(1)}`;
  return `${p(c.mean).padStart(6)} [${p(c.lo)}, ${p(c.hi)}]${c.lo > 0 || c.hi < 0 ? "*" : " "}`;
};

if (import.meta.main) {
  const [baseName, ...arms] = process.argv.slice(2);
  if (!baseName || arms.length === 0) throw new Error("usage: compare.ts BASE ARM [ARM…]");
  const base = load(baseName);
  for (const arm of arms) {
    const other = load(arm);
    console.log(`\n${arm} − ${baseName} (paired by question; points)`);
    for (const [g, keys] of [...groupsOf(base, other)].sort()) {
      const d = (f: (x: NonNullable<ReturnType<typeof base.get>>) => number) =>
        meanCi(keys.map((k) => f(other.get(k)!) - f(base.get(k)!)));
      console.log(
        `  ${g.padEnd(22)} cited ${fmt(d((x) => x.mean.cited))}  shown ${fmt(d((x) => x.mean.shown))}` +
          `  answered ${fmt(d((x) => x.mean.answered))}  worst ${fmt(d((x) => x.worst))}  n=${keys.length}`,
      );
    }
  }
}
