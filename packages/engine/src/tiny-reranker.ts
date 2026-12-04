/**
 * The tiny relevance reranker: a two-layer MLP over the elementwise product of the query and candidate
 * embedding vectors plus three structural scalars, trained on sim-world pairs where the planted hidden
 * item is the positive and everything else the prefilter ranks is the negative (docs/DECISIONS.md).
 *
 * Why this shape: cosine compresses the whole interaction into one number, and generic embedding models
 * inflate it for anything topically nearby — the measured noise floor sits at .3-.45 where real
 * constraints also land. The elementwise product keeps the per-dimension decomposition, so the MLP can
 * learn which semantic directions actually separate "bears on this request" from "merely nearby". Weights
 * are a few hundred KB of JSON; the forward pass is two matrix-vector products, microseconds a pair on
 * CPU, with no runtime dependency — the embeddings it consumes are already computed for the dense lane,
 * so scoring adds no endpoint cost at all.
 */
export interface RerankerWeights {
  dim: number;
  hidden: number;
  W1: number[][];
  b1: number[];
  W2: number[];
  b2: number;
  featureSpec?: string;
}

const norm = (v: ArrayLike<number>): Float64Array => {
  let n = 0;
  for (let i = 0; i < v.length; i++) n += v[i]! * v[i]!;
  n = Math.sqrt(n) || 1e-9;
  const out = new Float64Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! / n;
  return out;
};

/**
 * Scores one pair. `shared` is the request's content-word overlap count and `ageDays` the candidate's
 * age — the same structural features training saw, clamped the same way. The returned logit is a ranking
 * score, not a probability: comparisons within a request are what consume it.
 */
export function rerankerScore(
  weights: RerankerWeights,
  queryVec: ArrayLike<number>,
  candVec: ArrayLike<number>,
  shared: number,
  ageDays: number,
): number {
  const q = norm(queryVec);
  const c = norm(candVec);
  const d = Math.min(q.length, c.length, weights.dim - 3);
  let cos = 0;
  const input = new Float64Array(weights.dim);
  for (let i = 0; i < d; i++) {
    input[i] = q[i]! * c[i]!;
    cos += q[i]! * c[i]!;
  }
  input[weights.dim - 3] = cos;
  input[weights.dim - 2] = Math.min(shared, 20) / 20;
  input[weights.dim - 1] = Math.log1p(Math.max(0, ageDays)) / 5;
  const hidden = new Float64Array(weights.hidden);
  for (let h = 0; h < weights.hidden; h++) {
    let z = weights.b1[h]!;
    for (let i = 0; i < weights.dim; i++) z += input[i]! * weights.W1[i]![h]!;
    hidden[h] = z > 0 ? z : 0;
  }
  let out = weights.b2;
  for (let h = 0; h < weights.hidden; h++) out += hidden[h]! * weights.W2[h]!;
  return out;
}

/**
 * The ingest-time noise prior: a smaller MLP over the item embedding alone, scoring P(the item is
 * meaningful connector content) rather than filler noise. Sim worlds label this for free — filler
 * noise versus planted/decoy items — and in the measured pools filler dominates the negative mass,
 * so even a soft prior shrinks the effective noise before ranking begins. It multiplies into scores,
 * never hard-filters: a miscalibrated prior can only reweight, not lose an item.
 */
export function priorScore(weights: RerankerWeights, candVec: ArrayLike<number>): number {
  const c = norm(candVec);
  const d = Math.min(c.length, weights.dim);
  const hidden = new Float64Array(weights.hidden);
  for (let h = 0; h < weights.hidden; h++) {
    let acc = weights.b1[h]!;
    const col = weights.W1;
    for (let i = 0; i < d; i++) acc += c[i]! * col[i]![h]!;
    hidden[h] = Math.max(0, acc);
  }
  let out = weights.b2;
  for (let h = 0; h < weights.hidden; h++) out += hidden[h]! * weights.W2[h]!;
  return out;
}
