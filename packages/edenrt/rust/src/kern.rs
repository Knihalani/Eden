//! Int8 dot-product kernels.
//!
//! One primitive serves every matrix product in the runtime:
//!
//!   out[r][c] = sum_k a[r][k] * W[nb0*16 + c][k]      r < m, c < (nb1 - nb0) * 16
//!
//! `W` is packed at export time in blocks of 16 output rows: byte `((nb * K/4 + kk) * 16 + lane) * 4 + j` holds
//! `W[nb*16 + lane][kk*4 + j]`. One 4-byte group of an activation row is broadcast to every lane and multiplied with
//! 16 output rows at once (AVX-VNNI `vpdpbusd`, AVX-512 VNNI, NEON `sdot`), so no horizontal sums are needed.
//!
//! Activations come in one of two forms:
//!   - prepared: written by `quant_row::<K>` in the layout the kernel wants (`ABYTES` bytes per element);
//!   - raw (`RAW = true`): plain s8 rows (the stored item vectors), converted on the fly.
//!
//! `OFFSET` kernels compute sum((a + 128) * w) because `vpdpbusd` multiplies unsigned by signed bytes; the caller
//! subtracts 128 * sum_k W[n][k] (stored in the file as `*.sum`).

/// The kernel family. Every method is `#[inline(always)]` so that it is compiled with the target features of the
/// `#[target_feature]` entry point it is inlined into (see `model.rs`).
pub trait Kern: 'static {
    const NAME: &'static str;
    /// Activation rows per micro-tile.
    const MR: usize;
    /// Bytes per element of a prepared activation row (1, or 2 for the i16 even/odd layout).
    const ABYTES: usize;
    /// Prepared activations are stored as u8 = s8 + 128.
    const OFFSET: bool;
    /// Query rows per attention register tile (16 keys or head columns wide).
    const ATT_ROWS: usize = 4;
    /// The float FMA used by the float code (plain mul+add where FMA is not guaranteed).
    fn fma(a: f32, b: f32, c: f32) -> f32;
    /// 16 f32 lanes in registers (one zmm, two ymm, four q / v128, or an array for scalar code).
    type V: Copy;
    /// # Safety
    /// `p` is readable / writable for 16 floats.
    unsafe fn vload(p: *const f32) -> Self::V;
    /// # Safety
    /// As `vload`.
    unsafe fn vstore(p: *mut f32, v: Self::V);
    fn vsplat(x: f32) -> Self::V;
    /// a * b + c, lane-wise.
    fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V;
    /// # Safety
    /// `a` holds `m` rows of `astride` bytes with `k` elements each (in the layout named by `RAW`), `w` the packed
    /// matrix with `k` columns and at least `nb1` blocks, `out` `m` rows of `ostride` i32 with room for
    /// `(nb1 - nb0) * 16` values. `m <= MR`, `k % 4 == 0`.
    unsafe fn dot<const RAW: bool>(
        a: *const u8,
        astride: usize,
        m: usize,
        w: *const i8,
        k: usize,
        nb0: usize,
        nb1: usize,
        out: *mut i32,
        ostride: usize,
    );
}

