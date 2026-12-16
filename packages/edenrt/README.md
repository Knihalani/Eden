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

| Path                    | What                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `export.py`             | PyTorch `state_dict` -> `.edrt` model file                                                          |
| `rust/src/file.rs`      | file format, loading (mmap or one read), validation                                                 |
| `rust/src/kern.rs`      | int8 kernels per ISA, activation quantisation, 16-lane float vector type                            |
| `rust/src/math.rs`      | LayerNorm, GELU (erf), exp, softmax, attention                                                      |
| `rust/src/model.rs`     | transformer layer, linker and recall forward passes, MaxSim, threads, ISA dispatch, public Rust API |
| `rust/src/ident.rs`     | recall identity vectors (torch's seeded `randn`, reproduced)                                        |
| `rust/src/ffi.rs`       | C ABI                                                                                               |
| `rust/src/wasm_api.rs`  | wasm-only exports (`edenrt_alloc` / `edenrt_dealloc`)                                               |
| `rust/src/bin/bench.rs` | `edenrt-bench`: native benchmarks on token files                                                    |
| `src/index.ts`          | Bun binding (`EdenModel`)                                                                           |
| `src/edenrt.test.ts`    | bun test: writes random models in the file format, loads them, scores pairs, checks MaxSim          |
| `tools/edenrt.py`       | ctypes binding and token packing for Python                                                         |
| `tools/parity.py`       | runtime vs PyTorch fp32 on real pairs and items                                                     |
| `tools/bench_torch.py`  | the PyTorch baseline on the same inputs                                                             |
| `tools/make_inputs.py`  | writes the benchmark token files from a test dump                                                   |
| `tools/wasm-bench.ts`   | the wasm32 build in Bun                                                                             |
| `tools/run-bench.sh`    | every benchmark below, in sequence                                                                  |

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

| Offset | Header field                                             | Type    |
| ------ | -------------------------------------------------------- | ------- |
| 0      | magic `"EDENRT\0\0"`                                     | 8 bytes |
| 8      | version (1)                                              | u32     |
| 12     | kind: 1 linker, 2 recall encoder                         | u32     |
| 16     | number of tensors                                        | u32     |
| 20     | directory offset (64)                                    | u32     |
| 24     | dim, layers, heads, ffn, maxlen, buckets, n_seg, n_types | 8 x u32 |
| 56     | flags (0), reserved (0)                                  | 2 x u32 |

| Offset | Directory entry field                       | Type     |
| ------ | ------------------------------------------- | -------- |
| 0      | name, UTF-8, NUL-padded                     | 56 bytes |
| 56     | dtype: 0 f32, 1 i8, 2 i32, 3 f16 (reserved) | u32      |
| 60     | ndim (<= 4)                                 | u32      |
| 64     | shape                                       | 4 x u32  |
| 80     | offset (absolute, multiple of 64)           | u64      |
| 88     | size in bytes                               | u64      |

Tensors:

| Name                                                           | dtype, shape                     | Content                                                                       |
| -------------------------------------------------------------- | -------------------------------- | ----------------------------------------------------------------------------- |
| `emb.q`, `emb.s`                                               | i8 [buckets, dim], f32 [buckets] | hash table, int8 per row, one scale per row (row 0, the padding row, is zero) |
| `pos`                                                          | f32 [maxlen, dim]                | position table                                                                |
| `seg` (linker) / `side` (recall)                               | f32 [2, dim]                     | segment / side table                                                          |
| `typ`, `id_in`, `id_out` (recall)                              | f32 [n_types, dim], [1], [1]     | type table and the identity-vector scalars                                    |
| `l{i}.ln1.g`, `.b`, `l{i}.ln2.g`, `.b`                         | f32 [dim]                        | LayerNorms                                                                    |
| `l{i}.qkv`, `l{i}.out`, `l{i}.ff1`, `l{i}.ff2`, `out` (recall) | linear                           | `in_proj`, `out_proj`, `linear1`, `linear2`, output projection                |
| `norm.g`, `norm.b`, `head.w`, `head.b` (linker)                | f32                              | final LayerNorm and the logit head                                            |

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

| Model          | fp32 `state_dict` | `.edrt`  | of which hash table (int8 + scales) |
| -------------- | ----------------- | -------- | ----------------------------------- |
| linker         | 57.62 MB          | 14.87 MB | 12.85 MB                            |
| recall encoder | 35.30 MB          | 9.18 MB  | 8.65 MB                             |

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

| ISA                                           | int8 product                                                                                     | Tile (rows x outputs) | Float vector |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------ | --------------------- | ------------ |
| `avx512-vnni`                                 | `vpdpbusd` zmm (u8 x s8 -> i32)                                                                  | 8 x 32                | 1 zmm        |
| `avx-vnni`                                    | `vpdpbusd` ymm (VEX)                                                                             | 6 x 16                | 2 ymm        |
| `avx2`                                        | `vpmaddwd` on i16 (weights split into even/odd k by two shifts; activations stored as i16 pairs) | 4 x 16                | 2 ymm, FMA   |
| `sse4.1`                                      | `pmaddwd` on i16, as `avx2` at 128 bits                                                          | 2 x 16                | 4 xmm        |
| `neon-dotprod`                                | `sdot` (inline asm: the intrinsic is not stable in Rust 1.97)                                    | 4 x 16                | 4 q          |
| `neon`                                        | `smull` + `sadalp`                                                                               | 2 x 16                | 4 q          |
| `wasm-simd128` (wasm32 build with `+simd128`) | `i32x4.dot_i16x8_s` on the i16 split                                                             | 4 x 16                | 4 v128       |
| `scalar`                                      | plain Rust (portable fallback)                                                                   | 4 x 16                | [f32; 16]    |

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

## Parity with PyTorch fp32

`tools/parity.py` on the test dump (`hidden-dump2.jsonl`), checkpoints trained for 300 (linker) and 200 (recall)
steps with the spec scripts (the weights need not be good; the scores must match). Every x86 kernel family was run.

Linker: the 582 test pairs `spec_link.main` scores (planted, look-alike decoy, cross, random; mean 81.4 tokens),
tokenised with `spec_link.encode`.

|                                | PyTorch fp32 | edenrt `scalar`, `sse4.1` | edenrt `avx2`, `avx-vnni`, `avx512-vnni` |
| ------------------------------ | ------------ | ------------------------- | ---------------------------------------- |
| Pearson of logits              |              | 0.9999924                 | 0.9999924                                |
| max abs logit difference       |              | 0.0397                    | 0.0387                                   |
| mean abs logit difference      |              | 0.0092                    | 0.0092                                   |
| max abs probability difference |              | 0.0066                    | 0.0066                                   |
| AUROC planted vs decoy         | 0.59177      | 0.59188                   | 0.59199                                  |
| AUROC planted vs cross         | 0.72303      | 0.72314                   | 0.72319                                  |
| AUROC planted vs random        | 0.97136      | 0.97130                   | 0.97130                                  |
| max AUROC difference           |              | 0.00011                   | 0.00021                                  |

1 and 4 threads give bit-identical logits; the request API (cached prefix) gives bit-identical logits to scoring the
full pairs. The wasm32 build's logits differ from the native AVX-512 build's by at most 0.0067 (no FMA in wasm SIMD).

Recall: every item (7,627, mean 68.0 tokens) and request (97) of the five hidden test worlds, tokenised with
`spec_recall.tokenize`. Reference = PyTorch fp32 vectors and exact MaxSim over each item's own tokens. Runtime =
float request vectors quantised to s8 inside MaxSim, items from the s8 store.

|                                                                                                           | all x86 kernel families                                  |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| cosine of runtime float token vectors to PyTorch's (min / mean)                                           | 0.99988 / 0.99996                                        |
| MaxSim Pearson (97 requests x all items of their world)                                                   | 0.9999917                                                |
| MaxSim max / mean abs difference                                                                          | 0.048 / 0.0064 (scores are sums over ~20 request tokens) |
| planted item in top 10 / top 50 (PyTorch: 41.2% / 68.0%)                                                  | 41.2% / 68.0%                                            |
| planted rank: equal to PyTorch's / mean abs difference / max abs difference / max within PyTorch's top 50 | 64% / 1.09 / 11 / 2                                      |

## Benchmarks

Machine: Intel Xeon (4 vCPUs, 1 thread per core, 2.1 GHz nominal, AVX-512 VNNI and AVX-VNNI, L2 2 MB per core,
L3 260 MB), Linux, Rust 1.97, PyTorch 2.15.0+cpu, Bun 1.4.4. Measured with nothing else running (load average
below 1.3), best of 3-5 repetitions after a warm-up, by `tools/run-bench.sh`. A kernel family is forced with
`--isa` on this one CPU; on a CPU that only has AVX2 the `avx2` row is what runs. PyTorch runs
`torch.inference_mode()` with `torch.set_num_threads(1)` or `(4)`.

### Linker

The 582 test pairs (mean 81.4 tokens) and, second, one request against all 1,507 items of a world as `RANKALL`
scores them (mean 88.2 tokens).

|                                        | test pairs, 1 thread       | 4 threads              | one request x 1,507 items, 1 thread | 4 threads              |
| -------------------------------------- | -------------------------- | ---------------------- | ----------------------------------- | ---------------------- |
| edenrt `avx512-vnni`                   | **1.415 ms** (707 pairs/s) | **0.351 ms** (2,851/s) | **1.627 ms** (615/s)                | **0.385 ms** (2,597/s) |
| edenrt `avx-vnni`                      | 1.933 ms (517/s)           | 0.488 ms (2,048/s)     | 2.141 ms (467/s)                    | 0.516 ms (1,939/s)     |
| edenrt `avx2`                          | 3.865 ms (259/s)           | 1.027 ms (974/s)       | 3.812 ms (262/s)                    | 1.007 ms (993/s)       |
| edenrt `sse4.1`                        | 7.731 ms (129/s)           | 1.919 ms (521/s)       | 9.405 ms (106/s)                    | 2.471 ms (405/s)       |
| edenrt `scalar` (60 pairs)             | 55.2 ms (18/s)             |                        |                                     |                        |
| edenrt wasm32-simd128 in Bun           | 11.31 ms (88/s)            | (single-threaded)      |                                     |                        |
| edenrt `avx512-vnni` through `bun:ffi` | 1.495 ms                   | 0.423 ms               |                                     |                        |
| PyTorch, one pair per call             | 5.076 ms (197/s)           | 2.828 ms (354/s)       | 6.086 ms                            | 3.829 ms               |
| PyTorch, padded batches of 64          | 7.034 ms (142/s)           | 2.145 ms (466/s)       | 6.842 ms                            | 2.578 ms               |

Per pair, `avx512-vnni` is 3.6x faster than PyTorch's best single-thread mode and 6.1x faster with 4 threads;
`avx2` (what most current laptops without VNNI run) is 1.3x and 2.1x faster. Through `bun:ffi` the packing of JS
arrays adds about 0.08 ms per pair.

Where the time goes (`avx512-vnni`, one thread, test pairs, `--features prof`, measured while the machine was
loaded, so shares only): FFN 44%, LN1 + QKV 22%, attention 25%, output projection 9%. Before the attention was
rewritten with explicit 16-lane vectors and a branch-free `exp` (an auto-vectorised version kept its accumulators in
memory, and the softmax did not vectorise), attention was 37% of the time.

The request API (`link_logits_request`) gives the same speed as scoring full pairs (1.643 vs 1.627 ms per pair for
one request x 1,507 items, 1 thread): the embedding it caches is under 1% of the work, and the 1,507 pairs fall into
19 distinct prefixes because a name shared with the item changes the request's canonical tokens.

### Recall encoder

The 1,507 items of one hidden world (mean 68.3 tokens) and its 12 requests (mean 20.2 tokens). The 100,000-item
store for edenrt is 100,000 items drawn from the 1,507 encoded ones (6.81 M tokens, 858 MB of s8 vectors and
scales). The PyTorch figure for 100,000 items repeats the padded 1,507-item fp32 tensor 67 times (100,969 items),
since a padded 100,000-item tensor does not fit in memory.

|                              | encode, ms per item, 1 thread | 4 threads | encode one request | MaxSim over 1,507 items, 1 thread | 4 threads   | MaxSim over 100,000 items, 1 thread | 4 threads |
| ---------------------------- | ----------------------------- | --------- | ------------------ | --------------------------------- | ----------- | ----------------------------------- | --------- |
| edenrt `avx512-vnni`         | **0.679**                     | **0.169** | **0.169 ms**       | **3.27 ms**                       | **1.21 ms** | **286 ms**                          | **78 ms** |
| edenrt `avx-vnni`            | 0.888                         | 0.209     | 0.301 ms           | 6.65 ms                           | 1.77 ms     | 471 ms                              | 128 ms    |
| edenrt `avx2`                | 1.218                         | 0.319     | 0.340 ms           | 11.82 ms                          | 4.02 ms     | 867 ms                              | 222 ms    |
| edenrt `sse4.1`              | 2.305                         | 0.548     | 0.561 ms           | 24.78 ms                          | 9.60 ms     | 1,684 ms                            | 550 ms    |
| edenrt wasm32-simd128 in Bun | 3.341                         |           |                    | 33.42 ms                          |             |                                     |           |
| PyTorch fp32                 | 2.030                         | 1.042     | 0.961 ms           | 27.24 ms                          | 10.76 ms    | 1,909 ms                            | 692 ms    |

A request is encoded on one thread (threads parallelise over sequences). MaxSim per item token is one int8 product of
the token with every request token; at 4 threads over 100,000 items it reads 858 MB in 78 ms (11 GB/s).

### Memory, load time, sizes

|                            | edenrt                                                                                                      | PyTorch                                                          |
| -------------------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| load (linker)              | 0.11 ms (mmap and header checks; pages are read on first use); 1.23 ms through `bun:ffi` including `dlopen` | 122-190 ms (construct + `load_state_dict`, after `import torch`) |
| peak RSS, linker benchmark | 19.1 MB (1 thread), 21.2 MB (4 threads)                                                                     | 420 MB                                                           |
| peak RSS, recall benchmark | 28.6 MB with the 1,507-item store; 888 MB with the 100,000-item store (858 MB of it the store)              | 548 MB (1,507 items)                                             |
| model files                | linker 14.87 MB, recall 9.18 MB                                                                             | 57.62 MB, 35.30 MB                                               |
| runtime                    | `libedenrt.so` 1.23 MB, `edenrt.wasm` 286 KB                                                                |                                                                  |

## Compressed recall store (codebook)

The int8 store keeps 132 bytes per item token (~9 KB per item, ~860 MB per 100k items). A recall model file may
carry a **codebook**: an F32 tensor `codebook` [k, dim] of unit centroids. k is up to 65,536 (default 4,096), fit
by k-means on training-world item tokens (`tools/fit_codebook.py`, then `export.py --codebook cb.npy`). An item
is then stored as the sorted list of distinct centroids nearest to its tokens, as u16 codes. Two tokens on the same
centroid score identically, so duplicates are dropped without loss.

- `edenrt_assign_codes`: the nearest centroid of each stored token, with the same int8 kernels as MaxSim (the
  codebook is packed like a request).
- `edenrt_compact_codes`: each item's distinct codes, in place.
- `edenrt_maxsim_codes`: one table of request-token × centroid similarities per request (k × 16-padded
  request tokens), then per item a gather and a max per request token.

Measured on the five test worlds (7,627 items, 97 requests), with a recall encoder trained by the current
`spec_recall.py` (TIME=1, 3,000 CPU steps) and 4,096 centroids fit on 6,000 training-world items. Speed is on one
avx512-vnni core:

| Store | top 10 | top 50 | top 100 | median | size | ms per request |
|---|---|---|---|---|---|---|
| int8 vectors | 32.0% | 54.6% | 64.9% | 36 | 69.5 MB | 3.84 |
| codes (runtime) | 27.8% | 55.7% | 74.2% | 32 | **0.98 MB** | **1.16** |
| codes (float reference in Python) | 26.8% | 54.6% | 73.2% | 38 | | |

- The runtime's code sets agree with the float reference at Jaccard 0.990.
- Distinct codes are 93% of tokens.
- At 100k items (64 codes each), MaxSim takes 59 ms on one thread and 33 ms on four, against 286 / 78 ms for the
  int8 store. The store is 12.8 MB, against 858 MB.
- With 97 tasks the rank differences are within run-to-run noise. In the Python study, 16,384 centroids, and
  merging near-duplicate tokens (cosine ≥ 0.8) before coding (44% of tokens kept), were also no worse.

## Not done, and what did not work

- NEON (`neon`, `neon-dotprod`) is compile-checked for aarch64 but has not run: there is no ARM machine here.
- The `scalar` fallback (55 ms per pair) does not vectorise. It runs only where no SIMD family is compiled in; every
  x86-64 CPU with SSE4.1 (since 2008) gets `sse4.1`, aarch64 gets NEON, wasm gets SIMD128.
- MaxSim on the i16 paths is slower than on `avx512-vnni`: 3.6x (`avx2`), 7.6x (`sse4.1`), 10x (wasm). Converting each stored
  item token to the prepared i16 layout once (instead of once per block of 16 request tokens) did not help and was
  reverted.
- AMX (present on this Xeon) is not used: Rust's AMX intrinsics are unstable, and end-user devices do not have it.
- The wasm build is single-threaded and has no FMA.
- fp16 tables were not needed: they would save about 0.1 MB per model.
- A committee of several recall encoders or a linker checkpoint ensemble is several `.edrt` files: one store and one
  MaxSim per recall member, fused on the host.
