/**
 * An in-process static embedder (D2361): a model2vec-style table of one vector per WordPiece token, read from a local
 * directory (`model.safetensors` + `tokenizer.json`), a text's vector the mean of its tokens' rows, normalised. No
 * runtime, no server, no network: a lookup and a sum, about a microsecond a token — cheap enough to embed a whole
 * local copy on the device it lives on. The tokenizer is BERT's uncased WordPiece, which is what these tables are
 * distilled over; a directory holding any other kind is refused rather than read wrong.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Embedder } from "./embeddings";

interface TokenizerJson {
  normalizer?: { type?: string; lowercase?: boolean; strip_accents?: boolean | null } | null;
  pre_tokenizer?: { type?: string } | null;
  model: { type: string; vocab: Record<string, number>; unk_token?: string; continuing_subword_prefix?: string };
}

/** BERT's punctuation: ASCII symbol ranges and Unicode punctuation. */
function isPunct(ch: string): boolean {
  const c = ch.codePointAt(0)!;
  if ((c >= 33 && c <= 47) || (c >= 58 && c <= 64) || (c >= 91 && c <= 96) || (c >= 123 && c <= 126)) return true;
  return /\p{P}/u.test(ch);
}

/** CJK ideographs are split one per token by BERT's normaliser. */
function isCjk(c: number): boolean {
  return (
    (c >= 0x4e00 && c <= 0x9fff) ||
    (c >= 0x3400 && c <= 0x4dbf) ||
    (c >= 0x20000 && c <= 0x2a6df) ||
    (c >= 0xf900 && c <= 0xfaff) ||
    (c >= 0x2f800 && c <= 0x2fa1f)
  );
}

/** Refuses a tokenizer that is not BERT's WordPiece: these tables are distilled over that one. */
function checkBert(json: TokenizerJson): void {
  if (json.model.type !== "WordPiece") throw new Error(`static-embedder: tokenizer model ${json.model.type}`);
  if (json.pre_tokenizer?.type !== "BertPreTokenizer")
    throw new Error(`static-embedder: pre-tokenizer ${json.pre_tokenizer?.type ?? "none"}`);
}

/** BERT's normaliser settings: lowercase unless told otherwise, and accents stripped whenever it lowercases. */
function normalizerOf(json: TokenizerJson): { lowercase: boolean; strip: boolean } {
  const lowercase = json.normalizer?.lowercase !== false;
  return { lowercase, strip: json.normalizer?.strip_accents ?? lowercase };
}

export class WordPiece {
  private readonly vocab: Map<string, number>;
  private readonly unk: number;
  private readonly prefix: string;
  private readonly lowercase: boolean;
  private readonly strip: boolean;

  constructor(json: TokenizerJson) {
    checkBert(json);
    this.vocab = new Map(Object.entries(json.model.vocab));
    this.unk = this.vocab.get(json.model.unk_token ?? "[UNK]") ?? -1;
    this.prefix = json.model.continuing_subword_prefix ?? "##";
    ({ lowercase: this.lowercase, strip: this.strip } = normalizerOf(json));
  }

  /** Token ids of `text`, no special tokens; unknown words read as the unknown token. */
  encode(text: string, max = 512): number[] {
    let t = text.replace(/[\u0000�\p{Cc}]/gu, (ch) => (/\s/.test(ch) ? " " : ""));
    if (this.lowercase) t = t.toLowerCase();
    if (this.strip) t = t.normalize("NFD").replace(/\p{Mn}/gu, "");
    const out: number[] = [];
    for (const word of this.words(t)) {
      this.piece(word, out);
      if (out.length >= max) return out.slice(0, max);
    }
    return out;
  }

  private *words(t: string): Generator<string> {
    let cur = "";
    for (const ch of t) {
      const c = ch.codePointAt(0)!;
      if (/\s/u.test(ch)) {
        if (cur) yield cur;
        cur = "";
      } else if (isPunct(ch) || isCjk(c)) {
        if (cur) yield cur;
        cur = "";
        yield ch;
      } else cur += ch;
    }
    if (cur) yield cur;
  }