/// Quantises a float row to int8 with one scale (absmax / 127, round half to even) and writes it in `K`'s prepared
/// layout: s8, u8 = s8 + 128 (`OFFSET`), or i16 groups [q0, q2, q1, q3] (`ABYTES == 2`). Returns the scale.
///
/// # Safety
/// `x.len()` is a multiple of 4 and at most 4096; `dst` is writable for `x.len() * K::ABYTES` bytes.
#[inline(always)]
pub unsafe fn quant_row<K: Kern>(x: &[f32], dst: *mut u8) -> f32 {
    let n = x.len();
    let mut mx = [0f32; 16];
    let chunks = x.chunks_exact(16);
    let rem = chunks.remainder();
    for c in chunks {
        for l in 0..16 {
            mx[l] = mx[l].max(c[l].abs());
        }
    }
    let mut amax = 0f32;
    for v in rem {
        amax = amax.max(v.abs());
    }
    for v in mx {
        amax = amax.max(v);
    }
    let inv = if amax > 0.0 { 127.0 / amax } else { 0.0 };
    let mut q = [0i8; 4096];
    let q = &mut q[..n];
    for (o, v) in q.iter_mut().zip(x) {
        // |v * inv| <= 127 up to rounding; the clamp makes the unchecked conversion sound.
        *o = unsafe {
            (v * inv)
                .round_ties_even()
                .clamp(-127.0, 127.0)
                .to_int_unchecked::<i32>()
        } as i8;
    }
    unsafe {
        if K::ABYTES == 2 {
            let d = std::slice::from_raw_parts_mut(dst as *mut i16, n);
            for (dg, qg) in d.chunks_exact_mut(4).zip(q.chunks_exact(4)) {
                dg[0] = qg[0] as i16;
                dg[1] = qg[2] as i16;
                dg[2] = qg[1] as i16;
                dg[3] = qg[3] as i16;
            }
        } else {
            let d = std::slice::from_raw_parts_mut(dst, n);
            let x = if K::OFFSET { 0x80u8 } else { 0 };
            for (o, &v) in d.iter_mut().zip(q.iter()) {
                *o = (v as u8) ^ x;
            }
        }
    }
    amax / 127.0
}

/// Plain s8 quantisation (the stored item vectors and the MaxSim request).
#[inline(always)]
pub fn quant_s8(x: &[f32], dst: &mut [i8]) -> f32 {
    let mut amax = 0f32;
    for v in x {
        amax = amax.max(v.abs());
    }
    let inv = if amax > 0.0 { 127.0 / amax } else { 0.0 };
    for (d, v) in dst.iter_mut().zip(x) {
        *d = (v * inv).round_ties_even().clamp(-127.0, 127.0) as i8;
    }
    amax / 127.0
}

// ------------------------------------------------------------------------------------------------ scalar

pub struct Scalar;

