//! Brush Library card previews and Brush Studio scratchpad replays on the CPU backend.
//!
//! Same stroke geometry as the GPU versions in `gpu.rs` (S-curve with pressure taper, scratchpad
//! replay through the real stroke pipeline); every brush is painted as stamps.

use super::stroke::{CpuStroke, CpuStrokeTarget, CpuTipStore};
use crate::brush::{NativeBrushConfig, StrokeDabEmitter};
use crate::stroke::{
    apply_pen_pressure_input_calibration, calculate_stroke_width, polyline_to_bezier_segments,
    CompiledCurveLut, GlobalPressureCurve, NativeStrokePipeline, StrokePipelineConfig, StrokePoint,
};
use crate::tiles::{TileCoord, TileData, TileFormat, TileKind, TILE_SIZE};
use crate::types::ScratchpadStrokeInput;
use std::collections::HashMap;
use std::sync::Arc;

/// Makes CPU-unsupported brush kinds paint as plain stamps (same as live CPU strokes).
pub fn simplify_brush_for_cpu(brush: &mut NativeBrushConfig) {
    brush.render_mode = crate::brush::BrushRenderMode::Stamp;
    // Off, but still there: it holds the Pigment Strength used to merge the stroke.
    if let Some(np) = brush.natural_paint.as_mut() {
        np.enabled = false;
    }
    brush.impasto = None;
    brush.color_mixing = false;
    brush.is_ribbon = false;
}

/// Paints `strokes` (in order) onto a transparent `w × h` canvas; returns straight RGBA8.
fn paint_strokes(
    tips: &mut CpuTipStore,
    w: u32,
    h: u32,
    strokes: &[(NativeBrushConfig, Vec<StrokePoint>, u64, bool)],
) -> Vec<u8> {
    let mut tiles: HashMap<TileCoord, Arc<TileData>> = HashMap::new();
    for (brush, pts, seed, taper) in strokes {
        if pts.is_empty() {
            continue;
        }
        let mut brush = brush.clone();
        simplify_brush_for_cpu(&mut brush);
        let (count, aspect) = tips.metrics(&brush);
        let mut emitter = StrokeDabEmitter::new(brush.clone(), *seed, count, aspect);
        let total_len: f64 = pts
            .windows(2)
            .map(|win| (win[1].x - win[0].x).hypot(win[1].y - win[0].y))
            .sum();
        let exit_vel = pts.last().map(|p| p.velocity).unwrap_or(0.0);
        let (tl, ev) = if *taper { (Some(total_len), exit_vel) } else { (None, 0.0) };
        let mut dabs = Vec::with_capacity(256);
        emitter.emit_initial_point(&pts[0], tl, ev, &mut dabs);
        for seg in &polyline_to_bezier_segments(pts, 0.0) {
            emitter.emit_segment(seg, tl, ev, &mut dabs);
        }
        emitter.flush_pending_initial_point(tl, ev, &mut dabs);
        let set = tips.resolve(&brush);
        let mut stroke = CpuStroke::new(&brush, set, CpuStrokeTarget::Raster, false, false, None, 0, w, h);
        let newly = stroke.stamp(&dabs);
        for c in newly {
            stroke.set_base_tile(c, tiles.get(&c), None);
        }
        for (c, px) in stroke.take_live_tiles() {
            tiles.insert(
                c,
                Arc::new(TileData::from_raw_auto_compact(TileFormat::Color32Bit, TileKind::Raster, px)),
            );
        }
    }
    let mut out = vec![0u8; w as usize * h as usize * 4];
    for (c, t) in &tiles {
        let Ok(px) = t.to_rgba8(None, false) else {
            continue;
        };
        let x0 = c.tx as usize * TILE_SIZE;
        let y0 = c.ty as usize * TILE_SIZE;
        for ty in 0..TILE_SIZE {
            let y = y0 + ty;
            if y >= h as usize {
                break;
            }
            let x1 = (x0 + TILE_SIZE).min(w as usize);
            if x1 <= x0 {
                continue;
            }
            let n = x1 - x0;
            let dst = (y * w as usize + x0) * 4;
            let src = ty * TILE_SIZE * 4;
            out[dst..dst + n * 4].copy_from_slice(&px[src..src + n * 4]);
        }
    }
    out
}

