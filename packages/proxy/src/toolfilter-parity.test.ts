import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import filterFile from "./toolfilter.bin" with { type: "file" };
import { loadToolFilter } from "./toolfilter";

interface ParityRow {
  id: string;
  intent: string;
  tool: string;
  args: string;
  output: string;
  utility: number[];
  supportLogit: number[];
}

/** Exact twin check: exported int8 PyTorch logits must match this runtime within float32/quantisation tolerance. */
describe("toolfilter parity", () => {
  const filter = loadToolFilter(filterFile);
  const rows = JSON.parse(readFileSync(new URL("./toolfilter-parity.json", import.meta.url), "utf8")) as ParityRow[];

  test("artifact loads", () => {
    expect(filter).toBeTruthy();
  });

  for (const row of rows) {
    test(row.id, () => {
      const got = filter!.rawScore(row.intent, row.tool, row.args, row.output);
      expect(got.utility.length).toBe(row.utility.length);
      let maxU = 0;
      let maxS = 0;
      for (let i = 0; i < row.utility.length; i++) {
        maxU = Math.max(maxU, Math.abs(got.utility[i]! - row.utility[i]!));
        maxS = Math.max(maxS, Math.abs(got.support[i]! - row.supportLogit[i]!));
      }
      expect(maxU).toBeLessThan(2e-4);
      expect(maxS).toBeLessThan(2e-4);
    });
  }
});
