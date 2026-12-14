/**
 * The generalisation benchmark's corpus format (plans/generalisation.md, D2350): one person's data across one or more
 * sources, each source a kind (mail, forum, issues, chat, calendar, notes, records) whose items are exactly what the
 * shipped connector for that kind hands the engine. Corpora are built from public data or the simulation into a cache
 * outside the repository (`EDEN_GEN_DIR`); only questions and their gold item ids are committed.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ContextItem } from "@eden/protocol";

/** A source's kind, the axis whole kinds are held out on. */
export type SourceKind = "mail" | "calendar" | "chat" | "forum" | "issues" | "docs" | "notes" | "records";

export interface CorpusSource {
  id: string;
  kind: SourceKind;
  description: string;
  /** A calendar's listing reads by time (D44). */
  listsByTime?: boolean;
  items: ContextItem[];
}

export interface Corpus {
  /** Stable id: `<origin>:<person>`, e.g. `enron:kaminski-v`. */
  id: string;
  /** Where it came from: `enron`, `stackexchange:<site>`, `sim`. */
  origin: string;
  /** Who the user is, as the corpus knows them. The engine is never told; it infers identity from the items. */
  user: { name: string; addresses: string[] };
  /** The corpus's "now": just after its newest item, so recency and windows read as they would for the user. */
  now: number;
  sources: CorpusSource[];
}

/** The cache root: corpora and run outputs, never inside the repository. */
export function genDir(env = process.env): string {
  return env.EDEN_GEN_DIR ?? join(homedir(), ".eden", "gen");
}

export const corpusFile = (id: string, root = genDir()) =>
  join(root, "corpora", `${id.replace(/[^\w.-]+/g, "_")}.json`);

export function writeCorpus(corpus: Corpus, root = genDir()): string {
  const file = corpusFile(corpus.id, root);
  mkdirSync(join(root, "corpora"), { recursive: true });
  writeFileSync(file, JSON.stringify(corpus));
  return file;
}

export function readCorpus(id: string, root = genDir()): Corpus {
  return JSON.parse(readFileSync(corpusFile(id, root), "utf8")) as Corpus;
}

/** A short stable ref from any source key. */
export const refOf = (key: string) => createHash("sha256").update(key).digest("hex").slice(0, 16);

export function itemCount(corpus: Corpus): number {
  return corpus.sources.reduce((n, s) => n + s.items.length, 0);
}
