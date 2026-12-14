/**
 * `bun run gen:bench` — runs the generalisation benchmark (plans/generalisation.md, D2350): every corpus of the splits
 * through the local engine (harness.ts), every committed question in its four wordings, scored model-free (score.ts).
 *
 *   --split dev|test|all     which split (default dev; test is the locked set: run it at milestones only)
 *   --serve default|mcp      default: shipped connectors for mail, an unfamiliar MCP server for every other kind;
 *                            mcp: every source, mail included, through an unfamiliar MCP server
 *   --fresh                  stop the sync at the first warm copy instead of a settled one
 *   --search-only            no Eden: each source's own search, top five items whole (the reference arm)
 *   --config JSON            engine config overrides (an ablation: '{"contactLane":false}')
 *   --embed URL,MODEL        the dense lane over an OpenAI-compatible embeddings endpoint (EDEN_EMBED_MODEL's)
 *   --embed static:DIR       the dense lane over an in-process static (model2vec) embedder
 *   --dense-window N         items per user the dense lane holds
 *   --out NAME               writes EDEN_GEN_DIR/runs/NAME.json (default: the split and serve)
 *
 * Corpora are read from EDEN_GEN_DIR (`gen:build` writes them); questions from bench/gen/questions.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { corpusFile, genDir, readCorpus, type Corpus } from "./corpus";
import { openHarness, TermIndex, type Serve } from "./harness";
import { meanCi, Resolver, scoreAnswer, WORDINGS, type QuestionSet, type Scored, type Wording } from "./score";
import { SPLITS } from "./splits";

export const QUESTIONS_DIR = join(import.meta.dir, "../../../../bench/gen/questions");
export const questionsFile = (corpusId: string) => join(QUESTIONS_DIR, `${corpusId.replace(/[^\w.-]+/g, "_")}.json`);

export interface Row {
  split: string;
  corpus: string;
  sourceKind: string;
  serve: Serve;
  question: string;
  kind: string;
  wording: Wording;
  cited: number;
  shown: number;
  answered: number;
  citations: number;
  ms: number;
}

/** A split entry's corpus id, as the loaders name it. */
export const corpusIdOf = (spec: { origin: string; name: string }) =>
  spec.origin === "stackexchange" ? `stackexchange:${spec.name}.stackexchange.com` : `${spec.origin}:${spec.name}`;

/** Says a corpus is skipped for want of frozen questions; false, so it reads as a filter's rejection. */
function skipped(split: string, id: string): false {
  console.warn(`${split} ${id}: no frozen questions, skipped`);
  return false;
}

export async function runCorpus(
  corpus: Corpus,
  set: QuestionSet,
  split: string,
  options: {
    serve: "default" | "mcp";
    fresh: boolean;
    config?: Record<string, unknown>;
    searchOnly?: boolean;
    embed?: { baseUrl: string; model: string };
    staticEmbed?: string;
    denseWindow?: number;
  },
): Promise<{ rows: Row[]; copy: Record<string, number> }> {
  const serveOf = (kind: string): Serve => {
    if (options.serve === "mcp") return "mcp";
    return kind === "mail" || kind === "calendar" ? "first-party" : "mcp";
  };
  if (options.searchOnly) return searchOnly(corpus, set, split);
  const harness = await openHarness(corpus, {
    serve: (s) => serveOf(s.kind),
    fresh: options.fresh,
    ...(options.config ? { config: options.config } : {}),
    ...(options.embed ? { embed: options.embed } : {}),
    ...(options.staticEmbed ? { staticEmbed: options.staticEmbed } : {}),
    ...(options.denseWindow ? { denseWindow: options.denseWindow } : {}),
  });
  const resolver = new Resolver(corpus);
  const sourceKind = corpus.sources.map((s) => s.kind).join("+");
  const rows: Row[] = [];
  try {
    for (const q of set.questions) {
      for (const wording of WORDINGS) {
        const t0 = performance.now();
        const res = await harness.ask(q.wordings[wording]);
        const s: Scored = scoreAnswer(q, res, resolver);
        rows.push({
          split,
          corpus: corpus.id,
          sourceKind,
          serve: serveOf(corpus.sources[0]!.kind),
          question: q.id,
          kind: q.kind,
          wording,
          ...s,
          ms: Math.round(performance.now() - t0),
        });
      }
    }
  } finally {
    await harness.close();
  }
  return { rows, copy: harness.copy };
}