/// CPU twin of `GpuRenderer::render_brush_preview_rgba8`.
pub fn render_brush_preview_rgba8(
    tips: &mut CpuTipStore,
    brush: &NativeBrushConfig,
    width: u32,
    height: u32,
) -> (u32, u32, Vec<u8>) {
    let w = width.clamp(32, 1024);
    let h = height.clamp(16, 512);
    let mut b = brush.clone();
    let max_prev_size = (h as f32 * 0.56).max(6.0);
    if b.size > max_prev_size {
        b.size = max_prev_size;
    }
    if b.is_effective_eraser() {
        b.is_eraser = false;
        b.is_transparent_ink = false;
        b.brush_combine_mode = crate::brush::CspBrushCombineMode::Normal;
        b.fg_color = [0.42, 0.45, 0.52];
    }
    let lut = b.effective_pressure_curve().map(CompiledCurveLut::compile);
    let steps = 48usize;
    let pad_x = (w as f32 * 0.10).max(8.0);
    let span_x = (w as f32 - pad_x * 2.0).max(16.0);
    let mid_y = h as f32 * 0.5;
    let amp_y = (h as f32 * 0.28).max(4.0);
    let mut pts = Vec::with_capacity(steps + 1);
    for i in 0..=steps {
        let t = i as f32 / steps as f32;
        let raw_p = (t * std::f32::consts::PI).sin().max(0.0).powf(0.65).clamp(0.08, 1.0);
        let cal_p = apply_pen_pressure_input_calibration(
            raw_p,
            b.pressure_input_min,
            b.pressure_input_max,
            b.pressure_curve_gamma,
        );
        let width = calculate_stroke_width(cal_p, b.size, b.use_pressure, b.min_size_factor, 1.0, lut.as_ref());
        pts.push(StrokePoint {
            x: (pad_x + span_x * t) as f64,
            y: (mid_y - (t * std::f32::consts::TAU).sin() * amp_y) as f64,
            pressure: cal_p,
            width,
            tilt_x: 0.0,
            tilt_y: 0.0,
            twist: 0.0,
            velocity: 0.4,
            timestamp_ms: i as f64 * 4.0,
            is_corner: false,
        });
    }
    let rgba = paint_strokes(tips, w, h, &[(b, pts, 0x51A0_7777, false)]);
    (w, h, rgba)
}

