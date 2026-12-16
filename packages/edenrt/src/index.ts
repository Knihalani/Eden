/**
 * Bun binding to edenrt, Eden's on-device runtime for its linker and recall encoder (rust/, C ABI via bun:ffi).
 *
 * Inputs are already tokenised: a token is a bag of hash ids (spec_link.ids / spec_recall.tokenize produce them),
 * with a segment (linker: 0 request, 1 item) or a type and an identity seed (recall: crc32 of the identity key).
 * tokenize.ts builds them from text, exactly as the Python code does: linkInput(request, item, nowMs) is a LinkSeq,
 * recallInput(text, nowMs, isRequest) / recallItemInput(item, nowMs) are RecToken sequences.
 *
 *   const linker = EdenModel.load("link.edrt");
 *   const p = linker.linkScores([{ bags, segs }]); // P(the item changes how the request should be done)
 */
import { dlopen, FFIType, CString, suffix, type Pointer } from "bun:ffi";
import { existsSync } from "node:fs";
import { join } from "node:path";

export {
  crc32,
  linkInput,
  linkInputs,
  linkTokens,
  recallInput,
  recallItemInput,
  recallItemText,
  REC_TYPES,
  type Item,
  type RecTokenKeyed,
  type TokenizeOptions,
} from "./tokenize";

/** One linker sequence: [cls] request [sep] item, one bag of hash ids and one segment (0 or 1) per token. */
export interface LinkSeq {
  bags: readonly (readonly number[])[];
  segs: readonly number[];
}

/** One recall token: hash ids, type (word 0, name 1, org 2, day 3, amt 4, cls 5), identity seed or null. */
export interface RecToken {
  ids: readonly number[];
  type: number;
  ident: number | null;
}

/** Stored item vectors: s8 per token (dim each), one scale per token, item i = tokens offsets[i]..offsets[i+1]. */
export interface Store {
  vecs: Int8Array;
  scales: Float32Array;
  offsets: Uint32Array;
}

/** The compressed store: each item's distinct nearest centroids (u16 codes), items back to back. */
export interface CodeStore {
  codes: Uint16Array;
  offsets: Uint32Array;
}

export interface ModelInfo {
  kind: "linker" | "recall";
  dim: number;
  layers: number;
  heads: number;
  ffn: number;
  maxlen: number;
  buckets: number;
  isa: string;
}

