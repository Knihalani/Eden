//! The two models: the linker (cross-encoder, one logit per (request, item) pair) and the recall encoder (unit
//! vectors per token; MaxSim between a request and stored items).
//!
//! Every forward pass is generic over a kernel family `K` and `#[inline(always)]` down to the leaves, and is
//! instantiated once per ISA inside a `#[target_feature]` entry point (`isa_entries!`), so the float code is
//! vectorised for that ISA as well as the int8 kernels.

use crate::file::{self, Bytes, DType, Header, TensorInfo};
use crate::kern::{self, Kern};
use crate::math;
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;

// ------------------------------------------------------------------------------------------------ ISA

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Isa {
    Scalar,
    Sse41,
    Avx2,
    AvxVnni,
    Avx512Vnni,
    Neon,
    NeonDot,
    Wasm,
}

impl Isa {
    pub fn name(self) -> &'static str {
        match self {
            Isa::Scalar => "scalar",
            Isa::Sse41 => "sse4.1",
            Isa::Avx2 => "avx2",
            Isa::AvxVnni => "avx-vnni",
            Isa::Avx512Vnni => "avx512-vnni",
            Isa::Neon => "neon",
            Isa::NeonDot => "neon-dotprod",
            Isa::Wasm => "wasm-simd128",
        }
    }

    pub fn from_name(s: &str) -> Option<Isa> {
        [
            Isa::Scalar,
            Isa::Sse41,
            Isa::Avx2,
            Isa::AvxVnni,
            Isa::Avx512Vnni,
            Isa::Neon,
            Isa::NeonDot,
            Isa::Wasm,
        ]
        .into_iter()
        .find(|i| i.name() == s)
    }

    /// Whether this ISA's kernels are compiled in and the CPU reports the features they need.
    pub fn supported(self) -> bool {
        match self {
            Isa::Scalar => true,
            #[cfg(target_arch = "x86_64")]
            Isa::Sse41 => is_x86_feature_detected!("sse4.1"),
            #[cfg(target_arch = "x86_64")]
            Isa::Avx2 => is_x86_feature_detected!("avx2") && is_x86_feature_detected!("fma"),
            #[cfg(target_arch = "x86_64")]
            Isa::AvxVnni => {
                is_x86_feature_detected!("avx2")
                    && is_x86_feature_detected!("fma")
                    && is_x86_feature_detected!("avxvnni")
            }
            #[cfg(target_arch = "x86_64")]
            Isa::Avx512Vnni => {
                is_x86_feature_detected!("avx512f")
                    && is_x86_feature_detected!("avx512bw")
                    && is_x86_feature_detected!("avx512vl")
                    && is_x86_feature_detected!("avx512vnni")
                    && is_x86_feature_detected!("fma")
            }
            #[cfg(target_arch = "aarch64")]
            Isa::Neon => true,
            #[cfg(target_arch = "aarch64")]
            Isa::NeonDot => std::arch::is_aarch64_feature_detected!("dotprod"),
            #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
            Isa::Wasm => true,
            #[allow(unreachable_patterns)]
            _ => false,
        }
    }

    /// The fastest supported ISA. `EDENRT_ISA` (an ISA name) overrides it when supported.
    pub fn detect() -> Isa {
        if let Some(i) = std::env::var("EDENRT_ISA").ok().as_deref().and_then(Isa::from_name) {
            if i.supported() {
                return i;
            }
        }
        [
            Isa::Avx512Vnni,
            Isa::AvxVnni,
            Isa::Avx2,
            Isa::Sse41,
            Isa::NeonDot,
            Isa::Neon,
            Isa::Wasm,
        ]
        .into_iter()
        .find(|i| i.supported())
        .unwrap_or(Isa::Scalar)
    }
}

// ------------------------------------------------------------------------------------------------ weights

/// An int8 linear layer: packed weights (see `kern.rs`), per-output-row scale, row sums, fp32 bias.
#[derive(Clone, Copy)]
struct QLin {
    w: &'static [i8],
    s: &'static [f32],
    sum: &'static [i32],
    b: &'static [f32],
    k: usize,
}

#[derive(Clone, Copy)]
struct Layer {
    ln1g: &'static [f32],
    ln1b: &'static [f32],
    qkv: QLin,
    out: QLin,
    ln2g: &'static [f32],
    ln2b: &'static [f32],
    ff1: QLin,
    ff2: QLin,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Kind {
    Linker,
    Recall,
}

pub struct Model {
    pub kind: Kind,
    pub h: Header,
    pub isa: Isa,
    emb_q: &'static [i8],
    emb_s: &'static [f32],
    pos: &'static [f32],
    /// Linker: segment table [2][D]. Recall: side table [2][D].
    seg: &'static [f32],
    /// Recall: type table [n_types][D].
    typ: &'static [f32],
    id_in: f32,
    id_out: f32,
    layers: Vec<Layer>,
    norm_g: &'static [f32],
    norm_b: &'static [f32],
    head_w: &'static [f32],
    head_b: f32,
    out: Option<QLin>,
    /// Recall: the centroids of the compressed store, when the file has them.
    pub codebook: Option<Codebook>,
    pool: Mutex<Vec<Scratch>>,
    /// Last field: dropped after every slice above that points into it.
    _bytes: Bytes,
}

struct Tensors<'a> {
    base: *const u8,
    map: &'a HashMap<String, TensorInfo>,
}

impl Tensors<'_> {
    fn get<T>(&self, name: &str, dtype: DType, shape: &[usize]) -> Result<&'static [T], String> {
        let t = self.map.get(name).ok_or_else(|| format!("missing tensor {name}"))?;
        if t.dtype != dtype || t.shape != shape {
            return Err(format!(
                "{name}: expected {dtype:?} {shape:?}, file has {:?} {:?}",
                t.dtype, t.shape
            ));
        }
        // Offsets are multiples of 64 from an 8-byte-aligned (heap) or page-aligned (mapped) base.
        Ok(unsafe { std::slice::from_raw_parts(self.base.add(t.offset) as *const T, t.nbytes / dtype.size()) })
    }

    fn lin(&self, p: &str, n: usize, k: usize) -> Result<QLin, String> {
        Ok(QLin {
            w: self.get(&format!("{p}.w"), DType::I8, &[n / 16, k / 4, 16, 4])?,
            s: self.get(&format!("{p}.s"), DType::F32, &[n])?,
            sum: self.get(&format!("{p}.sum"), DType::I32, &[n])?,
            b: self.get(&format!("{p}.b"), DType::F32, &[n])?,
            k,
        })
    }
}

impl Model {
    pub fn load(path: &str) -> Result<Model, String> {
        Model::from_bytes(Bytes::open(path, true)?)
    }

