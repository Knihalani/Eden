/**
 * A stand-in for `onnxruntime-node` (D2366 tests): a cross-encoder whose logit for a pair is the sum of its passage
 * tokens' ids (segment 1, unmasked) less the count of its query tokens, so segmenting and padding can be read off
 * the scores. It records every run's batch shape and feed names; `WIDTH` sets the head's width (1 or 2).
 */
export const runs: { dims: number[]; feeds: string[] }[] = [];
export const head = { width: 1 };

export class Tensor {
  constructor(
    readonly type: string,
    readonly data: BigInt64Array,
    readonly dims: number[],
  ) {}
}

export const InferenceSession = {
  async create(_path: string) {
    return {
      inputNames: ["input_ids", "attention_mask", "token_type_ids"],
      outputNames: ["logits"],
      async run(feeds: Record<string, Tensor>) {
        const ids = feeds.input_ids!;
        const mask = feeds.attention_mask!;
        const types = feeds.token_type_ids!;
        const [b, len] = ids.dims as [number, number];
        runs.push({ dims: [b, len], feeds: Object.keys(feeds).sort() });
        const w = head.width;
        const out = new Float32Array(b * w);
        for (let r = 0; r < b; r++) {
          let logit = 0;
          for (let t = 0; t < len; t++) {
            const i = r * len + t;
            if (mask.data[i] === 0n) continue;
            logit += types.data[i] === 1n ? Number(ids.data[i]) : -1;
          }
          out[r * w + w - 1] = logit;
        }
        return { logits: { dims: [b, w], data: out } };
      },
    };
  },
};
