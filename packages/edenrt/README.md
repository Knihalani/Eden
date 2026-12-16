# edenrt

Eden's on-device inference runtime for its two from-scratch models:

- the **linker** (`packages/sim/lab/context-layer/spec_link.py`, class `Linker`): a cross-encoder that reads one
  (request, item) pair and returns P(the item changes how the request should be done);
- the **recall encoder** (`spec_recall.py`, class `Enc`): unit vectors per token; an item's vectors are computed once
  at ingest and stored, a request is encoded at request time and scored against every stored item by MaxSim.

It is a Rust crate with no dependencies beyond `std` (`rust/`), a C ABI (`cdylib`), a Bun binding over `bun:ffi`
(`src/index.ts`), an exporter from PyTorch checkpoints (`export.py`) and parity and benchmark tools (`tools/`).
Weights and matrix inputs are int8 with i32 accumulation; scores match PyTorch fp32 to a Pearson correlation of
0.99999 (tables below).

## Layout

| Path | What |
| --- | --- |
| `export.py` | PyTorch `state_dict` -> `.edrt` model file |
| `rust/src/file.rs` | file format, loading (mmap or one read), validation |
| `rust/src/kern.rs` | int8 kernels per ISA, activation quantisation, 16-lane float vector type |
| `rust/src/math.rs` | LayerNorm, GELU (erf), exp, softmax, attention |
| `rust/src/model.rs` | transformer layer, linker and recall forward passes, MaxSim, threads, ISA dispatch, public Rust API |
| `rust/src/ident.rs` | recall identity vectors (torch's seeded `randn`, reproduced) |
| `rust/src/ffi.rs` | C ABI |
| `rust/src/wasm_api.rs` | wasm-only exports (`edenrt_alloc` / `edenrt_dealloc`) |
| `rust/src/bin/bench.rs` | `edenrt-bench`: native benchmarks on token files |
| `src/index.ts` | Bun binding (`EdenModel`) |
| `src/edenrt.test.ts` | bun test: writes random models in the file format, loads them, scores pairs, checks MaxSim |
| `tools/edenrt.py` | ctypes binding and token packing for Python |
| `tools/parity.py` | runtime vs PyTorch fp32 on real pairs and items |
| `tools/bench_torch.py` | the PyTorch baseline on the same inputs |
| `tools/make_inputs.py` | writes the benchmark token files from a test dump |
| `tools/wasm-bench.ts` | the wasm32 build in Bun |
| `tools/run-bench.sh` | every benchmark below, in sequence |

## Build and test

```sh
cd packages/edenrt/rust
cargo build --release                       # target/release/libedenrt.so (.dylib, .dll) and edenrt-bench
RUSTFLAGS="-C target-feature=+simd128" cargo build --release --lib --target wasm32-unknown-unknown   # optional
cargo check --release --target aarch64-unknown-linux-gnu                                          # NEON paths
cd ../../..
bun test packages/edenrt                    # builds the library first if it is missing and cargo is on PATH

# export and parity (Python with torch; SPEC = packages/sim/lab/context-layer or a copy of it)
python -I packages/edenrt/export.py LINK.pt link.edrt
python -I packages/edenrt/export.py REC.pt rec.edrt
python -I packages/edenrt/tools/parity.py --spec SPEC --link LINK.pt link.edrt --rec REC.pt rec.edrt \
    --test hidden-dump2.jsonl --isa all --json parity.json
packages/edenrt/tools/run-bench.sh PYTHON LINK.pt link.edrt REC.pt rec.edrt hidden-dump2.jsonl OUT_DIR SPEC
```

`EDENRT_LINK_MODEL` / `EDENRT_REC_MODEL` make the bun test also run on real models. `EDENRT_LIB` overrides where
the binding looks for the library. `EDENRT_ISA` (an ISA name below) forces a kernel family at load.

## File format (`.edrt`, version 1)

Little-endian. A 64-byte header, a directory of 96-byte entries, then every tensor at a 64-byte-aligned absolute
offset. The loader maps the file read-only (`mmap`, `MAP_PRIVATE`) on 64-bit Unix and reads it into one 8-byte-aligned
buffer elsewhere; tensors are used in place (no repacking at load). Every entry's dtype, shape, alignment and bounds
are checked against the header before use.

| Offset | Header field | Type |
| --- | --- | --- |
| 0 | magic `"EDENRT\0\0"` | 8 bytes |
| 8 | version (1) | u32 |
| 12 | kind: 1 linker, 2 recall encoder | u32 |
| 16 | number of tensors | u32 |
| 20 | directory offset (64) | u32 |
| 24 | dim, layers, heads, ffn, maxlen, buckets, n_seg, n_types | 8 x u32 |
| 56 | flags (0), reserved (0) | 2 x u32 |

| Offset | Directory entry field | Type |
| --- | --- | --- |
| 0 | name, UTF-8, NUL-padded | 56 bytes |
| 56 | dtype: 0 f32, 1 i8, 2 i32, 3 f16 (reserved) | u32 |
| 60 | ndim (<= 4) | u32 |
| 64 | shape | 4 x u32 |
| 80 | offset (absolute, multiple of 64) | u64 |
| 88 | size in bytes | u64 |

Tensors:

| Name | dtype, shape | Content |
| --- | --- | --- |
| `emb.q`, `emb.s` | i8 [buckets, dim], f32 [buckets] | hash table, int8 per row, one scale per row (row 0, the padding row, is zero) |
| `pos` | f32 [maxlen, dim] | position table |
| `seg` (linker) / `side` (recall) | f32 [2, dim] | segment / side table |
| `typ`, `id_in`, `id_out` (recall) | f32 [n_types, dim], [1], [1] | type table and the identity-vector scalars |
| `l{i}.ln1.g`, `.b`, `l{i}.ln2.g`, `.b` | f32 [dim] | LayerNorms |
| `l{i}.qkv`, `l{i}.out`, `l{i}.ff1`, `l{i}.ff2`, `out` (recall) | linear | `in_proj`, `out_proj`, `linear1`, `linear2`, output projection |
| `norm.g`, `norm.b`, `head.w`, `head.b` (linker) | f32 | final LayerNorm and the logit head |

A linear `NAME` with N outputs and K inputs is four tensors:

- `NAME.w`: i8 `[N/16, K/4, 16, 4]`. Symmetric int8 per output row (scale = max|w| / 127, round half to even, values
  in [-127, 127]), packed in blocks of 16 output rows: byte `((nb*K/4 + kk)*16 + lane)*4 + j` holds
  `W[nb*16 + lane][kk*4 + j]`. One 32-bit broadcast of 4 activation bytes then meets 16 output rows in one register.
- `NAME.s`: f32 [N], the row scales.
- `NAME.sum`: i32 [N], the row sums of the int8 weights (for the unsigned-activation correction, below).
- `NAME.b`: f32 [N], the bias.

Requirements: dim, ffn and dim / heads are multiples of 16, dim and ffn at most 4,096, maxlen at most 4,096 (both models: dim 192 / 128, heads 4, head size 48 / 32).
Recall: dim <= 224 (identity vectors).

Sizes of the checkpoints used below (DIM 192 x 4 layers linker, DIM 128 x 2 layers recall, 65,536 buckets):

| Model | fp32 `state_dict` | `.edrt` | of which hash table (int8 + scales) |
| --- | --- | --- | --- |
| linker | 57.62 MB | 14.87 MB | 12.85 MB |
| recall encoder | 35.30 MB | 9.18 MB | 8.65 MB |

Biases, LayerNorms and the position, segment and type tables stay fp32 (0.2 MB for the linker); fp16 would save
about 0.1 MB and was not needed. Built artefacts: `libedenrt.so` 1.23 MB (all x86 kernel families, stripped),
`edenrt.wasm` 292 KB.

## Computation

Both models are `torch.nn.TransformerEncoderLayer` stacks with `norm_first=True`, 4 heads, exact (erf) GELU and FFN
4 x dim, no dropout at inference. Per layer:

1. **LN1 -> int8.** LayerNorm (eps 1e-5) of each row, written straight into an int8 row with one scale per token
   (absmax / 127, round half to even). Activations are quantised dynamically per token at every matrix input:
   LN1 output, attention output, LN2 output and GELU output.
2. **QKV** as one int8 x int8 -> i32 product, dequantised as `acc * s_token * s_row + bias`; q is scaled by
   1/sqrt(head size) in the same pass.
3. **Attention** in fp32 per head, exact softmax. Sequences are processed at their true length, so there is no
   padding and no mask: a padded batch row in PyTorch has exactly the same values at its real positions.
   Register tiles of up to 8 query rows x 16 keys (scores, from a transposed K) and 8 rows x 16 head columns
   (context); `exp` is a branch-free Cephes polynomial so the softmax vectorises.
4. **Output projection** (int8), residual add fused into the dequantisation.
5. **FFN**, fused per block of MR rows: LN2 -> int8 -> W1 -> bias + GELU -> int8 -> W2 -> bias + residual. The
   768-wide hidden rows of one block stay in L1.

Linker specifics:

- **Last layer computes only position 0.** Only the CLS row is read, so in the last layer keys and values are computed
  for every row but queries, attention output, output projection and FFN for row 0 only (about 3/4 of that layer).
- **One request, many items** (`link_logits_request`, `edenrt_link_score_request`, `EdenModel.linkRequest`): the
  prefix ([cls] request [sep], segment 0) is embedded once and copied into each pair; pairs are cut to maxlen as
  `spec_link.encode` does. Logits are bit-identical to scoring the full pairs.
- Score = sigmoid(head(LayerNorm(x[0]))).

Recall specifics:

- Input row = bag sum + type + position + side + `id_in` x identity vector. The identity vector of a token is
  `torch.randn(dim, generator=manual_seed(crc32(key)))` normalised: MT19937 and torch's 16-at-a-time Box-Muller are
  reproduced in `ident.rs` (within 7e-7 of torch per component); the host passes crc32(key) as the token's identity
  seed. Vectors are cached per thread.
- Output = normalise(Linear(x) + `id_out` x identity vector). No final LayerNorm (as `Enc`).
- **Store** (what Eden keeps per item): each token's unit vector as s8 with one f32 scale (absmax / 127), i.e.
  dim + 4 bytes per token (132 bytes at dim 128; the test items average 68 tokens, 9.0 KB per item).
- **MaxSim** `score(item) = sum over request tokens q of max over item tokens t of <q, t>`. The request is quantised
  to s8 per token and packed like a weight matrix (16 request tokens per block); the stored item tokens stream through
  the same int8 kernel as activation rows (read as raw s8), and the running max per request token stays in a small
  buffer until the item ends. Items are split across threads in contiguous ranges of about equal token counts.

## Kernels

The ISA is chosen at load from what the CPU reports (`is_x86_feature_detected!`, `is_aarch64_feature_detected!`), in
this order; `EDENRT_ISA` or `set_isa` can force another supported one. Every forward pass is one generic Rust function
instantiated per ISA inside a `#[target_feature]` entry point, so the float code (LayerNorm, GELU, softmax,
attention) is compiled for that ISA too.

| ISA | int8 product | Tile (rows x outputs) | Float vector |
| --- | --- | --- | --- |
| `avx512-vnni` | `vpdpbusd` zmm (u8 x s8 -> i32) | 8 x 32 | 1 zmm |
| `avx-vnni` | `vpdpbusd` ymm (VEX) | 6 x 16 | 2 ymm |
| `avx2` | `vpmaddwd` on i16 (weights split into even/odd k by two shifts; activations stored as i16 pairs) | 4 x 16 | 2 ymm, FMA |
| `sse4.1` | `pmaddwd` on i16, as `avx2` at 128 bits | 2 x 16 | 4 xmm |
| `neon-dotprod` | `sdot` (inline asm: the intrinsic is not stable in Rust 1.97) | 4 x 16 | 4 q |
| `neon` | `smull` + `sadalp` | 2 x 16 | 4 q |
| `wasm-simd128` (wasm32 build with `+simd128`) | `i32x4.dot_i16x8_s` on the i16 split | 4 x 16 | 4 v128 |
| `scalar` | plain Rust (portable fallback) | 4 x 16 | [f32; 16] |

`vpdpbusd` multiplies unsigned by signed bytes, so the VNNI paths store activations as u8 = s8 + 128 and subtract
128 x (row sum of the weights) in the dequantisation; the stored item vectors (raw s8) are flipped with one xor per
broadcast and the request's row sums are subtracted instead. The `avx2`, `sse4.1` and wasm paths use 16-bit
multiply-adds, which cannot saturate (|a|, |w| <= 127). All integer paths produce identical i32 sums, so the
x86 kernels give identical scores (see parity); float rounding differs slightly between FMA and non-FMA paths.

The NEON paths are compile-checked only (`cargo check --target aarch64-unknown-linux-gnu`); this machine is x86.

Memory: every thread takes a scratch arena sized from the header (x, qkv, context, transposed K, scores, int8
activation buffers, i32 accumulators; about 1.2 MB for the linker) from a pool on the model and returns it, so a
forward pass allocates nothing (the identity-vector cache grows only on a new identity). Threads are `std::thread`
scoped threads taking pairs (or items, for encoding) from an atomic counter; `threads = 1` runs on the calling
thread, `threads = 0` uses one per core. The wasm build is single-threaded.

## API

Inputs are tokenised by the host (the Python spec's `encode` / `tokenize`, or a port of them): a token is a bag of
up to 7 hash ids in [1, buckets) (0 is padding and is skipped), plus a segment (linker) or a type and an optional
identity seed (recall). All inputs are validated (ids < buckets, segments / types in range, offsets monotonic and in
bounds, 1 <= length <= maxlen); a bad input returns an error, never an out-of-bounds read.

Bun (`src/index.ts`):

```ts
import { EdenModel, concatStores } from "@eden/edenrt";
const linker = EdenModel.load("link.edrt");          // mmap; linker.info = { kind, dim, ..., isa }
const p = linker.linkScores([{ bags, segs }], 4);     // P per pair; linkLogits for logits
const l = linker.linkRequest(prefixBags, itemsBags);  // one request, many items, prefix embedded once
const recall = EdenModel.load("rec.edrt");
const store = recall.encodeItems(itemsTokens, 4);     // { vecs: Int8Array, scales: Float32Array, offsets: Uint32Array }
const q = recall.encodeRequest(requestTokens);        // Float32Array, tokens x dim
const scores = recall.maxsimAll(q, concatStores([store, more]), 4);
```

C ABI (`rust/src/ffi.rs`; every call returns 0 or -1 with `edenrt_last_error()`): `edenrt_load(path)`,
`edenrt_load_bytes(ptr, len)`, `edenrt_free`, `edenrt_info`, `edenrt_isa`, `edenrt_set_isa`,
`edenrt_link_score(m, ids, n_ids, bag_off, seq_off, n_seq, seg, threads, out_logits)`,
`edenrt_link_score_request(m, pre_ids, n_pre_ids, pre_bag_off, n_pre_tokens, ids, n_ids, bag_off, item_off,
n_items, threads, out_logits)`, `edenrt_rec_encode(m, ids, n_ids, bag_off, seq_off, n_seq, typ, ident, side,
threads, out_f32)`, `edenrt_rec_encode_items(m, ..., threads, out_s8, out_scales)`,
`edenrt_maxsim_all(m, req_f32, tq, vecs_s8, scales, item_off, n_items, threads, out)`. `bag_off` has one entry per
token plus one (token t's ids are `ids[bag_off[t]..bag_off[t+1]]`); `seq_off` / `item_off` one per sequence plus one,
in tokens; `ident` is i64 per token (crc32 seed, or -1).

Rust: `Model::load`, `link_logits`, `link_logits_request`, `rec_encode`, `rec_encode_items`, `maxsim_all`
(`rust/src/model.rs`).
