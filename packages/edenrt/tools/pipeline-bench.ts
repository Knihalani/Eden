/**
 * The whole on-device path in Bun, on Eden's hidden-context test worlds:
 *   ingest:  item -> recall tokens -> int8 token vectors -> centroid codes (when the model has a codebook)
 *   request: recall tokens -> request vectors -> MaxSim over every item -> top K -> linker over those K -> order
 *
 *   bun packages/edenrt/tools/pipeline-bench.ts LINK.edrt REC.edrt TEST_DUMP.jsonl [--top 200] [--threads 4]
 *     [--link-time 0|1] [--rec-time 0|1]
 *
 * `--link-time` / `--rec-time` must match the TIME each model was trained with. Prints JSON: where the planted fact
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
  console.error("usage: pipeline-bench.ts LINK.edrt REC.edrt TEST_DUMP.jsonl [--top K] [--threads N]");
  process.exit(2);
}
const TOP = flag("--top", 200);
const THREADS = flag("--threads", 4);
const linkOpts = { time: flag("--link-time", 1) === 1 };
const recOpts = { time: flag("--rec-time", 1) === 1 };

const linker = EdenModel.load(linkPath);
const recall = EdenModel.load(recPath);
const coded = recall.codebookSize > 0;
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
  let a = ms();
  const seqs = w.items.map((it) => recallItemInput(it, w.now, recOpts));
  t.ingestTok += ms() - a;
  a = ms();
  const store: Store = recall.encodeItems(seqs, THREADS);
  t.ingestEnc += ms() - a;
  let cs: CodeStore | null = null;
  if (coded) {
    a = ms();
    cs = recall.compress(store, THREADS);
    t.ingestCode += ms() - a;
    storeBytes += cs.codes.byteLength + cs.offsets.byteLength;
  } else {
    storeBytes += store.vecs.byteLength + store.scales.byteLength + store.offsets.byteLength;
  }
  nItems += w.items.length;
  const index = new Map(w.items.map((it, i) => [it.id, i]));
  for (const task of w.tasks) {
    const f = index.get(task.planted);
    if (f === undefined) continue;
    a = ms();
    const q = recallInput(task.request, w.now, true, recOpts);
    t.reqTok += ms() - a;
    a = ms();
    const qv = recall.encodeRequest(q);
    t.reqEnc += ms() - a;
    a = ms();
    const s = cs ? recall.maxsimCodes(qv, cs, THREADS) : recall.maxsimAll(qv, store, THREADS);
    t.maxsim += ms() - a;
    const order = [...s.keys()].sort((x, y) => s[y]! - s[x]! || x - y);
    recallRanks.push(order.indexOf(f) + 1);
    const top = order.slice(0, TOP);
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
      isa: recall.info.isa,
      store: coded ? `codes (${recall.codebookSize} centroids)` : "int8 vectors",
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
