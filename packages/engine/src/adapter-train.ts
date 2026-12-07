/**
 * Train a tiny low-rank adapter over the embedding space from self-supervised signals, entirely in
 * process. The science is measured in docs/research/realcorpus-adapter-1206.md: a rank-32 residual
 * transform trained contrastively widens fact-vs-noise cosine margins ~10x, generalises across tasks
 * and connector shapes, and needs no human labels — negatives are mass-distribution items detected
 * by boilerplate signatures, positives are the user's own personal items paired with synthetic
 * queries a small model writes for them.
 *
 * Why in-process rather than a python sidecar: the matrices are tiny (dim×rank), a few thousand
 * steps of small matrix multiply-adds cost less than a minute of CPU, and a training dependency
 * outside the runtime would complicate every deployment shape the sidecar pattern exists to simplify.
 *
 * The maths is manual backpropagation through `y = x + x @ (U @ V)` and L2 normalisation:
 *   h = x @ U        (dim → rank)
 *   delta = h @ V    (rank → dim)
 *   y = x + delta, n = y / |y|
 * Losses: InfoNCE of the positive cosine against negative cosines at temperature TAU, plus a
 * structure-preservation term per class — adapted pairwise cosines within the positive class and
 * within the negative class are pulled toward the base geometry, while cross-class pairs are free
 * to separate. Same-class-only preservation is the measured fix for within-fact ordering collapse.
 */
import { adaptVector } from "./semantic";

export interface TrainingPair {
  /** Synthetic query embedding written for the positive item. */
  query: readonly number[];
  /** Embedding of the positive (personal, fact-bearing) item. */
  positive: readonly number[];
}

export interface TrainAdapterOptions {
  /** Rank of the residual transform. Default 32 — small enough that memorisation is impossible. */
  rank?: number;
  /** Gradient steps. Default 3000. */
  steps?: number;
  /** Adam learning rate. Default 3e-3. */
  learningRate?: number;
  /** InfoNCE temperature. Default 0.5. */
  tau?: number;
  /** Weight of each structure-preservation term. Default 2. */
  structureWeight?: number;
  /** Negatives sampled per step, plus positive geometry anchors. Defaults 8 and 5. */
  negativesPerStep?: number;
  anchorsPerStep?: number;
  /** Within-class hard negatives per step, sampled from other positives: they teach the adapter
   * query-conditional ordering inside the personal class — the difference between "personal" and
   * "answers this request". Measured (realcorpus hard-negative validation): without them the adapter
   * compresses the personal class into a narrow band and cross-facts outrank the correct one at scale;
   * with them, held-out paraphrase queries order 8/8 correct-first at 4x the margin. Default 0 (off). */
  hardPerStep?: number;
  /** Deterministic seed for reproducible initialisation and sampling. Default 0. */
  seed?: number;
}

export interface TrainedAdapter {
  Uq: number[][];
  Vq: number[][];
  Ui: number[][];
  Vi: number[][];
}

/** Mulberry32 — tiny deterministic PRNG so training is reproducible in tests and in production. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function zeros(rows: number, cols: number): number[][] {
  return Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
}

function randn(rows: number, cols: number, scale: number, random: () => number): number[][] {
  // Box-Muller from the uniform PRNG.
  const out = zeros(rows, cols);
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c += 2) {
      const u1 = Math.max(random(), 1e-12);
      const u2 = random();
      const mag = Math.sqrt(-2 * Math.log(u1)) * scale;
      out[r]![c] = mag * Math.cos(2 * Math.PI * u2);
      if (c + 1 < cols) out[r]![c + 1] = mag * Math.sin(2 * Math.PI * u2);
    }
  }
  return out;
}

function normalize(x: readonly number[]): number[] {
  let norm = 0;
  for (const v of x) norm += v * v;
  norm = Math.sqrt(norm) || 1e-9;
  return x.map((v) => v / norm);
}

function dotp(a: readonly number[], b: readonly number[]): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

/** Backprop through `y = x + x @ (U @ V)` into U and V, accumulating into gU/gV. */
function backwardAdapter(
  x: readonly number[],
  dLdy: readonly number[],
  U: number[][],
  V: number[][],
  gU: number[][],
  gV: number[][],
): void {
  const dim = x.length;
  const rank = V.length;
  // forward hidden recomputed (cheap at this size; keeps the interface stateless)
  const hidden = new Array<number>(rank).fill(0);
  for (let d = 0; d < dim; d++) {
    const xd = x[d]!;
    const row = U[d]!;
    for (let r = 0; r < rank; r++) hidden[r]! += xd * row[r]!;
  }
  // dL/dh = dL/dy @ V^T ; dL/dV += h^T outer dL/dy ; dL/dU += x^T outer dL/dh
  const dLdh = new Array<number>(rank).fill(0);
  for (let r = 0; r < rank; r++) {
    let s = 0;
    for (let i = 0; i < dim; i++) s += dLdy[i]! * V[r]![i]!;
    dLdh[r] = s;
  }
  for (let r = 0; r < rank; r++) {
    const h = hidden[r]!;
    const row = gV[r]!;
    for (let i = 0; i < dim; i++) row[i]! += h * dLdy[i]!;
  }
  for (let d = 0; d < dim; d++) {
    const xd = x[d]!;
    if (xd === 0) continue;
    const row = gU[d]!;
    for (let r = 0; r < rank; r++) row[r]! += xd * dLdh[r]!;
  }
}

