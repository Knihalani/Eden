/**
 * An in-process transformer embedder (D2364): a BERT-family sentence encoder exported to ONNX (`model.onnx` or
 * `model_optimized.onnx`, with its `tokenizer.json`) run on the device by ONNX Runtime. Eden takes no hard dependency
 * on the runtime: `onnxruntime-node` is loaded when this embedder is first used, from wherever the host installed it
 * (`runtime` names another module path), and a host without it gets a clear error at that first use, not at start.
 * The tokenizer is the static embedder's BERT WordPiece, which reads `tokenizer.json` as the reference implementation
 * does; the vector is the [CLS] token's (bge's pooling) or the attention-masked mean of all tokens (MiniLM's).
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Embedder } from "./embeddings";
import { WordPiece } from "./static-embedder";

/** The slice of ONNX Runtime's API this embedder uses: a session that runs int64 feeds to float32 hidden states. */
interface OrtTensor {
  dims: readonly number[];
  data: unknown;
}
interface OrtSession {
  inputNames: readonly string[];
  outputNames: readonly string[];
  run(feeds: Record<string, OrtTensor>): Promise<Record<string, OrtTensor>>;
}
interface Ort {
  InferenceSession: { create(path: string, options?: Record<string, unknown>): Promise<OrtSession> };
  Tensor: new (type: "int64", data: BigInt64Array, dims: number[]) => OrtTensor;
}

export interface OnnxEmbedderOptions {
  /** A directory holding the ONNX export and its `tokenizer.json`. */
  dir: string;
  /** Tokens read per text, from its head (the special tokens excluded). Default 256. */
  maxTokens?: number;
  /** `cls`: the first token's state (bge); `mean`: the masked mean (MiniLM, e5). Default `cls`. */
  pooling?: "cls" | "mean";
  /** Texts per forward pass. Default 16. */
  batchSize?: number;
  /** Intra-op threads. Default: the runtime's own choice. */
  threads?: number;
  /** The module to load ONNX Runtime from. Default `onnxruntime-node`. */
  runtime?: string;
  /** The model's query instruction, if it was trained with one (`Embedder.queryPrefix`). */
  queryPrefix?: string;
}

const CLS = "[CLS]";
const SEP = "[SEP]";

export class OnnxEmbedder implements Embedder {
  readonly id: string;
  readonly queryPrefix?: string;
  private readonly tokenizer: WordPiece;
  private readonly cls: number;
  private readonly sep: number;
  private readonly modelPath: string;
  private readonly maxTokens: number;
  private readonly pooling: "cls" | "mean";
  private readonly batchSize: number;
  private session: Promise<{ ort: Ort; session: OrtSession }> | null = null;

  constructor(private readonly options: OnnxEmbedderOptions) {
    const json = JSON.parse(readFileSync(join(options.dir, "tokenizer.json"), "utf8")) as {
      model: { vocab: Record<string, number> };
    };
    this.tokenizer = new WordPiece(json as ConstructorParameters<typeof WordPiece>[0]);
    const cls = json.model.vocab[CLS];
    const sep = json.model.vocab[SEP];
    if (cls === undefined || sep === undefined) throw new Error("onnx-embedder: tokenizer has no [CLS]/[SEP]");
    this.cls = cls;
    this.sep = sep;
    const file = ["model.onnx", "model_optimized.onnx", "onnx/model.onnx"].find((f) =>
      existsSync(join(options.dir, f)),
    );
    if (!file) throw new Error(`onnx-embedder: no ONNX model in ${options.dir}`);
    this.modelPath = join(options.dir, file);
    this.maxTokens = options.maxTokens ?? 256;
    this.pooling = options.pooling ?? "cls";
    this.batchSize = options.batchSize ?? 16;
    this.id = `onnx:${options.dir.replace(/\/+$/, "").split("/").pop()}`;
    if (options.queryPrefix) this.queryPrefix = options.queryPrefix;
  }

  private open(): Promise<{ ort: Ort; session: OrtSession }> {
    this.session ??= (async () => {
      const name = this.options.runtime ?? "onnxruntime-node";
      const ort = (await import(name)) as Ort;
      const session = await ort.InferenceSession.create(
        this.modelPath,
        this.options.threads ? { intraOpNumThreads: this.options.threads } : {},
      );
      return { ort, session };
    })();
    return this.session;
  }

  async embed(texts: string[], signal?: AbortSignal): Promise<number[][]> {
    const { ort, session } = await this.open();
    const ids = texts.map((t) => [this.cls, ...this.tokenizer.encode(t, this.maxTokens), this.sep]);
    // Batches of like lengths pad least: the order is restored by index.
    const order = ids.map((_, i) => i).sort((a, b) => ids[a]!.length - ids[b]!.length);
    const out = new Array<number[]>(texts.length);
    for (let at = 0; at < order.length; at += this.batchSize) {
      signal?.throwIfAborted();
      const batch = order.slice(at, at + this.batchSize);
      const vectors = await this.forward(
        ort,
        session,
        batch.map((i) => ids[i]!),
      );
      batch.forEach((i, k) => (out[i] = vectors[k]!));
    }
    return out;
  }

  private async forward(ort: Ort, session: OrtSession, rows: number[][]): Promise<number[][]> {
    const b = rows.length;
    const len = Math.max(...rows.map((r) => r.length));
    const input = new BigInt64Array(b * len);
    const mask = new BigInt64Array(b * len);
    rows.forEach((r, i) =>
      r.forEach((v, j) => {
        input[i * len + j] = BigInt(v);
        mask[i * len + j] = 1n;
      }),
    );
    const feeds: Record<string, OrtTensor> = {
      input_ids: new ort.Tensor("int64", input, [b, len]),
      attention_mask: new ort.Tensor("int64", mask, [b, len]),
    };
    if (session.inputNames.includes("token_type_ids"))
      feeds.token_type_ids = new ort.Tensor("int64", new BigInt64Array(b * len), [b, len]);
    const result = await session.run(feeds);
    const hidden = result[session.outputNames[0]!]!;
    const dim = hidden.dims[2]!;
    const data = hidden.data as Float32Array;
    return rows.map((r, i) => this.pool(data, i * len * dim, r.length, dim));
  }

  /** One row's pooled, normalised vector from the hidden states at `base`, over its `n` real tokens. */
  private pool(data: Float32Array, base: number, n: number, dim: number): number[] {
    const v = new Float64Array(dim);
    const tokens = this.pooling === "cls" ? 1 : n;
    for (let t = 0; t < tokens; t++) for (let k = 0; k < dim; k++) v[k]! += data[base + t * dim + k]!;
    let norm = 0;
    for (let k = 0; k < dim; k++) norm += v[k]! * v[k]!;
    norm = Math.sqrt(norm) || 1;
    return Array.from(v, (x) => x / norm);
  }
}
