/**
 * Loads models through bun:ffi and scores pairs. The models are random (written here in the edenrt file format, so
 * the format is checked independently of export.py); parity with PyTorch is tools/parity.py's job. A real model can
 * be added with EDENRT_LINK_MODEL / EDENRT_REC_MODEL. Builds the Rust library first when it is missing and cargo is
 * on PATH; skips (with a message) when it can do neither.
 */
import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EdenModel, concatStores, defaultLibPath, sigmoid, type LinkSeq, type RecToken } from "./index.ts";

const BUILD_TIMEOUT_MS = 600_000;

function ensureLib(): boolean {
  const lib = defaultLibPath();
  if (existsSync(lib)) return true;
  if (process.env.EDENRT_LIB) return false;
  const cargo = Bun.which("cargo") ?? (existsSync("/root/.cargo/bin/cargo") ? "/root/.cargo/bin/cargo" : null);
  if (!cargo) return false;
  const r = Bun.spawnSync([cargo, "build", "--release", "--lib"], {
    cwd: join(import.meta.dir, "..", "rust"),
    stdout: "inherit",
    stderr: "inherit",
  });
  return r.exitCode === 0 && existsSync(lib);
}

// ---------------------------------------------------------------- a random model in the edenrt file format

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return ((s >>> 0) / 4294967296) * 2 - 1;
  };
}

interface Cfg {
  kind: 1 | 2;
  dim: number;
  layers: number;
  heads: number;
  ffn: number;
  maxlen: number;
  buckets: number;
  nSeg: number;
  nTypes: number;
}

/** Writes a model with random weights: int8 tensors drawn directly, packed in 16 x 4 blocks as export.py does. */
function writeRandomModel(path: string, c: Cfg, seed: number): void {
  const r = rng(seed);
  const tensors: { name: string; dtype: number; shape: number[]; data: Uint8Array }[] = [];
  const f32 = (name: string, shape: number[], scale: number, base = 0) => {
    const a = new Float32Array(shape.reduce((x, y) => x * y, 1)).map(() => base + r() * scale);
    tensors.push({ name, dtype: 0, shape, data: new Uint8Array(a.buffer) });
  };
  const lin = (name: string, n: number, k: number) => {
    const q = new Int8Array(n * k).map(() => Math.round(r() * 127));
    const packed = new Int8Array(n * k);
    for (let row = 0; row < n; row++)
      for (let col = 0; col < k; col++) {
        const nb = Math.floor(row / 16),
          lane = row % 16,
          kk = Math.floor(col / 4),
          j = col % 4;
        packed[((nb * (k / 4) + kk) * 16 + lane) * 4 + j] = q[row * k + col]!;
      }
    const sum = new Int32Array(n);
    for (let row = 0; row < n; row++) for (let col = 0; col < k; col++) sum[row]! += q[row * k + col]!;
    tensors.push({ name: `${name}.w`, dtype: 1, shape: [n / 16, k / 4, 16, 4], data: new Uint8Array(packed.buffer) });
    f32(`${name}.s`, [n], 0, 1 / (127 * Math.sqrt(k)));
    tensors.push({ name: `${name}.sum`, dtype: 2, shape: [n], data: new Uint8Array(sum.buffer) });
    f32(`${name}.b`, [n], 0.02);
  };
  const { dim: d, ffn: f } = c;
  const emb = new Int8Array(c.buckets * d).map(() => Math.round(r() * 127));
  emb.fill(0, 0, d); // padding row
  tensors.push({ name: "emb.q", dtype: 1, shape: [c.buckets, d], data: new Uint8Array(emb.buffer) });
  f32("emb.s", [c.buckets], 0, 0.5 / 127);
  f32("pos", [c.maxlen, d], 0.1);
  if (c.kind === 1) f32("seg", [2, d], 0.1);
  else {
    f32("typ", [c.nTypes, d], 0.1);
    f32("side", [2, d], 0.1);
    f32("id_in", [1], 0, 1);
    f32("id_out", [1], 0, 1);
  }
  for (let i = 0; i < c.layers; i++) {
    f32(`l${i}.ln1.g`, [d], 0.1, 1);
    f32(`l${i}.ln1.b`, [d], 0.05);
    lin(`l${i}.qkv`, 3 * d, d);
    lin(`l${i}.out`, d, d);
    f32(`l${i}.ln2.g`, [d], 0.1, 1);
    f32(`l${i}.ln2.b`, [d], 0.05);
    lin(`l${i}.ff1`, f, d);
    lin(`l${i}.ff2`, d, f);
  }
  if (c.kind === 1) {
    f32("norm.g", [d], 0.1, 1);
    f32("norm.b", [d], 0.05);
    f32("head.w", [d], 0.3);
    f32("head.b", [1], 0.1);
  } else lin("out", d, d);

  const n = tensors.length;
  let off = Math.ceil((64 + 96 * n) / 64) * 64;
  const offsets = tensors.map((t) => {
    const o = off;
    off = Math.ceil((off + t.data.length) / 64) * 64;
    return o;
  });
  const buf = new Uint8Array(off);
  const dv = new DataView(buf.buffer);
  buf.set(new TextEncoder().encode("EDENRT\0\0"), 0);
  [1, c.kind, n, 64, d, c.layers, c.heads, f, c.maxlen, c.buckets, c.nSeg, c.nTypes, 0, 0].forEach((v, i) =>
    dv.setUint32(8 + 4 * i, v, true),
  );
  tensors.forEach((t, i) => {
    const e = 64 + 96 * i;
    buf.set(new TextEncoder().encode(t.name), e);
    dv.setUint32(e + 56, t.dtype, true);
    dv.setUint32(e + 60, t.shape.length, true);
    t.shape.forEach((s, j) => dv.setUint32(e + 64 + 4 * j, s, true));
    dv.setBigUint64(e + 80, BigInt(offsets[i]!), true);
    dv.setBigUint64(e + 88, BigInt(t.data.length), true);
    buf.set(t.data, offsets[i]!);
  });
  writeFileSync(path, buf);
}