/** Gradient of L with respect to the unnormalised y, given dL/dn and n = y/|y|. */
function backwardNorm(y: readonly number[], n: readonly number[], dLdn: readonly number[]): number[] {
  let norm = 0;
  for (const v of y) norm += v * v;
  norm = Math.sqrt(norm) || 1e-9;
  const ndot = dotp(n, dLdn);
  return n.map((nv, i) => (dLdn[i]! - nv * ndot) / norm);
}

/** Accumulated parameter gradients plus the Adam moments for one matrix. */
interface Param {
  value: number[][];
  grad: number[][];
  m: number[][];
  v: number[][];
}

function param(value: number[][]): Param {
  return {
    value,
    grad: zeros(value.length, value[0]!.length),
    m: zeros(value.length, value[0]!.length),
    v: zeros(value.length, value[0]!.length),
  };
}

function zeroGrad(p: Param): void {
  for (const row of p.grad) row.fill(0);
}

function adamStep(p: Param, lr: number, t: number): void {
  const b1 = 0.9;
  const b2 = 0.999;
  const eps = 1e-8;
  const bc1 = 1 - b1 ** t;
  const bc2 = 1 - b2 ** t;
  for (let r = 0; r < p.value.length; r++) {
    const val = p.value[r]!;
    const g = p.grad[r]!;
    const m = p.m[r]!;
    const v = p.v[r]!;
    for (let c = 0; c < val.length; c++) {
      m[c] = b1 * m[c]! + (1 - b1) * g[c]!;
      v[c] = b2 * v[c]! + (1 - b2) * g[c]! * g[c]!;
      val[c]! -= (lr * (m[c]! / bc1)) / (Math.sqrt(v[c]! / bc2) + eps);
    }
  }
}

/**
 * Train the adapter. `pairs` are synthetic-query/positive-item embedding pairs; `negatives` are
 * embeddings of mass-distribution items. Every vector is the base embedder's output, length dim.
 */