  private piece(word: string, out: number[]): void {
    if (word.length > 100) {
      if (this.unk >= 0) out.push(this.unk);
      return;
    }
    const start = out.length;
    let at = 0;
    while (at < word.length) {
      const hit = this.longest(word, at);
      if (hit === null) {
        // A word with a part no piece matches is one unknown token, as BERT reads it.
        out.length = start;
        if (this.unk >= 0) out.push(this.unk);
        return;
      }
      out.push(hit.id);
      at = hit.end;
    }
  }

  /** The longest vocabulary piece of `word` from `at` (a continuation past the first), or null. */
  private longest(word: string, at: number): { id: number; end: number } | null {
    const prefix = at > 0 ? this.prefix : "";
    for (let end = word.length; end > at; end--) {
      const id = this.vocab.get(prefix + word.slice(at, end));
      if (id !== undefined) return { id, end };
    }
    return null;
  }
}

/** The one float32 tensor of a safetensors file, with its shape. */
function readTable(file: string): { data: Float32Array; rows: number; dim: number } {
  const buf = readFileSync(file);
  const headerLen = Number(buf.readBigUInt64LE(0));
  const header = JSON.parse(buf.subarray(8, 8 + headerLen).toString("utf8")) as Record<
    string,
    { dtype: string; shape: number[]; data_offsets: [number, number] }
  >;
  const entry = Object.entries(header).find(([k]) => k !== "__metadata__")?.[1];
  if (!entry || entry.dtype !== "F32" || entry.shape.length !== 2)
    throw new Error(`static-embedder: ${file} holds no 2-D float32 table`);
  const [rows, dim] = entry.shape as [number, number];
  const from = 8 + headerLen + entry.data_offsets[0];
  const bytes = buf.subarray(from, 8 + headerLen + entry.data_offsets[1]);
  // A copy aligned to 4 bytes: the file's offset need not be.
  const data = new Float32Array(rows * dim);
  new Uint8Array(data.buffer).set(bytes);
  return { data, rows, dim };
}

export interface StaticEmbedderOptions {
  /** A directory holding `model.safetensors` and `tokenizer.json` (a model2vec export). */
  dir: string;
  /** Tokens read per text, from its head. Default 512. */
  maxTokens?: number;
}

export class StaticEmbedder implements Embedder {
  readonly id: string;
  readonly dim: number;
  private readonly table: Float32Array;
  private readonly rows: number;
  private readonly tokenizer: WordPiece;
  private readonly maxTokens: number;

  constructor(options: StaticEmbedderOptions) {
    const { data, rows, dim } = readTable(join(options.dir, "model.safetensors"));
    this.table = data;
    this.rows = rows;
    this.dim = dim;
    this.tokenizer = new WordPiece(
      JSON.parse(readFileSync(join(options.dir, "tokenizer.json"), "utf8")) as TokenizerJson,
    );
    this.maxTokens = options.maxTokens ?? 512;
    this.id = `static:${options.dir.replace(/\/+$/, "").split("/").pop()}`;
  }

  /** One text's vector, synchronously. */
  embedOne(text: string): number[] {
    const v = new Float64Array(this.dim);
    let n = 0;
    for (const id of this.tokenizer.encode(text, this.maxTokens)) {
      if (id < 0 || id >= this.rows) continue;
      const off = id * this.dim;
      for (let k = 0; k < this.dim; k++) v[k]! += this.table[off + k]!;
      n++;
    }
    let norm = 0;
    for (let k = 0; k < this.dim; k++) norm += v[k]! * v[k]!;
    norm = Math.sqrt(norm);
    const out = new Array<number>(this.dim);
    // An empty or all-unknown text is the zero vector: no direction, so it is near nothing.
    for (let k = 0; k < this.dim; k++) out[k] = n > 0 && norm > 0 ? v[k]! / norm : 0;
    return out;
  }

  embed(texts: string[]): Promise<number[][]> {
    return Promise.resolve(texts.map((t) => this.embedOne(t)));
  }
}