    pub fn from_bytes(bytes: Bytes) -> Result<Model, String> {
        let (h, map) = file::parse(bytes.as_slice())?;
        let kind = match h.kind {
            file::KIND_LINKER => Kind::Linker,
            file::KIND_RECALL => Kind::Recall,
            k => return Err(format!("unknown model kind {k}")),
        };
        let (d, f) = (h.dim, h.ffn);
        if d == 0 || h.heads == 0 || d % h.heads != 0 || d % 16 != 0 || f % 16 != 0 || (d / h.heads) % 16 != 0 {
            return Err(format!(
                "unsupported shape: dim {d}, heads {}, ffn {f} (need multiples of 16)",
                h.heads
            ));
        }
        if h.maxlen == 0 || h.maxlen > 4096 || h.layers == 0 || h.layers > 64 || h.n_seg < 2 || f > 4096 || d > 4096 {
            return Err("unsupported header values".into());
        }
        if kind == Kind::Recall && (d > 224 || h.n_types == 0) {
            return Err("recall: dim must be <= 224 and n_types > 0".into());
        }
        let ts = Tensors {
            base: bytes.as_slice().as_ptr(),
            map: &map,
        };
        let mut layers = Vec::new();
        for i in 0..h.layers {
            let p = |s: &str| format!("l{i}.{s}");
            layers.push(Layer {
                ln1g: ts.get(&p("ln1.g"), DType::F32, &[d])?,
                ln1b: ts.get(&p("ln1.b"), DType::F32, &[d])?,
                qkv: ts.lin(&p("qkv"), 3 * d, d)?,
                out: ts.lin(&p("out"), d, d)?,
                ln2g: ts.get(&p("ln2.g"), DType::F32, &[d])?,
                ln2b: ts.get(&p("ln2.b"), DType::F32, &[d])?,
                ff1: ts.lin(&p("ff1"), f, d)?,
                ff2: ts.lin(&p("ff2"), d, f)?,
            });
        }
        let empty: &'static [f32] = &[];
        let m = Model {
            kind,
            h,
            isa: Isa::detect(),
            emb_q: ts.get("emb.q", DType::I8, &[h.buckets, d])?,
            emb_s: ts.get("emb.s", DType::F32, &[h.buckets])?,
            pos: ts.get("pos", DType::F32, &[h.maxlen, d])?,
            seg: ts.get(
                if kind == Kind::Linker { "seg" } else { "side" },
                DType::F32,
                &[h.n_seg, d],
            )?,
            typ: if kind == Kind::Recall {
                ts.get("typ", DType::F32, &[h.n_types, d])?
            } else {
                empty
            },
            id_in: if kind == Kind::Recall {
                ts.get::<f32>("id_in", DType::F32, &[1])?[0]
            } else {
                0.0
            },
            id_out: if kind == Kind::Recall {
                ts.get::<f32>("id_out", DType::F32, &[1])?[0]
            } else {
                0.0
            },
            layers,
            norm_g: if kind == Kind::Linker {
                ts.get("norm.g", DType::F32, &[d])?
            } else {
                empty
            },
            norm_b: if kind == Kind::Linker {
                ts.get("norm.b", DType::F32, &[d])?
            } else {
                empty
            },
            head_w: if kind == Kind::Linker {
                ts.get("head.w", DType::F32, &[d])?
            } else {
                empty
            },
            head_b: if kind == Kind::Linker {
                ts.get::<f32>("head.b", DType::F32, &[1])?[0]
            } else {
                0.0
            },
            out: if kind == Kind::Recall {
                Some(ts.lin("out", d, d)?)
            } else {
                None
            },
            codebook: match map.get("codebook") {
                Some(t) if kind == Kind::Recall && t.shape.len() == 2 && t.shape[1] == d => {
                    let k = t.shape[0];
                    if k == 0 || k > 65_536 {
                        return Err("codebook: 1..=65536 centroids".into());
                    }
                    Some(Codebook::new(ts.get::<f32>("codebook", DType::F32, &[k, d])?, d))
                }
                Some(_) => return Err("codebook: expected F32 [k, dim] in a recall model".into()),
                None => None,
            },
            pool: Mutex::new(Vec::new()),
            _bytes: bytes,
        };
        Ok(m)
    }

    /// Forces an ISA (for tests and benchmarks). Fails if the CPU does not support it.
    pub fn set_isa(&mut self, isa: Isa) -> Result<(), String> {
        if !isa.supported() {
            return Err(format!("ISA {} is not supported on this CPU or build", isa.name()));
        }
        self.isa = isa;
        self.pool.lock().unwrap().clear();
        Ok(())
    }

    fn take_scratch(&self) -> Scratch {
        self.pool.lock().unwrap().pop().unwrap_or_else(|| Scratch::new(&self.h))
    }

    fn put_scratch(&self, s: Scratch) {
        self.pool.lock().unwrap().push(s);
    }
}

// ------------------------------------------------------------------------------------------------ scratch

/// Per-thread working memory, sized once from the header; nothing is allocated inside a forward pass (the identity
/// vector cache aside, which only grows on a new identity).
pub struct Scratch {
    x: Vec<f32>,
    tmp: Vec<f32>,
    qkv: Vec<f32>,
    ctx: Vec<f32>,
    kt: Vec<f32>,
    s: Vec<f32>,
    aq: Vec<u8>,
    asc: Vec<f32>,
    hq: Vec<u8>,
    hsc: Vec<f32>,
    acc: Vec<i32>,
    idv: Vec<f32>,
    /// Recall output rows before int8 storage.
    vout: Vec<f32>,
    has_id: Vec<bool>,
    ids: HashMap<u32, Box<[f32]>>,
}

const MR_MAX: usize = 8;

impl Scratch {
    fn new(h: &Header) -> Scratch {
        let (d, f, l) = (h.dim, h.ffn, h.maxlen);
        let lp = l.div_ceil(16) * 16;
        let hd = d / h.heads;
        Scratch {
            x: vec![0.0; l * d],
            tmp: vec![0.0; MR_MAX * f.max(d)],
            qkv: vec![0.0; l * 3 * d],
            ctx: vec![0.0; l * d],
            kt: vec![0.0; hd * lp],
            s: vec![0.0; 8 * lp],
            aq: vec![0; l * d * 2],
            asc: vec![0.0; l],
            hq: vec![0; MR_MAX * f * 2],
            hsc: vec![0.0; MR_MAX],
            acc: vec![0; MR_MAX * (3 * d).max(f).max(lp)],
            idv: vec![0.0; l * d],
            vout: vec![0.0; l * d],
            has_id: vec![false; l],
            ids: HashMap::new(),
        }
    }
}

// ------------------------------------------------------------------------------------------------ inputs

/// One linker sequence: `pre` holds already-embedded rows (token + position + segment; the cached request prefix,
/// may be empty), then the tokens of `bag_off.len() - 1` bags at positions `pre_rows..`.
pub struct LinkSeq<'a> {
    pub pre: &'a [f32],
    pub ids: &'a [u32],
    /// Absolute offsets into `ids`, one per token plus one.
    pub bag_off: &'a [u32],
    pub seg: &'a [u8],
}

/// One recall sequence.
pub struct RecSeq<'a> {
    pub ids: &'a [u32],
    pub bag_off: &'a [u32],
    pub typ: &'a [u8],
    /// Identity seed per token (crc32 of the identity key), or < 0 for none.
    pub ident: &'a [i64],
    pub side: usize,
}

/// Stored item vectors: all items' token vectors back to back (s8, `dim` per token), one scale per token, and
/// `offs[i]..offs[i + 1]` the token range of item i.
pub struct Store<'a> {
    pub vecs: &'a [i8],
    pub scales: &'a [f32],
    pub offs: &'a [u32],
}

// ------------------------------------------------------------------------------------------------ forward passes

#[inline(always)]
fn embed_bag(m: &Model, ids: &[u32], out: &mut [f32]) {
    let d = m.h.dim;
    out.fill(0.0);
    for &id in ids {
        let id = id as usize;
        if id == 0 {
            continue; // padding_idx
        }
        let s = m.emb_s[id];
        let row = &m.emb_q[id * d..(id + 1) * d];
        for (o, &q) in out.iter_mut().zip(row) {
            *o += q as f32 * s;
        }
    }
}

