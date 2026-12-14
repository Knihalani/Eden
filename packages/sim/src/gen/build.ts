/**
 * `bun run gen:build` — builds the generalisation benchmark's corpora into `EDEN_GEN_DIR` (outside the repository) and
 * writes each corpus's question-writer packet: a seeded sample of its items with what a writer needs (title, date,
 * people, an excerpt) and nothing about the engine. Inputs are the public datasets, already downloaded:
 *   EDEN_GEN_RAW/maildir                 Enron (https://www.cs.cmu.edu/~enron/enron_mail_20150507.tar.gz)
 *   EDEN_GEN_RAW/se-<site>               Stack Exchange dumps (archive.org/details/stackexchange), extracted
 *   EDEN_GEN_RAW/gh-issues.jsonl         huggingface.co/datasets/lewtun/github-issues
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ContextItem } from "@eden/protocol";
import { Rng } from "../rng";
import { corpusFile, genDir, itemCount, writeCorpus, type Corpus, type CorpusSource } from "./corpus";
import { enronCorpus } from "./enron";
import { githubIssuesCorpus, stackExchangeCorpus } from "./public";
import { corpusIdOf } from "./run";
import { SPLITS, type Split } from "./splits";

export interface PacketItem {
  key: string;
  kind: string;
  title: string;
  date: string;
  from?: string;
  to?: string;
  text: string;
}

/** A writer's sample: a third from the newest 3,000 items (the default copy), the rest from the whole corpus. */
export function packetOf(corpus: Corpus, n: number, seed: number): PacketItem[] {
  const rng = new Rng(seed);
  const all = corpus.sources.flatMap((s) => s.items.map((i) => ({ s, i })));
  const usable = all.filter(({ i }) => i.text.trim().length >= 200);
  const newest = usable.slice(0, 3000);
  const picked = new Map<string, (typeof all)[number]>();
  const draw = (from: typeof usable, want: number) => {
    for (let tries = 0; picked.size < want && tries < want * 20 && from.length; tries++) {
      const x = from[Math.floor(rng.next() * from.length)]!;
      picked.set(x.i.id, x);
    }
  };
  draw(newest, Math.ceil(n / 3));
  draw(usable, n);
  return [...picked.values()].map(({ s, i }) => packetItem(s, i, corpus.now));
}

/** One item as a writer sees it: its key, kind, title, date, people and an excerpt. */
function packetItem(s: CorpusSource, i: ContextItem, now: number): PacketItem {
  return {
    key: i.id,
    kind: s.kind,
    title: i.title,
    date: new Date(i.updatedAt ?? now).toISOString().slice(0, 16).replace("T", " "),
    ...peopleOf(i),
    text: i.text.replace(/\s+\n/g, "\n").slice(0, 1500),
  };
}

/** An item's sender (or author) and recipients, where it has them. */
function peopleOf(i: ContextItem): { from?: string; to?: string } {
  return {
    ...(i.meta?.from || i.meta?.author ? { from: i.meta?.from ?? i.meta?.author } : {}),
    ...(i.meta?.to ? { to: i.meta.to.slice(0, 300) } : {}),
  };
}

export function buildCorpus(raw: string, spec: Split["corpora"][number]): Corpus {
  if (spec.origin === "enron") return enronCorpus(join(raw, "maildir"), spec.name);
  if (spec.origin === "stackexchange")
    return stackExchangeCorpus(join(raw, `se-${spec.name}`), `${spec.name}.stackexchange.com`);
  return githubIssuesCorpus(join(raw, "gh-issues.jsonl"), spec.name);
}

if (import.meta.main) {
  const raw = process.env.EDEN_GEN_RAW;
  if (!raw) throw new Error("set EDEN_GEN_RAW to the directory holding the downloaded datasets");
  const root = genDir();
  mkdirSync(join(root, "packets"), { recursive: true });
  // Built corpora are kept as they are (`--rebuild` builds every one again): their questions were written from them.
  const rebuild = process.argv.includes("--rebuild");
  const pairs = SPLITS.flatMap((split) => split.corpora.map((spec) => ({ split, spec })));
  for (const { split, spec } of pairs) {
    if (!rebuild && existsSync(corpusFile(corpusIdOf(spec), root))) continue;
    const corpus = buildCorpus(raw, spec);
    writeCorpus(corpus, root);
    const packet = packetOf(corpus, 40, 2350);
    const file = join(root, "packets", `${corpus.id.replace(/[^\w.-]+/g, "_")}.json`);
    writeFileSync(
      file,
      JSON.stringify({ corpus: corpus.id, user: corpus.user, split: split.name, items: packet }, null, 1),
    );
    console.log(`${split.name}\t${corpus.id}\t${itemCount(corpus)} items\t${file}`);
  }
}