/**
 * The no-Eden reference: the wording sent to each source's own search, its top five items handed over whole — what an
 * agent with only a search tool would read. Same scorer; the "answer" is the five items' text.
 */
function searchOnly(corpus: Corpus, set: QuestionSet, split: string): { rows: Row[]; copy: Record<string, number> } {
  const resolver = new Resolver(corpus);
  const sources = corpus.sources.map((s) => ({
    s,
    index: new TermIndex(s.items.map((i) => ({ title: i.title, text: i.text, time: i.updatedAt ?? 0 }))),
  }));
  const rows: Row[] = [];
  for (const q of set.questions) {
    for (const wording of WORDINGS) {
      const t0 = performance.now();
      const items = sources.flatMap(({ s, index }) => index.search(q.wordings[wording], [], 5).map((i) => s.items[i]!));
      const res = {
        answer: items.map((i) => `${i.title}\n${i.text}`).join("\n\n"),
        citations: items.map((i) => ({
          itemId: i.id,
          sourceId: i.sourceId,
          title: i.title,
          ...(i.url ? { url: i.url } : {}),
        })),
        usedModel: false,
        costUsd: 0,
        latencyMs: 0,
      };
      rows.push({
        split,
        corpus: corpus.id,
        sourceKind: corpus.sources.map((s) => s.kind).join("+"),
        serve: "first-party",
        question: q.id,
        kind: q.kind,
        wording,
        ...scoreAnswer(q, res, resolver),
        ms: Math.round(performance.now() - t0),
      });
    }
  }
  return { rows, copy: {} };
}

const pct = (x: number) => (Number.isNaN(x) ? "  –  " : `${(100 * x).toFixed(1)}`.padStart(5));
const ci = (c: ReturnType<typeof meanCi>) => `${pct(c.mean)} [${pct(c.lo)}, ${pct(c.hi)}] n=${c.n}`;

/** Per question: mean over wordings, and worst over wordings. */
function perQuestion(rows: Row[], field: "cited" | "shown" | "answered") {
  const by = new Map<string, Row[]>();
  for (const r of rows) {
    const k = `${r.corpus}#${r.question}`;
    by.set(k, [...(by.get(k) ?? []), r]);
  }
  return [...by.values()].map((rs) => ({
    mean: rs.reduce((a, r) => a + r[field], 0) / rs.length,
    worst: Math.min(...rs.map((r) => r[field])),
    first: rs[0]!,
  }));
}

export function report(rows: Row[]): string {
  const out: string[] = [];
  const line = (label: string, rs: Row[]) => {
    const pc = perQuestion(rs, "cited");
    const ps = perQuestion(rs, "shown");
    const pa = perQuestion(rs, "answered");
    out.push(
      `${label.padEnd(44)} cited ${ci(meanCi(pc.map((q) => q.mean)))}  worst ${pct(meanCi(pc.map((q) => q.worst)).mean)}` +
        `   shown ${pct(meanCi(ps.map((q) => q.mean)).mean)}  worst ${pct(meanCi(ps.map((q) => q.worst)).mean)}` +
        `   answered ${pct(meanCi(pa.map((q) => q.mean)).mean)}  worst ${pct(meanCi(pa.map((q) => q.worst)).mean)}`,
    );
  };
  const group = (title: string, key: (r: Row) => string) => {
    out.push(`\n${title}`);
    const keys = [...new Set(rows.map(key))].sort();
    for (const k of keys)
      line(
        `  ${k}`,
        rows.filter((r) => key(r) === k),
      );
  };
  out.push(
    "Generalisation benchmark (model-free; % of questions; cited = gold reached the answer, shown = its evidence in the text)",
  );
  group("By split", (r) => r.split);
  group("By split and source kind", (r) => `${r.split} ${r.sourceKind} (${r.serve})`);
  group("By split and question kind", (r) => `${r.split} ${r.kind}`);
  group("By corpus", (r) => `${r.split} ${r.corpus}`);
  out.push("\nBy wording (cited, mean over questions)");
  for (const w of WORDINGS)
    line(
      `  ${w}`,
      rows.filter((r) => r.wording === w),
    );
  const comparable = (s: string) => rows.filter((r) => r.split === s && r.kind !== "list");
  const dev = perQuestion(comparable("dev"), "cited").map((q) => q.mean);
  const test = perQuestion(comparable("test"), "cited").map((q) => q.mean);
  if (dev.length && test.length) {
    const gap = meanCi(dev).mean - meanCi(test).mean;
    out.push(`\nGap, dev − test on the shared kinds (lookup, who, when), cited: ${(100 * gap).toFixed(1)} points`);
  }
  const ms = rows.map((r) => r.ms).sort((a, b) => a - b);
  out.push(
    `Ask latency p50 ${ms[Math.floor(ms.length / 2)]} ms, p95 ${ms[Math.floor(ms.length * 0.95)]} ms over ${rows.length} asks`,
  );
  return out.join("\n");
}

