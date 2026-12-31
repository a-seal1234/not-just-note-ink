//! Mip-chain step shared by the GPU tip / paper uploads and the CPU stroke rasterizer.

/// Source texels (at most 3) and integer weights covered by destination texel `i` when an axis of
/// `src` texels is halved to `max(src / 2, 1)`. The weights add up to the second value.
///
/// Even sizes give the usual 2-tap box. Odd sizes give the exact area-weighted 3-tap box: dropping
/// the odd row or column instead shifts the image a little more with every level, and a tip's
/// outermost pixels disappear from the small dabs.
#[inline]
fn axis_taps(i: usize, src: usize) -> ([(usize, u64); 3], u64) {
    if src == 1 {
        ([(0, 1), (0, 0), (0, 0)], 1)
    } else if src.is_multiple_of(2) {
        ([(i * 2, 1), (i * 2 + 1, 1), (0, 0)], 2)
    } else {
        let d = src / 2;
        (
            [
                (i * 2, (d - i) as u64),
                (i * 2 + 1, d as u64),
                (i * 2 + 2, (i + 1) as u64),
            ],
            src as u64,
        )
    }
}

/// Halves an interleaved 8-bit image of `ch` channels with an exact area average.
///
/// Every destination texel only covers texels inside the image, so seamless papers stay seamless
/// without any wrap-around addressing.
pub(crate) fn halve_mip(src: &[u8], sw: u32, sh: u32, ch: usize) -> (u32, u32, Vec<u8>) {
    let (sw, sh) = (sw.max(1) as usize, sh.max(1) as usize);
    let (dw, dh) = ((sw / 2).max(1), (sh / 2).max(1));
    let mut dst = vec![0u8; dw * dh * ch];
    if sw.is_multiple_of(2) && sh.is_multiple_of(2) {
        for y in 0..dh {
            let r0 = &src[y * 2 * sw * ch..][..sw * ch];
            let r1 = &src[(y * 2 + 1) * sw * ch..][..sw * ch];
            let row = &mut dst[y * dw * ch..][..dw * ch];
            for (x, px) in row.chunks_exact_mut(ch).enumerate() {
                let (a, b) = (x * 2 * ch, (x * 2 + 1) * ch);
                for (c, out) in px.iter_mut().enumerate() {
                    let sum = u32::from(r0[a + c])
                        + u32::from(r0[b + c])
                        + u32::from(r1[a + c])
                        + u32::from(r1[b + c]);
                    *out = ((sum + 2) >> 2) as u8;
                }
            }
        }
        return (dw as u32, dh as u32, dst);
    }
    for y in 0..dh {
        let (ty, sum_y) = axis_taps(y, sh);
        for x in 0..dw {
            let (tx, sum_x) = axis_taps(x, sw);
            let total = sum_x * sum_y;
            for c in 0..ch {
                let mut acc = 0u64;
                for (sy, wy) in ty {
                    for (sx, wx) in tx {
                        acc += u64::from(src[(sy * sw + sx) * ch + c]) * wx * wy;
                    }
                }
                dst[(y * dw + x) * ch + c] = ((acc + total / 2) / total) as u8;
            }
        }
    }
    (dw as u32, dh as u32, dst)
}

#[cfg(test)]
mod tests {
    use super::halve_mip;

    fn centroid_x(px: &[u8], w: u32) -> f64 {
        let (mut m, mut s) = (0.0, 0.0);
        for (i, &v) in px.iter().enumerate() {
            let x = (i % w as usize) as f64 + 0.5;
            m += x / f64::from(w) * f64::from(v);
            s += f64::from(v);
        }
        m / s
    }

    #[test]
    fn even_sizes_are_a_plain_2x2_box() {
        let (w, h, d) = halve_mip(&[0, 10, 20, 30, 40, 50, 60, 71], 4, 2, 1);
        assert_eq!((w, h, d), (2, 1, vec![25, 45]));
    }

    #[test]
    fn odd_sizes_keep_every_source_texel_and_the_mean() {
        // Ink only in the last column: a floor-halving 2-tap box loses it completely.
        let (sw, sh) = (7u32, 5u32);
        let src: Vec<u8> = (0..sw * sh)
            .map(|i| if i % sw == sw - 1 { 252 } else { 0 })
            .collect();
        let (dw, dh, d) = halve_mip(&src, sw, sh, 1);
        assert_eq!((dw, dh), (3, 2));
        let mean = |p: &[u8]| p.iter().map(|&v| f64::from(v)).sum::<f64>() / p.len() as f64;
        assert!((mean(&src) - mean(&d)).abs() < 0.6, "{} vs {}", mean(&src), mean(&d));
    }

    #[test]
    fn long_odd_chains_do_not_drift() {
        // 1023 → 511 → 255 → … is odd at every level, the worst case for drift.
        let sw = 1023u32;
        let mut px: Vec<u8> = (0..sw)
            .map(|x| if (448..575).contains(&x) { 255 } else { 0 })
            .collect();
        let start = centroid_x(&px, sw);
        let mut w = sw;
        while w > 15 {
            let (nw, _, next) = halve_mip(&px, w, 1, 1);
            (w, px) = (nw, next);
        }
        let end = centroid_x(&px, w);
        assert!((start - end).abs() < 0.002, "centroid moved from {start} to {end}");
    }

    #[test]
    fn channels_stay_separate_and_single_texel_axes_work() {
        let src = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120];
        let (w, h, d) = halve_mip(&src, 1, 3, 4);
        assert_eq!((w, h, d), (1, 1, vec![50, 60, 70, 80]));
    }
}
