//! CPU version of the camera picture (`FlattenOptions::view`), sampled from the finished canvas.

use crate::compositor::FlattenView;
use rayon::prelude::*;

/// Samples per picture pixel and axis when the canvas is scaled down
const MAX_SAMPLES: f32 = 4.0;

/// Picks the picture of `view` out of straight RGBA8 canvas pixels. Outside the canvas it is
/// white with `fill_white` and transparent otherwise.
pub fn sample_view_rgba(
    canvas: &[u8],
    canvas_w: u32,
    canvas_h: u32,
    view: &FlattenView,
    fill_white: bool,
) -> Vec<u8> {
    let cam = view.camera;
    let (sin, cos) = cam.rotation.to_radians().sin_cos();
    let flip = |on: bool| if on { -1.0 } else { 1.0 };
    let (flip_x, flip_y) = (flip(cam.flip_x), flip(cam.flip_y));
    let (half_w, half_h) = (canvas_w as f32 * 0.5, canvas_h as f32 * 0.5);
    let outside = if fill_white { [255.0; 4] } else { [0.0; 4] };

    // Premultiplied, 0..=255
    let texel = |x: i32, y: i32| -> [f32; 4] {
        if x < 0 || y < 0 || x >= canvas_w as i32 || y >= canvas_h as i32 {
            return outside;
        }
        let o = (y as usize * canvas_w as usize + x as usize) * 4;
        let a = f32::from(canvas[o + 3]);
        let color = |c: usize| f32::from(canvas[o + c]) * a / 255.0;
        [color(0), color(1), color(2), a]
    };
    let bilinear = |x: f32, y: f32| -> [f32; 4] {
        let (x0, y0) = ((x - 0.5).floor(), (y - 0.5).floor());
        let (fx, fy) = (x - 0.5 - x0, y - 0.5 - y0);
        let (x0, y0) = (x0 as i32, y0 as i32);
        let (tl, tr) = (texel(x0, y0), texel(x0 + 1, y0));
        let (bl, br) = (texel(x0, y0 + 1), texel(x0 + 1, y0 + 1));
        std::array::from_fn(|c| {
            let top = tl[c] + (tr[c] - tl[c]) * fx;
            let bottom = bl[c] + (br[c] - bl[c]) * fx;
            top + (bottom - top) * fy
        })
    };

    let samples = (1.0 / cam.zoom).ceil().clamp(1.0, MAX_SAMPLES) as u32;
    let mut out = vec![0u8; view.width as usize * view.height as usize * 4];
    out.par_chunks_mut(view.width as usize * 4).enumerate().for_each(|(y, row)| {
        for (x, px) in row.as_chunks_mut::<4>().0.iter_mut().enumerate() {
            let mut sum = [0.0f32; 4];
            for i in 0..samples * samples {
                let step = |n: u32| (n as f32 + 0.5) / samples as f32;
                let sx = (x as f32 + step(i % samples) - cam.pan_x) / cam.zoom;
                let sy = (y as f32 + step(i / samples) - cam.pan_y) / cam.zoom;
                let color = bilinear(
                    half_w + (sx * cos + sy * sin) * flip_x,
                    half_h + (sy * cos - sx * sin) * flip_y,
                );
                for c in 0..4 {
                    sum[c] += color[c];
                }
            }
            let alpha = sum[3] / (samples * samples) as f32;
            if alpha >= 0.5 {
                let straight = |c: usize| (sum[c] / sum[3] * 255.0).round() as u8;
                *px = [straight(0), straight(1), straight(2), alpha.round() as u8];
            }
        }
    });
    out
}
