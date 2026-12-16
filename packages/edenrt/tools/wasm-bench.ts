/**
 * Runs the wasm32 + simd128 build of edenrt in Bun on the token files of tools/make_inputs.py (single thread).
 *
 *   bun tools/wasm-bench.ts EDENRT.wasm LINK.edrt link-pairs.bin REC.edrt rec-items.bin rec-reqs.bin
 *
 * Prints JSON: linker ms per pair, recall ms per item (encode), ms per request (MaxSim over the items), and the
 * logits / scores' max difference from the native library when EDENRT_NATIVE_CHECK=1 (via ../src/index.ts).
 */
import { readFileSync } from "node:fs";

type Exports = {
  memory: WebAssembly.Memory;
  edenrt_alloc(n: number): number;
  edenrt_dealloc(p: number, n: number): void;
  edenrt_load_bytes(p: number, n: number): number;
  edenrt_last_error(): number;
  edenrt_info(m: number, out: number): number;
  edenrt_link_score(
    m: number,
    ids: number,
    nIds: number,
    bagOff: number,
    seqOff: number,
    nSeq: number,
    seg: number,
    threads: number,
    out: number,
  ): number;
  edenrt_rec_encode(
    m: number,
    ids: number,
    nIds: number,
    bagOff: number,
    seqOff: number,
    nSeq: number,
    typ: number,
    ident: number,
    side: number,
    threads: number,
    out: number,
  ): number;
  edenrt_rec_encode_items(
    m: number,
    ids: number,
    nIds: number,
    bagOff: number,
    seqOff: number,
    nSeq: number,
    typ: number,
    ident: number,
    threads: number,
    vecs: number,
    scales: number,
  ): number;
  edenrt_maxsim_all(
    m: number,
    req: number,
    tq: number,
    vecs: number,
    scales: number,
    itemOff: number,
    n: number,
    threads: number,
    out: number,
  ): number;
};

const [wasmPath, linkModel, pairsPath, recModel, itemsPath, reqsPath] = process.argv.slice(2);
if (!wasmPath || !linkModel || !pairsPath || !recModel || !itemsPath || !reqsPath) {
  console.error(
    "usage: bun tools/wasm-bench.ts EDENRT.wasm LINK.edrt link-pairs.bin REC.edrt rec-items.bin rec-reqs.bin",
  );
  process.exit(2);
}

const t0 = performance.now();
const { instance } = await WebAssembly.instantiate(readFileSync(wasmPath), {});
const x = instance.exports as unknown as Exports;
const instantiateMs = performance.now() - t0;

function put(bytes: Uint8Array): number {
  const p = x.edenrt_alloc(bytes.length);
  new Uint8Array(x.memory.buffer, p, bytes.length).set(bytes);
  return p;
}
const putArr = (a: ArrayBufferView) => put(new Uint8Array(a.buffer, a.byteOffset, a.byteLength));

function err(): string {
  const p = x.edenrt_last_error();
  const m = new Uint8Array(x.memory.buffer);
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.subarray(p, e));
}

function load(path: string): { m: number; ms: number } {
  const t = performance.now();
  const bytes = readFileSync(path);
  const p = put(bytes);
  const m = x.edenrt_load_bytes(p, bytes.length);
  x.edenrt_dealloc(p, bytes.length);
  if (!m) throw new Error(err());
  return { m, ms: performance.now() - t };
}

/** Token files: see rust/src/bin/bench.rs. */
function readToks(path: string) {
  const b = readFileSync(path);
  const u = (o: number, n: number) => new Uint32Array(b.buffer.slice(b.byteOffset + o, b.byteOffset + o + 4 * n));
  const [ns, nt, ni] = [b.readUInt32LE(4), b.readUInt32LE(8), b.readUInt32LE(12)];
  let o = 16;
  const seqOff = u(o, ns + 1);
  o += 4 * (ns + 1);
  const bagOff = u(o, nt + 1);
  o += 4 * (nt + 1);
  const ids = u(o, ni);
  o += 4 * ni;
  const seg = new Uint8Array(b.buffer.slice(b.byteOffset + o, b.byteOffset + o + nt));
  o += nt;
  o = Math.ceil(o / 8) * 8;
  const ident =
    b.length >= o + 8 * nt
      ? new BigInt64Array(b.buffer.slice(b.byteOffset + o, b.byteOffset + o + 8 * nt))
      : new BigInt64Array(1);
  return { ns, nt, ni, seqOff, bagOff, ids, seg, ident };
}