/// CPU twin of `GpuRenderer::render_scratchpad_preview_rgba8`.
pub fn render_scratchpad_preview_rgba8(
    tips: &mut CpuTipStore,
    brush: &NativeBrushConfig,
    strokes: &[ScratchpadStrokeInput],
    width: u32,
    height: u32,
    global_pressure_curve: &GlobalPressureCurve,
    global_pressure_lut: Option<&CompiledCurveLut>,
) -> (u32, u32, Vec<u8>) {
    let w = width.clamp(32, 1024);
    let h = height.clamp(32, 1024);
    let brush_lut = brush.effective_pressure_curve().map(CompiledCurveLut::compile);
    let mut jobs = Vec::with_capacity(strokes.len());
    for (idx, s) in strokes.iter().enumerate() {
        if s.points.is_empty() {
            continue;
        }
        let mut b = brush.clone();
        b.size = b.size.clamp(0.5, 220.0);
        if b.is_effective_eraser() {
            b.is_eraser = false;
            b.is_transparent_ink = false;
            b.brush_combine_mode = crate::brush::CspBrushCombineMode::Normal;
        }
        b.fg_color = [
            s.color[0].clamp(0.0, 1.0),
            s.color[1].clamp(0.0, 1.0),
            s.color[2].clamp(0.0, 1.0),
        ];
        let cfg = StrokePipelineConfig {
            base_size: b.size,
            min_size_factor: b.min_size_factor,
            use_pressure: b.use_pressure,
            pressure_curve_gamma: b.pressure_curve_gamma,
            brush_pressure_lut: brush_lut.clone(),
            pressure_smoothing: b.pressure_smoothing,
            pressure_input_min: b.pressure_input_min,
            pressure_input_max: b.pressure_input_max,
            ignore_global_pressure_curve: b.ignore_global_pressure_curve,
            global_pressure_curve: global_pressure_curve.clone(),
            global_pressure_lut: global_pressure_lut.cloned(),
            stabilization: b.stabilization,
            sharp_corners: b.sharp_corners,
            post_correction: b.post_correction,
            smoothing: b.smoothing,
            enable_flick_taper: b.enable_flick_taper,
            natural_pressure_tips: b.natural_pressure_tips(),
            zoom: 1.0,
            straight_ruler: None,
            perspective_ruler: None,
        };
        let mut pipeline = NativeStrokePipeline::new();
        let first = s.points[0];
        let first_ts = if first.timestamp_ms.is_finite() && first.timestamp_ms > 0.0 {
            first.timestamp_ms
        } else {
            0.0
        };
        let _ = pipeline.begin(
            first.x as f64,
            first.y as f64,
            first.pressure,
            first.tilt_x,
            first.tilt_y,
            first.twist,
            first_ts,
            false,
            None,
            cfg,
        );
        let mut last_ts = first_ts;
        for (i, p) in s.points.iter().enumerate().skip(1) {
            let ts = if p.timestamp_ms.is_finite() && p.timestamp_ms > last_ts {
                p.timestamp_ms
            } else {
                last_ts + 4.0 + (i as f64) * 0.001
            };
            last_ts = ts;
            let _ = pipeline.push_move(p.x as f64, p.y as f64, p.pressure, p.tilt_x, p.tilt_y, p.twist, ts, false);
        }
        let end = pipeline.end(last_ts + 4.0);
        let pts = end
            .finalized_points
            .unwrap_or_else(|| pipeline.committed_points().to_vec());
        let seed = if s.seed != 0 {
            s.seed
        } else {
            0x51A0_0001u64.wrapping_add((idx as u64).wrapping_mul(0x9E37_79B9))
        };
        jobs.push((b, pts, seed, true));
    }
    let rgba = paint_strokes(tips, w, h, &jobs);
    (w, h, rgba)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn brush_preview_paints_visible_pixels() {
        let mut tips = CpuTipStore::new();
        let brush = NativeBrushConfig::from_basic_params(&crate::types::BrushParams::default());
        let (w, h, rgba) = render_brush_preview_rgba8(&mut tips, &brush, 300, 80);
        assert_eq!(rgba.len(), (w * h * 4) as usize);
        assert!(rgba.chunks_exact(4).any(|p| p[3] > 200), "S-curve must be painted");
    }

    #[test]
    fn brush_preview_uses_the_ink_colour_of_the_theme() {
        let mut tips = CpuTipStore::new();
        let mut brush = NativeBrushConfig::from_basic_params(&crate::types::BrushParams::default());
        for ink in [[0.1_f32, 0.1, 0.1], [0.9, 0.9, 0.9]] {
            brush.fg_color = ink;
            let (_, _, rgba) = render_brush_preview_rgba8(&mut tips, &brush, 300, 80);
            let solid = rgba.chunks_exact(4).find(|p| p[3] > 200).expect("painted");
            assert!(
                (solid[0] as f32 / 255.0 - ink[0]).abs() < 0.1,
                "preview ink {solid:?} does not follow {ink:?}"
            );
        }
    }
}
