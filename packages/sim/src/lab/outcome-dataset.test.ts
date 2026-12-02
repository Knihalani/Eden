import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("outcome-dataset joins candidate facts to graded agent outcomes without content", () => {
  const dir = mkdtempSync(join(tmpdir(), "eden-outcome-"));
  try {
    const results = join(dir, "results.json");
    const candidates = join(dir, "candidates.jsonl");
    const injections = join(dir, "injections.jsonl");
    const out = join(dir, "rows.jsonl");
    writeFileSync(
      results,
      JSON.stringify({
        tasks: [
          { id: "t-hidden", suite: "s", kind: "hidden", type: "template", planted: "mail:h" },
          { id: "t-control", suite: "s", kind: "control", type: "template", planted: "mail:d" },
        ],
        results: [
          {
            task: "t-hidden",
            condition: "eden",
            facts: { f: true },
            plantedInjected: 1,
            firstPlantedInjected: 1,
            runId: "r",
          },
          {
            task: "t-control",
            condition: "eden",
            facts: { f: false },
            plantedInjected: 1,
            firstPlantedInjected: 0,
            runId: "r",
          },
        ],
      }),
    );
    writeFileSync(
      injections,
      [
        JSON.stringify({ condition: "eden", task: "t-hidden", runId: "r", citations: ["mail:h"] }),
        JSON.stringify({ condition: "eden", task: "t-control", runId: "r", citations: ["mail:d"] }),
      ].join("\n"),
    );
    writeFileSync(
      candidates,
      [
        { condition: "eden", sessionId: "t-hidden", turn: 0, path: "fast", candidates: [], delivered: [], how: "" },
        {
          condition: "eden",
          sessionId: "t-hidden",
          turn: 1,
          path: "lookup",
          runId: "r",
          candidates: [
            { id: "mail:h", facts: { score: 2 } },
            { id: "mail:x", facts: { score: 1 } },
          ],
          delivered: ["mail:h"],
          how: "sure",
        },
        {
          condition: "eden",
          sessionId: "t-control",
          turn: 1,
          path: "lookup",
          runId: "r",
          candidates: [{ id: "mail:d", facts: { score: 3 } }],
          delivered: ["mail:d"],
          how: "sure",
        },
      ]
        .map((x) => JSON.stringify(x))
        .join("\n"),
    );
    const proc = Bun.spawnSync([
      "bun",
      join(import.meta.dir, "outcome-dataset.ts"),
      results,
      candidates,
      injections,
      out,
    ]);
    expect(proc.stderr.toString()).toContain("outcome rows 3");
    expect(proc.exitCode).toBe(0);
    const rows = readFileSync(out, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(rows).toHaveLength(3);
    expect(rows[0]).toMatchObject({
      candidateId: "mail:h",
      relevance: true,
      delivered: true,
      answerUsed: true,
      uptake: true,
    });
    expect(rows[1]).toMatchObject({ candidateId: "mail:x", relevance: false, uptake: false });
    expect(rows[2]).toMatchObject({ candidateId: "mail:d", decoy: true, delivered: true, answerUsed: false });
    expect(JSON.stringify(rows)).not.toContain("needed fact text");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