function check(rc: number) {
  if (rc !== 0) throw new Error(err());
}

const best = (f: () => void, reps = 3) => {
  let b = Infinity;
  for (let i = 0; i < reps; i++) {
    const t = performance.now();
    f();
    b = Math.min(b, performance.now() - t);
  }
  return b;
};

// Linker
const L = load(linkModel);
const P = readToks(pairsPath);
const pp = { ids: putArr(P.ids), bo: putArr(P.bagOff), so: putArr(P.seqOff), seg: putArr(P.seg) };
const outP = x.edenrt_alloc(4 * P.ns);
const linkRun = () => check(x.edenrt_link_score(L.m, pp.ids, P.ni, pp.bo, pp.so, P.ns, pp.seg, 1, outP));
linkRun();
const linkMs = best(linkRun);
const logits = new Float32Array(x.memory.buffer, outP, P.ns).slice();

// Recall
const Rm = load(recModel);
const info = x.edenrt_alloc(36);
x.edenrt_info(Rm.m, info);
const dim = new Uint32Array(x.memory.buffer, info, 9)[1]!;
const I = readToks(itemsPath);
const ip = {
  ids: putArr(I.ids),
  bo: putArr(I.bagOff),
  so: putArr(I.seqOff),
  typ: putArr(I.seg),
  ident: putArr(I.ident),
};
const vecs = x.edenrt_alloc(I.nt * dim);
const scales = x.edenrt_alloc(4 * I.nt);
const encRun = () =>
  check(x.edenrt_rec_encode_items(Rm.m, ip.ids, I.ni, ip.bo, ip.so, I.ns, ip.typ, ip.ident, 1, vecs, scales));
encRun();
const encMs = best(encRun, 2);
const Q = readToks(reqsPath);
const qp = {
  ids: putArr(Q.ids),
  bo: putArr(Q.bagOff),
  so: putArr(Q.seqOff),
  typ: putArr(Q.seg),
  ident: putArr(Q.ident),
};
const qv = x.edenrt_alloc(4 * Q.nt * dim);
check(x.edenrt_rec_encode(Rm.m, qp.ids, Q.ni, qp.bo, qp.so, Q.ns, qp.typ, qp.ident, 0, 1, qv));
const outS = x.edenrt_alloc(4 * I.ns);
const msRun = () => {
  for (let q = 0; q < Q.ns; q++) {
    const a = Q.seqOff[q]!;
    const tq = Q.seqOff[q + 1]! - a;
    check(x.edenrt_maxsim_all(Rm.m, qv + 4 * a * dim, tq, vecs, scales, ip.so, I.ns, 1, outS));
  }
};
msRun();
const msMs = best(msRun);

const res: Record<string, unknown> = {
  runtime: `wasm32-simd128 in Bun ${Bun.version}`,
  wasm_bytes: readFileSync(wasmPath).length,
  instantiate_ms: +instantiateMs.toFixed(2),
  load_ms_linker: +L.ms.toFixed(2),
  link_ms_per_pair: +(linkMs / P.ns).toFixed(4),
  rec_ms_per_item_encode: +(encMs / I.ns).toFixed(4),
  rec_ms_maxsim_per_request: +(msMs / Q.ns).toFixed(4),
  wasm_memory_mb: +(x.memory.buffer.byteLength / 1048576).toFixed(1),
};

if (process.env.EDENRT_NATIVE_CHECK === "1") {
  const { EdenModel } = await import("../src/index.ts");
  const native = EdenModel.load(linkModel);
  const seqs = Array.from({ length: P.ns }, (_, i) => {
    const bags: number[][] = [];
    const segs: number[] = [];
    for (let t = P.seqOff[i]!; t < P.seqOff[i + 1]!; t++) {
      bags.push([...P.ids.subarray(P.bagOff[t]!, P.bagOff[t + 1]!)]);
      segs.push(P.seg[t]!);
    }
    return { bags, segs };
  });
  const nat = native.linkLogits(seqs, 4);
  res.link_max_abs_diff_vs_native = Math.max(...logits.map((v, i) => Math.abs(v - nat[i]!)));
  native.close();
}
console.log(JSON.stringify(res));