/// `epi(row, acc_row)` for rows `m0..m1` of `y = a W^T` over weight blocks `nb0..nb1`.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn gemm<K: Kern, F: FnMut(usize, &[i32])>(
    a: *const u8,
    astr: usize,
    m0: usize,
    m1: usize,
    lin: &QLin,
    nb0: usize,
    nb1: usize,
    acc: &mut [i32],
    mut epi: F,
) {
    let w = (nb1 - nb0) * 16;
    let mut r0 = m0;
    while r0 < m1 {
        let mm = K::MR.min(m1 - r0);
        K::dot::<false>(
            a.add(r0 * astr),
            astr,
            mm,
            lin.w.as_ptr(),
            lin.k,
            nb0,
            nb1,
            acc.as_mut_ptr(),
            w,
        );
        for r in 0..mm {
            epi(r0 + r, &acc[r * w..(r + 1) * w]);
        }
        r0 += mm;
    }
}

/// Dequantise one accumulator row: y[c] = (acc[c] - comp) * sa * s[c] + b[c], columns c0.. of `lin`.
#[inline(always)]
fn dequant<K: Kern>(acc: &[i32], lin: &QLin, c0: usize, sa: f32, mut f: impl FnMut(usize, f32)) {
    let n = acc.len();
    let (s, b, sum) = (&lin.s[c0..c0 + n], &lin.b[c0..c0 + n], &lin.sum[c0..c0 + n]);
    for c in 0..n {
        let a = if K::OFFSET { acc[c] - (sum[c] << 7) } else { acc[c] };
        f(c, K::fma(a as f32, sa * s[c], b[c]));
    }
}

// ------------------------------------------------------------------------------------------------ profiling (feature "prof")

#[cfg(feature = "prof")]
pub mod prof {
    use std::cell::RefCell;
    thread_local!(pub static T: RefCell<[f64; 8]> = const { RefCell::new([0.0; 8]) });
    pub fn now() -> std::time::Instant {
        std::time::Instant::now()
    }
    pub fn add(i: usize, t: std::time::Instant) {
        T.with(|x| x.borrow_mut()[i] += t.elapsed().as_secs_f64());
    }
    pub fn dump() -> [f64; 8] {
        T.with(|x| *x.borrow())
    }
}
macro_rules! tick {
    () => {{
        #[cfg(feature = "prof")]
        let t = prof::now();
        #[cfg(not(feature = "prof"))]
        let t = ();
        t
    }};
}
macro_rules! tock {
    ($i:expr, $t:expr) => {{
        #[cfg(feature = "prof")]
        prof::add($i, $t);
        let _ = $t;
    }};
}

/// One pre-norm transformer encoder layer (torch.nn.TransformerEncoderLayer, norm_first, GELU) over `n` rows of
/// `scr.x`. With `cls_only` only row 0 leaves the layer updated (queries, attention output and FFN for row 0 only;
/// keys and values for every row).
#[inline(always)]
unsafe fn layer<K: Kern>(m: &Model, l: &Layer, n: usize, cls_only: bool, scr: &mut Scratch) {
    let d = m.h.dim;
    let f = m.h.ffn;
    let heads = m.h.heads;
    let hd = d / heads;
    let nbd = d / 16;
    let astr = d * K::ABYTES;
    let Scratch {
        x,
        tmp,
        qkv,
        ctx,
        kt,
        s,
        aq,
        asc,
        hq,
        hsc,
        acc,
        ..
    } = scr;
    let tmp = &mut tmp[..f.max(d) * MR_MAX];

    let t0 = tick!();
    // LN1 -> int8, every row (keys and values need them all).
    for t in 0..n {
        math::layernorm::<K>(&x[t * d..(t + 1) * d], l.ln1g, l.ln1b, &mut tmp[..d]);
        asc[t] = kern::quant_row::<K>(&tmp[..d], aq.as_mut_ptr().add(t * astr));
    }
    let qscale = 1.0 / (hd as f32).sqrt();
    let d3 = 3 * d;
    let ap = aq.as_ptr();
    if !cls_only {
        gemm::<K, _>(ap, astr, 0, n, &l.qkv, 0, 3 * nbd, acc, |r, a| {
            let row = &mut qkv[r * d3..(r + 1) * d3];
            dequant::<K>(a, &l.qkv, 0, asc[r], |c, v| row[c] = if c < d { v * qscale } else { v });
        });
    } else {
        gemm::<K, _>(ap, astr, 0, n, &l.qkv, nbd, 3 * nbd, acc, |r, a| {
            let row = &mut qkv[r * d3 + d..(r + 1) * d3];
            dequant::<K>(a, &l.qkv, d, asc[r], |c, v| row[c] = v);
        });
        gemm::<K, _>(ap, astr, 0, 1, &l.qkv, 0, nbd, acc, |_, a| {
            let row = &mut qkv[..d];
            dequant::<K>(a, &l.qkv, 0, asc[0], |c, v| row[c] = v * qscale);
        });
    }

    tock!(0, t0);
    let t0 = tick!();
    // Attention, exact softmax, per head.
    let nq = if cls_only { 1 } else { n };
    for hh in 0..heads {
        let o = hh * hd;
        math::attention_head::<K>(
            &qkv[o..],
            d3,
            nq,
            &qkv[d + o..],
            &qkv[2 * d + o..],
            d3,
            n,
            hd,
            &mut ctx[o..],
            d,
            kt,
            s,
        );
    }

    tock!(1, t0);
    let t0 = tick!();
    // Output projection + residual.
    for t in 0..nq {
        asc[t] = kern::quant_row::<K>(&ctx[t * d..(t + 1) * d], aq.as_mut_ptr().add(t * astr));
    }
    gemm::<K, _>(aq.as_ptr(), astr, 0, nq, &l.out, 0, nbd, acc, |r, a| {
        let row = &mut x[r * d..(r + 1) * d];
        dequant::<K>(a, &l.out, 0, asc[r], |c, v| row[c] += v);
    });

    tock!(2, t0);
    let t0 = tick!();
    // FFN, fused per block of MR rows: LN2 -> int8 -> W1 -> +b, GELU -> int8 -> W2 -> +b -> residual.
    let hstr = f * K::ABYTES;
    let mut r0 = 0;
    while r0 < nq {
        let mm = K::MR.min(nq - r0);
        for r in 0..mm {
            let t = r0 + r;
            math::layernorm::<K>(&x[t * d..(t + 1) * d], l.ln2g, l.ln2b, &mut tmp[..d]);
            asc[r] = kern::quant_row::<K>(&tmp[..d], aq.as_mut_ptr().add(r * astr));
        }
        K::dot::<false>(
            aq.as_ptr(),
            astr,
            mm,
            l.ff1.w.as_ptr(),
            d,
            0,
            f / 16,
            acc.as_mut_ptr(),
            f,
        );
        for r in 0..mm {
            let h = &mut tmp[r * f..(r + 1) * f];
            dequant::<K>(&acc[r * f..(r + 1) * f], &l.ff1, 0, asc[r], |c, v| h[c] = v);
            for v in h.iter_mut() {
                *v = math::gelu::<K>(*v);
            }
            hsc[r] = kern::quant_row::<K>(h, hq.as_mut_ptr().add(r * hstr));
        }
        K::dot::<false>(hq.as_ptr(), hstr, mm, l.ff2.w.as_ptr(), f, 0, nbd, acc.as_mut_ptr(), d);
        for r in 0..mm {
            let row = &mut x[(r0 + r) * d..(r0 + r + 1) * d];
            dequant::<K>(&acc[r * d..(r + 1) * d], &l.ff2, 0, hsc[r], |c, v| row[c] += v);
        }
        r0 += mm;
    }
    tock!(3, t0);
}