// ---------------------------------------------------------------- inputs

const BUCKETS = 4096;

function randomBags(r: () => number, n: number): number[][] {
  return Array.from({ length: n }, () =>
    Array.from({ length: 1 + Math.floor(((r() + 1) / 2) * 6) }, () => 1 + Math.floor(((r() + 1) / 2) * (BUCKETS - 2))),
  );
}

function join2(prefix: number[][], item: number[][]): LinkSeq {
  return { bags: [...prefix, ...item], segs: [...prefix.map(() => 0), ...item.map(() => 1)] };
}

function pair(r: () => number, prefix: number[][], itemLen: number): LinkSeq {
  return join2(prefix, randomBags(r, itemLen));
}

function recSeq(r: () => number, n: number): RecToken[] {
  return randomBags(r, n).map((ids, i) => ({
    ids,
    type: i === 0 ? 5 : Math.floor(((r() + 1) / 2) * 5),
    ident: r() > 0.7 ? Math.floor(((r() + 1) / 2) * 50) : null,
  }));
}

// ---------------------------------------------------------------- tests

const haveLib = ensureLib();
if (!haveLib) console.warn(`edenrt: skipping, no library at ${defaultLibPath()} and no cargo to build it`);
const dir = mkdtempSync(join(tmpdir(), "edenrt-test-"));
const linkPath = join(dir, "link.edrt");
const recPath = join(dir, "rec.edrt");

