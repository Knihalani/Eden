/**
 * The whole on-device path in Bun, on Eden's hidden-context test worlds:
 *   ingest:  item -> recall tokens -> int8 token vectors -> centroid codes (when the model has a codebook)
 *   request: recall tokens -> request vectors -> MaxSim over every item -> top K -> linker over those K -> order
 *
 *   bun packages/edenrt/tools/pipeline-bench.ts LINK.edrt REC.edrt[,REC2.edrt...] TEST_DUMP.jsonl [--top 200]
 *     [--threads 4] [--fuse turns|rrf] [--link-time 0|1] [--rec-time 0|1[,0|1...]]
 *
 * Several recall models form a committee: the candidates are their orders taken in turn (first of each, then second
 * of each, ...) until K distinct items, or with `--fuse rrf` ordered by reciprocal-rank fusion. `--link-time` / `--rec-time` must match the TIME each model was trained with
 * (one value for all recall models, or one per model). Prints JSON: where the planted fact
 * lands (recall's top K, then the linker's order of those K) and the time of each step.
 */
import { readFileSync } from "node:fs";
import { EdenModel, type Store, type CodeStore } from "../src/index.ts";
import { linkInputs, recallInput, recallItemInput, type Item } from "../src/tokenize.ts";

const TEST_SUITES = new Set(["heldout", "heldout2", "heldout3", "heldout4", "dev20a"]);

interface World {
  suite: string;
  variant: string;
  now: number;
  items: (Item & { id: string })[];
  tasks: { template: string; request: string; planted: string }[];
}

const args = process.argv.slice(2);
const flag = (name: string, dflt: number): number => {
  const i = args.indexOf(name);
  return i >= 0 ? Number(args[i + 1]) : dflt;
};
const [linkPath, recPath, dumpPath] = args;
if (!linkPath || !recPath || !dumpPath) {
  console.error("usage: pipeline-bench.ts LINK.edrt REC.edrt[,REC2.edrt...] TEST_DUMP.jsonl [--top K] [--threads N]");
  process.exit(2);
}
const TOP = flag("--top", 200);
const THREADS = flag("--threads", 4);
const FUSE = args.includes("--fuse") ? args[args.indexOf("--fuse") + 1] : "turns";
const linkOpts = { time: flag("--link-time", 1) === 1 };
const recPaths = recPath.split(",");
const recTimesArg = args.includes("--rec-time") ? args[args.indexOf("--rec-time") + 1]!.split(",") : ["1"];
const recOpts = recPaths.map((_, i) => ({ time: (recTimesArg[i] ?? recTimesArg[0]) === "1" }));

const linker = EdenModel.load(linkPath);
const recalls = recPaths.map((p) => EdenModel.load(p));
const worlds = readFileSync(dumpPath, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l) as World)
  .filter((w) => w.variant === "hidden" && TEST_SUITES.has(w.suite));

const ms = () => performance.now();
const t = { ingestTok: 0, ingestEnc: 0, ingestCode: 0, reqTok: 0, reqEnc: 0, maxsim: 0, linkTok: 0, linkModel: 0 };
let nItems = 0;
let storeBytes = 0;
const recallRanks: number[] = [];
const finalRanks: number[] = [];

for (const w of worlds) {
  let a = 0;
  const stores = recalls.map((recall, m) => {
    a = ms();
    const seqs = w.items.map((it) => recallItemInput(it, w.now, recOpts[m]));
    t.ingestTok += ms() - a;
    a = ms();
    const store: Store = recall.encodeItems(seqs, THREADS);
    t.ingestEnc += ms() - a;
    if (recall.codebookSize > 0) {
      a = ms();
      const cs: CodeStore = recall.compress(store, THREADS);
      t.ingestCode += ms() - a;
      storeBytes += cs.codes.byteLength + cs.offsets.byteLength;
      return { store, cs };
    }
    storeBytes += store.vecs.byteLength + store.scales.byteLength + store.offsets.byteLength;
    return { store, cs: null };
  });
  nItems += w.items.length;
  const index = new Map(w.items.map((it, i) => [it.id, i]));
  for (const task of w.tasks) {
    const f = index.get(task.planted);
    if (f === undefined) continue;
    const orders = recalls.map((recall, m) => {
      a = ms();
      const q = recallInput(task.request, w.now, true, recOpts[m]);
      t.reqTok += ms() - a;
      a = ms();
      const qv = recall.encodeRequest(q);
      t.reqEnc += ms() - a;
      a = ms();
      const { store, cs } = stores[m]!;
      const s = cs ? recall.maxsimCodes(qv, cs, THREADS) : recall.maxsimAll(qv, store, THREADS);
      t.maxsim += ms() - a;
      return [...s.keys()].sort((x, y) => s[y]! - s[x]! || x - y);
    });
    // Members' orders taken in turn, without repeats.
    let merged: number[];
    if (FUSE === "rrf") {
      const fused = new Float64Array(w.items.length);
      for (const o of orders) o.forEach((i, r) => (fused[i] += 1 / (60 + r)));
      merged = [...fused.keys()].sort((x, y) => fused[y]! - fused[x]! || x - y);
    } else merged = [...new Set(w.items.flatMap((_, r) => orders.map((o) => o[r]!)))];
    recallRanks.push(merged.indexOf(f) + 1);
    const top = merged.slice(0, TOP);
    a = ms();
    const pairs = linkInputs(
      task.request,
      top.map((i) => w.items[i]!),
      w.now,
      linkOpts,
    );
    t.linkTok += ms() - a;
    a = ms();
    const ls = linker.linkLogits(pairs, THREADS);
    t.linkModel += ms() - a;
    const pos = top.indexOf(f);
    // Rank among the K candidates by the linker; a fact outside recall's top K is missed (rank K + 1).
    finalRanks.push(pos < 0 ? TOP + 1 : 1 + [...ls].filter((v, i) => i !== pos && v > ls[pos]!).length);
  }
}

const share = (r: number[], k: number) => Number((r.filter((x) => x <= k).length / r.length).toFixed(3));
const median = (r: number[]) => [...r].sort((x, y) => x - y)[Math.floor(r.length / 2)]!;
const n = recallRanks.length;
const per = (v: number, d: number) => Number((v / d).toFixed(3));
console.log(
  JSON.stringify(
    {
      worlds: worlds.length,
      items: nItems,
      requests: n,
      top: TOP,
      threads: THREADS,
      isa: linker.info.isa,
      recall_models: recalls.length,
      store: recalls
        .map((r) => (r.codebookSize > 0 ? `codes (${r.codebookSize} centroids)` : "int8 vectors"))
        .join(" + "),
      store_kb_per_item: per(storeBytes / 1024, nItems),
      recall: { top10: share(recallRanks, 10), top50: share(recallRanks, 50), [`top${TOP}`]: share(recallRanks, TOP) },
      final: {
        top1: share(finalRanks, 1),
        top3: share(finalRanks, 3),
        top10: share(finalRanks, 10),
        top20: share(finalRanks, 20),
        median: median(finalRanks),
      },
      ms_per_item_ingest: {
        tokenise: per(t.ingestTok, nItems),
        encode: per(t.ingestEnc, nItems),
        compress: per(t.ingestCode, nItems),
      },
      ms_per_request: {
        tokenise: per(t.reqTok, n),
        encode: per(t.reqEnc, n),
        maxsim_all_items: per(t.maxsim, n),
        link_tokenise: per(t.linkTok, n),
        link_model: per(t.linkModel, n),
        total: per(t.reqTok + t.reqEnc + t.maxsim + t.linkTok + t.linkModel, n),
      },
    },
    null,
    1,
  ),
);