/// Linker: logit for one sequence.
#[inline(always)]
unsafe fn link_fwd<K: Kern>(m: &Model, q: &LinkSeq, scr: &mut Scratch) -> f32 {
    let d = m.h.dim;
    let p = q.pre.len() / d;
    let n = p + q.seg.len();
    scr.x[..p * d].copy_from_slice(q.pre);
    for t in p..n {
        let i = t - p;
        let row = &mut scr.x[t * d..(t + 1) * d];
        embed_bag(m, &q.ids[q.bag_off[i] as usize..q.bag_off[i + 1] as usize], row);
        let sg = q.seg[i] as usize;
        let (pos, seg) = (&m.pos[t * d..(t + 1) * d], &m.seg[sg * d..(sg + 1) * d]);
        for c in 0..d {
            row[c] += pos[c] + seg[c];
        }
    }
    let nl = m.layers.len();
    for (i, l) in m.layers.iter().enumerate() {
        layer::<K>(m, l, n, i + 1 == nl, scr);
    }
    let y = &mut scr.tmp[..d];
    math::layernorm::<K>(&scr.x[..d], m.norm_g, m.norm_b, y);
    math::dot::<K>(y, m.head_w) + m.head_b
}

/// Embedded rows (token + position + segment 0) for a request prefix, for `link_request`.
pub fn link_embed_prefix(m: &Model, ids: &[u32], bag_off: &[u32], out: &mut [f32]) {
    let d = m.h.dim;
    for t in 0..bag_off.len() - 1 {
        let row = &mut out[t * d..(t + 1) * d];
        embed_bag(m, &ids[bag_off[t] as usize..bag_off[t + 1] as usize], row);
        for c in 0..d {
            row[c] += m.pos[t * d + c] + m.seg[c];
        }
    }
}

/// Recall encoder: unit vectors for every token of one sequence into `out` (n x D).
#[inline(always)]
unsafe fn rec_fwd<K: Kern>(m: &Model, q: &RecSeq, scr: &mut Scratch, out: &mut [f32]) {
    let d = m.h.dim;
    let n = q.typ.len();
    let side = &m.seg[q.side * d..(q.side + 1) * d];
    for t in 0..n {
        let row = &mut scr.x[t * d..(t + 1) * d];
        embed_bag(m, &q.ids[q.bag_off[t] as usize..q.bag_off[t + 1] as usize], row);
        let ty = q.typ[t] as usize;
        let (pos, typ) = (&m.pos[t * d..(t + 1) * d], &m.typ[ty * d..(ty + 1) * d]);
        for c in 0..d {
            row[c] += typ[c] + pos[c] + side[c];
        }
        scr.has_id[t] = q.ident[t] >= 0;
        if q.ident[t] >= 0 {
            let seed = q.ident[t] as u32;
            if scr.ids.len() > 65_536 {
                scr.ids.clear();
            }
            let v = scr.ids.entry(seed).or_insert_with(|| {
                let mut v = vec![0f32; d].into_boxed_slice();
                crate::ident::ident_vec(seed, &mut v);
                v
            });
            scr.idv[t * d..(t + 1) * d].copy_from_slice(v);
            for c in 0..d {
                row[c] = K::fma(m.id_in, v[c], row[c]);
            }
        }
    }
    for l in m.layers.iter() {
        layer::<K>(m, l, n, false, scr);
    }
    let lin = m.out.as_ref().unwrap();
    let astr = d * K::ABYTES;
    for t in 0..n {
        scr.asc[t] = kern::quant_row::<K>(&scr.x[t * d..(t + 1) * d], scr.aq.as_mut_ptr().add(t * astr));
    }
    let (asc, idv, has_id, id_out) = (&scr.asc, &scr.idv, &scr.has_id, m.id_out);
    gemm::<K, _>(scr.aq.as_ptr(), astr, 0, n, lin, 0, d / 16, &mut scr.acc, |r, a| {
        let row = &mut out[r * d..(r + 1) * d];
        dequant::<K>(a, lin, 0, asc[r], |c, v| row[c] = v);
        if has_id[r] {
            for c in 0..d {
                row[c] = K::fma(id_out, idv[r * d + c], row[c]);
            }
        }
        let nrm = math::dot::<K>(row, row).sqrt().max(1e-12);
        for v in row.iter_mut() {
            *v /= nrm;
        }
    });
}

/// A request prepared for MaxSim: s8 vectors packed like a weight matrix (16 request tokens per block).
pub struct PackedRequest {
    pub tq: usize,
    pub nb: usize,
    pub dim: usize,
    w: Vec<i8>,
    comp: Vec<i32>,
    scale: Vec<f32>,
}

impl PackedRequest {
    pub fn new(req: &[f32], dim: usize) -> PackedRequest {
        let tq = req.len() / dim;
        let nb = tq.div_ceil(16);
        let mut q = vec![0i8; nb * 16 * dim];
        let mut scale = vec![0f32; nb * 16];
        for t in 0..tq {
            scale[t] = kern::quant_s8(&req[t * dim..(t + 1) * dim], &mut q[t * dim..(t + 1) * dim]);
        }
        let mut w = vec![0i8; nb * 16 * dim];
        let mut comp = vec![0i32; nb * 16];
        for lane in 0..nb * 16 {
            let row = &q[lane * dim..(lane + 1) * dim];
            comp[lane] = row.iter().map(|&v| v as i32).sum::<i32>() << 7;
            let (blk, l) = (lane / 16, lane % 16);
            for k in 0..dim {
                w[((blk * (dim / 4) + k / 4) * 16 + l) * 4 + k % 4] = row[k];
            }
        }
        PackedRequest {
            tq,
            nb,
            dim,
            w,
            comp,
            scale,
        }
    }
}

/// MaxSim of a packed request against items `i0..i1` of the store.
#[inline(always)]
unsafe fn maxsim_fwd<K: Kern>(rq: &PackedRequest, st: &Store, i0: usize, i1: usize, acc: &mut [i32], out: &mut [f32]) {
    let d = rq.dim;
    let w = rq.nb * 16;
    let mut best = [0f32; 4096];
    let best = &mut best[..w];
    let comp = &rq.comp[..w];
    let mut cf = [0f32; 4096];
    let cf = &mut cf[..w];
    for c in 0..w {
        cf[c] = if K::OFFSET { comp[c] as f32 } else { 0.0 };
    }
    let vecs = st.vecs.as_ptr() as *const u8;
    for i in i0..i1 {
        let (a, b) = (st.offs[i] as usize, st.offs[i + 1] as usize);
        best.fill(f32::NEG_INFINITY);
        let mut t = a;
        while t < b {
            let mm = K::MR.min(b - t);
            K::dot::<true>(vecs.add(t * d), d, mm, rq.w.as_ptr(), d, 0, rq.nb, acc.as_mut_ptr(), w);
            for r in 0..mm {
                let sd = st.scales[t + r];
                let row = &acc[r * w..(r + 1) * w];
                // (acc - comp) * sd, with comp exact in f32 (|comp| < 2^24).
                for c in 0..w {
                    let v = (row[c] as f32 - cf[c]) * sd;
                    best[c] = if v > best[c] { v } else { best[c] };
                }
            }
            t += mm;
        }
        let mut s = 0f32;
        for c in 0..rq.tq {
            s += rq.scale[c] * best[c];
        }
        out[i - i0] = if b > a { s } else { 0.0 };
    }
}

// ------------------------------------------------------------------------------------------------ compressed store

/// Centroids for the compressed recall store. An item keeps, for each distinct centroid nearest to one of its
/// tokens, that centroid's index (u16): two tokens on the same centroid score identically under MaxSim, so the
/// store is a short sorted list of codes per item. Scoring a request first fills a table of request-token x
/// centroid similarities; each item is then a gather and a max.
pub struct Codebook {
    pub k: usize,
    /// The centroids packed as weights, to assign codes (each token against every centroid).
    packed: PackedRequest,
    /// The centroids as s8 rows with scales, to build a request's table (every centroid against the request).
    q: Vec<i8>,
    s: Vec<f32>,
}

