//! Identity vectors of the recall encoder: `torch.randn(dim, generator=torch.Generator().manual_seed(seed))`,
//! normalised to unit length. torch's CPU generator is MT19937; `randn` for a float tensor of 16 or more elements
//! draws `dim` uniforms (24-bit, `(r & 0xffffff) * 2^-24`) and turns each block of 16 into normals with Box-Muller
//! (u1 = 1 - u[j], u2 = u[j + 8] for j < 8). Matches torch to within 1e-6 per component (torch uses SIMD log/sin/cos).

/// The first `n` outputs of MT19937 seeded with `seed` (n <= 227: only the states those outputs need are twisted).
pub(crate) fn mt19937(seed: u32, out: &mut [u32]) {
    let n = out.len();
    assert!(n <= 227);
    let mut st = [0u32; 625];
    st[0] = seed;
    for j in 1..(n + 398).min(624) {
        st[j] = 1_812_433_253u32
            .wrapping_mul(st[j - 1] ^ (st[j - 1] >> 30))
            .wrapping_add(j as u32);
    }
    for (i, o) in out.iter_mut().enumerate() {
        let y = (st[i] & 0x8000_0000) | (st[i + 1] & 0x7fff_ffff);
        let mut v = st[i + 397] ^ (y >> 1) ^ if y & 1 != 0 { 0x9908_b0df } else { 0 };
        v ^= v >> 11;
        v ^= (v << 7) & 0x9d2c_5680;
        v ^= (v << 15) & 0xefc6_0000;
        v ^= v >> 18;
        *o = v;
    }
}

/// Writes the unit identity vector for `seed` (crc32 of the identity key) into `out` (`out.len() % 16 == 0`).
pub fn ident_vec(seed: u32, out: &mut [f32]) {
    let d = out.len();
    debug_assert!(d % 16 == 0 && d <= 224);
    let mut r = [0u32; 224];
    mt19937(seed, &mut r[..d]);
    let mut u = [0f32; 224];
    for i in 0..d {
        u[i] = (r[i] & 0x00ff_ffff) as f32 * (1.0 / 16_777_216.0);
    }
    for b in (0..d).step_by(16) {
        for j in 0..8 {
            let u1 = 1.0 - u[b + j] as f64;
            let u2 = u[b + j + 8] as f64;
            let rad = (-2.0 * u1.ln()).sqrt();
            let th = 2.0 * std::f64::consts::PI * u2;
            out[b + j] = (rad * th.cos()) as f32;
            out[b + j + 8] = (rad * th.sin()) as f32;
        }
    }
    let norm = out.iter().map(|v| v * v).sum::<f32>().sqrt();
    for v in out.iter_mut() {
        *v /= norm;
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn mt19937_reference() {
        // std::mt19937 with the default seed 5489: the 10000th output is 4123659995 (C++ standard).
        // Our truncated generator only covers 227 outputs; check the first output for seed 5489 instead.
        let mut o = [0u32; 1];
        super::mt19937(5489, &mut o);
        assert_eq!(o[0], 3_499_211_612);
    }
}
