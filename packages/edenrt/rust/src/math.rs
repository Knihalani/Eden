//! Float routines. All `#[inline(always)]` and written so that LLVM vectorises them for the target features of the
//! entry point they are inlined into: fixed-width lane arrays for reductions, no branches in element-wise maps.

use crate::kern::Kern;

const LANES: usize = 16;

#[inline(always)]
pub fn sum<K: Kern>(x: &[f32]) -> f32 {
    let mut acc = [0f32; LANES];
    let ch = x.chunks_exact(LANES);
    let rem = ch.remainder();
    for c in ch {
        for l in 0..LANES {
            acc[l] += c[l];
        }
    }
    let mut s = 0f32;
    for v in rem {
        s += v;
    }
    s + acc.iter().sum::<f32>()
}

#[inline(always)]
pub fn dot<K: Kern>(a: &[f32], b: &[f32]) -> f32 {
    let mut acc = [0f32; LANES];
    let n = a.len().min(b.len());
    let (a, b) = (&a[..n], &b[..n]);
    let full = n / LANES * LANES;
    for i in (0..full).step_by(LANES) {
        for l in 0..LANES {
            acc[l] = K::fma(a[i + l], b[i + l], acc[l]);
        }
    }
    let mut s = 0f32;
    for i in full..n {
        s += a[i] * b[i];
    }
    s + acc.iter().sum::<f32>()
}

/// LayerNorm of one row (biased variance, eps 1e-5, as torch.nn.LayerNorm).
#[inline(always)]
pub fn layernorm<K: Kern>(x: &[f32], g: &[f32], b: &[f32], out: &mut [f32]) {
    let n = x.len();
    let mean = sum::<K>(x) / n as f32;
    let mut acc = [0f32; LANES];
    let ch = x.chunks_exact(LANES);
    let rem = ch.remainder();
    for c in ch {
        for l in 0..LANES {
            let d = c[l] - mean;
            acc[l] = K::fma(d, d, acc[l]);
        }
    }
    let mut v = 0f32;
    for x in rem {
        v += (x - mean) * (x - mean);
    }
    let var = (v + acc.iter().sum::<f32>()) / n as f32;
    let rstd = 1.0 / (var + 1e-5).sqrt();
    for i in 0..n {
        out[i] = K::fma((x[i] - mean) * rstd, g[i], b[i]);
    }
}

/// erf(x) for f32: Eigen's rational approximation x * P(x^2) / Q(x^2) on [-4, 4] (max abs error 4.2e-7 against
/// libm over [-6, 6]).
#[inline(always)]
pub fn erf<K: Kern>(x: f32) -> f32 {
    let x = x.clamp(-4.0, 4.0);
    let x2 = x * x;
    let mut p = -2.726_142_3e-10f32;
    p = K::fma(p, x2, 2.770_681_4e-08);
    p = K::fma(p, x2, -2.101_024e-06);
    p = K::fma(p, x2, -5.692_506_4e-05);
    p = K::fma(p, x2, -7.349_906_3e-04);
    p = K::fma(p, x2, -2.954_600e-03);
    p = K::fma(p, x2, -1.609_603_3e-02);
    let mut q = -1.456_607_2e-05f32;
    q = K::fma(q, x2, -2.133_740_6e-04);
    q = K::fma(q, x2, -1.682_827e-03);
    q = K::fma(q, x2, -7.373_329e-03);
    q = K::fma(q, x2, -1.426_474e-02);
    x * p / q
}

/// Exact GELU (torch's default): 0.5 x (1 + erf(x / sqrt 2)).
#[inline(always)]
pub fn gelu<K: Kern>(x: f32) -> f32 {
    0.5 * x * (1.0 + erf::<K>(x * std::f32::consts::FRAC_1_SQRT_2))
}

/// exp(x) for f32 (Cephes expf: range reduction by ln 2, degree-6 polynomial; ~1 ulp). Branch-free and without
/// float-to-int conversion (2^n is built by adding n to the bit pattern of 2^23 + 127), so loops of it vectorise.
#[inline(always)]
pub fn exp<K: Kern>(x: f32) -> f32 {
    let x = x.clamp(-87.0, 88.0);
    let n = K::fma(x, std::f32::consts::LOG2_E, 0.5).floor();
    let r = K::fma(n, -0.693_359_4, x);
    let r = K::fma(n, 2.121_944_4e-4, r);
    let mut p = 1.987_569_1e-4f32;
    p = K::fma(p, r, 1.398_199_9e-3);
    p = K::fma(p, r, 8.333_452e-3);
    p = K::fma(p, r, 4.166_579_6e-2);
    p = K::fma(p, r, 1.666_666_5e-1);
    p = K::fma(p, r, 5.000_000_1e-1);
    let p = K::fma(p * r, r, r) + 1.0;
    // n + 127 in [1, 254] lands in the low mantissa bits of 8388608.0 + 127 + n.
    let e = ((n + 8_388_735.0).to_bits() & 0x00ff) << 23;
    p * f32::from_bits(e)
}