impl Kern for Scalar {
    const NAME: &'static str = "scalar";
    const MR: usize = 4;
    const ABYTES: usize = 1;
    const OFFSET: bool = false;
    #[inline(always)]
    fn fma(a: f32, b: f32, c: f32) -> f32 {
        a * b + c
    }
    type V = [f32; 16];
    #[inline(always)]
    unsafe fn vload(p: *const f32) -> Self::V {
        (p as *const [f32; 16]).read_unaligned()
    }
    #[inline(always)]
    unsafe fn vstore(p: *mut f32, v: Self::V) {
        (p as *mut [f32; 16]).write_unaligned(v)
    }
    #[inline(always)]
    fn vsplat(x: f32) -> Self::V {
        [x; 16]
    }
    #[inline(always)]
    fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
        let mut o = c;
        for l in 0..16 {
            o[l] = a[l] * b[l] + c[l];
        }
        o
    }
    #[inline(always)]
    unsafe fn dot<const RAW: bool>(
        a: *const u8,
        astride: usize,
        m: usize,
        w: *const i8,
        k: usize,
        nb0: usize,
        nb1: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        // 64 independent lanes per 4-column group (lane i: output i / 4, column i % 4), summed by 4 at the end:
        // contiguous and branch-free, so it auto-vectorises on any target with SIMD.
        for r in 0..m {
            let ar = a.add(r * astride) as *const i8;
            for nb in nb0..nb1 {
                let wb = w.add(nb * k * 16);
                let mut acc = [0i32; 64];
                for kk in 0..k / 4 {
                    let a4 = [
                        *ar.add(kk * 4) as i16,
                        *ar.add(kk * 4 + 1) as i16,
                        *ar.add(kk * 4 + 2) as i16,
                        *ar.add(kk * 4 + 3) as i16,
                    ];
                    let wg = &*(wb.add(kk * 64) as *const [i8; 64]);
                    // |a * w| <= 127 * 127 fits in i16 (16-bit multiplies vectorise on every SIMD ISA).
                    for l in 0..16 {
                        acc[4 * l] += (a4[0] * wg[4 * l] as i16) as i32;
                        acc[4 * l + 1] += (a4[1] * wg[4 * l + 1] as i16) as i32;
                        acc[4 * l + 2] += (a4[2] * wg[4 * l + 2] as i16) as i32;
                        acc[4 * l + 3] += (a4[3] * wg[4 * l + 3] as i16) as i32;
                    }
                }
                let o = out.add(r * ostride + (nb - nb0) * 16);
                for l in 0..16 {
                    *o.add(l) = acc[4 * l] + acc[4 * l + 1] + acc[4 * l + 2] + acc[4 * l + 3];
                }
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ x86_64

#[cfg(target_arch = "x86_64")]
pub use x86::*;

#[cfg(target_arch = "x86_64")]
mod x86 {
    use super::Kern;
    use std::arch::x86_64::*;

    #[inline(always)]
    unsafe fn bcast(p: *const u8) -> __m256i {
        _mm256_set1_epi32((p as *const i32).read_unaligned())
    }

    /// SSE4.1 (x86 CPUs without AVX2, e.g. Atom / Celeron / Pentium Silver): `pmaddwd` on the same even/odd i16 split
    /// as `Avx2`, 128 bits wide, 2 rows x 16 outputs per tile.
    pub struct Sse41;

    #[inline(always)]
    unsafe fn sse_tile<const M: usize, const RAW: bool>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let mut acc = [[_mm_setzero_si128(); 4]; M];
        for kk in 0..k4 {
            let mut we = [_mm_setzero_si128(); 4];
            let mut wo = [_mm_setzero_si128(); 4];
            for q in 0..4 {
                let w = _mm_loadu_si128(wb.add(kk * 64 + q * 16) as *const __m128i);
                we[q] = _mm_srai_epi16::<8>(_mm_slli_epi16::<8>(w));
                wo[q] = _mm_srai_epi16::<8>(w);
            }
            for r in 0..M {
                let (be, bo) = if RAW {
                    let b = _mm_set1_epi32((a.add(r * astride + kk * 4) as *const i32).read_unaligned());
                    (_mm_srai_epi16::<8>(_mm_slli_epi16::<8>(b)), _mm_srai_epi16::<8>(b))
                } else {
                    let p = a.add(r * astride + kk * 8) as *const i32;
                    (
                        _mm_set1_epi32(p.read_unaligned()),
                        _mm_set1_epi32(p.add(1).read_unaligned()),
                    )
                };
                for q in 0..4 {
                    acc[r][q] = _mm_add_epi32(
                        acc[r][q],
                        _mm_add_epi32(_mm_madd_epi16(we[q], be), _mm_madd_epi16(wo[q], bo)),
                    );
                }
            }
        }
        for r in 0..M {
            for q in 0..4 {
                _mm_storeu_si128(out.add(r * ostride + q * 4) as *mut __m128i, acc[r][q]);
            }
        }
    }

    impl Kern for Sse41 {
        const NAME: &'static str = "sse4.1";
        const MR: usize = 2;
        const ABYTES: usize = 2;
        const OFFSET: bool = false;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a * b + c
        }
        type V = [__m128; 4];
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            [
                _mm_loadu_ps(p),
                _mm_loadu_ps(p.add(4)),
                _mm_loadu_ps(p.add(8)),
                _mm_loadu_ps(p.add(12)),
            ]
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            for (i, x) in v.iter().enumerate() {
                _mm_storeu_ps(p.add(4 * i), *x);
            }
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            unsafe { [_mm_set1_ps(x); 4] }
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            unsafe {
                let mut o = c;
                for i in 0..4 {
                    o[i] = _mm_add_ps(_mm_mul_ps(a[i], b[i]), c[i]);
                }
                o
            }
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            let mut r = 0;
            while r < m {
                let mm = (m - r).min(2);
                for nb in nb0..nb1 {
                    let wb = w.add(nb * k * 16);
                    let o = out.add(r * ostride + (nb - nb0) * 16);
                    let ar = a.add(r * astride);
                    if mm == 2 {
                        sse_tile::<2, RAW>(ar, astride, wb, k / 4, o, ostride);
                    } else {
                        sse_tile::<1, RAW>(ar, astride, wb, k / 4, o, ostride);
                    }
                }
                r += mm;
            }
        }
    }

    /// AVX2 without VNNI: i16 multiply-add (`vpmaddwd`), exact (no saturation). Weights are split into even/odd k
    /// with two shifts; prepared activations are stored as i16 pairs [even k][odd k] so one broadcast each.
    pub struct Avx2;

    #[inline(always)]
    unsafe fn avx2_tile<const M: usize, const RAW: bool>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let mut acc0 = [_mm256_setzero_si256(); M];
        let mut acc1 = [_mm256_setzero_si256(); M];
        for kk in 0..k4 {
            let w0 = _mm256_loadu_si256(wb.add(kk * 64) as *const __m256i);
            let w1 = _mm256_loadu_si256(wb.add(kk * 64 + 32) as *const __m256i);
            let w0e = _mm256_srai_epi16::<8>(_mm256_slli_epi16::<8>(w0));
            let w0o = _mm256_srai_epi16::<8>(w0);
            let w1e = _mm256_srai_epi16::<8>(_mm256_slli_epi16::<8>(w1));
            let w1o = _mm256_srai_epi16::<8>(w1);
            for r in 0..M {
                let (be, bo) = if RAW {
                    let b = bcast(a.add(r * astride + kk * 4));
                    (
                        _mm256_srai_epi16::<8>(_mm256_slli_epi16::<8>(b)),
                        _mm256_srai_epi16::<8>(b),
                    )
                } else {
                    let p = a.add(r * astride + kk * 8);
                    (bcast(p), bcast(p.add(4)))
                };
                acc0[r] = _mm256_add_epi32(
                    acc0[r],
                    _mm256_add_epi32(_mm256_madd_epi16(w0e, be), _mm256_madd_epi16(w0o, bo)),
                );
                acc1[r] = _mm256_add_epi32(
                    acc1[r],
                    _mm256_add_epi32(_mm256_madd_epi16(w1e, be), _mm256_madd_epi16(w1o, bo)),
                );
            }
        }
        for r in 0..M {
            _mm256_storeu_si256(out.add(r * ostride) as *mut __m256i, acc0[r]);
            _mm256_storeu_si256(out.add(r * ostride + 8) as *mut __m256i, acc1[r]);
        }
    }

    impl Kern for Avx2 {
        const NAME: &'static str = "avx2";
        const MR: usize = 4;
        const ABYTES: usize = 2;
        const OFFSET: bool = false;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a.mul_add(b, c)
        }
        type V = [__m256; 2];
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            [_mm256_loadu_ps(p), _mm256_loadu_ps(p.add(8))]
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            _mm256_storeu_ps(p, v[0]);
            _mm256_storeu_ps(p.add(8), v[1]);
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            unsafe { [_mm256_set1_ps(x); 2] }
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            unsafe { [_mm256_fmadd_ps(a[0], b[0], c[0]), _mm256_fmadd_ps(a[1], b[1], c[1])] }
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            for nb in nb0..nb1 {
                let wb = w.add(nb * k * 16);
                let o = out.add((nb - nb0) * 16);
                match m {
                    4 => avx2_tile::<4, RAW>(a, astride, wb, k / 4, o, ostride),
                    3 => avx2_tile::<3, RAW>(a, astride, wb, k / 4, o, ostride),
                    2 => avx2_tile::<2, RAW>(a, astride, wb, k / 4, o, ostride),
                    1 => avx2_tile::<1, RAW>(a, astride, wb, k / 4, o, ostride),
                    _ => {}
                }
            }
        }
    }

    /// AVX-VNNI (256-bit `vpdpbusd`): u8 activations x s8 weights, i32 accumulation, 6 rows x 16 outputs per tile.
    pub struct AvxVnni;

    #[inline(always)]
    unsafe fn vnni256_tile<const M: usize, const RAW: bool>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let x80 = _mm256_set1_epi8(-128);
        let mut acc0 = [_mm256_setzero_si256(); M];
        let mut acc1 = [_mm256_setzero_si256(); M];
        for kk in 0..k4 {
            let w0 = _mm256_loadu_si256(wb.add(kk * 64) as *const __m256i);
            let w1 = _mm256_loadu_si256(wb.add(kk * 64 + 32) as *const __m256i);
            for r in 0..M {
                let mut b = bcast(a.add(r * astride + kk * 4));
                if RAW {
                    b = _mm256_xor_si256(b, x80);
                }
                acc0[r] = _mm256_dpbusd_avx_epi32(acc0[r], b, w0);
                acc1[r] = _mm256_dpbusd_avx_epi32(acc1[r], b, w1);
            }
        }
        for r in 0..M {
            _mm256_storeu_si256(out.add(r * ostride) as *mut __m256i, acc0[r]);
            _mm256_storeu_si256(out.add(r * ostride + 8) as *mut __m256i, acc1[r]);
        }
    }

    impl Kern for AvxVnni {
        const NAME: &'static str = "avx-vnni";
        const MR: usize = 6;
        const ABYTES: usize = 1;
        const OFFSET: bool = true;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a.mul_add(b, c)
        }
        type V = [__m256; 2];
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            [_mm256_loadu_ps(p), _mm256_loadu_ps(p.add(8))]
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            _mm256_storeu_ps(p, v[0]);
            _mm256_storeu_ps(p.add(8), v[1]);
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            unsafe { [_mm256_set1_ps(x); 2] }
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            unsafe { [_mm256_fmadd_ps(a[0], b[0], c[0]), _mm256_fmadd_ps(a[1], b[1], c[1])] }
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            for nb in nb0..nb1 {
                let wb = w.add(nb * k * 16);
                let o = out.add((nb - nb0) * 16);
                match m {
                    6 => vnni256_tile::<6, RAW>(a, astride, wb, k / 4, o, ostride),
                    5 => vnni256_tile::<5, RAW>(a, astride, wb, k / 4, o, ostride),
                    4 => vnni256_tile::<4, RAW>(a, astride, wb, k / 4, o, ostride),
                    3 => vnni256_tile::<3, RAW>(a, astride, wb, k / 4, o, ostride),
                    2 => vnni256_tile::<2, RAW>(a, astride, wb, k / 4, o, ostride),
                    1 => vnni256_tile::<1, RAW>(a, astride, wb, k / 4, o, ostride),
                    _ => {}
                }
            }
        }
    }

    /// AVX-512 VNNI (512-bit `vpdpbusd`): 8 rows x 32 outputs per tile (two 16-row weight blocks).
    pub struct Avx512Vnni;

    #[inline(always)]
    unsafe fn vnni512_tile<const M: usize, const NB: usize, const RAW: bool>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        bstride: usize,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let x80 = _mm512_set1_epi8(-128);
        let mut acc = [[_mm512_setzero_si512(); M]; NB];
        for kk in 0..k4 {
            let mut wv = [_mm512_setzero_si512(); NB];
            for (j, wv) in wv.iter_mut().enumerate() {
                *wv = _mm512_loadu_si512(wb.add(j * bstride + kk * 64) as *const _);
            }
            for r in 0..M {
                let mut b = _mm512_set1_epi32((a.add(r * astride + kk * 4) as *const i32).read_unaligned());
                if RAW {
                    b = _mm512_xor_si512(b, x80);
                }
                for j in 0..NB {
                    acc[j][r] = _mm512_dpbusd_epi32(acc[j][r], b, wv[j]);
                }
            }
        }
        for j in 0..NB {
            for r in 0..M {
                _mm512_storeu_si512(out.add(r * ostride + j * 16) as *mut _, acc[j][r]);
            }
        }
    }

    #[inline(always)]
    unsafe fn vnni512_rows<const M: usize, const RAW: bool>(
        a: *const u8,
        astride: usize,
        w: *const i8,
        k: usize,
        nb0: usize,
        nb1: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let mut nb = nb0;
        while nb + 2 <= nb1 {
            vnni512_tile::<M, 2, RAW>(
                a,
                astride,
                w.add(nb * k * 16),
                k * 16,
                k / 4,
                out.add((nb - nb0) * 16),
                ostride,
            );
            nb += 2;
        }
        if nb < nb1 {
            vnni512_tile::<M, 1, RAW>(
                a,
                astride,
                w.add(nb * k * 16),
                k * 16,
                k / 4,
                out.add((nb - nb0) * 16),
                ostride,
            );
        }
    }

    impl Kern for Avx512Vnni {
        const NAME: &'static str = "avx512-vnni";
        const MR: usize = 8;
        const ATT_ROWS: usize = 8;
        const ABYTES: usize = 1;
        const OFFSET: bool = true;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a.mul_add(b, c)
        }
        type V = __m512;
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            _mm512_loadu_ps(p)
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            _mm512_storeu_ps(p, v)
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            unsafe { _mm512_set1_ps(x) }
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            unsafe { _mm512_fmadd_ps(a, b, c) }
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            match m {
                8 => vnni512_rows::<8, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                7 => vnni512_rows::<7, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                6 => vnni512_rows::<6, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                5 => vnni512_rows::<5, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                4 => vnni512_rows::<4, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                3 => vnni512_rows::<3, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                2 => vnni512_rows::<2, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                1 => vnni512_rows::<1, RAW>(a, astride, w, k, nb0, nb1, out, ostride),
                _ => {}
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ aarch64

#[cfg(target_arch = "aarch64")]
pub use arm::*;

#[cfg(target_arch = "aarch64")]
mod arm {
    use super::Kern;
    use std::arch::aarch64::*;

    #[inline(always)]
    unsafe fn bcast(p: *const u8) -> int8x16_t {
        vreinterpretq_s8_s32(vdupq_n_s32((p as *const i32).read_unaligned()))
    }

    /// Baseline NEON: `smull` + `sadalp` (s8 x s8 -> i16 -> pairwise into i32), 2 rows x 16 outputs per tile.
    pub struct Neon;

    #[inline(always)]
    unsafe fn neon_tile<const M: usize>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let mut lo = [[vdupq_n_s32(0); 4]; M];
        let mut hi = [[vdupq_n_s32(0); 4]; M];
        for kk in 0..k4 {
            let mut wq = [vdupq_n_s8(0); 4];
            for (q, wq) in wq.iter_mut().enumerate() {
                *wq = vld1q_s8(wb.add(kk * 64 + q * 16));
            }
            for r in 0..M {
                let b = bcast(a.add(r * astride + kk * 4));
                for q in 0..4 {
                    lo[r][q] = vpadalq_s16(lo[r][q], vmull_s8(vget_low_s8(wq[q]), vget_low_s8(b)));
                    hi[r][q] = vpadalq_s16(hi[r][q], vmull_high_s8(wq[q], b));
                }
            }
        }
        for r in 0..M {
            for q in 0..4 {
                vst1q_s32(out.add(r * ostride + q * 4), vpaddq_s32(lo[r][q], hi[r][q]));
            }
        }
    }

    impl Kern for Neon {
        const NAME: &'static str = "neon";
        const MR: usize = 2;
        const ABYTES: usize = 1;
        const OFFSET: bool = false;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a.mul_add(b, c)
        }
        type V = [float32x4_t; 4];
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            [
                vld1q_f32(p),
                vld1q_f32(p.add(4)),
                vld1q_f32(p.add(8)),
                vld1q_f32(p.add(12)),
            ]
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            for (i, x) in v.iter().enumerate() {
                vst1q_f32(p.add(4 * i), *x);
            }
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            unsafe { [vdupq_n_f32(x); 4] }
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            unsafe {
                [
                    vfmaq_f32(c[0], a[0], b[0]),
                    vfmaq_f32(c[1], a[1], b[1]),
                    vfmaq_f32(c[2], a[2], b[2]),
                    vfmaq_f32(c[3], a[3], b[3]),
                ]
            }
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            let mut r = 0;
            while r < m {
                let mm = (m - r).min(2);
                for nb in nb0..nb1 {
                    let wb = w.add(nb * k * 16);
                    let o = out.add(r * ostride + (nb - nb0) * 16);
                    if mm == 2 {
                        neon_tile::<2>(a.add(r * astride), astride, wb, k / 4, o, ostride);
                    } else {
                        neon_tile::<1>(a.add(r * astride), astride, wb, k / 4, o, ostride);
                    }
                }
                r += mm;
            }
        }
    }

    /// ARMv8.2 dot product (`sdot`, via inline assembly because the intrinsic is not stable): 4 rows x 16 outputs.
    pub struct NeonDot;

    #[inline(always)]
    unsafe fn sdot(mut acc: int32x4_t, w: int8x16_t, b: int8x16_t) -> int32x4_t {
        core::arch::asm!("sdot {0:v}.4s, {1:v}.16b, {2:v}.16b", inout(vreg) acc, in(vreg) w, in(vreg) b,
                         options(pure, nomem, nostack));
        acc
    }

    #[inline(always)]
    unsafe fn dot_tile<const M: usize>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let mut acc = [[vdupq_n_s32(0); 4]; M];
        for kk in 0..k4 {
            let mut wq = [vdupq_n_s8(0); 4];
            for (q, wq) in wq.iter_mut().enumerate() {
                *wq = vld1q_s8(wb.add(kk * 64 + q * 16));
            }
            for r in 0..M {
                let b = bcast(a.add(r * astride + kk * 4));
                for q in 0..4 {
                    acc[r][q] = sdot(acc[r][q], wq[q], b);
                }
            }
        }
        for r in 0..M {
            for q in 0..4 {
                vst1q_s32(out.add(r * ostride + q * 4), acc[r][q]);
            }
        }
    }

    impl Kern for NeonDot {
        const NAME: &'static str = "neon-dotprod";
        const MR: usize = 4;
        const ABYTES: usize = 1;
        const OFFSET: bool = false;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a.mul_add(b, c)
        }
        type V = [float32x4_t; 4];
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            [
                vld1q_f32(p),
                vld1q_f32(p.add(4)),
                vld1q_f32(p.add(8)),
                vld1q_f32(p.add(12)),
            ]
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            for (i, x) in v.iter().enumerate() {
                vst1q_f32(p.add(4 * i), *x);
            }
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            unsafe { [vdupq_n_f32(x); 4] }
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            unsafe {
                [
                    vfmaq_f32(c[0], a[0], b[0]),
                    vfmaq_f32(c[1], a[1], b[1]),
                    vfmaq_f32(c[2], a[2], b[2]),
                    vfmaq_f32(c[3], a[3], b[3]),
                ]
            }
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            for nb in nb0..nb1 {
                let wb = w.add(nb * k * 16);
                let o = out.add((nb - nb0) * 16);
                match m {
                    4 => dot_tile::<4>(a, astride, wb, k / 4, o, ostride),
                    3 => dot_tile::<3>(a, astride, wb, k / 4, o, ostride),
                    2 => dot_tile::<2>(a, astride, wb, k / 4, o, ostride),
                    1 => dot_tile::<1>(a, astride, wb, k / 4, o, ostride),
                    _ => {}
                }
            }
        }
    }
}