/** A built corpus's committed questions; throws when the corpus is not built or has none. */
function questionSetOf(id: string): QuestionSet {
  if (!existsSync(corpusFile(id))) throw new Error(`${id}: not built (run gen:build with EDEN_GEN_RAW)`);
  if (!existsSync(questionsFile(id))) throw new Error(`${id}: no questions at ${questionsFile(id)}`);
  return JSON.parse(readFileSync(questionsFile(id), "utf8")) as QuestionSet;
}

if (import.meta.main) {
  const { values } = parseArgs({
    options: {
      split: { type: "string", default: "dev" },
      serve: { type: "string", default: "default" },
      fresh: { type: "boolean", default: false },
      "search-only": { type: "boolean", default: false },
      config: { type: "string" },
      embed: { type: "string" },
      "dense-window": { type: "string" },
      out: { type: "string" },
    },
  });
  const serve = values.serve === "mcp" ? "mcp" : "default";
  const config = values.config ? (JSON.parse(values.config) as Record<string, unknown>) : undefined;
  const [baseUrl, model] = (values.embed ?? "").split(",");
  // `--embed static:DIR` reads a model2vec directory in process (D2361), `--embed onnx:DIR` an ONNX sentence encoder
  // in process (D2364); `--embed URL,MODEL` an endpoint.
  const staticEmbed = /^(static|onnx):/.test(values.embed ?? "") ? values.embed : undefined;
  const embed = !staticEmbed && baseUrl && model ? { baseUrl, model } : undefined;
  const denseWindow = values["dense-window"] ? Number(values["dense-window"]) : undefined;
  const splits = SPLITS.filter((s) => values.split === "all" || s.name === values.split);
  if (splits.length === 0) throw new Error("--split is dev, test or all");
  const rows: Row[] = [];
  // A corpus whose questions are not frozen yet is skipped, said aloud: a split can grow before its writing ends.
  const pairs = splits.flatMap((split) => split.corpora.map((spec) => ({ split, spec, id: corpusIdOf(spec) })));
  for (const { split, id } of pairs.filter((p) => existsSync(questionsFile(p.id)) || skipped(p.split.name, p.id))) {
    const set = questionSetOf(id);
    const t0 = performance.now();
    const got = await runCorpus(readCorpus(id), set, split.name, {
      searchOnly: values["search-only"]!,
      serve,
      fresh: values.fresh!,
      ...(embed ? { embed } : {}),
      ...(staticEmbed ? { staticEmbed } : {}),
      ...(denseWindow ? { denseWindow } : {}),
      ...(config ? { config } : {}),
    });
    rows.push(...got.rows);
    console.error(
      `${split.name} ${id}: ${set.questions.length} questions, copy ${JSON.stringify(got.copy)}, ${Math.round(performance.now() - t0)} ms`,
    );
  }
  const text = report(rows);
  console.log(text);
  const dir = join(genDir(), "runs");
  mkdirSync(dir, { recursive: true });
  const name = values.out ?? `${values.split}-${serve}${values.fresh ? "-fresh" : ""}`;
  writeFileSync(join(dir, `${name}.json`), JSON.stringify({ args: values, rows }, null, 0));
  console.error(`wrote ${join(dir, `${name}.json`)}`);
}