/// In-place softmax over `s`.
#[inline(always)]
pub fn softmax<K: Kern>(s: &mut [f32]) {
    let mut mx = [f32::NEG_INFINITY; LANES];
    let ch = s.chunks_exact(LANES);
    let rem = ch.remainder();
    for c in ch {
        for l in 0..LANES {
            mx[l] = if c[l] > mx[l] { c[l] } else { mx[l] };
        }
    }
    let mut m = f32::NEG_INFINITY;
    for &v in rem.iter().chain(mx.iter()) {
        m = if v > m { v } else { m };
    }
    let mut acc = [0f32; LANES];
    let mut ch = s.chunks_exact_mut(LANES);
    for c in &mut ch {
        for l in 0..LANES {
            c[l] = exp::<K>(c[l] - m);
            acc[l] += c[l];
        }
    }
    let mut tot = 0f32;
    for v in ch.into_remainder() {
        *v = exp::<K>(*v - m);
        tot += *v;
    }
    let inv = 1.0 / (tot + acc.iter().sum::<f32>());
    for v in s.iter_mut() {
        *v *= inv;
    }
}

/// One attention head, exact softmax, no mask (sequences are processed at their true length).
///
/// `q` rows (stride `qs`) for the `nq` queries, `k`/`v` rows (stride `kvs`) for `n` keys; the head occupies `hd`
/// columns starting at each pointer. Writes `nq` rows of `hd` values to `out` (stride `os`). `q` is already scaled
/// by 1/sqrt(hd). `kt` is scratch of `hd * round_up(n, 16)` floats, `s` scratch of `8 * round_up(n, 16)` floats.
///
/// # Safety
/// The slices cover the rows and columns named above; `hd % 16 == 0`.
#[inline(always)]
#[allow(clippy::too_many_arguments)]
pub unsafe fn attention_head<K: Kern>(
    q: &[f32],
    qs: usize,
    nq: usize,
    k: &[f32],
    v: &[f32],
    kvs: usize,
    n: usize,
    hd: usize,
    out: &mut [f32],
    os: usize,
    kt: &mut [f32],
    s: &mut [f32],
) {
    let np = n.div_ceil(16) * 16;
    debug_assert!(kt.len() >= hd * np && s.len() >= 8 * np && hd % 16 == 0);
    debug_assert!(q.len() >= (nq - 1) * qs + hd && k.len() >= (n - 1) * kvs + hd && v.len() >= (n - 1) * kvs + hd);
    debug_assert!(out.len() >= (nq - 1) * os + hd);
    // K transposed: kt[d][j], zero-padded to np columns.
    let ktp = kt.as_mut_ptr();
    for j in 0..n {
        let kr = k.as_ptr().add(j * kvs);
        for d in 0..hd {
            *ktp.add(d * np + j) = *kr.add(d);
        }
    }
    for d in 0..hd {
        for j in n..np {
            *ktp.add(d * np + j) = 0.0;
        }
    }
    let mut i0 = 0;
    while i0 < nq {
        let r = (nq - i0).min(K::ATT_ROWS);
        match r {
            8 => rows::<K, 8>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            7 => rows::<K, 7>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            6 => rows::<K, 6>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            5 => rows::<K, 5>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            4 => rows::<K, 4>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            3 => rows::<K, 3>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            2 => rows::<K, 2>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
            _ => rows::<K, 1>(q, qs, i0, v, kvs, n, np, hd, out, os, kt, s),
        }
        i0 += r;
    }
}

#[inline(always)]
#[allow(clippy::too_many_arguments)]
unsafe fn rows<K: Kern, const R: usize>(
    q: &[f32],
    qs: usize,
    i0: usize,
    v: &[f32],
    kvs: usize,
    n: usize,
    np: usize,
    hd: usize,
    out: &mut [f32],
    os: usize,
    kt: &[f32],
    s: &mut [f32],
) {
    let qp = q.as_ptr().add(i0 * qs);
    let ktp = kt.as_ptr();
    let sp = s.as_mut_ptr();
    // Scores: R query rows x 16 keys per register tile.
    for j0 in (0..np).step_by(16) {
        let mut acc = [K::vsplat(0.0); R];
        for d in 0..hd {
            let kv = K::vload(ktp.add(d * np + j0));
            for r in 0..R {
                acc[r] = K::vfma(K::vsplat(*qp.add(r * qs + d)), kv, acc[r]);
            }
        }
        for r in 0..R {
            K::vstore(sp.add(r * np + j0), acc[r]);
        }
    }
    for r in 0..R {
        softmax::<K>(std::slice::from_raw_parts_mut(sp.add(r * np), n));
    }
    // Context: R rows x 16 head columns per tile.
    let vp = v.as_ptr();
    let op = out.as_mut_ptr().add(i0 * os);
    for d0 in (0..hd).step_by(16) {
        let mut acc = [K::vsplat(0.0); R];
        for j in 0..n {
            let vv = K::vload(vp.add(j * kvs + d0));
            for r in 0..R {
                acc[r] = K::vfma(K::vsplat(*sp.add(r * np + j)), vv, acc[r]);
            }
        }
        for r in 0..R {
            K::vstore(op.add(r * os + d0), acc[r]);
        }
    }
}