// ------------------------------------------------------------------------------------------------ wasm32 simd128

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
pub use wasm::*;

#[cfg(all(target_arch = "wasm32", target_feature = "simd128"))]
mod wasm {
    use super::Kern;
    use core::arch::wasm32::*;

    /// WebAssembly SIMD128: `i32x4.dot_i16x8_s` on the same even/odd i16 split as `Avx2`, 4 rows x 16 outputs.
    pub struct Wasm;

    #[inline(always)]
    unsafe fn tile<const M: usize, const RAW: bool>(
        a: *const u8,
        astride: usize,
        wb: *const i8,
        k4: usize,
        out: *mut i32,
        ostride: usize,
    ) {
        let mut acc = [[i32x4_splat(0); 4]; M];
        for kk in 0..k4 {
            let mut we = [i32x4_splat(0); 4];
            let mut wo = [i32x4_splat(0); 4];
            for q in 0..4 {
                let wv = v128_load(wb.add(kk * 64 + q * 16) as *const v128);
                we[q] = i16x8_shr(i16x8_shl(wv, 8), 8);
                wo[q] = i16x8_shr(wv, 8);
            }
            for r in 0..M {
                let (be, bo) = if RAW {
                    let b = i32x4_splat((a.add(r * astride + kk * 4) as *const i32).read_unaligned());
                    (i16x8_shr(i16x8_shl(b, 8), 8), i16x8_shr(b, 8))
                } else {
                    let p = a.add(r * astride + kk * 8) as *const i32;
                    (i32x4_splat(p.read_unaligned()), i32x4_splat(p.add(1).read_unaligned()))
                };
                for q in 0..4 {
                    acc[r][q] = i32x4_add(
                        acc[r][q],
                        i32x4_add(i32x4_dot_i16x8(we[q], be), i32x4_dot_i16x8(wo[q], bo)),
                    );
                }
            }
        }
        for r in 0..M {
            for q in 0..4 {
                v128_store(out.add(r * ostride + q * 4) as *mut v128, acc[r][q]);
            }
        }
    }

