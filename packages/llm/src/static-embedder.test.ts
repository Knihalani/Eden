import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticEmbedder, WordPiece } from "./static-embedder";

const VOCAB = ["[UNK]", "hello", ",", "world", "!", "un", "##afford", "##able", "cafe", "stark", "-", "like", "日"];

function tokenizerJson(): object {
  return {
    normalizer: { type: "BertNormalizer", lowercase: true, strip_accents: null },
    pre_tokenizer: { type: "BertPreTokenizer" },
    model: {
      type: "WordPiece",
      unk_token: "[UNK]",
      continuing_subword_prefix: "##",
      vocab: Object.fromEntries(VOCAB.map((w, i) => [w, i])),
    },
  };
}

/** A model directory whose table gives token i the unit vector on axis i mod dim. */
function modelDir(dim = 4): string {
  const dir = mkdtempSync(join(tmpdir(), "static-embedder-"));
  writeFileSync(join(dir, "tokenizer.json"), JSON.stringify(tokenizerJson()));
  const data = new Float32Array(VOCAB.length * dim);
  for (let i = 0; i < VOCAB.length; i++) data[i * dim + (i % dim)] = 1;
  const header = JSON.stringify({
    embeddings: { dtype: "F32", shape: [VOCAB.length, dim], data_offsets: [0, data.byteLength] },
  });
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(header.length));
  writeFileSync(join(dir, "model.safetensors"), Buffer.concat([len, Buffer.from(header), Buffer.from(data.buffer)]));
  return dir;
}

describe("WordPiece (D2361)", () => {
  const w = new WordPiece(tokenizerJson() as never);
  test("splits on whitespace and punctuation, lowercases, strips accents", () => {
    expect(w.encode("Hello, World!")).toEqual([1, 2, 3, 4]);
    expect(w.encode("Café")).toEqual([8]);
    expect(w.encode("Stark-like")).toEqual([9, 10, 11]);
  });
  test("longest-match subwords, and an unmatched word is one unknown token", () => {
    expect(w.encode("unaffordable")).toEqual([5, 6, 7]);
    expect(w.encode("zebra")).toEqual([0]);
  });
  test("CJK ideographs are tokens of their own", () => {
    expect(w.encode("日日")).toEqual([12, 12]);
  });
  test("a tokenizer of another kind is refused", () => {
    expect(() => new WordPiece({ model: { type: "BPE", vocab: {} } } as never)).toThrow();
  });
});

describe("StaticEmbedder (D2361)", () => {
  test("a text's vector is the normalised mean of its tokens' rows", async () => {
    const e = new StaticEmbedder({ dir: modelDir() });
    expect(e.dim).toBe(4);
    // hello → axis 1, world → axis 3.
    const [v] = await e.embed(["hello world"]);
    expect(v![1]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(v![3]).toBeCloseTo(Math.SQRT1_2, 5);
    expect(v![0]).toBe(0);
  });
  test("a text with no tokens is the zero vector", () => {
    const e = new StaticEmbedder({ dir: modelDir() });
    expect(e.embedOne("")).toEqual([0, 0, 0, 0]);
  });
  test("names itself after its directory", () => {
    const dir = modelDir();
    expect(new StaticEmbedder({ dir }).id).toBe(`static:${dir.split("/").pop()}`);
  });
});
