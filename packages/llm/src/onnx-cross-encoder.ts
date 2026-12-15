/**
 * An in-process cross-encoder (D2366): a BERT-family relevance model exported to ONNX (an MS MARCO MiniLM, a bge
 * reranker) scoring (query, passage) pairs read together — `[CLS] query [SEP] passage [SEP]`, the passage's tokens of
 * segment 1 — as one logit each, higher more relevant. Loaded and run exactly as `OnnxEmbedder` is: ONNX Runtime is
 * the host's own install, imported at first use.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { WordPiece } from "./static-embedder";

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

/** Scores passages against a query; one number per passage, higher more relevant. */
export interface CrossEncoder {
  readonly id: string;
  score(query: string, passages: readonly string[], signal?: AbortSignal): Promise<number[]>;
}

export interface OnnxCrossEncoderOptions {
  /** A directory holding the ONNX export and its `tokenizer.json`. */
  dir: string;
  /** Tokens per pair, the special tokens included; the passage is cut first. Default 512. */
  maxTokens?: number;
  /** Tokens the query keeps at most. Default 64. */
  maxQueryTokens?: number;
  /** Pairs per forward pass. Default 8. */
  batchSize?: number;
  /** Intra-op threads. Default: the runtime's own choice. */
  threads?: number;
  /** The module to load ONNX Runtime from. Default `onnxruntime-node`. */
  runtime?: string;
}

export class OnnxCrossEncoder implements CrossEncoder {
  readonly id: string;
  private readonly tokenizer: WordPiece;
  private readonly cls: number;
  private readonly sep: number;
  private readonly modelPath: string;
  private readonly maxTokens: number;
  private readonly maxQueryTokens: number;
  private readonly batchSize: number;
  private session: Promise<{ ort: Ort; session: OrtSession }> | null = null;

  constructor(private readonly options: OnnxCrossEncoderOptions) {
    const json = JSON.parse(readFileSync(join(options.dir, "tokenizer.json"), "utf8")) as {
      model: { vocab: Record<string, number> };
    };
    this.tokenizer = new WordPiece(json as ConstructorParameters<typeof WordPiece>[0]);
    const cls = json.model.vocab["[CLS]"];
    const sep = json.model.vocab["[SEP]"];
    if (cls === undefined || sep === undefined) throw new Error("onnx-cross-encoder: tokenizer has no [CLS]/[SEP]");
    this.cls = cls;
    this.sep = sep;
    const file = ["model.onnx", "model_optimized.onnx", "onnx/model.onnx"].find((f) =>
      existsSync(join(options.dir, f)),
    );
    if (!file) throw new Error(`onnx-cross-encoder: no ONNX model in ${options.dir}`);
    this.modelPath = join(options.dir, file);
    this.maxTokens = options.maxTokens ?? 512;
    this.maxQueryTokens = options.maxQueryTokens ?? 64;
    this.batchSize = options.batchSize ?? 8;
    this.id = `onnx-ce:${options.dir.replace(/\/+$/, "").split("/").pop()}`;
  }

  private open(): Promise<{ ort: Ort; session: OrtSession }> {
    this.session ??= (async () => {
      const ort = (await import(this.options.runtime ?? "onnxruntime-node")) as Ort;
      const session = await ort.InferenceSession.create(
        this.modelPath,
        this.options.threads ? { intraOpNumThreads: this.options.threads } : {},
      );
      return { ort, session };
    })();
    return this.session;
  }

  /** One pair's ids and segment ids: the query first, the passage cut to what the budget leaves. */
  private pair(query: number[], passage: string): { ids: number[]; types: number[] } {
    const room = Math.max(0, this.maxTokens - query.length - 3);
    const doc = this.tokenizer.encode(passage, room);
    const ids = [this.cls, ...query, this.sep, ...doc, this.sep];
    const types = ids.map((_, i) => (i > query.length + 1 ? 1 : 0));
    return { ids, types };
  }

  async score(query: string, passages: readonly string[], signal?: AbortSignal): Promise<number[]> {
    if (passages.length === 0) return [];
    const { ort, session } = await this.open();
    const q = this.tokenizer.encode(query, this.maxQueryTokens);
    const pairs = passages.map((p) => this.pair(q, p));
    const order = pairs.map((_, i) => i).sort((a, b) => pairs[a]!.ids.length - pairs[b]!.ids.length);
    const out = new Array<number>(passages.length);
    for (let at = 0; at < order.length; at += this.batchSize) {
      signal?.throwIfAborted();
      const batch = order.slice(at, at + this.batchSize);
      const logits = await this.forward(
        ort,
        session,
        batch.map((i) => pairs[i]!),
      );
      batch.forEach((i, k) => (out[i] = logits[k]!));
    }
    return out;
  }

  private async forward(ort: Ort, session: OrtSession, rows: { ids: number[]; types: number[] }[]): Promise<number[]> {
    const b = rows.length;
    const len = Math.max(...rows.map((r) => r.ids.length));
    const input = new BigInt64Array(b * len);
    const mask = new BigInt64Array(b * len);
    const types = new BigInt64Array(b * len);
    rows.forEach((r, i) =>
      r.ids.forEach((v, j) => {
        input[i * len + j] = BigInt(v);
        mask[i * len + j] = 1n;
        types[i * len + j] = BigInt(r.types[j]!);
      }),
    );
    const feeds: Record<string, OrtTensor> = {
      input_ids: new ort.Tensor("int64", input, [b, len]),
      attention_mask: new ort.Tensor("int64", mask, [b, len]),
    };
    if (session.inputNames.includes("token_type_ids")) feeds.token_type_ids = new ort.Tensor("int64", types, [b, len]);
    const result = await session.run(feeds);
    const logits = result[session.outputNames[0]!]!;
    const data = logits.data as Float32Array;
    // [b, 1] (a relevance head) or [b, 2] (a two-class head: the relevant class is the last).
    const width = logits.dims.length > 1 ? logits.dims[logits.dims.length - 1]! : 1;
    return rows.map((_, i) => data[i * width + width - 1]!);
  }
}