    impl Kern for Wasm {
        const NAME: &'static str = "wasm-simd128";
        const MR: usize = 4;
        const ABYTES: usize = 2;
        const OFFSET: bool = false;
        #[inline(always)]
        fn fma(a: f32, b: f32, c: f32) -> f32 {
            a * b + c
        }
        type V = [v128; 4];
        #[inline(always)]
        unsafe fn vload(p: *const f32) -> Self::V {
            [
                v128_load(p as *const v128),
                v128_load(p.add(4) as *const v128),
                v128_load(p.add(8) as *const v128),
                v128_load(p.add(12) as *const v128),
            ]
        }
        #[inline(always)]
        unsafe fn vstore(p: *mut f32, v: Self::V) {
            for (i, x) in v.iter().enumerate() {
                v128_store(p.add(4 * i) as *mut v128, *x);
            }
        }
        #[inline(always)]
        fn vsplat(x: f32) -> Self::V {
            [f32x4_splat(x); 4]
        }
        #[inline(always)]
        fn vfma(a: Self::V, b: Self::V, c: Self::V) -> Self::V {
            let mut o = c;
            for i in 0..4 {
                o[i] = f32x4_add(f32x4_mul(a[i], b[i]), c[i]);
            }
            o
        }
        #[inline(always)]
        unsafe fn dot<const RAW: bool>(
            a: *const u8,
            astride: usize,
            m: usize,
            w: *const i8,
            k: usize,
            nb0: usize,
            nb1: usize,
            out: *mut i32,
            ostride: usize,
        ) {
            for nb in nb0..nb1 {
                let wb = w.add(nb * k * 16);
                let o = out.add((nb - nb0) * 16);
                match m {
                    4 => tile::<4, RAW>(a, astride, wb, k / 4, o, ostride),
                    3 => tile::<3, RAW>(a, astride, wb, k / 4, o, ostride),
                    2 => tile::<2, RAW>(a, astride, wb, k / 4, o, ostride),
                    1 => tile::<1, RAW>(a, astride, wb, k / 4, o, ostride),
                    _ => {}
                }
            }
        }
    }
}