const symbols = {
  edenrt_last_error: { args: [], returns: FFIType.ptr },
  edenrt_load: { args: [FFIType.ptr], returns: FFIType.ptr },
  edenrt_free: { args: [FFIType.ptr], returns: FFIType.void },
  edenrt_info: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  edenrt_isa: { args: [FFIType.ptr], returns: FFIType.ptr },
  edenrt_set_isa: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  edenrt_link_score: {
    args: [
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u32,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  edenrt_link_score_request: {
    args: [
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  edenrt_rec_encode: {
    args: [
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u32,
      FFIType.u32,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  edenrt_rec_encode_items: {
    args: [
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u32,
      FFIType.ptr,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  edenrt_maxsim_all: {
    args: [
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.ptr,
      FFIType.u64,
      FFIType.u32,
      FFIType.ptr,
    ],
    returns: FFIType.i32,
  },
  edenrt_codebook_size: { args: [FFIType.ptr], returns: FFIType.u32 },
  edenrt_assign_codes: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.ptr],
    returns: FFIType.i32,
  },
  edenrt_compact_codes: { args: [FFIType.ptr, FFIType.ptr, FFIType.u64], returns: FFIType.u64 },
  edenrt_maxsim_codes: {
    args: [FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.u64, FFIType.u32, FFIType.ptr],
    returns: FFIType.i32,
  },
} as const;

type Lib = ReturnType<typeof dlopen<typeof symbols>>["symbols"];

/** Where the shared library is looked for: `EDENRT_LIB`, else the cargo release build next to this package. */
export function defaultLibPath(): string {
  const env = process.env.EDENRT_LIB;
  if (env) return env;
  const name = process.platform === "win32" ? `edenrt.${suffix}` : `libedenrt.${suffix}`;
  return join(import.meta.dir, "..", "rust", "target", "release", name);
}

const libs = new Map<string, Lib>();

function openLib(path: string): Lib {
  let lib = libs.get(path);
  if (!lib) {
    if (!existsSync(path))
      throw new Error(`edenrt: shared library not found at ${path} (cargo build --release in rust/)`);
    lib = dlopen(path, symbols).symbols;
    libs.set(path, lib);
  }
  return lib;
}

function cstr(s: string): Buffer {
  return Buffer.from(`${s}\0`, "utf8");
}

/** A 0-length typed array has no address; bun:ffi passes null for it, which the C ABI accepts only with count 0. */
function packLink(seqs: readonly LinkSeq[]) {
  let nTok = 0;
  let nIds = 0;
  for (const s of seqs) {
    if (s.bags.length !== s.segs.length) throw new Error("edenrt: bags and segs differ in length");
    nTok += s.bags.length;
    for (const b of s.bags) nIds += b.length;
  }
  const ids = new Uint32Array(Math.max(1, nIds));
  const bagOff = new Uint32Array(nTok + 1);
  const seqOff = new Uint32Array(seqs.length + 1);
  const seg = new Uint8Array(Math.max(1, nTok));
  let t = 0;
  let k = 0;
  seqs.forEach((s, i) => {
    s.bags.forEach((b, j) => {
      for (const id of b) ids[k++] = id;
      seg[t] = s.segs[j]!;
      bagOff[++t] = k;
    });
    seqOff[i + 1] = t;
  });
  return { ids, nIds, bagOff, seqOff, seg };
}

function packBags(bags: readonly (readonly number[])[]) {
  return packLink([{ bags, segs: bags.map(() => 0) }]);
}

function packRec(seqs: readonly (readonly RecToken[])[]) {
  let nTok = 0;
  let nIds = 0;
  for (const s of seqs) {
    nTok += s.length;
    for (const tk of s) nIds += tk.ids.length;
  }
  const ids = new Uint32Array(Math.max(1, nIds));
  const bagOff = new Uint32Array(nTok + 1);
  const seqOff = new Uint32Array(seqs.length + 1);
  const typ = new Uint8Array(Math.max(1, nTok));
  const ident = new BigInt64Array(Math.max(1, nTok));
  let t = 0;
  let k = 0;
  seqs.forEach((s, i) => {
    for (const tk of s) {
      for (const id of tk.ids) ids[k++] = id;
      typ[t] = tk.type;
      ident[t] = tk.ident === null ? -1n : BigInt(tk.ident >>> 0);
      bagOff[++t] = k;
    }
    seqOff[i + 1] = t;
  });
  return { ids, nIds, bagOff, seqOff, typ, ident, nTok };
}

export const sigmoid = (x: number): number => 1 / (1 + Math.exp(-x));

export class EdenModel {
  readonly info: ModelInfo;
  #lib: Lib;
  #m: Pointer | null;

  private constructor(lib: Lib, m: Pointer) {
    this.#lib = lib;
    this.#m = m;
    const v = new Uint32Array(9);
    lib.edenrt_info(m, v);
    this.info = {
      kind: v[0] === 1 ? "linker" : "recall",
      dim: v[1]!,
      layers: v[2]!,
      heads: v[3]!,
      ffn: v[4]!,
      maxlen: v[5]!,
      buckets: v[6]!,
      isa: new CString(lib.edenrt_isa(m)!).toString(),
    };
  }

  /** Loads (memory-maps) a model file written by export.py. */
  static load(path: string, opts: { lib?: string; isa?: string } = {}): EdenModel {
    const lib = openLib(opts.lib ?? defaultLibPath());
    const m = lib.edenrt_load(cstr(path));
    if (!m || typeof m === "bigint") throw new Error(`edenrt: ${errorOf(lib)}`);
    const model = new EdenModel(lib, m);
    if (opts.isa) model.setIsa(opts.isa);
    return model;
  }

  /** Forces a kernel family ("avx512-vnni", "avx-vnni", "avx2", "sse4.1", "neon-dotprod", "neon", "scalar"). */
  setIsa(name: string): void {
    this.#check(this.#lib.edenrt_set_isa(this.#ptr(), cstr(name)));
    (this.info as { isa: string }).isa = name;
  }

  /** Linker logits, one per sequence. `threads` 0 = one per core. */
  linkLogits(seqs: readonly LinkSeq[], threads = 1): Float32Array {
    const out = new Float32Array(seqs.length);
    if (!seqs.length) return out;
    const p = packLink(seqs);
    this.#check(
      this.#lib.edenrt_link_score(this.#ptr(), p.ids, p.nIds, p.bagOff, p.seqOff, seqs.length, p.seg, threads, out),
    );
    return out;
  }

  /** Linker probabilities (sigmoid of the logits). */
  linkScores(seqs: readonly LinkSeq[], threads = 1): Float32Array {
    return this.linkLogits(seqs, threads).map(sigmoid);
  }

  /**
   * Linker logits for one request against many items: pair i = `prefix` ([cls] request [sep], segment 0) followed by
   * `items[i]` (segment 1), cut to maxlen. The prefix is embedded once.
   */
  linkRequest(
    prefix: readonly (readonly number[])[],
    items: readonly (readonly (readonly number[])[])[],
    threads = 1,
  ): Float32Array {
    const out = new Float32Array(items.length);
    if (!items.length) return out;
    const pre = packBags(prefix);
    const it = packLink(items.map((bags) => ({ bags, segs: bags.map(() => 1) })));
    this.#check(
      this.#lib.edenrt_link_score_request(
        this.#ptr(),
        pre.ids,
        pre.nIds,
        pre.bagOff,
        prefix.length,
        it.ids,
        it.nIds,
        it.bagOff,
        it.seqOff,
        items.length,
        threads,
        out,
      ),
    );
    return out;
  }

  /** Recall: float unit vectors (tokens x dim) per sequence; side 0 = request, 1 = item. */
  encode(seqs: readonly (readonly RecToken[])[], side: 0 | 1, threads = 1): Float32Array[] {
    if (!seqs.length) return [];
    const p = packRec(seqs);
    const d = this.info.dim;
    const out = new Float32Array(Math.max(1, p.nTok * d));
    this.#check(
      this.#lib.edenrt_rec_encode(
        this.#ptr(),
        p.ids,
        p.nIds,
        p.bagOff,
        p.seqOff,
        seqs.length,
        p.typ,
        p.ident,
        side,
        threads,
        out,
      ),
    );
    return seqs.map((_, i) => out.subarray(p.seqOff[i]! * d, p.seqOff[i + 1]! * d));
  }

  /** Recall, at ingest: what the store keeps per item (s8 vectors and one scale per token). */
  encodeItems(seqs: readonly (readonly RecToken[])[], threads = 1): Store {
    const p = packRec(seqs);
    const d = this.info.dim;
    const vecs = new Int8Array(Math.max(1, p.nTok * d));
    const scales = new Float32Array(Math.max(1, p.nTok));
    if (seqs.length) {
      this.#check(
        this.#lib.edenrt_rec_encode_items(
          this.#ptr(),
          p.ids,
          p.nIds,
          p.bagOff,
          p.seqOff,
          seqs.length,
          p.typ,
          p.ident,
          threads,
          vecs,
          scales,
        ),
      );
    }
    return { vecs: vecs.subarray(0, p.nTok * d), scales: scales.subarray(0, p.nTok), offsets: p.seqOff };
  }

  /** Recall, at request time: the request's float vectors (tokens x dim). */
  encodeRequest(tokens: readonly RecToken[]): Float32Array {
    return this.encode([tokens], 0)[0]!;
  }

  /** MaxSim of a request (from encodeRequest) against every item of a store. */
  maxsimAll(request: Float32Array, store: Store, threads = 1): Float32Array {
    const n = store.offsets.length - 1;
    const out = new Float32Array(Math.max(0, n));
    if (n <= 0) return out;
    const tq = request.length / this.info.dim;
    this.#check(
      this.#lib.edenrt_maxsim_all(this.#ptr(), request, tq, store.vecs, store.scales, store.offsets, n, threads, out),
    );
    return out;
  }

  /** Centroids in the model file's codebook (0: the file has none, so no compressed store). */
  get codebookSize(): number {
    return this.#lib.edenrt_codebook_size(this.#ptr());
  }

  /** Compresses a store (from encodeItems): each item keeps the distinct centroids nearest its tokens. */
  compress(store: Store, threads = 1): CodeStore {
    const n = store.offsets.length - 1;
    const nTok = store.scales.length;
    const codes = new Uint16Array(Math.max(1, nTok));
    const offsets = new Uint32Array(store.offsets);
    if (n <= 0 || nTok === 0) return { codes: codes.subarray(0, 0), offsets };
    this.#check(this.#lib.edenrt_assign_codes(this.#ptr(), store.vecs, store.scales, nTok, threads, codes));
    const kept = Number(this.#lib.edenrt_compact_codes(codes, offsets, n));
    return { codes: codes.slice(0, kept), offsets };
  }

  /** MaxSim of a request (from encodeRequest) against every item of a compressed store. */
  maxsimCodes(request: Float32Array, store: CodeStore, threads = 1): Float32Array {
    const n = store.offsets.length - 1;
    const out = new Float32Array(Math.max(0, n));
    if (n <= 0) return out;
    const tq = request.length / this.info.dim;
    const codes = store.codes.length ? store.codes : new Uint16Array(1);
    this.#check(this.#lib.edenrt_maxsim_codes(this.#ptr(), request, tq, codes, store.offsets, n, threads, out));
    return out;
  }

  close(): void {
    if (this.#m) this.#lib.edenrt_free(this.#m);
    this.#m = null;
  }

  #ptr(): Pointer {
    if (!this.#m) throw new Error("edenrt: model is closed");
    return this.#m;
  }

  #check(rc: number): void {
    if (rc !== 0) throw new Error(`edenrt: ${errorOf(this.#lib)}`);
  }
}

function errorOf(lib: Lib): string {
  const p = lib.edenrt_last_error();
  return p ? new CString(p).toString() : "unknown error";
}

/** Concatenates stores (e.g. per-ingest batches) into one contiguous store. */
export function concatStores(stores: readonly Store[]): Store {
  const dimOf = (s: Store) => (s.scales.length ? s.vecs.length / s.scales.length : 0);
  const nTok = stores.reduce((a, s) => a + s.scales.length, 0);
  const d = stores.map(dimOf).find((x) => x > 0) ?? 0;
  const vecs = new Int8Array(nTok * d);
  const scales = new Float32Array(nTok);
  const offsets = new Uint32Array(stores.reduce((a, s) => a + s.offsets.length - 1, 0) + 1);
  let t = 0;
  let i = 0;
  for (const s of stores) {
    vecs.set(s.vecs, t * d);
    scales.set(s.scales, t);
    for (let j = 1; j < s.offsets.length; j++) offsets[++i] = t + s.offsets[j]!;
    t += s.scales.length;
  }
  return { vecs, scales, offsets };
}