impl Codebook {
    pub fn new(c: &[f32], dim: usize) -> Codebook {
        let k = c.len() / dim;
        let mut q = vec![0i8; k * dim];
        let mut s = vec![0f32; k];
        for i in 0..k {
            s[i] = kern::quant_s8(&c[i * dim..(i + 1) * dim], &mut q[i * dim..(i + 1) * dim]);
        }
        Codebook {
            k,
            packed: PackedRequest::new(c, dim),
            q,
            s,
        }
    }
}

/// For tokens `t0..t1` of the store: the index of the most similar centroid.
#[inline(always)]
unsafe fn assign_fwd<K: Kern>(cb: &Codebook, st: &Store, t0: usize, t1: usize, acc: &mut [i32], codes: &mut [u16]) {
    let p = &cb.packed;
    let (d, w) = (p.dim, p.nb * 16);
    let cf: Vec<f32> = p.comp[..w]
        .iter()
        .map(|&c| if K::OFFSET { c as f32 } else { 0.0 })
        .collect();
    let vecs = st.vecs.as_ptr() as *const u8;
    let mut t = t0;
    while t < t1 {
        let mm = K::MR.min(t1 - t);
        K::dot::<true>(vecs.add(t * d), d, mm, p.w.as_ptr(), d, 0, p.nb, acc.as_mut_ptr(), w);
        for r in 0..mm {
            let row = &acc[r * w..(r + 1) * w];
            let (mut best, mut arg) = (f32::NEG_INFINITY, 0usize);
            for c in 0..p.tq {
                let v = (row[c] as f32 - cf[c]) * p.scale[c];
                if v > best {
                    best = v;
                    arg = c;
                }
            }
            codes[t + r - t0] = arg as u16;
        }
        t += mm;
    }
}

/// table[c * w + j] = similarity of centroid c and request token j (w = the request's padded width).
#[inline(always)]
unsafe fn table_fwd<K: Kern>(rq: &PackedRequest, cb: &Codebook, acc: &mut [i32], table: &mut [f32]) {
    let (d, w) = (rq.dim, rq.nb * 16);
    let cf: Vec<f32> = rq.comp[..w]
        .iter()
        .map(|&c| if K::OFFSET { c as f32 } else { 0.0 })
        .collect();
    let vecs = cb.q.as_ptr() as *const u8;
    let mut t = 0;
    while t < cb.k {
        let mm = K::MR.min(cb.k - t);
        K::dot::<true>(vecs.add(t * d), d, mm, rq.w.as_ptr(), d, 0, rq.nb, acc.as_mut_ptr(), w);
        for r in 0..mm {
            let sd = cb.s[t + r];
            let row = &acc[r * w..(r + 1) * w];
            let dst = &mut table[(t + r) * w..(t + r + 1) * w];
            for c in 0..w {
                dst[c] = (row[c] as f32 - cf[c]) * sd * rq.scale[c];
            }
        }
        t += mm;
    }
}

/// MaxSim from the table for items `i0..i1` of a code store.
#[inline(always)]
#[allow(clippy::extra_unused_type_parameters)] // one copy per ISA entry, compiled with its features
unsafe fn codes_fwd<K: Kern>(
    table: &[f32],
    w: usize,
    tq: usize,
    codes: &[u16],
    offs: &[u32],
    i0: usize,
    i1: usize,
    out: &mut [f32],
) {
    let mut best = vec![0f32; w];
    for i in i0..i1 {
        let (a, b) = (offs[i] as usize, offs[i + 1] as usize);
        best.fill(f32::NEG_INFINITY);
        for &c in &codes[a..b] {
            let row = &table[c as usize * w..(c as usize + 1) * w];
            for j in 0..w {
                best[j] = if row[j] > best[j] { row[j] } else { best[j] };
            }
        }
        out[i - i0] = if b > a { best[..tq].iter().sum() } else { 0.0 };
    }
}

// ------------------------------------------------------------------------------------------------ ISA entry points

type LinkFn = unsafe fn(&Model, &LinkSeq, &mut Scratch) -> f32;
type RecFn = unsafe fn(&Model, &RecSeq, &mut Scratch, &mut [f32]);
type MaxSimFn = unsafe fn(&PackedRequest, &Store, usize, usize, &mut [i32], &mut [f32]);