describe.skipIf(!haveLib)("edenrt", () => {
  let linker: EdenModel;
  let recall: EdenModel;

  beforeAll(() => {
    writeRandomModel(
      linkPath,
      { kind: 1, dim: 64, layers: 2, heads: 4, ffn: 256, maxlen: 96, buckets: BUCKETS, nSeg: 2, nTypes: 0 },
      1,
    );
    writeRandomModel(
      recPath,
      { kind: 2, dim: 64, layers: 2, heads: 4, ffn: 256, maxlen: 80, buckets: BUCKETS, nSeg: 2, nTypes: 6 },
      2,
    );
    linker = EdenModel.load(process.env.EDENRT_LINK_MODEL ?? linkPath);
    recall = EdenModel.load(process.env.EDENRT_REC_MODEL ?? recPath);
  }, BUILD_TIMEOUT_MS);

  afterAll(() => {
    linker?.close();
    recall?.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("loads the header and picks a kernel family", () => {
    expect(linker.info.kind).toBe("linker");
    expect(recall.info.kind).toBe("recall");
    expect(linker.info.isa.length).toBeGreaterThan(0);
  });

  test("scores pairs: finite, deterministic, same on 1 and 4 threads", () => {
    const r = rng(7);
    const prefix = randomBags(r, 9);
    const pairs = Array.from({ length: 24 }, (_, i) => pair(r, prefix, 5 + ((i * 13) % 70)));
    const a = linker.linkLogits(pairs, 1);
    const b = linker.linkLogits(pairs, 4);
    expect(a.length).toBe(24);
    for (const v of a) expect(Number.isFinite(v)).toBe(true);
    expect([...b]).toEqual([...a]);
    const p = linker.linkScores(pairs);
    p.forEach((v, i) => expect(v).toBeCloseTo(sigmoid(a[i]!), 6));
    expect(new Set(a).size).toBeGreaterThan(20); // the scores depend on the item
  });

  test("a pair's score does not depend on the other pairs in the batch", () => {
    const r = rng(8);
    const prefix = randomBags(r, 6);
    const pairs = Array.from({ length: 5 }, (_, i) => pair(r, prefix, 10 + 15 * i));
    const all = linker.linkLogits(pairs);
    pairs.forEach((p, i) => expect(linker.linkLogits([p])[0]).toBe(all[i]!));
  });

  test("request API (cached prefix) equals scoring the full pairs", () => {
    const r = rng(9);
    const prefix = randomBags(r, 12);
    const items = Array.from({ length: 10 }, (_, i) => randomBags(r, 3 + i * 7));
    const viaPairs = linker.linkLogits(items.map((it) => join2(prefix, it)));
    const viaRequest = linker.linkRequest(prefix, items, 2);
    expect([...viaRequest]).toEqual([...viaPairs]);
  });

  test("rejects bad input instead of reading out of bounds", () => {
    expect(() => linker.linkLogits([{ bags: [[linker.info.buckets + 5]], segs: [0] }])).toThrow(/hash id/);
    expect(() => linker.linkLogits([{ bags: [[1]], segs: [7] }])).toThrow(/segment/);
    const tooLong = join2(randomBags(rng(3), linker.info.maxlen), [[3]]);
    expect(() => linker.linkLogits([tooLong])).toThrow(/length/);
  });

  test("recall: stored int8 vectors and MaxSim match a float reference", () => {
    const r = rng(10);
    const d = recall.info.dim;
    const items = Array.from({ length: 40 }, (_, i) => recSeq(r, 4 + ((i * 11) % 60)));
    const store = concatStores([recall.encodeItems(items.slice(0, 15), 1), recall.encodeItems(items.slice(15), 4)]);
    expect(store.offsets.length).toBe(41);
    const floats = recall.encode(items, 1, 3);
    // Unit vectors, and the int8 copy is within quantisation error of them.
    floats.forEach((v, i) => {
      for (let t = 0; t < v.length / d; t++) {
        let n2 = 0;
        for (let c = 0; c < d; c++) {
          const x = v[t * d + c]!;
          n2 += x * x;
          const tok = store.offsets[i]! + t;
          expect(Math.abs(store.vecs[tok * d + c]! * store.scales[tok]! - x)).toBeLessThanOrEqual(
            store.scales[tok]! * 0.5 + 1e-6,
          );
        }
        expect(n2).toBeCloseTo(1, 4);
      }
    });
    const req = recall.encodeRequest(recSeq(r, 12));
    const got = recall.maxsimAll(req, store, 2);
    const tq = req.length / d;
    floats.forEach((v, i) => {
      let s = 0;
      for (let q = 0; q < tq; q++) {
        let best = -Infinity;
        for (let t = 0; t < v.length / d; t++) {
          let dot = 0;
          for (let c = 0; c < d; c++) dot += req[q * d + c]! * v[t * d + c]!;
          best = Math.max(best, dot);
        }
        s += best;
      }
      expect(Math.abs(got[i]! - s)).toBeLessThan(0.02 * tq);
    });
  });

  test("recall: the compressed store follows MaxSim (needs a model file with a codebook)", () => {
    const r = rng(11);
    const items = Array.from({ length: 60 }, (_, i) => recSeq(r, 4 + ((i * 7) % 50)));
    const store = recall.encodeItems(items, 2);
    if (recall.codebookSize === 0) {
      expect(() => recall.compress(store)).toThrow(/codebook/);
      return;
    }
    const cs = recall.compress(store, 2);
    expect(cs.offsets.length).toBe(61);
    expect(cs.codes.length).toBeLessThanOrEqual(store.scales.length);
    for (let i = 0; i < 60; i++) {
      const c = cs.codes.subarray(cs.offsets[i]!, cs.offsets[i + 1]!);
      for (let j = 1; j < c.length; j++) expect(c[j]!).toBeGreaterThan(c[j - 1]!); // distinct, sorted
      for (const x of c) expect(x).toBeLessThan(recall.codebookSize);
    }
    const req = recall.encodeRequest(recSeq(r, 12));
    const exact = recall.maxsimAll(req, store);
    const coded = recall.maxsimCodes(req, cs, 3);
    expect([...recall.maxsimCodes(req, cs, 1)]).toEqual([...coded]);
    const mean = (a: Float32Array) => a.reduce((x, y) => x + y, 0) / a.length;
    const [ma, mb] = [mean(exact), mean(coded)];
    let sab = 0,
      saa = 0,
      sbb = 0;
    for (let i = 0; i < 60; i++) {
      sab += (exact[i]! - ma) * (coded[i]! - mb);
      saa += (exact[i]! - ma) ** 2;
      sbb += (coded[i]! - mb) ** 2;
    }
    // Random token bags are far from the real items the centroids were fit on, so agreement is loose here
    // (0.66 with the test-world encoder); on real items the ranks match, see README "Compressed recall store".
    expect(sab / Math.sqrt(saa * sbb)).toBeGreaterThan(0.5);
  });
});