export async function trainAdapter(
  pairs: readonly TrainingPair[],
  negatives: readonly (readonly number[])[],
  options: TrainAdapterOptions = {},
): Promise<TrainedAdapter> {
  const rank = options.rank ?? 32;
  const steps = options.steps ?? 3000;
  const lr = options.learningRate ?? 3e-3;
  const tau = options.tau ?? 0.5;
  const structW = options.structureWeight ?? 2;
  const hardPer = options.hardPerStep ?? 0;
  const negPer = options.negativesPerStep ?? 8;
  const anchPer = options.anchorsPerStep ?? 5;
  const random = rng(options.seed ?? 0);
  if (pairs.length === 0 || negatives.length === 0) {
    throw new Error("adapter training needs at least one pair and one negative");
  }
  const dim = pairs[0]!.query.length;

  const Uq = param(randn(dim, rank, 0.02, random));
  const Ui = param(randn(dim, rank, 0.02, random));
  // V starts at exact zero: training begins from the base geometry, so early steps are pure signal.
  const Vq = param(zeros(rank, dim));
  const Vi = param(zeros(rank, dim));

  const pick = <T>(arr: readonly T[], n: number): T[] => {
    const out: T[] = [];
    for (let i = 0; i < n; i++) out.push(arr[Math.floor(random() * arr.length)]!);
    return out;
  };

  for (let step = 1; step <= steps; step++) {
    // Fitting is minutes of matrix arithmetic on the same loop the server answers requests with:
    // every few dozen steps the loop yields, so timers and requests interleave rather than stall.
    if (step % 40 === 0) await new Promise((resolve) => setImmediate(resolve));
    const pairIdx = Math.floor(random() * pairs.length);
    const pair = pairs[pairIdx]!;
    const negs = pick(negatives, negPer);
    const hardXs: (readonly number[])[] = [];
    for (let h = 0; h < hardPer && pairs.length > 1; h++) {
      // Uniform over the eligible indices: sampling all and swapping a collision to the next index
      // would draw that neighbour twice as often as every other positive.
      let idx = Math.floor(random() * (pairs.length - 1));
      if (idx >= pairIdx) idx += 1;
      hardXs.push(pairs[idx]!.positive);
    }
    const anchorPositives = pick(
      pairs.map((p) => p.positive),
      anchPer,
    );

    for (const p of [Uq, Vq, Ui, Vi]) zeroGrad(p);

    // Forward: adapt and normalise query, positive, negatives, anchors.
    const qy = adaptVector(pair.query, Uq.value, Vq.value);
    const qn = normalize(qy);
    const itemForward = (x: readonly number[]) => {
      const y = adaptVector(x, Ui.value, Vi.value);
      return { x, y, n: normalize(y) };
    };
    const pos = itemForward(pair.positive);
    const negItems = negs.map(itemForward);
    const hardItems = hardXs.map(itemForward);
    const anchors = anchorPositives.map(itemForward);

    // InfoNCE: positive cosine vs negative cosines, target class 0.
    const posCos = dotp(qn, pos.n);
    const logits = [
      posCos / tau,
      ...negItems.map((it) => dotp(qn, it.n) / tau),
      ...hardItems.map((it) => dotp(qn, it.n) / tau),
    ];
    const maxLogit = Math.max(...logits);
    const exps = logits.map((l) => Math.exp(l - maxLogit));
    const sumExp = exps.reduce((a, b) => a + b, 0);
    const softmax = exps.map((e) => e / sumExp);
    // dL/dlogit = softmax - onehot(0); chain into cosines (each scaled by 1/tau).
    const dPosCos = (softmax[0]! - 1) / tau;
    const dNegCosAll = softmax.slice(1).map((s) => s / tau);
    const dNegCos = dNegCosAll.slice(0, negItems.length);
    const dHardCos = dNegCosAll.slice(negItems.length);

    // Accumulate dL/dn for every participating normalised vector, then backprop each.
    // Query side.
    const dLdn_q = new Array<number>(dim).fill(0);
    for (let i = 0; i < dim; i++) {
      dLdn_q[i] = dPosCos * pos.n[i]!;
      for (let k = 0; k < negItems.length; k++) dLdn_q[i]! += dNegCos[k]! * negItems[k]!.n[i]!;
      for (let k = 0; k < hardItems.length; k++) dLdn_q[i]! += dHardCos[k]! * hardItems[k]!.n[i]!;
    }
    const dLdy_q = backwardNorm(qy, qn, dLdn_q);
    backwardAdapter(pair.query, dLdy_q, Uq.value, Vq.value, Uq.grad, Vq.grad);

    // Positive item from InfoNCE.
    const dLdn_pos = qn.map((v) => dPosCos * v);

    // Negative items from InfoNCE.
    const dLdn_negs = dNegCos.map((c) => qn.map((v) => c * v));

    // Structure preservation within each class: adapted pairwise cosines track base ones.
    const structurePass = (items: { x: readonly number[]; y: number[]; n: number[] }[], acc: number[][]) => {
      const k = items.length;
      if (k < 2) return;
      const baseN = items.map((it) => normalize(it.x));
      const count = k * k;
      for (let a = 0; a < k; a++) {
        const accRow = acc[a]!;
        for (let b = 0; b < k; b++) {
          if (a === b) continue;
          const diff = (dotp(items[a]!.n, items[b]!.n) - dotp(baseN[a]!, baseN[b]!)) * (2 / count);
          for (let i = 0; i < dim; i++) accRow[i]! += structW * diff * items[b]!.n[i]!;
        }
      }
    };
    const dLdn_negs_struct = negItems.map(() => new Array<number>(dim).fill(0));
    structurePass(negItems, dLdn_negs_struct);
    const posClass = [pos, ...anchors, ...hardItems];
    const dLdn_posclass = posClass.map(() => new Array<number>(dim).fill(0));
    structurePass(posClass, dLdn_posclass);

    // Backprop item side.
    const backItem = (it: { x: readonly number[]; y: number[]; n: number[] }, dLdn: readonly number[]) => {
      const dLdy = backwardNorm(it.y, it.n, dLdn);
      backwardAdapter(it.x, dLdy, Ui.value, Vi.value, Ui.grad, Vi.grad);
    };
    backItem(
      pos,
      dLdn_pos.map((v, i) => v + dLdn_posclass[0]![i]!),
    );
    negItems.forEach((it, k) =>
      backItem(
        it,
        dLdn_negs[k]!.map((v, i) => v + dLdn_negs_struct[k]![i]!),
      ),
    );
    anchors.forEach((it, k) => backItem(it, dLdn_posclass[k + 1]!));
    // Hard negatives carry both gradients: InfoNCE pushes them below their pair's query, while the
    // positive-class structure pass holds their geometry with the rest of the class — the two together
    // are why ordering sharpens without the class collapsing the way plain hard-negative mining did.
    hardItems.forEach((it, k) =>
      backItem(
        it,
        dLdn_posclass[1 + anchors.length + k]!.map((v, i) => v + dHardCos[k]! * qn[i]!),
      ),
    );

    for (const p of [Uq, Vq, Ui, Vi]) adamStep(p, lr, step);
  }

  return { Uq: Uq.value, Vq: Vq.value, Ui: Ui.value, Vi: Vi.value };
}

/** Mass-distribution boilerplate signatures — the self-supervised negative label. Items matching
 * are corporate broadcast, automated notification or legal boilerplate, not personal facts. */
export const MASS_DISTRIBUTION =
  /\b(?:do not reply|don't reply|no-?reply|automated (?:message|email)|you are receiving|you're receiving|notification (?:settings|preferences)|unsubscribe|intended recipient|confidentiality notice|legally privileged|this email and any attachments|all employees|company[- ]wide|distribution list)\b/i;
