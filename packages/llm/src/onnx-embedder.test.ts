import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OnnxEmbedder } from "./onnx-embedder";
import { runs } from "./onnx-runtime.fixture";

const VOCAB = ["[UNK]", "[CLS]", "[SEP]", "hello", "world", "gas", "contract"];
const RUNTIME = join(import.meta.dir, "onnx-runtime.fixture.ts");

function modelDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "onnx-embedder-"));
  writeFileSync(
    join(dir, "tokenizer.json"),
    JSON.stringify({
      normalizer: { type: "BertNormalizer", lowercase: true },
      pre_tokenizer: { type: "BertPreTokenizer" },
      model: { type: "WordPiece", unk_token: "[UNK]", vocab: Object.fromEntries(VOCAB.map((w, i) => [w, i])) },
    }),
  );
  writeFileSync(join(dir, "model.onnx"), "");
  return dir;
}

const unit = (v: number[]) => {
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
};

/** Element-wise equality to float precision. */
function near(got: number[] | undefined, want: number[]): void {
  expect(got).toHaveLength(want.length);
  want.forEach((w, i) => expect(got![i]!).toBeCloseTo(w, 9));
}

describe("OnnxEmbedder (D2364)", () => {
  test("cls pooling reads the [CLS] token's state, normalised", async () => {
    const e = new OnnxEmbedder({ dir: modelDir(), runtime: RUNTIME });
    const [v] = await e.embed(["hello world"]);
    // [CLS] is id 1 at position 1, unmasked.
    near(v, unit([1, 1, 1]));
    expect(e.id.startsWith("onnx:")).toBe(true);
  });

  test("mean pooling reads only the row's own tokens, never its padding", async () => {
    const e = new OnnxEmbedder({ dir: modelDir(), runtime: RUNTIME, pooling: "mean", batchSize: 2 });
    const [short, long] = await e.embed(["gas", "hello world gas contract"]);
    // "gas": [CLS]=1, gas=5, [SEP]=2 at positions 1..3 — padding to the long row's 6 tokens is excluded.
    near(short, unit([(1 + 5 + 2) / 3, 1, 2]));
    near(long, unit([(1 + 3 + 4 + 5 + 6 + 2) / 6, 1, 3.5]));
  });

  test("batches like lengths together and returns vectors in the input order", async () => {
    runs.length = 0;
    const e = new OnnxEmbedder({ dir: modelDir(), runtime: RUNTIME, batchSize: 2 });
    const texts = ["hello world gas contract", "gas", "hello", "world gas contract"];
    const out = await e.embed(texts);
    expect(runs.map((r) => r.dims)).toEqual([
      [2, 3],
      [2, 6],
    ]);
    expect(runs[0]!.feeds).toEqual(["attention_mask", "input_ids", "token_type_ids"]);
    // Each row's [CLS] state is the same, so order is checked through mean pooling's distinct vectors instead.
    const mean = new OnnxEmbedder({ dir: modelDir(), runtime: RUNTIME, pooling: "mean", batchSize: 2 });
    const byOne = await Promise.all(texts.map(async (t) => (await mean.embed([t]))[0]));
    expect(out).toHaveLength(4);
    const together = await mean.embed(texts);
    byOne.forEach((v, i) => near(together[i], v!));
  });

  test("tokens past maxTokens are cut from the tail, the special tokens kept", async () => {
    runs.length = 0;
    const e = new OnnxEmbedder({ dir: modelDir(), runtime: RUNTIME, maxTokens: 2 });
    await e.embed(["hello world gas contract"]);
    expect(runs[0]!.dims).toEqual([1, 4]);
  });

  test("a directory with no ONNX model is refused at construction", () => {
    const dir = modelDir();
    const bare = mkdtempSync(join(tmpdir(), "onnx-embedder-bare-"));
    writeFileSync(join(bare, "tokenizer.json"), JSON.stringify({ model: { type: "WordPiece", vocab: {} } }));
    expect(() => new OnnxEmbedder({ dir: bare, runtime: RUNTIME })).toThrow();
    expect(() => new OnnxEmbedder({ dir, runtime: RUNTIME })).not.toThrow();
  });
});