macro_rules! isa_entries {
    ($md:ident, $K:ty $(, $feat:literal)?) => {
        mod $md {
            use super::*;
            $(#[target_feature(enable = $feat)])?
            pub unsafe fn link(m: &Model, q: &LinkSeq, s: &mut Scratch) -> f32 {
                link_fwd::<$K>(m, q, s)
            }
            $(#[target_feature(enable = $feat)])?
            pub unsafe fn rec(m: &Model, q: &RecSeq, s: &mut Scratch, out: &mut [f32]) {
                rec_fwd::<$K>(m, q, s, out)
            }
            $(#[target_feature(enable = $feat)])?
            pub unsafe fn maxsim(r: &PackedRequest, st: &Store, i0: usize, i1: usize, acc: &mut [i32], out: &mut [f32]) {
                maxsim_fwd::<$K>(r, st, i0, i1, acc, out)
            }
            $(#[target_feature(enable = $feat)])?
            pub unsafe fn assign(cb: &Codebook, st: &Store, t0: usize, t1: usize, acc: &mut [i32], codes: &mut [u16]) {
                assign_fwd::<$K>(cb, st, t0, t1, acc, codes)
            }
            $(#[target_feature(enable = $feat)])?
            pub unsafe fn table(rq: &PackedRequest, cb: &Codebook, acc: &mut [i32], table: &mut [f32]) {
                table_fwd::<$K>(rq, cb, acc, table)
            }
            $(#[target_feature(enable = $feat)])?
            #[allow(clippy::too_many_arguments)]
            pub unsafe fn codes(table: &[f32], w: usize, tq: usize, codes: &[u16], offs: &[u32], i0: usize, i1: usize, out: &mut [f32]) {
                codes_fwd::<$K>(table, w, tq, codes, offs, i0, i1, out)
            }
        }
    };
}

isa_entries!(e_scalar, kern::Scalar);
#[cfg(target_arch = "x86_64")]
isa_entries!(e_sse41, kern::Sse41, "sse4.1");
#[cfg(target_arch = "x86_64")]
isa_entries!(e_avx2, kern::Avx2, "avx2,fma");
#[cfg(target_arch = "x86_64")]
isa_entries!(e_avxvnni, kern::AvxVnni, "avx2,fma,avxvnni");
#[cfg(target_arch = "x86_64")]
isa_entries!(
    e_avx512,
    kern::Avx512Vnni,
    "avx512f,avx512bw,avx512vl,avx512vnni,avx2,fma"
);
#[cfg(target_arch = "aarch64")]
isa_entries!(e_neon, kern::Neon, "neon");
#[cfg(target_arch = "aarch64")]
isa_entries!(e_neondot, kern::NeonDot, "neon,dotprod");
#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
isa_entries!(e_wasm, kern::Wasm);

type AssignFn = unsafe fn(&Codebook, &Store, usize, usize, &mut [i32], &mut [u16]);
type TableFn = unsafe fn(&PackedRequest, &Codebook, &mut [i32], &mut [f32]);
type CodesFn = unsafe fn(&[f32], usize, usize, &[u16], &[u32], usize, usize, &mut [f32]);

macro_rules! code_entries {
    ($isa:expr, $($pat:pat => $md:ident),*) => {
        match $isa {
            $($pat => ($md::assign as AssignFn, $md::table as TableFn, $md::codes as CodesFn),)*
            _ => (e_scalar::assign as AssignFn, e_scalar::table as TableFn, e_scalar::codes as CodesFn),
        }
    };
}

fn code_fns(isa: Isa) -> (AssignFn, TableFn, CodesFn) {
    #[cfg(target_arch = "x86_64")]
    {
        code_entries!(isa, Isa::Sse41 => e_sse41, Isa::Avx2 => e_avx2, Isa::AvxVnni => e_avxvnni,
            Isa::Avx512Vnni => e_avx512)
    }
    #[cfg(target_arch = "aarch64")]
    {
        code_entries!(isa, Isa::Neon => e_neon, Isa::NeonDot => e_neondot)
    }
    #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
    {
        code_entries!(isa, Isa::Wasm => e_wasm)
    }
    #[cfg(not(any(
        target_arch = "x86_64",
        target_arch = "aarch64",
        all(target_arch = "wasm32", target_feature = "simd128")
    )))]
    {
        code_entries!(isa,)
    }
}

fn entries(isa: Isa) -> (LinkFn, RecFn, MaxSimFn) {
    match isa {
        #[cfg(target_arch = "x86_64")]
        Isa::Sse41 => (e_sse41::link, e_sse41::rec, e_sse41::maxsim),
        #[cfg(target_arch = "x86_64")]
        Isa::Avx2 => (e_avx2::link, e_avx2::rec, e_avx2::maxsim),
        #[cfg(target_arch = "x86_64")]
        Isa::AvxVnni => (e_avxvnni::link, e_avxvnni::rec, e_avxvnni::maxsim),
        #[cfg(target_arch = "x86_64")]
        Isa::Avx512Vnni => (e_avx512::link, e_avx512::rec, e_avx512::maxsim),
        #[cfg(target_arch = "aarch64")]
        Isa::Neon => (e_neon::link, e_neon::rec, e_neon::maxsim),
        #[cfg(target_arch = "aarch64")]
        Isa::NeonDot => (e_neondot::link, e_neondot::rec, e_neondot::maxsim),
        #[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
        Isa::Wasm => (e_wasm::link, e_wasm::rec, e_wasm::maxsim),
        _ => (e_scalar::link, e_scalar::rec, e_scalar::maxsim),
    }
}

// ------------------------------------------------------------------------------------------------ threading

struct SyncPtr<T>(*mut T);
unsafe impl<T> Sync for SyncPtr<T> {}
unsafe impl<T> Send for SyncPtr<T> {}
impl<T> SyncPtr<T> {
    fn get(&self) -> *mut T {
        self.0
    }
}

pub fn resolve_threads(threads: usize, tasks: usize) -> usize {
    let t = if threads == 0 {
        std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1)
    } else {
        threads
    };
    t.clamp(1, tasks.max(1))
}

/// Runs `f(task, scratch)` for every task on `threads` threads (tasks taken in order from a shared counter).
fn par_for(m: &Model, tasks: usize, threads: usize, f: impl Fn(usize, &mut Scratch) + Sync) {
    let threads = resolve_threads(threads, tasks);
    if threads <= 1 || cfg!(target_arch = "wasm32") {
        let mut s = m.take_scratch();
        for i in 0..tasks {
            f(i, &mut s);
        }
        m.put_scratch(s);
        return;
    }
    let next = AtomicUsize::new(0);
    std::thread::scope(|sc| {
        for _ in 0..threads {
            sc.spawn(|| {
                let mut s = m.take_scratch();
                loop {
                    let i = next.fetch_add(1, Ordering::Relaxed);
                    if i >= tasks {
                        break;
                    }
                    f(i, &mut s);
                }
                m.put_scratch(s);
            });
        }
    });
}

// ------------------------------------------------------------------------------------------------ public API

fn check_bags(m: &Model, ids: &[u32], bag_off: &[u32], t0: usize, t1: usize) -> Result<(), String> {
    for t in t0..t1 {
        let (a, b) = (bag_off[t] as usize, bag_off[t + 1] as usize);
        if a > b || b > ids.len() {
            return Err(format!("bag offsets out of order or out of range at token {t}"));
        }
    }
    if let Some(&bad) = ids[bag_off[t0] as usize..bag_off[t1] as usize]
        .iter()
        .find(|&&i| i as usize >= m.h.buckets)
    {
        return Err(format!("hash id {bad} >= buckets {}", m.h.buckets));
    }
    Ok(())
}

fn check_seqs(seq_off: &[u32], bag_off: &[u32], maxlen: usize) -> Result<usize, String> {
    if seq_off.is_empty() || *seq_off.last().unwrap() as usize + 1 > bag_off.len() {
        return Err("sequence offsets out of range".into());
    }
    for w in seq_off.windows(2) {
        let n = w[1] as i64 - w[0] as i64;
        if n < 1 || n as usize > maxlen {
            return Err(format!("sequence length {n} outside 1..={maxlen}"));
        }
    }
    Ok(seq_off.len() - 1)
}

impl Model {
    fn need(&self, k: Kind) -> Result<(), String> {
        if self.kind != k {
            return Err(format!("this is a {:?} model", self.kind));
        }
        Ok(())
    }

    /// Linker logits for `n` sequences: sequence i is tokens `seq_off[i]..seq_off[i+1]`, token t has hash ids
    /// `ids[bag_off[t]..bag_off[t+1]]` and segment `seg[t]`. Each sequence is processed at its own length.
    pub fn link_logits(
        &self,
        ids: &[u32],
        bag_off: &[u32],
        seq_off: &[u32],
        seg: &[u8],
        threads: usize,
        out: &mut [f32],
    ) -> Result<(), String> {
        self.need(Kind::Linker)?;
        let n = check_seqs(seq_off, bag_off, self.h.maxlen)?;
        let nt = seq_off[n] as usize;
        if out.len() < n || seg.len() < nt {
            return Err("output or segment array too short".into());
        }
        check_bags(self, ids, bag_off, seq_off[0] as usize, nt)?;
        if seg[seq_off[0] as usize..nt].iter().any(|&s| s as usize >= self.h.n_seg) {
            return Err("segment id out of range".into());
        }
        let (link, _, _) = entries(self.isa);
        let o = SyncPtr(out.as_mut_ptr());
        par_for(self, n, threads, |i, s| {
            let (a, b) = (seq_off[i] as usize, seq_off[i + 1] as usize);
            let q = LinkSeq {
                pre: &[],
                ids,
                bag_off: &bag_off[a..=b],
                seg: &seg[a..b],
            };
            unsafe { *o.get().add(i) = link(self, &q, s) };
        });
        Ok(())
    }

    /// Linker logits for one request against many items: pair i is the prefix (segment 0) followed by item i's
    /// tokens (segment 1), cut to `maxlen`, exactly as `encode()` builds it. The prefix rows are embedded once.
    #[allow(clippy::too_many_arguments)]
    pub fn link_logits_request(
        &self,
        pre_ids: &[u32],
        pre_bag_off: &[u32],
        ids: &[u32],
        bag_off: &[u32],
        item_off: &[u32],
        threads: usize,
        out: &mut [f32],
    ) -> Result<(), String> {
        self.need(Kind::Linker)?;
        let p = pre_bag_off.len().saturating_sub(1);
        if p == 0 || p > self.h.maxlen {
            return Err(format!("prefix length {p} outside 1..={}", self.h.maxlen));
        }
        check_bags(self, pre_ids, pre_bag_off, 0, p)?;
        if item_off.is_empty() || *item_off.last().unwrap() as usize + 1 > bag_off.len() {
            return Err("item offsets out of range".into());
        }
        let n = item_off.len() - 1;
        if out.len() < n || item_off.windows(2).any(|w| w[1] < w[0]) {
            return Err("item offsets out of order or output too short".into());
        }
        check_bags(self, ids, bag_off, item_off[0] as usize, item_off[n] as usize)?;
        let d = self.h.dim;
        let mut pre = vec![0f32; p * d];
        link_embed_prefix(self, pre_ids, pre_bag_off, &mut pre);
        let ones = vec![1u8; self.h.maxlen];
        let (link, _, _) = entries(self.isa);
        let o = SyncPtr(out.as_mut_ptr());
        par_for(self, n, threads, |i, s| {
            let a = item_off[i] as usize;
            let b = (item_off[i + 1] as usize).min(a + self.h.maxlen - p);
            let q = LinkSeq {
                pre: &pre,
                ids,
                bag_off: &bag_off[a..=b],
                seg: &ones[..b - a],
            };
            unsafe { *o.get().add(i) = link(self, &q, s) };
        });
        Ok(())
    }

    fn check_rec(
        &self,
        ids: &[u32],
        bag_off: &[u32],
        seq_off: &[u32],
        typ: &[u8],
        ident: &[i64],
    ) -> Result<usize, String> {
        self.need(Kind::Recall)?;
        let n = check_seqs(seq_off, bag_off, self.h.maxlen)?;
        let nt = seq_off[n] as usize;
        if typ.len() < nt || ident.len() < nt {
            return Err("type or identity array too short".into());
        }
        check_bags(self, ids, bag_off, seq_off[0] as usize, nt)?;
        if typ[seq_off[0] as usize..nt]
            .iter()
            .any(|&t| t as usize >= self.h.n_types)
        {
            return Err("type id out of range".into());
        }
        Ok(n)
    }

    /// Recall: unit float vectors (n_tokens x D) for each sequence, written at its token offset.
    #[allow(clippy::too_many_arguments)]
    pub fn rec_encode(
        &self,
        ids: &[u32],
        bag_off: &[u32],
        seq_off: &[u32],
        typ: &[u8],
        ident: &[i64],
        side: usize,
        threads: usize,
        out: &mut [f32],
    ) -> Result<(), String> {
        let n = self.check_rec(ids, bag_off, seq_off, typ, ident)?;
        let d = self.h.dim;
        let t0 = seq_off[0] as usize;
        if side >= self.h.n_seg || out.len() < (seq_off[n] as usize - t0) * d {
            return Err("side out of range or output too short".into());
        }
        let (_, rec, _) = entries(self.isa);
        let o = SyncPtr(out.as_mut_ptr());
        par_for(self, n, threads, |i, s| {
            let (a, b) = (seq_off[i] as usize, seq_off[i + 1] as usize);
            let q = RecSeq {
                ids,
                bag_off: &bag_off[a..=b],
                typ: &typ[a..b],
                ident: &ident[a..b],
                side,
            };
            let dst = unsafe { std::slice::from_raw_parts_mut(o.get().add((a - t0) * d), (b - a) * d) };
            unsafe { rec(self, &q, s, dst) };
        });
        Ok(())
    }

    /// Recall, for storage: each token's unit vector as s8 with one scale (what the store holds per item).
    #[allow(clippy::too_many_arguments)]
    pub fn rec_encode_items(
        &self,
        ids: &[u32],
        bag_off: &[u32],
        seq_off: &[u32],
        typ: &[u8],
        ident: &[i64],
        threads: usize,
        vecs: &mut [i8],
        scales: &mut [f32],
    ) -> Result<(), String> {
        let n = self.check_rec(ids, bag_off, seq_off, typ, ident)?;
        let d = self.h.dim;
        let t0 = seq_off[0] as usize;
        let nt = seq_off[n] as usize - t0;
        if vecs.len() < nt * d || scales.len() < nt {
            return Err("output arrays too short".into());
        }
        let (_, rec, _) = entries(self.isa);
        let (ov, os) = (SyncPtr(vecs.as_mut_ptr()), SyncPtr(scales.as_mut_ptr()));
        par_for(self, n, threads, |i, s| {
            let (a, b) = (seq_off[i] as usize, seq_off[i + 1] as usize);
            let q = RecSeq {
                ids,
                bag_off: &bag_off[a..=b],
                typ: &typ[a..b],
                ident: &ident[a..b],
                side: 1,
            };
            let mut tmp = std::mem::take(&mut s.vout);
            unsafe { rec(self, &q, s, &mut tmp[..(b - a) * d]) };
            for t in 0..b - a {
                let dst = unsafe { std::slice::from_raw_parts_mut(ov.get().add((a - t0 + t) * d), d) };
                unsafe { *os.get().add(a - t0 + t) = kern::quant_s8(&tmp[t * d..(t + 1) * d], dst) };
            }
            s.vout = tmp;
        });
        Ok(())
    }

    /// Compressed store: the nearest centroid of every token of `st` (codes has one entry per token).
    pub fn assign_codes(&self, st: &Store, threads: usize, codes: &mut [u16]) -> Result<(), String> {
        let cb = self.codebook.as_ref().ok_or("this model file has no codebook")?;
        let d = self.h.dim;
        let nt = st.scales.len();
        if st.vecs.len() < nt * d || codes.len() < nt {
            return Err("store or codes array too short".into());
        }
        let (assign, _, _) = code_fns(self.isa);
        let threads = resolve_threads(threads, nt.div_ceil(256));
        let per = nt.div_ceil(threads.max(1)).max(1);
        let o = SyncPtr(codes.as_mut_ptr());
        let run = |c: usize| {
            let (t0, t1) = (c * per, ((c + 1) * per).min(nt));
            if t0 >= t1 {
                return;
            }
            let mut acc = vec![0i32; MR_MAX * cb.packed.nb * 16];
            let dst = unsafe { std::slice::from_raw_parts_mut(o.get().add(t0), t1 - t0) };
            unsafe { assign(cb, st, t0, t1, &mut acc, dst) };
        };
        let parts = nt.div_ceil(per);
        if parts <= 1 || cfg!(target_arch = "wasm32") {
            (0..parts).for_each(run);
        } else {
            std::thread::scope(|sc| {
                for c in 0..parts {
                    let run = &run;
                    sc.spawn(move || run(c));
                }
            });
        }
        Ok(())
    }

    /// MaxSim of one request (unit float vectors, tq x D) against every item of a code store.
    pub fn maxsim_codes(
        &self,
        req: &[f32],
        codes: &[u16],
        offs: &[u32],
        threads: usize,
        out: &mut [f32],
    ) -> Result<(), String> {
        let cb = self.codebook.as_ref().ok_or("this model file has no codebook")?;
        let d = self.h.dim;
        if req.is_empty() || req.len() % d != 0 || req.len() / d > 4096 || offs.is_empty() {
            return Err("request must be 1..=4096 rows of dim floats; offsets need n_items + 1 entries".into());
        }
        let n = offs.len() - 1;
        let nt = *offs.last().unwrap() as usize;
        if out.len() < n || codes.len() < nt || offs.windows(2).any(|w| w[1] < w[0]) {
            return Err("codes or output too short, or offsets out of order".into());
        }
        if codes[..nt].iter().any(|&c| c as usize >= cb.k) {
            return Err("code out of range for this codebook".into());
        }
        let rq = PackedRequest::new(req, d);
        let w = rq.nb * 16;
        let (_, table_fn, codes_fn) = code_fns(self.isa);
        let mut table = vec![0f32; cb.k * w];
        let mut acc = vec![0i32; MR_MAX * w];
        unsafe { table_fn(&rq, cb, &mut acc, &mut table) };
        let threads = resolve_threads(threads, n.div_ceil(512));
        let per = nt.div_ceil(threads.max(1)).max(1);
        let mut cuts = vec![0usize];
        for i in 0..n {
            if offs[i + 1] as usize >= per * cuts.len() && cuts.len() < threads {
                cuts.push(i + 1);
            }
        }
        cuts.push(n);
        cuts.dedup();
        let o = SyncPtr(out.as_mut_ptr());
        let (table, tq) = (&table, rq.tq);
        let run = |c: usize| {
            let (i0, i1) = (cuts[c], cuts[c + 1]);
            let dst = unsafe { std::slice::from_raw_parts_mut(o.get().add(i0), i1 - i0) };
            unsafe { codes_fn(table, w, tq, codes, offs, i0, i1, dst) };
        };
        if cuts.len() <= 2 || cfg!(target_arch = "wasm32") {
            (0..cuts.len() - 1).for_each(run);
        } else {
            std::thread::scope(|sc| {
                for c in 0..cuts.len() - 1 {
                    let run = &run;
                    sc.spawn(move || run(c));
                }
            });
        }
        Ok(())
    }

    /// MaxSim of one request (unit float vectors, tq x D) against every item of the store.
    pub fn maxsim_all(&self, req: &[f32], store: &Store, threads: usize, out: &mut [f32]) -> Result<(), String> {
        maxsim_all(self.isa, self.h.dim, req, store, threads, out)
    }
}

/// MaxSim of one request against every item of a store (no model needed beyond the dimension).
pub fn maxsim_all(
    isa: Isa,
    dim: usize,
    req: &[f32],
    st: &Store,
    threads: usize,
    out: &mut [f32],
) -> Result<(), String> {
    if dim == 0 || dim % 16 != 0 || req.is_empty() || req.len() % dim != 0 || req.len() / dim > 4096 {
        return Err("request must be 1..=4096 rows of dim (a multiple of 16) floats".into());
    }
    if st.offs.is_empty() {
        return Err("item offsets must have n_items + 1 entries".into());
    }
    let n = st.offs.len() - 1;
    let nt = *st.offs.last().unwrap() as usize;
    if out.len() < n || st.offs.windows(2).any(|w| w[1] < w[0]) || st.vecs.len() < nt * dim || st.scales.len() < nt {
        return Err("store arrays too short or item offsets out of order".into());
    }
    let rq = PackedRequest::new(req, dim);
    let (_, _, ms) = entries(isa);
    let threads = resolve_threads(threads, n.div_ceil(64));
    // Contiguous item ranges with about equal token counts.
    let per = nt.div_ceil(threads).max(1);
    let mut cuts = vec![0usize];
    for i in 0..n {
        if st.offs[i + 1] as usize >= per * cuts.len() && cuts.len() < threads {
            cuts.push(i + 1);
        }
    }
    cuts.push(n);
    cuts.dedup();
    let o = SyncPtr(out.as_mut_ptr());
    let accn = MR_MAX * rq.nb * 16;
    let run = |c: usize| {
        let (i0, i1) = (cuts[c], cuts[c + 1]);
        let mut acc = vec![0i32; accn];
        let dst = unsafe { std::slice::from_raw_parts_mut(o.get().add(i0), i1 - i0) };
        unsafe { ms(&rq, st, i0, i1, &mut acc, dst) };
    };
    if cuts.len() <= 2 || cfg!(target_arch = "wasm32") {
        for c in 0..cuts.len() - 1 {
            run(c);
        }
    } else {
        std::thread::scope(|sc| {
            for c in 0..cuts.len() - 1 {
                let run = &run;
                sc.spawn(move || run(c));
            }
        });
    }
    Ok(())
}

/// Keeps each item's distinct codes, sorted, in place. Returns the new total; `offs` is rewritten.
pub fn compact_codes(codes: &mut [u16], offs: &mut [u32]) -> usize {
    let mut w = 0usize;
    let mut start = offs[0] as usize;
    for i in 0..offs.len() - 1 {
        let (a, b) = (start, offs[i + 1] as usize);
        start = b;
        let mut item: Vec<u16> = codes[a..b].to_vec();
        item.sort_unstable();
        item.dedup();
        offs[i] = w as u32;
        codes[w..w + item.len()].copy_from_slice(&item);
        w += item.len();
    }
    *offs.last_mut().unwrap() = w as u32;
    w
}

#[cfg(test)]
mod tests {
    use super::*;

    fn unit_rows(n: usize, d: usize, seed: u32) -> Vec<f32> {
        let mut raw = vec![0u32; n * d];
        for (i, r) in raw.chunks_mut(d).enumerate() {
            crate::ident::mt19937(seed * 1000 + i as u32, r); // d <= 227 per call
        }
        let mut v: Vec<f32> = raw.iter().map(|&x| x as f32 / u32::MAX as f32 - 0.5).collect();
        for r in v.chunks_mut(d) {
            let n = r.iter().map(|x| x * x).sum::<f32>().sqrt();
            r.iter_mut().for_each(|x| *x /= n);
        }
        v
    }

    #[test]
    fn codes_match_brute_force() {
        let (d, k) = (32, 48);
        let c = unit_rows(k, d, 1);
        let cb = Codebook::new(&c, d);
        for isa in [Isa::Scalar, Isa::detect()] {
            let (assign, table, codes_fn) = code_fns(isa);
            // A store holding the centroids themselves: each token's code is its own index.
            let mut q = vec![0i8; k * d];
            let s: Vec<f32> = (0..k)
                .map(|i| kern::quant_s8(&c[i * d..(i + 1) * d], &mut q[i * d..(i + 1) * d]))
                .collect();
            let st = Store {
                vecs: &q,
                scales: &s,
                offs: &[],
            };
            let mut codes = vec![0u16; k];
            let mut acc = vec![0i32; MR_MAX * cb.packed.nb * 16];
            unsafe { assign(&cb, &st, 0, k, &mut acc, &mut codes) };
            assert!(
                codes.iter().enumerate().all(|(i, &c)| c as usize == i),
                "{isa:?}: {codes:?}"
            );
            // MaxSim from the table equals the float MaxSim over the items' centroids.
            let req = unit_rows(5, d, 2);
            let rq = PackedRequest::new(&req, d);
            let w = rq.nb * 16;
            let mut tab = vec![0f32; k * w];
            let mut acc = vec![0i32; MR_MAX * w];
            unsafe { table(&rq, &cb, &mut acc, &mut tab) };
            let item_codes: Vec<u16> = vec![3, 7, 40, 1, 2, 47];
            let offs = [0u32, 3, 3, 6];
            let mut out = [0f32; 3];
            unsafe { codes_fn(&tab, w, 5, &item_codes, &offs, 0, 3, &mut out) };
            for (i, (a, b)) in [(0usize, 3usize), (3, 3), (3, 6)].iter().enumerate() {
                let want: f32 = if a == b {
                    0.0
                } else {
                    (0..5)
                        .map(|j| {
                            item_codes[*a..*b]
                                .iter()
                                .map(|&cc| (0..d).map(|x| req[j * d + x] * c[cc as usize * d + x]).sum::<f32>())
                                .fold(f32::NEG_INFINITY, f32::max)
                        })
                        .sum()
                };
                assert!((out[i] - want).abs() < 0.05, "{isa:?} item {i}: {} vs {want}", out[i]);
            }
        }
    }

    #[test]
    fn compact_keeps_distinct_sorted_codes() {
        let mut codes = vec![5u16, 1, 5, 9, 2, 2, 2];
        let mut offs = vec![0u32, 4, 4, 7];
        let n = compact_codes(&mut codes, &mut offs);
        assert_eq!(n, 4);
        assert_eq!(&codes[..n], &[1, 5, 9, 2]);
        assert_eq!(offs, vec![0, 3, 3, 4]);
    }
}
