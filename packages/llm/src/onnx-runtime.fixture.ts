/**
 * A stand-in for `onnxruntime-node` (D2364 tests): a session whose hidden state at token t of row b is
 * [input_id, attention_mask, t + 1], so pooling and padding can be read off the vectors. It records every run's
 * batch shape and feed names.
 */
export const runs: { dims: number[]; feeds: string[] }[] = [];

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
      outputNames: ["last_hidden_state"],
      async run(feeds: Record<string, Tensor>) {
        const ids = feeds.input_ids!;
        const mask = feeds.attention_mask!;
        const [b, len] = ids.dims as [number, number];
        runs.push({ dims: [b, len], feeds: Object.keys(feeds).sort() });
        const out = new Float32Array(b * len * 3);
        for (let i = 0; i < b * len; i++) {
          out[i * 3] = Number(ids.data[i]);
          out[i * 3 + 1] = Number(mask.data[i]);
          out[i * 3 + 2] = (i % len) + 1;
        }
        return { last_hidden_state: { dims: [b, len, 3], data: out } };
      },
    };
  },
};
