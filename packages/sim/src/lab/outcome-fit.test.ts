import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("outcome-fit trains the two-stage gate and writes a portable model", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-outfit-"));
  try {
    const rows: Record<string, unknown>[] = [];
    for (const template of ["a", "b"]) {
      for (const n of [0, 1]) {
        const task = `${template}-${n}`;
        rows.push(
          {
            template,
            task,
            kind: "hidden",
            condition: "eden",
            candidateIndex: 0,
            candidateId: `${task}:h`,
            facts: { score: 4, matched: 3 },
            relevance: true,
            decoy: false,
            delivered: true,
            answerUsed: true,
            uptake: true,
          },
          {
            template,
            task,
            kind: "hidden",
            condition: "eden",
            candidateIndex: 1,
            candidateId: `${task}:x`,
            facts: { score: 0, matched: 0 },
            relevance: false,
            decoy: false,
            delivered: false,
            answerUsed: false,
            uptake: false,
          },
          {
            template,
            task: `${task}-c`,
            kind: "control",
            condition: "eden",
            candidateIndex: 0,
            candidateId: `${task}:d`,
            facts: { score: 3, matched: 2 },
            relevance: false,
            decoy: true,
            delivered: true,
            answerUsed: false,
            uptake: false,
          },
        );
      }
    }
    const file = join(dir, "rows.jsonl");
    const model = join(dir, "model.json");
    writeFileSync(file, rows.map((r) => JSON.stringify({ suite: "s", ...r })).join("\n"));
    const proc = Bun.spawnSync(["bun", join(import.meta.dir, "outcome-fit.ts"), file, "--out", model]);
    expect(proc.exitCode, proc.stderr.toString()).toBe(0);
    expect(proc.stdout.toString()).toContain("rules alone: hidden");
    const parsed = JSON.parse(readFileSync(model, "utf8"));
    expect(parsed.schema).toBe("eden-context-gate-v1");
    expect(parsed.relevance.weights.length).toBeGreaterThan(10);
    expect(parsed.uptake.rows).toBeGreaterThan(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
