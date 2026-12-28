//! Motion blur: a frame as the mean of several pictures (`FlattenOptions::moments`).

use crate::compositor::FlattenOptions;
use rayon::prelude::*;

pub const MAX_MOMENTS: usize = 64;

type Picture = (u32, u32, Vec<u8>);

/// Renders every moment of `options` with `render` and returns their mean in straight RGBA8.
/// Pixels that are the same in all of them stay exactly the same.
pub fn flatten_moments(
    mut options: FlattenOptions,
    mut render: impl FnMut(FlattenOptions) -> Result<Picture, String>,
) -> Result<Picture, String> {
    let moments = std::mem::take(&mut options.moments);
    let count = moments.len();
    if count == 0 {
        return render(options);
    }
    if count > MAX_MOMENTS {
        return Err("Too many moments in one frame".to_string());
    }

    let mut size = (0, 0);
    // Premultiplied; 64 moments × 255 × 255 are far below the limit of u32
    let mut sums: Vec<[u32; 4]> = Vec::new();
    for moment in moments {
        let mut options = options.clone();
        options.view = moment.view;
        options.layer_poses = moment.layer_poses;
        let (w, h, rgba) = render(options)?;
        let pixels = rgba.as_chunks::<4>().0;
        if sums.is_empty() {
            size = (w, h);
            sums = vec![[0; 4]; pixels.len()];
        }
        if size != (w, h) || sums.len() != pixels.len() {
            return Err("The moments of a frame differ in size".to_string());
        }
        sums.par_iter_mut().zip(pixels).for_each(|(sum, px)| {
            let a = u32::from(px[3]);
            for c in 0..3 {
                sum[c] += u32::from(px[c]) * a;
            }
            sum[3] += a;
        });
    }

    let count = count as u32;
    let mut out = vec![0u8; sums.len() * 4];
    out.par_chunks_exact_mut(4).zip(&sums).for_each(|(px, sum)| {
        let a = sum[3];
        if a > 0 {
            for c in 0..3 {
                px[c] = ((sum[c] + a / 2) / a) as u8;
            }
            px[3] = ((a + count / 2) / count) as u8;
        }
    });
    Ok((size.0, size.1, out))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::compositor::{FlattenMoment, LayerPose};

    /// Moments that `render` can tell apart by the x offset of a layer
    fn options(count: usize) -> FlattenOptions {
        let moment = |i| {
            let (x, scale) = (i as f64, 1.0);
            let pose = LayerPose { x, y: 0.0, scale, rotation: 0.0, pivot_x: 0.0, pivot_y: 0.0 };
            FlattenMoment { view: None, layer_poses: [("a".to_string(), pose)].into() }
        };
        FlattenOptions { moments: (0..count).map(moment).collect(), ..Default::default() }
    }

    #[test]
    fn moments_are_averaged_by_how_much_they_cover() {
        let mut offsets = Vec::new();
        let (w, h, rgba) = flatten_moments(options(4), |options| {
            assert!(options.moments.is_empty());
            let i = options.layer_poses["a"].x as usize;
            offsets.push(i);
            let mut picture = vec![[13, 77, 201, 3], [0; 4], [0, 0, 0, 255]];
            // A red pixel that is there half of the time and turns the black one into dark red
            if i < 2 {
                picture[1] = [255, 0, 0, 255];
                picture[2] = [255, 0, 0, 255];
            }
            Ok((3, 1, picture.concat()))
        })
        .unwrap();
        assert_eq!(offsets, [0, 1, 2, 3]);
        assert_eq!((w, h), (3, 1));
        assert_eq!(rgba, [13, 77, 201, 3, 255, 0, 0, 128, 128, 0, 0, 255]);
    }

    #[test]
    fn a_frame_without_moments_is_rendered_once_and_bad_ones_fail() {
        let one = |_| Ok((1, 1, vec![1, 2, 3, 4]));
        assert_eq!(flatten_moments(options(0), one).unwrap().2, [1, 2, 3, 4]);
        assert!(flatten_moments(options(MAX_MOMENTS + 1), one).is_err());
        assert!(flatten_moments(options(2), |_| Err("no".to_string())).is_err());
        let mut size = 0;
        let growing = |_| {
            size += 1;
            Ok((size, 1, vec![0; size as usize * 4]))
        };
        assert!(flatten_moments(options(2), growing).is_err());
    }
}
