import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OnnxCrossEncoder } from "./onnx-cross-encoder";
import { head, runs } from "./onnx-cross-encoder.fixture";

const VOCAB = ["[UNK]", "[CLS]", "[SEP]", "hello", "world", "gas", "contract"];
const RUNTIME = join(import.meta.dir, "onnx-cross-encoder.fixture.ts");

function modelDir(vocab = VOCAB): string {
  const dir = mkdtempSync(join(tmpdir(), "onnx-ce-"));
  writeFileSync(
    join(dir, "tokenizer.json"),
    JSON.stringify({
      normalizer: { type: "BertNormalizer", lowercase: true },
      pre_tokenizer: { type: "BertPreTokenizer" },
      model: { type: "WordPiece", unk_token: "[UNK]", vocab: Object.fromEntries(vocab.map((w, i) => [w, i])) },
    }),
  );
  writeFileSync(join(dir, "model.onnx"), "");
  return dir;
}

describe("OnnxCrossEncoder (D2366)", () => {
  test("reads the pair as [CLS] query [SEP] passage [SEP], the passage and its [SEP] in segment 1", async () => {
    const ce = new OnnxCrossEncoder({ dir: modelDir(), runtime: RUNTIME });
    // Query "hello" → [CLS] hello [SEP] in segment 0 (−3); passage "gas" → gas [SEP] in segment 1 (5 + 2).
    expect(await ce.score("hello", ["gas"])).toEqual([4]);
    expect(ce.id).toStartWith("onnx-ce:");
  });

  test("batches like lengths together, pads without scoring the padding, returns scores in input order", async () => {
    runs.length = 0;
    const ce = new OnnxCrossEncoder({ dir: modelDir(), runtime: RUNTIME, batchSize: 2 });
    const scores = await ce.score("hello", ["gas contract world", "gas", "world", "contract gas"]);
    // gas(5) world(4) contract(6), each passage closed by [SEP](2), less the query side's 3 tokens.
    expect(scores).toEqual([5 + 6 + 4 + 2 - 3, 5 + 2 - 3, 4 + 2 - 3, 6 + 5 + 2 - 3]);
    expect(runs.map((r) => r.dims)).toEqual([
      [2, 5],
      [2, 7],
    ]);
    expect(runs[0]!.feeds).toEqual(["attention_mask", "input_ids", "token_type_ids"]);
  });

  test("cuts the passage, never the query, to the pair budget", async () => {
    runs.length = 0;
    const ce = new OnnxCrossEncoder({ dir: modelDir(), runtime: RUNTIME, maxTokens: 6 });
    // 6 tokens: [CLS] hello [SEP] gas contract [SEP] — "world" is past the budget.
    expect(await ce.score("hello", ["gas contract world"])).toEqual([5 + 6 + 2 - 3]);
    expect(runs[0]!.dims).toEqual([1, 6]);
  });

  test("a two-class head scores by its relevant (last) class", async () => {
    head.width = 2;
    try {
      const ce = new OnnxCrossEncoder({ dir: modelDir(), runtime: RUNTIME });
      expect(await ce.score("hello", ["gas", "world"])).toEqual([4, 3]);
    } finally {
      head.width = 1;
    }
  });

  test("no passages make no run; a tokenizer without [CLS]/[SEP] or a directory without a model is refused", async () => {
    runs.length = 0;
    expect(await new OnnxCrossEncoder({ dir: modelDir(), runtime: RUNTIME }).score("hello", [])).toEqual([]);
    expect(runs).toHaveLength(0);
    expect(() => new OnnxCrossEncoder({ dir: modelDir(["[UNK]", "hello"]), runtime: RUNTIME })).toThrow("[CLS]");
    const empty = modelDir();
    rmSync(join(empty, "model.onnx"));
    expect(() => new OnnxCrossEncoder({ dir: empty, runtime: RUNTIME })).toThrow("no ONNX model");
  });
});
