/**
 * `bun packages/sim/src/gen/freeze.ts <dir>` — validates writer output against the built corpora and freezes it into
 * bench/gen/questions with a hash manifest (plans/generalisation.md, D2350). A question is dropped, with its reason,
 * when a gold key is not in the corpus, an evidence span is not verbatim in its gold item (whitespace-normalised), its
 * kind is not one its split allows, or a wording is missing. The manifest's hashes are what "locked" means: a run reads
 * them and refuses a test set whose file no longer matches.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readCorpus } from "./corpus";
import { QUESTIONS_DIR } from "./run";
import { WORDINGS, type Question, type QuestionSet } from "./score";
import { SPLITS } from "./splits";

const squash = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

export function validate(set: QuestionSet): { kept: Question[]; dropped: { id: string; why: string }[] } {
  const corpus = readCorpus(set.corpus);
  const split = SPLITS.find((s) =>
    s.corpora.some(
      (c) =>
        set.corpus ===
        (c.origin === "stackexchange" ? `stackexchange:${c.name}.stackexchange.com` : `${c.origin}:${c.name}`),
    ),
  );
  if (!split) throw new Error(`${set.corpus}: in no split`);
  const items = new Map(
    corpus.sources.flatMap((s) => s.items.map((i) => [i.id, squash(`${i.title}\n${i.text}`)] as const)),
  );
  const kept: Question[] = [];
  const dropped: { id: string; why: string }[] = [];
  for (const q of set.questions) {
    const why = !split.kinds.includes(q.kind)
      ? `kind ${q.kind} not in ${split.name}`
      : !Array.isArray(q.gold) || q.gold.length === 0 || (q.kind !== "list" && q.gold.length !== 1)
        ? "gold count"
        : q.gold.find((g) => !items.has(g))
          ? `gold ${q.gold.find((g) => !items.has(g))} not in corpus`
          : !Array.isArray(q.evidence) || q.evidence.length !== q.gold.length
            ? "evidence count"
            : q.gold.findIndex((g, i) => !items.get(g)!.includes(squash(q.evidence[i]!))) >= 0
              ? `evidence not verbatim in ${q.gold[q.gold.findIndex((g, i) => !items.get(g)!.includes(squash(q.evidence[i]!)))]}`
              : WORDINGS.find((w) => !q.wordings?.[w]?.trim())
                ? `wording ${WORDINGS.find((w) => !q.wordings?.[w]?.trim())} missing`
                : null;
    if (why) dropped.push({ id: q.id, why });
    else kept.push(q);
  }
  return { kept, dropped };
}

if (import.meta.main) {
  const dir = process.argv[2];
  if (!dir) throw new Error("usage: freeze.ts <writer output dir>");
  mkdirSync(QUESTIONS_DIR, { recursive: true });
  const manifestFile = join(QUESTIONS_DIR, "MANIFEST.json");
  const manifest: Record<string, { sha256: string; questions: number; dropped: number }> = existsSync(manifestFile)
    ? JSON.parse(readFileSync(manifestFile, "utf8"))
    : {};
  for (const name of readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()) {
    const set = JSON.parse(readFileSync(join(dir, name), "utf8")) as QuestionSet;
    const { kept, dropped } = validate(set);
    const text = `${JSON.stringify({ corpus: set.corpus, questions: kept }, null, 1)}\n`;
    writeFileSync(join(QUESTIONS_DIR, name), text);
    manifest[name] = {
      sha256: createHash("sha256").update(text).digest("hex"),
      questions: kept.length,
      dropped: dropped.length,
    };
    console.log(
      `${name}: kept ${kept.length}, dropped ${dropped.length}${dropped.length ? ` (${dropped.map((d) => `${d.id}: ${d.why}`).join("; ")})` : ""}`,
    );
  }
  writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 1)}\n`);
}
